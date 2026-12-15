-- Prospects / Call Center / Rendez-vous : attribution ouverte à toute la Direction
-- (SuperAdmin, Directeur, Directeur adjoint), et plus seulement au SuperAdmin.
-- Contournement de maintenance basé sur current_user (rôle effectif) : session_user
-- vaut 'postgres' dans certains contextes de test et laissait tout passer.
CREATE OR REPLACE FUNCTION public.prevent_non_superadmin_crm_module_grants()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  IF current_user IN ('postgres', 'service_role', 'supabase_admin') OR auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF (
    NEW.crm_prospects_enabled IS DISTINCT FROM OLD.crm_prospects_enabled
    OR NEW.crm_call_center_enabled IS DISTINCT FROM OLD.crm_call_center_enabled
    OR NEW.crm_appointments_enabled IS DISTINCT FROM OLD.crm_appointments_enabled
  ) AND NOT public.is_direction() THEN
    RAISE EXCEPTION 'Accès refusé : seule la Direction peut modifier les accès Prospects, Call Center et Rendez-vous.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;
