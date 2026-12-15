-- 1. Correctif INSERT_PROSPECT : l'application enregistre par upsert
--    (INSERT ... ON CONFLICT DO UPDATE). Postgres applique alors aussi la
--    politique SELECT à la nouvelle ligne. L'ancienne politique de lecture
--    recherchait le prospect par id dans la table : une ligne en cours de
--    création n'y est pas encore → refus RLS (42501) pour tout le monde.
--    La lecture est désormais évaluée sur les champs de la ligne elle-même.
DROP POLICY IF EXISTS prospects_read ON public.prospects;
CREATE POLICY prospects_read ON public.prospects FOR SELECT TO authenticated
  USING (
    public.crm_can_access_prospect_fields(commercial_id, responsible_id, sent_to_call_center_at)
    OR (
      public.crm_user_has_module_access('appointments')
      AND EXISTS (SELECT 1 FROM public.crm_appointments a WHERE a.prospect_id = prospects.id)
    )
  );

-- 2. Lieu du rendez-vous (jour et heure : scheduled_at existant).
ALTER TABLE public.crm_appointments ADD COLUMN IF NOT EXISTS location text;
