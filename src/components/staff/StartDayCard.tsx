import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MapPin, Loader2, AlertCircle, CheckCircle2, Navigation } from "lucide-react";
import { useCheckin } from "@/hooks/useCheckin";
import { useAuth } from "@/contexts/AuthContext";
import { useLocationTrail, fetchTrail } from "@/hooks/useLocationTrail";
import { getCurrentPosition, routeDistanceKm, MAX_USABLE_ACCURACY_M, type TrackPoint } from "@/lib/geo";

export default function StartDayCard() {
  const { todayCheckin, startDay, endDay } = useCheckin();
  const { user } = useAuth();
  const dayActive = todayCheckin?.status === "checked_in";
  const { status: trail, flush } = useLocationTrail(todayCheckin?.id, user?.id, !!dayActive);
  const [loading, setLoading] = useState(false);
  const [loadingMsg, setLoadingMsg] = useState("");
  const [error, setError] = useState("");
  const [gpsDenied, setGpsDenied] = useState(false);
  const [manualKm, setManualKm] = useState<string>("");

  // Detect permission state up-front so we can show the manual fallback.
  useEffect(() => {
    if (!("permissions" in navigator)) return;
    // @ts-ignore
    navigator.permissions
      .query({ name: "geolocation" as PermissionName })
      .then((s: any) => {
        setGpsDenied(s.state === "denied");
        s.onchange = () => setGpsDenied(s.state === "denied");
      })
      .catch(() => {});
  }, []);

  const tryGetPosition = async (): Promise<{ lat: number | null; lng: number | null; accuracy: number | null }> => {
    setLoadingMsg("Getting your GPS location…");
    try {
      const pos = await getCurrentPosition();
      const accuracy = Math.round(pos.coords.accuracy);
      console.log("[KM] GPS captured:", pos.coords.latitude, pos.coords.longitude, "accuracy:", accuracy, "m");
      setGpsDenied(false);
      return { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy };
    } catch (err: any) {
      console.warn("[KM] GPS capture failed:", err);
      if (err?.kind === "denied") setGpsDenied(true);
      setError(err?.message || "Location unavailable.");
      return { lat: null, lng: null, accuracy: null };
    }
  };

  const handleStartDay = async () => {
    setLoading(true);
    setError("");
    const { lat, lng, accuracy } = await tryGetPosition();
    // A very rough fix would put the start point in the wrong place and add fake KM.
    const usable = accuracy != null && accuracy <= MAX_USABLE_ACCURACY_M;
    if (lat != null && !usable) {
      setError(`GPS is weak right now (±${accuracy} m), so the start point wasn't saved. Your route will still be recorded once the signal improves.`);
    }
    setLoadingMsg("Starting your day…");
    const res = await startDay(usable ? lat : null, usable ? lng : null);
    if (res?.error) setError(res.error.message || "Failed to start day");
    setLoading(false);
    setLoadingMsg("");
  };

  const handleEndDay = async () => {
    setLoading(true);
    setError("");
    const { lat, lng, accuracy } = await tryGetPosition();

    // Manual override — use entered value when provided / when GPS unavailable.
    const manualVal = parseFloat(manualKm);
    const manualProvided = manualKm.trim() !== "" && !Number.isNaN(manualVal);

    let km = 0;
    let source: "manual" | "gps" | "google_roads" = manualProvided ? "manual" : "gps";
    if (manualProvided) {
      km = manualVal;
      console.log("[KM] Using manual entry:", km);
    } else {
      setLoadingMsg("Calculating today's distance…");
      try {
        await flush(); // upload any points still waiting on the phone
        const { supabase } = await import("@/integrations/supabase/client");
        const [{ data: visits }, trailPts] = await Promise.all([
          supabase
            .from("visits")
            .select("visit_lat, visit_lng, checkin_time, created_at")
            .eq("checkin_id", todayCheckin!.id),
          fetchTrail(todayCheckin!.id),
        ]);

        // Merge every known position of the day in time order:
        // start point + continuous route + each visit + end point.
        const points: TrackPoint[] = [...trailPts];
        if (todayCheckin?.checkin_lat != null && todayCheckin?.checkin_lng != null) {
          points.push({
            lat: todayCheckin.checkin_lat,
            lng: todayCheckin.checkin_lng,
            t: new Date(todayCheckin.checkin_time || Date.now()).getTime(),
          });
        }
        (visits || []).forEach((v: any) => {
          if (v.visit_lat != null && v.visit_lng != null) {
            points.push({ lat: v.visit_lat, lng: v.visit_lng, t: new Date(v.checkin_time || v.created_at).getTime() });
          }
        });
        if (lat != null && lng != null) points.push({ lat, lng, t: Date.now(), accuracy });

        km = routeDistanceKm(points);
        console.log("[KM] Route points:", points.length, "trail:", trailPts.length, "GPS km:", km);

        // Road-accurate KM from Google Maps (snap to roads + driving distance for gaps).
        // Falls back to the GPS calculation above if Google isn't configured or fails.
        setLoadingMsg("Matching your route to Google Maps roads…");
        try {
          const { data: road } = await supabase.functions.invoke("road-distance", {
            body: {
              checkin_id: todayCheckin!.id,
              end: lat != null && lng != null ? { lat, lng, t: Date.now(), accuracy } : null,
            },
          });
          if (road?.ok && typeof road.km === "number") {
            // Sanity check: road distance can't be much shorter than GPS distance, or absurdly longer.
            const plausible = road.km >= km * 0.8 - 0.5 && (km < 1 || road.km <= km * 3 + 5);
            console.log("[KM] Google road km:", road.km, plausible ? "(used)" : "(rejected)", road);
            if (plausible) {
              km = road.km;
              source = "google_roads";
            }
          } else {
            console.log("[KM] Google road distance unavailable:", road?.reason);
          }
        } catch (e) {
          console.warn("[KM] Google road distance failed:", e);
        }
      } catch (e) {
        console.error("[KM] Route calculation failed:", e);
        km = trail.km;
      }
    }

    if (km < 0) km = 0;
    if (km > 300) km = 300;
    km = Math.round(km * 100) / 100;
    console.log("[KM] Final total_km:", km);

    setLoadingMsg("Ending your day…");
    const useEnd = lat != null && accuracy != null && accuracy <= MAX_USABLE_ACCURACY_M;
    const res = await endDay(useEnd ? lat : null, useEnd ? lng : null, km, source);
    if (res?.error) setError(res.error.message || "Failed to end day");
    setLoading(false);
    setLoadingMsg("");
  };

  const lastFixAgo = trail.lastFixAt ? Math.max(0, Math.round((Date.now() - trail.lastFixAt) / 60000)) : null;

  if (!todayCheckin) {
    return (
      <Card className="border-dashed border-2 border-primary/30">
        <CardHeader className="pb-3">
          <CardTitle className="text-lg flex items-center gap-2">
            <MapPin className="h-5 w-5 text-primary" />
            Start Your Day
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            You can start your day from anywhere. We'll capture your location automatically if available.
          </p>
          {gpsDenied && (
            <div className="flex items-start gap-2 text-xs text-amber-700 bg-amber-50 p-2 rounded-lg">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>Location access required for automatic KM tracking. You can enter KM manually at end of day.</span>
            </div>
          )}
          {error && (
            <div className="flex items-start gap-2 text-sm text-destructive bg-destructive/10 p-3 rounded-lg">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <Button onClick={handleStartDay} disabled={loading} className="w-full" size="lg">
            {loading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <MapPin className="h-4 w-4 mr-2" />}
            {loading ? loadingMsg || "Starting..." : "Start Day"}
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (todayCheckin.status === "checked_in") {
    return (
      <Card className="border-success/30 bg-success/5">
        <CardHeader className="pb-3">
          <CardTitle className="text-lg flex items-center gap-2 text-success">
            <CheckCircle2 className="h-5 w-5" />
            Day Started
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Checked in at {new Date(todayCheckin.checkin_time!).toLocaleTimeString()}
          </p>
          <div
            className={`rounded-lg p-3 text-xs space-y-1 ${
              trail.state === "tracking"
                ? "bg-primary/5 border border-primary/20"
                : trail.state === "blocked" || trail.state === "error"
                ? "bg-destructive/10 text-destructive"
                : "bg-muted"
            }`}
          >
            <div className="flex items-center gap-2 font-medium">
              {trail.state === "waiting" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Navigation className="h-3.5 w-3.5" />
              )}
              {trail.state === "tracking" && "Route tracking on"}
              {trail.state === "waiting" && "Waiting for GPS signal…"}
              {trail.state === "blocked" && "Route tracking blocked"}
              {trail.state === "error" && "GPS unavailable"}
              {trail.state === "off" && "Route tracking off"}
            </div>
            {trail.state === "tracking" && (
              <div className="text-muted-foreground">
                {trail.km.toFixed(2)} km recorded · {trail.points} points
                {trail.lastAccuracy != null && <> · accuracy ±{trail.lastAccuracy} m</>}
                {trail.lastAccuracy != null && trail.lastAccuracy > MAX_USABLE_ACCURACY_M && <> (too weak, not recorded)</>}
                {lastFixAgo != null && lastFixAgo > 0 && <> · last fix {lastFixAgo} min ago</>}
              </div>
            )}
            {trail.message && <div>{trail.message}</div>}
            <div className="text-muted-foreground">Keep this page open while travelling for the most accurate KM.</div>
          </div>
          {gpsDenied && (
            <div className="flex items-start gap-2 text-xs text-amber-700 bg-amber-50 p-2 rounded-lg">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>Location access denied — please enter KM manually below.</span>
            </div>
          )}
          <div className="space-y-1">
            <Label htmlFor="manual-km" className="text-xs text-muted-foreground">
              Manual KM (optional — overrides GPS)
            </Label>
            <Input
              id="manual-km"
              type="number"
              inputMode="decimal"
              min={0}
              max={300}
              step={0.1}
              placeholder="e.g. 24.5"
              value={manualKm}
              onChange={(e) => setManualKm(e.target.value)}
            />
          </div>
          {error && (
            <div className="flex items-start gap-2 text-sm text-destructive bg-destructive/10 p-3 rounded-lg">
              <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <Button onClick={handleEndDay} disabled={loading} variant="outline" className="w-full">
            {loading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
            {loading ? loadingMsg || "Ending..." : "End Day"}
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-muted">
      <CardHeader className="pb-3">
        <CardTitle className="text-lg flex items-center gap-2 text-muted-foreground">
          <CheckCircle2 className="h-5 w-5" />
          Day Completed
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 gap-2 text-sm">
          <div>
            <span className="text-muted-foreground">Check-in:</span>
            <p className="font-medium">{new Date(todayCheckin.checkin_time!).toLocaleTimeString()}</p>
          </div>
          <div>
            <span className="text-muted-foreground">Check-out:</span>
            <p className="font-medium">{new Date(todayCheckin.checkout_time!).toLocaleTimeString()}</p>
          </div>
          <div>
            <span className="text-muted-foreground">KM Travelled:</span>
            <p className="font-medium">{(todayCheckin.total_km ?? 0).toFixed(2)} km</p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
