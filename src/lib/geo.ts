/** Haversine distance in meters between two GPS points */
export function distanceMeters(
  lat1: number, lng1: number,
  lat2: number, lng2: number
): number {
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRad(deg: number) {
  return (deg * Math.PI) / 180;
}

/** Distance in KM (rounded to 2 decimals) */
export function distanceKm(
  lat1: number, lng1: number,
  lat2: number, lng2: number
): number {
  if (
    lat1 == null || lng1 == null || lat2 == null || lng2 == null ||
    Number.isNaN(lat1) || Number.isNaN(lng1) || Number.isNaN(lat2) || Number.isNaN(lng2)
  ) return 0;
  return Math.round(distanceMeters(lat1, lng1, lat2, lng2) / 10) / 100;
}

/* ------------------------------------------------------------------ */
/* GPS capture                                                         */
/* ------------------------------------------------------------------ */

/** Fixes worse than this are too rough to use for KM (mobile-network fixes are often 500m–2km off). */
export const MAX_USABLE_ACCURACY_M = 150;
/** Stop waiting early once we have a fix at least this good. */
const GOOD_ACCURACY_M = 30;

export type GeoErrorKind = "denied" | "unavailable" | "timeout" | "unsupported" | "insecure";

export class GeoError extends Error {
  kind: GeoErrorKind;
  constructor(kind: GeoErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

function toGeoError(err: GeolocationPositionError): GeoError {
  if (err.code === 1)
    return new GeoError("denied", "Location permission is blocked. Tap the lock icon in the address bar → Site settings → Location → Allow, then try again.");
  if (err.code === 2)
    return new GeoError("unavailable", "Location unavailable. Turn on GPS / Location on your phone and try again.");
  if (err.code === 3)
    return new GeoError("timeout", "Couldn't get a GPS fix in time. Move near a window or outdoors and try again.");
  return new GeoError("unavailable", err.message || "Failed to get location.");
}

/**
 * Get the most accurate position available within `maxWaitMs`.
 *
 * Phones usually return a rough network fix first and a precise GPS fix a few seconds later,
 * so instead of taking the first answer we listen for a while and keep the best one.
 * Resolves early as soon as accuracy is <= 30 m. Rejects only if no fix at all arrives.
 */
export function getCurrentPosition(maxWaitMs = 20000): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (typeof window !== "undefined" && window.isSecureContext === false) {
      reject(new GeoError("insecure", "Location only works on https:// pages."));
      return;
    }
    if (!("geolocation" in navigator)) {
      reject(new GeoError("unsupported", "This browser doesn't support location."));
      return;
    }

    let best: GeolocationPosition | null = null;
    let lastErr: GeolocationPositionError | null = null;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      navigator.geolocation.clearWatch(watchId);
      clearTimeout(timer);
      if (best) resolve(best);
      else reject(lastErr ? toGeoError(lastErr) : new GeoError("timeout", "Couldn't get a GPS fix in time. Move near a window or outdoors and try again."));
    };

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos;
        if (pos.coords.accuracy <= GOOD_ACCURACY_M) finish();
      },
      (err) => {
        lastErr = err;
        // Permission denied will never recover by waiting.
        if (err.code === 1) finish();
      },
      { enableHighAccuracy: true, timeout: maxWaitMs, maximumAge: 0 }
    );

    const timer = setTimeout(finish, maxWaitMs);
  });
}

/* ------------------------------------------------------------------ */
/* Route distance                                                      */
/* ------------------------------------------------------------------ */

export type TrackPoint = { lat: number; lng: number; t: number; accuracy?: number | null };

/** Above this speed between two points, the second point is treated as a GPS glitch. */
const MAX_SPEED_KMH = 130;

/**
 * Sum the distance along a time-ordered list of points, ignoring:
 *  - points with poor accuracy,
 *  - jitter (moves smaller than the GPS uncertainty while standing still),
 *  - impossible jumps (faster than 130 km/h).
 */
export function routeDistanceKm(points: TrackPoint[]): number {
  const pts = points
    .filter((p) => p.lat != null && p.lng != null && !Number.isNaN(p.lat) && !Number.isNaN(p.lng))
    .filter((p) => p.accuracy == null || p.accuracy <= MAX_USABLE_ACCURACY_M)
    .sort((a, b) => a.t - b.t);

  let meters = 0;
  let anchor: TrackPoint | null = null;
  for (const p of pts) {
    if (!anchor) {
      anchor = p;
      continue;
    }
    const d = distanceMeters(anchor.lat, anchor.lng, p.lat, p.lng);
    // Two fixes taken while standing still can differ by up to the sum of their uncertainties.
    const noise = Math.max(30, (anchor.accuracy ?? 20) + (p.accuracy ?? 20));
    if (d < noise) continue; // standing still / jitter
    const hours = (p.t - anchor.t) / 3_600_000;
    if (hours > 0 && d / 1000 / hours > MAX_SPEED_KMH) continue; // glitch
    meters += d;
    anchor = p;
  }
  return Math.round(meters / 10) / 100;
}
