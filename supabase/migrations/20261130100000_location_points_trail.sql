-- Continuous route points recorded while a staff member's day is active.
CREATE TABLE public.location_points (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  checkin_id UUID NOT NULL REFERENCES public.daily_checkins(id) ON DELETE CASCADE,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  accuracy_m DOUBLE PRECISION,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_location_points_checkin_time ON public.location_points(checkin_id, recorded_at);
CREATE INDEX idx_location_points_user ON public.location_points(user_id);

GRANT SELECT, INSERT ON public.location_points TO authenticated;
GRANT ALL ON public.location_points TO service_role;
ALTER TABLE public.location_points ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Staff insert own location points" ON public.location_points
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (SELECT 1 FROM public.daily_checkins c WHERE c.id = checkin_id AND c.user_id = auth.uid())
  );
CREATE POLICY "Own or admin view location points" ON public.location_points
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_admin());
