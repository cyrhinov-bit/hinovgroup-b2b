CREATE TABLE IF NOT EXISTS public.user_gemini_settings (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  api_key TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.user_gemini_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_gemini_settings_select_self ON public.user_gemini_settings;
CREATE POLICY user_gemini_settings_select_self
  ON public.user_gemini_settings
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS user_gemini_settings_insert_self ON public.user_gemini_settings;
CREATE POLICY user_gemini_settings_insert_self
  ON public.user_gemini_settings
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS user_gemini_settings_update_self ON public.user_gemini_settings;
CREATE POLICY user_gemini_settings_update_self
  ON public.user_gemini_settings
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS user_gemini_settings_delete_self ON public.user_gemini_settings;
CREATE POLICY user_gemini_settings_delete_self
  ON public.user_gemini_settings
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON TABLE public.user_gemini_settings FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_gemini_settings TO authenticated;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'profiles'
      AND column_name = 'gemini_api_key'
  ) THEN
    INSERT INTO public.user_gemini_settings (user_id, api_key)
    SELECT id, gemini_api_key
    FROM public.profiles
    WHERE gemini_api_key IS NOT NULL
      AND BTRIM(gemini_api_key) <> ''
    ON CONFLICT (user_id) DO NOTHING;

    ALTER TABLE public.profiles DROP COLUMN IF EXISTS gemini_api_key;
  END IF;
END;
$$;
