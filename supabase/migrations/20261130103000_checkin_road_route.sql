ALTER TABLE public.daily_checkins
  ADD COLUMN IF NOT EXISTS route_path JSONB,
  ADD COLUMN IF NOT EXISTS route_km_source TEXT;
COMMENT ON COLUMN public.daily_checkins.route_path IS 'Road-snapped route [[lat,lng],...] from Google Roads/Routes API';
COMMENT ON COLUMN public.daily_checkins.route_km_source IS 'google_roads | gps | manual';
