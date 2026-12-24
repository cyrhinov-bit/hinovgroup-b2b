-- Droits : versements et remises (autorisé par l'utilisateur le 24/12/2026).
--
-- 1. encaissement_dossiers : le caissier et l'encaisseur pouvaient modifier
--    (UPDATE) ou créer (INSERT) un dossier directement, sans passer par la
--    fonction serveur « encaissement », donc se marquer « confirmé » eux-mêmes.
--    Toutes les écritures légitimes passent par les fonctions serveur
--    (clé service, non soumise aux RLS) ; les deux applications ne font que
--    lire cette table. L'écriture directe est réservée à la direction.
--
-- 2. pos_discounts : tout utilisateur POS (caissiers compris) pouvait créer,
--    modifier ou supprimer une règle de remise. La lecture reste ouverte aux
--    utilisateurs POS (le terminal en a besoin) ; l'écriture est réservée aux
--    responsables (pos_user_is_manager : direction, gérant).

DROP POLICY IF EXISTS encaissement_dossiers_update ON public.encaissement_dossiers;
CREATE POLICY encaissement_dossiers_update ON public.encaissement_dossiers
  FOR UPDATE TO authenticated
  USING (public.is_direction())
  WITH CHECK (public.is_direction());

DROP POLICY IF EXISTS encaissement_dossiers_insert ON public.encaissement_dossiers;
CREATE POLICY encaissement_dossiers_insert ON public.encaissement_dossiers
  FOR INSERT TO authenticated
  WITH CHECK (public.is_direction());

DROP POLICY IF EXISTS pos_staff_all ON public.pos_discounts;
DROP POLICY IF EXISTS pos_discounts_select ON public.pos_discounts;
DROP POLICY IF EXISTS pos_discounts_manage ON public.pos_discounts;
CREATE POLICY pos_discounts_select ON public.pos_discounts
  FOR SELECT TO authenticated
  USING ((SELECT public.pos_user_can_operate()));
CREATE POLICY pos_discounts_manage ON public.pos_discounts
  FOR ALL TO authenticated
  USING ((SELECT public.pos_user_is_manager()))
  WITH CHECK ((SELECT public.pos_user_is_manager()));
