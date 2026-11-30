import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { distanceMeters, routeDistanceKm, MAX_USABLE_ACCURACY_M, type TrackPoint } from "@/lib/geo";

/** Only save a new point after moving at least this far (or the GPS uncertainty, whichever is larger). */
const MIN_MOVE_M = 25;
/** Never save more often than this. */
const MIN_INTERVAL_MS = 15_000;

type PendingRow = {
  user_id: string;
  checkin_id: string;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  recorded_at: string;
};

export type TrailStatus = {
  /** "tracking" = receiving fixes; "waiting" = watch started, no fix yet; "blocked" = permission denied; "off" = not active */
  state: "off" | "waiting" | "tracking" | "blocked" | "error";
  lastAccuracy: number | null;
  lastFixAt: number | null;
  points: number;
  km: number;
  message: string;
};

const queueKey = (checkinId: string) => `kh-trail-queue:${checkinId}`;

function loadQueue(checkinId: string): PendingRow[] {
  try {
    return JSON.parse(localStorage.getItem(queueKey(checkinId)) || "[]");
  } catch {
    return [];
  }
}
function saveQueue(checkinId: string, rows: PendingRow[]) {
  try {
    if (rows.length) localStorage.setItem(queueKey(checkinId), JSON.stringify(rows));
    else localStorage.removeItem(queueKey(checkinId));
  } catch {
    /* storage unavailable — points stay in memory only */
  }
}

const table = () => supabase.from("location_points" as any) as any;

/** Load all saved trail points for a day, oldest first. */
export async function fetchTrail(checkinId: string): Promise<TrackPoint[]> {
  const { data } = await table()
    .select("lat, lng, accuracy_m, recorded_at")
    .eq("checkin_id", checkinId)
    .order("recorded_at", { ascending: true })
    .limit(5000);
  const saved: TrackPoint[] = ((data as any[]) || []).map((r) => ({
    lat: r.lat,
    lng: r.lng,
    accuracy: r.accuracy_m,
    t: new Date(r.recorded_at).getTime(),
  }));
  const pending: TrackPoint[] = loadQueue(checkinId).map((r) => ({
    lat: r.lat,
    lng: r.lng,
    accuracy: r.accuracy_m,
    t: new Date(r.recorded_at).getTime(),
  }));
  return [...saved, ...pending].sort((a, b) => a.t - b.t);
}

/**
 * Records the staff member's route while their day is active and this page is open.
 * Points are saved to `location_points`; if the network drops they are queued on the
 * phone and uploaded later, so no part of the route is lost.
 *
 * Note: browsers pause GPS when the screen is off or another app is in front,
 * so the route is most complete when the app stays open.
 */
export function useLocationTrail(checkinId: string | null | undefined, userId: string | null | undefined, active: boolean) {
  const [status, setStatus] = useState<TrailStatus>({
    state: "off", lastAccuracy: null, lastFixAt: null, points: 0, km: 0, message: "",
  });
  const trailRef = useRef<TrackPoint[]>([]);
  const lastSavedRef = useRef<TrackPoint | null>(null);
  const flushingRef = useRef(false);

  const flush = useCallback(async () => {
    if (!checkinId || flushingRef.current) return;
    const queue = loadQueue(checkinId);
    if (!queue.length) return;
    flushingRef.current = true;
    const { error } = await table().insert(queue);
    // Remove only the rows we just uploaded; new points may have been queued meanwhile.
    if (!error) saveQueue(checkinId, loadQueue(checkinId).slice(queue.length));
    flushingRef.current = false;
  }, [checkinId]);

  // Load what was already recorded today (e.g. after a page reload).
  useEffect(() => {
    if (!checkinId || !active) return;
    let cancelled = false;
    fetchTrail(checkinId).then((pts) => {
      if (cancelled) return;
      trailRef.current = pts;
      lastSavedRef.current = pts[pts.length - 1] ?? null;
      setStatus((s) => ({ ...s, points: pts.length, km: routeDistanceKm(pts) }));
    });
    flush();
    return () => {
      cancelled = true;
    };
  }, [checkinId, active, flush]);

  // Retry queued uploads when the connection comes back.
  useEffect(() => {
    if (!active) return;
    const onOnline = () => flush();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [active, flush]);

  // Live GPS watch.
  useEffect(() => {
    if (!active || !checkinId || !userId) {
      setStatus((s) => ({ ...s, state: "off" }));
      return;
    }
    if (!("geolocation" in navigator)) {
      setStatus((s) => ({ ...s, state: "error", message: "This browser doesn't support location." }));
      return;
    }
    setStatus((s) => ({ ...s, state: "waiting", message: "" }));

    const onFix = (pos: GeolocationPosition) => {
      const { latitude: lat, longitude: lng, accuracy } = pos.coords;
      const t = pos.timestamp || Date.now();
      setStatus((s) => ({ ...s, state: "tracking", lastAccuracy: Math.round(accuracy), lastFixAt: t, message: "" }));
      if (accuracy > MAX_USABLE_ACCURACY_M) return; // too rough to record

      const last = lastSavedRef.current;
      if (last) {
        const moved = distanceMeters(last.lat, last.lng, lat, lng);
        if (t - last.t < MIN_INTERVAL_MS) return;
        if (moved < Math.max(MIN_MOVE_M, accuracy)) return;
      }

      const point: TrackPoint = { lat, lng, t, accuracy };
      lastSavedRef.current = point;
      trailRef.current = [...trailRef.current, point];
      setStatus((s) => ({ ...s, points: trailRef.current.length, km: routeDistanceKm(trailRef.current) }));

      const row: PendingRow = {
        user_id: userId,
        checkin_id: checkinId,
        lat,
        lng,
        accuracy_m: Math.round(accuracy),
        recorded_at: new Date(t).toISOString(),
      };
      saveQueue(checkinId, [...loadQueue(checkinId), row]);
      flush();
    };

    const onError = (err: GeolocationPositionError) => {
      if (err.code === 1) {
        setStatus((s) => ({
          ...s,
          state: "blocked",
          message: "Location is blocked for this site. Allow it in your browser's site settings to record your route.",
        }));
      } else if (err.code === 2) {
        setStatus((s) => ({ ...s, state: "error", message: "GPS signal unavailable. Make sure Location is turned on." }));
      }
      // code 3 (timeout) is normal while waiting for a signal — keep watching.
    };

    const id = navigator.geolocation.watchPosition(onFix, onError, {
      enableHighAccuracy: true,
      maximumAge: 10_000,
      timeout: 60_000,
    });

    // Some phones stop delivering fixes after the tab is hidden; flush and keep going on return.
    const onVisible = () => {
      if (document.visibilityState === "visible") flush();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      navigator.geolocation.clearWatch(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, checkinId, userId, flush]);

  return { status, flush };
}
