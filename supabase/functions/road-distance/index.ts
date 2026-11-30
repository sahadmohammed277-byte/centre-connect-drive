// Road-accurate distance for a staff member's day using Google Maps Platform.
//
// 1. Collects every position recorded for the day (start, continuous trail, visits, end).
// 2. Removes GPS jitter and glitches.
// 3. Dense stretches (points < 400 m apart) are snapped onto real roads with the
//    Roads API "snapToRoads" (interpolate=true), so curves and turns are counted.
// 4. Gaps (e.g. the app was closed while driving) are filled with the actual driving
//    distance from the Routes API.
// 5. Saves the road path on the check-in (for the admin map) and returns the KM.
//
// Requires the secret GOOGLE_MAPS_SERVER_KEY (Roads API + Routes API enabled).
// Without it, returns { ok: false, reason: "no_key" } and the app uses its own GPS calculation.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

type Pt = { lat: number; lng: number; t: number; acc: number | null };

const MAX_ACCURACY_M = 150;
const MAX_SPEED_KMH = 130;
const SNAP_GAP_M = 400; // snapToRoads works best with points < ~300-400 m apart
const MAX_GAP_ROUTES = 40; // cap Routes API calls per day
const SNAP_BATCH = 100; // Roads API limit per request

function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6371000;
  const r = (d: number) => (d * Math.PI) / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/** Drop rough fixes, jitter while stationary, and impossible jumps. */
function clean(points: Pt[]): Pt[] {
  const pts = points
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .filter((p) => p.acc == null || p.acc <= MAX_ACCURACY_M)
    .sort((a, b) => a.t - b.t);
  const out: Pt[] = [];
  for (const p of pts) {
    const a = out[out.length - 1];
    if (!a) { out.push(p); continue; }
    const d = haversine(a, p);
    if (d < Math.max(30, (a.acc ?? 20) + (p.acc ?? 20))) continue;
    const hours = (p.t - a.t) / 3_600_000;
    if (hours > 0 && d / 1000 / hours > MAX_SPEED_KMH) continue;
    out.push(p);
  }
  return out;
}

function pathLength(path: [number, number][]) {
  let m = 0;
  for (let i = 1; i < path.length; i++) {
    m += haversine({ lat: path[i - 1][0], lng: path[i - 1][1] }, { lat: path[i][0], lng: path[i][1] });
  }
  return m;
}

async function snapToRoads(run: Pt[], key: string): Promise<[number, number][]> {
  const out: [number, number][] = [];
  for (let i = 0; i < run.length - 1; i += SNAP_BATCH - 1) {
    const chunk = run.slice(i, i + SNAP_BATCH);
    if (chunk.length < 2) break;
    const path = chunk.map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`).join("|");
    const url = `https://roads.googleapis.com/v1/snapToRoads?interpolate=true&path=${encodeURIComponent(path)}&key=${key}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Roads API ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const snapped: [number, number][] = (data.snappedPoints || []).map((s: any) => [
      s.location.latitude,
      s.location.longitude,
    ]);
    if (!snapped.length) throw new Error("Roads API returned no points");
    // Avoid duplicating the overlapping point between chunks.
    if (out.length) snapped.shift();
    out.push(...snapped);
  }
  return out;
}

function decodePolyline(str: string): [number, number][] {
  let index = 0, lat = 0, lng = 0;
  const coords: [number, number][] = [];
  while (index < str.length) {
    for (const which of [0, 1]) {
      let result = 0, shift = 0, b: number;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta; else lng += delta;
    }
    coords.push([lat / 1e5, lng / 1e5]);
  }
  return coords;
}

async function drivingRoute(a: Pt, b: Pt, key: string): Promise<{ meters: number; path: [number, number][] }> {
  const res = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "routes.distanceMeters,routes.polyline.encodedPolyline",
    },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: a.lat, longitude: a.lng } } },
      destination: { location: { latLng: { latitude: b.lat, longitude: b.lng } } },
      travelMode: "DRIVE",
    }),
  });
  if (!res.ok) throw new Error(`Routes API ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const route = data.routes?.[0];
  if (!route?.distanceMeters) throw new Error("Routes API returned no route");
  return {
    meters: route.distanceMeters,
    path: route.polyline?.encodedPolyline ? decodePolyline(route.polyline.encodedPolyline) : [[a.lat, a.lng], [b.lat, b.lng]],
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    // ---- Who is calling? ----
    const jwt = (req.headers.get("Authorization") || "").replace("Bearer ", "");
    const { data: userData, error: userErr } = await admin.auth.getUser(jwt);
    if (userErr || !userData?.user) return json({ ok: false, reason: "unauthorized" }, 401);
    const uid = userData.user.id;

    const body = await req.json().catch(() => ({}));
    const checkinId = body?.checkin_id;
    if (typeof checkinId !== "string") return json({ ok: false, reason: "bad_request" }, 400);

    const { data: checkin } = await admin.from("daily_checkins").select("*").eq("id", checkinId).maybeSingle();
    if (!checkin) return json({ ok: false, reason: "not_found" }, 404);

    if (checkin.user_id !== uid) {
      const { data: role } = await admin.from("user_roles").select("role").eq("user_id", uid).eq("role", "admin").maybeSingle();
      if (!role) return json({ ok: false, reason: "forbidden" }, 403);
    }

    const key = Deno.env.get("GOOGLE_MAPS_SERVER_KEY");
    if (!key) return json({ ok: false, reason: "no_key" });

    // ---- Gather the day's positions ----
    const [{ data: trail }, { data: visits }] = await Promise.all([
      admin.from("location_points").select("lat, lng, accuracy_m, recorded_at").eq("checkin_id", checkinId).order("recorded_at").limit(5000),
      admin.from("visits").select("visit_lat, visit_lng, checkin_time, created_at").eq("checkin_id", checkinId),
    ]);

    const raw: Pt[] = [];
    if (checkin.checkin_lat != null && checkin.checkin_lng != null) {
      raw.push({ lat: checkin.checkin_lat, lng: checkin.checkin_lng, t: Date.parse(checkin.checkin_time ?? checkin.created_at), acc: null });
    }
    for (const p of trail || []) raw.push({ lat: p.lat, lng: p.lng, t: Date.parse(p.recorded_at), acc: p.accuracy_m });
    for (const v of visits || []) {
      if (v.visit_lat != null && v.visit_lng != null) raw.push({ lat: v.visit_lat, lng: v.visit_lng, t: Date.parse(v.checkin_time ?? v.created_at), acc: null });
    }
    const end = body?.end;
    if (end && Number.isFinite(end.lat) && Number.isFinite(end.lng)) {
      raw.push({ lat: end.lat, lng: end.lng, t: Number(end.t) || Date.now(), acc: end.accuracy ?? null });
    } else if (checkin.checkout_lat != null && checkin.checkout_lng != null) {
      raw.push({ lat: checkin.checkout_lat, lng: checkin.checkout_lng, t: Date.parse(checkin.checkout_time ?? new Date().toISOString()), acc: null });
    }

    const pts = clean(raw);
    if (pts.length < 2) {
      await admin.from("daily_checkins").update({ route_path: pts.map((p) => [p.lat, p.lng]) }).eq("id", checkinId);
      return json({ ok: true, km: 0, points: pts.length, path: pts.map((p) => [p.lat, p.lng]) });
    }

    // ---- Split into dense runs (snap) and gaps (driving route) ----
    const runs: Pt[][] = [[pts[0]]];
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1], cur = pts[i];
      if (haversine(prev, cur) <= SNAP_GAP_M) runs[runs.length - 1].push(cur);
      else runs.push([cur]);
    }

    let meters = 0;
    const path: [number, number][] = [];
    let gapCalls = 0;
    let snappedRuns = 0, routedGaps = 0, straightGaps = 0;

    for (let r = 0; r < runs.length; r++) {
      const run = runs[r];

      // Gap from previous run to this run → real driving distance.
      if (r > 0) {
        const a = runs[r - 1][runs[r - 1].length - 1], b = run[0];
        if (gapCalls < MAX_GAP_ROUTES) {
          gapCalls++;
          try {
            const route = await drivingRoute(a, b, key);
            // Guard against detours wildly longer than the real trip (e.g. one-way streets near the point).
            const straight = haversine(a, b);
            if (route.meters <= Math.max(straight * 3, straight + 2000)) {
              meters += route.meters;
              path.push(...route.path);
              routedGaps++;
            } else {
              meters += straight;
              path.push([a.lat, a.lng], [b.lat, b.lng]);
              straightGaps++;
            }
          } catch (e) {
            console.warn("routes fallback:", e);
            meters += haversine(a, b);
            path.push([a.lat, a.lng], [b.lat, b.lng]);
            straightGaps++;
          }
        } else {
          meters += haversine(a, b);
          path.push([a.lat, a.lng], [b.lat, b.lng]);
          straightGaps++;
        }
      }

      // Dense run → snap to roads.
      if (run.length >= 2) {
        try {
          const snapped = await snapToRoads(run, key);
          meters += pathLength(snapped);
          path.push(...snapped);
          snappedRuns++;
        } catch (e) {
          console.warn("snap fallback:", e);
          const plain = run.map((p) => [p.lat, p.lng] as [number, number]);
          meters += pathLength(plain);
          path.push(...plain);
        }
      } else {
        path.push([run[0].lat, run[0].lng]);
      }
    }

    const km = Math.round(meters / 10) / 100;
    // Thin the stored path so it stays small.
    const step = Math.max(1, Math.ceil(path.length / 3000));
    const stored = path.filter((_, i) => i % step === 0 || i === path.length - 1);
    await admin.from("daily_checkins").update({ route_path: stored }).eq("id", checkinId);

    return json({ ok: true, km, points: pts.length, snappedRuns, routedGaps, straightGaps, path: stored });
  } catch (err) {
    console.error("road-distance error:", err);
    return json({ ok: false, reason: "error" }, 500);
  }
});
