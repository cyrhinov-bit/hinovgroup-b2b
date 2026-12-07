CREATE TABLE IF NOT EXISTS public.crm_menu_orders (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  paths jsonb NOT NULL DEFAULT '[]'::jsonb,
  CONSTRAINT crm_menu_orders_paths_is_array CHECK (jsonb_typeof(paths) = 'array')
);

ALTER TABLE public.crm_menu_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS crm_menu_orders_select_own ON public.crm_menu_orders;
DROP POLICY IF EXISTS crm_menu_orders_insert_own ON public.crm_menu_orders;
DROP POLICY IF EXISTS crm_menu_orders_update_own ON public.crm_menu_orders;
DROP POLICY IF EXISTS crm_menu_orders_delete_own ON public.crm_menu_orders;

CREATE POLICY crm_menu_orders_select_own
  ON public.crm_menu_orders FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY crm_menu_orders_insert_own
  ON public.crm_menu_orders FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY crm_menu_orders_update_own
  ON public.crm_menu_orders FOR UPDATE TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY crm_menu_orders_delete_own
  ON public.crm_menu_orders FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON TABLE public.crm_menu_orders FROM anon, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.crm_menu_orders TO authenticated;
