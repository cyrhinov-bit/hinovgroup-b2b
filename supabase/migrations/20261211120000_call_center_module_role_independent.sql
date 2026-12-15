-- Permet à tout utilisateur actif dont le module Call Center ou Rendez-vous est activé
-- d'accéder aux prospects qui lui sont affectés, quel que soit son rôle.

CREATE OR REPLACE FUNCTION public.crm_can_access_prospect_fields(
  p_commercial_id UUID,
  p_responsible_id UUID,
  p_call_center_assignee_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.active = true
      AND (
        (p.role = 'Responsable' AND p.crm_prospects_enabled IS TRUE)
        OR (
          p.role = 'Commercial'
          AND p.crm_prospects_enabled IS TRUE
          AND (
            p_commercial_id = p.id
            OR p_responsible_id = p.id
          )
        )
        OR (
          (p.crm_call_center_enabled IS TRUE OR p.crm_appointments_enabled IS TRUE)
          AND p_call_center_assignee_id = p.id
        )
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.crm_user_has_module_access(p_module TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.active = true
      AND CASE p_module
        WHEN 'prospects' THEN
          p.role IN ('Commercial', 'Responsable')
          AND p.crm_prospects_enabled IS TRUE
        WHEN 'call_center' THEN
          p.crm_call_center_enabled IS TRUE
        WHEN 'appointments' THEN
          p.crm_appointments_enabled IS TRUE
        WHEN 'prospect_data' THEN
          (
            p.role IN ('Commercial', 'Responsable')
            AND p.crm_prospects_enabled IS TRUE
          )
          OR p.crm_call_center_enabled IS TRUE
          OR p.crm_appointments_enabled IS TRUE
        WHEN 'prospect_work' THEN
          (
            p.role IN ('Commercial', 'Responsable')
            AND p.crm_prospects_enabled IS TRUE
          )
          OR p.crm_call_center_enabled IS TRUE
        ELSE false
      END
  );
$$;
