-- Garde « non-propriétaire » des prospects : contournement basé sur current_user
-- (rôle effectif) plutôt que session_user. Les fonctions SECURITY DEFINER
-- (conversion, qui ont leurs propres contrôles) et la maintenance postgres /
-- service_role passent ; les appels PostgREST (rôle authenticated) sont contrôlés.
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
     OR NEW.service_id IS DISTINCT FROM OLD.service_id
     OR NEW.converted_client_id IS DISTINCT FROM OLD.converted_client_id
     OR NEW.prospect_number IS DISTINCT FROM OLD.prospect_number
     OR (NEW.status = 'Converti' AND OLD.status IS DISTINCT FROM 'Converti') THEN
    RAISE EXCEPTION 'Accès refusé : seul le propriétaire du prospect peut modifier son attribution ou le convertir'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
