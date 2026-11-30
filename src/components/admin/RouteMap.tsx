import { useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Loader2, ExternalLink, RefreshCw } from "lucide-react";

const BROWSER_KEY = import.meta.env.VITE_GOOGLE_MAPS_BROWSER_KEY as string | undefined;

type LatLng = { lat: number; lng: number };
type Stop = LatLng & { label: string; title: string; kind: "start" | "visit" | "end" };

declare global {
  interface Window {
    google?: any;
    __khMapsLoading?: Promise<void>;
  }
}

function loadGoogleMaps(key: string): Promise<void> {
  if (window.google?.maps) return Promise.resolve();
  if (window.__khMapsLoading) return window.__khMapsLoading;
  window.__khMapsLoading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=weekly`;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      window.__khMapsLoading = undefined;
      reject(new Error("Couldn't load Google Maps"));
    };
    document.head.appendChild(s);
  });
  return window.__khMapsLoading;
}

/** Google Maps directions link — works without any API key. Max 9 waypoints. */
function directionsUrl(stops: Stop[]): string | null {
  if (stops.length < 2) {
    if (stops.length === 1) return `https://www.google.com/maps/search/?api=1&query=${stops[0].lat},${stops[0].lng}`;
    return null;
  }
  const fmt = (p: LatLng) => `${p.lat},${p.lng}`;
  const origin = stops[0];
  const dest = stops[stops.length - 1];
  let mid = stops.slice(1, -1);
  if (mid.length > 9) {
    const step = mid.length / 9;
    mid = Array.from({ length: 9 }, (_, i) => mid[Math.floor(i * step)]);
  }
  const wp = mid.length ? `&waypoints=${encodeURIComponent(mid.map(fmt).join("|"))}` : "";
  return `https://www.google.com/maps/dir/?api=1&origin=${fmt(origin)}&destination=${fmt(dest)}${wp}&travelmode=driving`;
}

/**
 * Shows a staff member's day on Google Maps: the road-matched route (or raw GPS trail),
 * with pins for check-in (S), each visit (1, 2, 3…) and check-out (E).
 */
export default function RouteMap({ checkin, visits }: { checkin: any; visits: any[] }) {
  const mapEl = useRef<HTMLDivElement>(null);
  const [trail, setTrail] = useState<LatLng[]>([]);
  const [roadPath, setRoadPath] = useState<LatLng[] | null>(null);
  const [mapError, setMapError] = useState("");
  const [recalc, setRecalc] = useState<"idle" | "busy" | "done" | "unavailable">("idle");
  const [recalcKm, setRecalcKm] = useState<number | null>(null);

  useEffect(() => {
    setRoadPath(
      Array.isArray(checkin?.route_path) && checkin.route_path.length > 1
        ? checkin.route_path.map((p: [number, number]) => ({ lat: p[0], lng: p[1] }))
        : null
    );
    setRecalc("idle");
    setRecalcKm(null);
    if (!checkin?.id) return;
    (supabase.from("location_points" as any) as any)
      .select("lat, lng, accuracy_m, recorded_at")
      .eq("checkin_id", checkin.id)
      .order("recorded_at")
      .limit(5000)
      .then(({ data }: any) =>
        setTrail(((data as any[]) || []).filter((p) => p.accuracy_m == null || p.accuracy_m <= 150).map((p) => ({ lat: p.lat, lng: p.lng })))
      );
  }, [checkin?.id, checkin?.route_path]);

  const stops = useMemo<Stop[]>(() => {
    const out: Stop[] = [];
    if (checkin?.checkin_lat != null && checkin?.checkin_lng != null)
      out.push({ lat: checkin.checkin_lat, lng: checkin.checkin_lng, label: "S", title: "Day started", kind: "start" });
    [...visits]
      .filter((v) => v.visit_lat != null && v.visit_lng != null)
      .sort((a, b) => (a.checkin_time || a.created_at).localeCompare(b.checkin_time || b.created_at))
      .forEach((v, i) =>
        out.push({ lat: v.visit_lat, lng: v.visit_lng, label: String(i + 1), title: `${i + 1}. ${v.visitor_name || "Visit"}`, kind: "visit" })
      );
    if (checkin?.checkout_lat != null && checkin?.checkout_lng != null)
      out.push({ lat: checkin.checkout_lat, lng: checkin.checkout_lng, label: "E", title: "Day ended", kind: "end" });
    return out;
  }, [checkin, visits]);

  const line = roadPath ?? trail;
  const hasAnything = stops.length > 0 || line.length > 0;

  useEffect(() => {
    if (!BROWSER_KEY || !mapEl.current || !hasAnything) return;
    let cancelled = false;
    loadGoogleMaps(BROWSER_KEY)
      .then(() => {
        if (cancelled || !mapEl.current) return;
        const g = window.google;
        const map = new g.maps.Map(mapEl.current, {
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: true,
        });
        const bounds = new g.maps.LatLngBounds();
        if (line.length > 1) {
          new g.maps.Polyline({
            path: line,
            map,
            strokeColor: roadPath ? "#2563eb" : "#64748b",
            strokeOpacity: 0.9,
            strokeWeight: 4,
          });
          line.forEach((p) => bounds.extend(p));
        }
        const info = new g.maps.InfoWindow();
        stops.forEach((s) => {
          const m = new g.maps.Marker({
            position: s,
            map,
            label: { text: s.label, color: "#fff", fontWeight: "600" },
            title: s.title,
          });
          m.addListener("click", () => {
            info.setContent(s.title);
            info.open({ map, anchor: m });
          });
          bounds.extend(s);
        });
        map.fitBounds(bounds, 40);
        g.maps.event.addListenerOnce(map, "idle", () => {
          if (map.getZoom() > 17) map.setZoom(17);
        });
      })
      .catch((e) => setMapError(e.message));
    return () => {
      cancelled = true;
    };
  }, [line, stops, roadPath, hasAnything]);

  const recalculate = async () => {
    setRecalc("busy");
    const { data } = await supabase.functions.invoke("road-distance", { body: { checkin_id: checkin.id } });
    if (data?.ok) {
      setRoadPath((data.path as [number, number][]).map((p) => ({ lat: p[0], lng: p[1] })));
      setRecalcKm(data.km);
      setRecalc("done");
    } else {
      setRecalc("unavailable");
    }
  };

  const url = directionsUrl(stops);

  if (!hasAnything) {
    return <p className="text-sm text-muted-foreground">No location data recorded for this day.</p>;
  }

  return (
    <div className="space-y-2">
      {BROWSER_KEY && !mapError ? (
        <div ref={mapEl} className="h-80 w-full rounded-lg border bg-muted" />
      ) : (
        <div className="rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">
          {mapError || "Map preview appears here once the Google Maps browser key is added."} You can still open the route in Google Maps below.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>
          {roadPath ? "Blue line: route matched to roads by Google." : line.length > 1 ? "Grey line: raw GPS trail." : ""}{" "}
          {stops.length} pin{stops.length === 1 ? "" : "s"} (S = start, numbers = visits, E = end).
        </span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" onClick={recalculate} disabled={recalc === "busy"}>
            {recalc === "busy" ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : <RefreshCw className="h-3 w-3 mr-1" />}
            Road KM
          </Button>
          {url && (
            <Button size="sm" variant="outline" asChild>
              <a href={url} target="_blank" rel="noreferrer">
                <ExternalLink className="h-3 w-3 mr-1" /> Open in Google Maps
              </a>
            </Button>
          )}
        </div>
      </div>
      {recalc === "done" && recalcKm != null && (
        <p className="text-xs">
          Google road distance: <strong>{recalcKm.toFixed(2)} km</strong> (recorded: {Number(checkin.total_km ?? 0).toFixed(2)} km)
        </p>
      )}
      {recalc === "unavailable" && (
        <p className="text-xs text-amber-700">Google road distance isn't available yet — the server key hasn't been added.</p>
      )}
    </div>
  );
}
