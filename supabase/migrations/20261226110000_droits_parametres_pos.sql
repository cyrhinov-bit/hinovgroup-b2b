-- Droits : paramètres POS (autorisé par l'utilisateur le 24/12/2026).
--
-- La règle pos_staff_all laissait tout utilisateur POS (caissiers compris) modifier la
-- ligne pos_settings. La lecture reste publique (règles existantes « pos_public_read » et
-- « Allow public read-only access… », nécessaires au catalogue et au ticket) ;
-- l'écriture est réservée aux responsables (pos_user_is_manager : direction, gérant),
-- comme l'écran des paramètres.

DROP POLICY IF EXISTS pos_staff_all ON public.pos_settings;
DROP POLICY IF EXISTS pos_settings_manage ON public.pos_settings;
CREATE POLICY pos_settings_manage ON public.pos_settings
  FOR ALL TO authenticated
  USING ((SELECT public.pos_user_is_manager()))
  WITH CHECK ((SELECT public.pos_user_is_manager()));
