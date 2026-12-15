-- Prospects : transmission explicite au Call Center + date de rappel.
-- Un prospect n'est visible du Call Center qu'après que son propriétaire
-- (commercial ou responsable) a cliqué « Affecter au Call Center ».

ALTER TABLE public.prospects
  ADD COLUMN IF NOT EXISTS sent_to_call_center_at timestamptz,
  ADD COLUMN IF NOT EXISTS callback_date date;

-- Nouvelle règle d'accès : propriétaire, OU Call Center si le prospect lui a été transmis.
CREATE OR REPLACE FUNCTION public.crm_can_access_prospect_fields(
  p_commercial_id uuid, p_responsible_id uuid, p_sent_to_call_center_at timestamptz
)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.crm_user_owns_prospect_fields(p_commercial_id, p_responsible_id)
      OR (p_sent_to_call_center_at IS NOT NULL AND public.crm_user_has_module_access('call_center'));
$$;
REVOKE EXECUTE ON FUNCTION public.crm_can_access_prospect_fields(uuid, uuid, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_can_access_prospect_fields(uuid, uuid, timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.crm_can_work_prospect(p_prospect_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.prospects lead
    WHERE lead.id = p_prospect_id
      AND public.crm_can_access_prospect_fields(lead.commercial_id, lead.responsible_id, lead.sent_to_call_center_at)
  );
$$;

DROP POLICY IF EXISTS prospects_update ON public.prospects;
CREATE POLICY prospects_update ON public.prospects FOR UPDATE TO authenticated
  USING (public.crm_can_access_prospect_fields(commercial_id, responsible_id, sent_to_call_center_at))
  WITH CHECK (public.crm_can_access_prospect_fields(commercial_id, responsible_id, sent_to_call_center_at));

-- L'ancienne signature n'est plus utilisée (échoue si une dépendance subsiste).
DROP FUNCTION IF EXISTS public.crm_can_access_prospect_fields(uuid, uuid, uuid);

-- Seul le propriétaire transmet / retire un prospect du Call Center.
CREATE OR REPLACE FUNCTION public.prospects_guard_non_owner_update()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('postgres', 'service_role', 'supabase_admin') OR auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF public.crm_user_owns_prospect_fields(OLD.commercial_id, OLD.responsible_id) THEN RETURN NEW; END IF;
  IF NEW.commercial_id IS DISTINCT FROM OLD.commercial_id
     OR NEW.responsible_id IS DISTINCT FROM OLD.responsible_id
     OR NEW.call_center_assignee_id IS DISTINCT FROM OLD.call_center_assignee_id
     OR NEW.sent_to_call_center_at IS DISTINCT FROM OLD.sent_to_call_center_at
     OR NEW.service_id IS DISTINCT FROM OLD.service_id
     OR NEW.converted_client_id IS DISTINCT FROM OLD.converted_client_id
     OR NEW.prospect_number IS DISTINCT FROM OLD.prospect_number
     OR (NEW.status = 'Converti' AND OLD.status IS DISTINCT FROM 'Converti') THEN
    RAISE EXCEPTION 'Accès refusé : seul le propriétaire du prospect peut modifier son attribution ou le convertir'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
