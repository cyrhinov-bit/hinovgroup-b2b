-- =============================================================================
-- Prospects / Call Center / Rendez-vous : règles métier (audit du 15/12/2026)
--  - Responsable / Commercial (module Prospects) : uniquement LEURS prospects
--    (commercial_id ou responsible_id = soi). Conversion idem.
--  - Direction : aucun accès aux prospects (elle reçoit les clients convertis).
--  - Call Center : TOUS les prospects, pour appeler, relancer et planifier des
--    rendez-vous ; ne peut ni réattribuer ni convertir un prospect.
--  - Rendez-vous : agenda commun des RDV planifiés par le Call Center, visible
--    par tous les utilisateurs ayant le module Rendez-vous.
--  - Historique d'appels : modifiable seulement par son auteur.
--  - Supprimer un utilisateur ne bloque plus sur ses rendez-vous.
-- =============================================================================

CREATE OR REPLACE FUNCTION pg_temp.drop_all_policies(p_table text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = p_table LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, p_table);
  END LOOP;
END $$;

-- ─── Fonctions d'accès ──────────────────────────────────────────────────────
-- Propriétaire : Commercial/Responsable avec le module Prospects, affecté au prospect.
CREATE OR REPLACE FUNCTION public.crm_user_owns_prospect_fields(p_commercial_id uuid, p_responsible_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid() AND p.active = true
      AND p.role IN ('Commercial', 'Responsable')
      AND p.crm_prospects_enabled IS TRUE
      AND (p_commercial_id = p.id OR p_responsible_id = p.id)
  );
$$;

-- Travail sur un prospect (fiche, appels, relances) : propriétaire ou Call Center.
-- Signature conservée (3e paramètre historique inutilisé).
CREATE OR REPLACE FUNCTION public.crm_can_access_prospect_fields(p_commercial_id uuid, p_responsible_id uuid, p_call_center_assignee_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.crm_user_owns_prospect_fields(p_commercial_id, p_responsible_id)
      OR public.crm_user_has_module_access('call_center');
$$;

CREATE OR REPLACE FUNCTION public.crm_can_work_prospect(p_prospect_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.prospects lead
    WHERE lead.id = p_prospect_id
      AND public.crm_can_access_prospect_fields(lead.commercial_id, lead.responsible_id, lead.call_center_assignee_id)
  );
$$;

-- Lecture d'un prospect : travail possible, OU module Rendez-vous et prospect
-- ayant au moins un rendez-vous (pour afficher nom, téléphone, ville de l'agenda).
CREATE OR REPLACE FUNCTION public.crm_can_access_prospect(p_prospect_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.crm_can_work_prospect(p_prospect_id)
      OR (public.crm_user_has_module_access('appointments')
          AND EXISTS (SELECT 1 FROM public.crm_appointments a WHERE a.prospect_id = p_prospect_id));
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.crm_user_owns_prospect_fields(uuid, uuid)',
    'public.crm_can_access_prospect_fields(uuid, uuid, uuid)',
    'public.crm_can_work_prospect(uuid)',
    'public.crm_can_access_prospect(uuid)',
    'public.crm_user_has_module_access(text)',
    'public.convert_prospect_to_client(uuid, uuid)'
  ] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
END $$;

-- ─── Prospects ──────────────────────────────────────────────────────────────
SELECT pg_temp.drop_all_policies('prospects');
CREATE POLICY prospects_read ON public.prospects FOR SELECT TO authenticated
  USING (public.crm_can_access_prospect(id));
CREATE POLICY prospects_insert ON public.prospects FOR INSERT TO authenticated
  WITH CHECK (public.crm_user_owns_prospect_fields(commercial_id, responsible_id));
CREATE POLICY prospects_update ON public.prospects FOR UPDATE TO authenticated
  USING (public.crm_can_access_prospect_fields(commercial_id, responsible_id, call_center_assignee_id))
  WITH CHECK (public.crm_can_access_prospect_fields(commercial_id, responsible_id, call_center_assignee_id));
CREATE POLICY prospects_delete ON public.prospects FOR DELETE TO authenticated
  USING (public.crm_user_owns_prospect_fields(commercial_id, responsible_id));

-- Le Call Center (non propriétaire) qualifie le prospect mais ne touche ni à
-- l'attribution, ni à la conversion, ni à la numérotation.
CREATE OR REPLACE FUNCTION public.prospects_guard_non_owner_update()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF session_user = 'postgres' OR auth.uid() IS NULL THEN RETURN NEW; END IF;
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
DROP TRIGGER IF EXISTS trg_prospects_guard_non_owner_update ON public.prospects;
CREATE TRIGGER trg_prospects_guard_non_owner_update
  BEFORE UPDATE ON public.prospects
  FOR EACH ROW EXECUTE FUNCTION public.prospects_guard_non_owner_update();

DROP TRIGGER IF EXISTS trg_prospects_updated_at ON public.prospects;
CREATE TRIGGER trg_prospects_updated_at BEFORE UPDATE ON public.prospects
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Conversion : propriétaire uniquement (avant : tout Responsable, tout prospect).
CREATE OR REPLACE FUNCTION public.convert_prospect_to_client(p_prospect_id uuid, p_client_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_prospect public.prospects%ROWTYPE;
BEGIN
  IF NOT public.crm_user_has_module_access('prospects') THEN
    RAISE EXCEPTION 'Accès refusé pour convertir ce prospect' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_prospect FROM public.prospects WHERE id = p_prospect_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Prospect introuvable ou inaccessible';
  END IF;
  IF NOT public.crm_user_owns_prospect_fields(v_prospect.commercial_id, v_prospect.responsible_id) THEN
    RAISE EXCEPTION 'Prospect non affecté à cet utilisateur' USING ERRCODE = '42501';
  END IF;
  IF v_prospect.converted_client_id IS NOT NULL THEN
    RETURN v_prospect.converted_client_id;
  END IF;
  IF v_prospect.status = 'Converti' THEN
    RAISE EXCEPTION 'Ce prospect est déjà converti mais aucun client lié n’est enregistré';
  END IF;
  INSERT INTO public.clients (
    id, name, email, phone, contact, company, address, status, commercial_id, service_id, created_at
  ) VALUES (
    p_client_id, v_prospect.name, v_prospect.email, v_prospect.phone, v_prospect.name,
    COALESCE(v_prospect.company, ''), COALESCE(v_prospect.address, ''), 'Actif',
    v_prospect.commercial_id, v_prospect.service_id, now()
  );
  UPDATE public.prospects
     SET status = 'Converti', converted_client_id = p_client_id, updated_at = now()
   WHERE id = p_prospect_id;
  RETURN p_client_id;
END $$;
REVOKE EXECUTE ON FUNCTION public.convert_prospect_to_client(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.convert_prospect_to_client(uuid, uuid) TO authenticated;

-- ─── Historique d'appels et relances ────────────────────────────────────────
SELECT pg_temp.drop_all_policies('prospect_activities');
CREATE POLICY prospect_activities_read ON public.prospect_activities FOR SELECT TO authenticated
  USING (public.crm_can_work_prospect(prospect_id));
CREATE POLICY prospect_activities_insert ON public.prospect_activities FOR INSERT TO authenticated
  WITH CHECK (created_by = auth.uid() AND public.crm_can_work_prospect(prospect_id));
CREATE POLICY prospect_activities_update ON public.prospect_activities FOR UPDATE TO authenticated
  USING (created_by = auth.uid() AND public.crm_can_work_prospect(prospect_id))
  WITH CHECK (created_by = auth.uid() AND public.crm_can_work_prospect(prospect_id));
CREATE POLICY prospect_activities_delete ON public.prospect_activities FOR DELETE TO authenticated
  USING (created_by = auth.uid() AND public.crm_can_work_prospect(prospect_id));

SELECT pg_temp.drop_all_policies('prospect_follow_ups');
CREATE POLICY prospect_follow_ups_read ON public.prospect_follow_ups FOR SELECT TO authenticated
  USING (public.crm_can_work_prospect(prospect_id));
CREATE POLICY prospect_follow_ups_insert ON public.prospect_follow_ups FOR INSERT TO authenticated
  WITH CHECK (public.crm_can_work_prospect(prospect_id));
CREATE POLICY prospect_follow_ups_update ON public.prospect_follow_ups FOR UPDATE TO authenticated
  USING (public.crm_can_work_prospect(prospect_id))
  WITH CHECK (public.crm_can_work_prospect(prospect_id));
CREATE POLICY prospect_follow_ups_delete ON public.prospect_follow_ups FOR DELETE TO authenticated
  USING (public.crm_can_work_prospect(prospect_id));

-- ─── Rendez-vous ────────────────────────────────────────────────────────────
-- Planifiés par le Call Center ; agenda commun du module Rendez-vous.
SELECT pg_temp.drop_all_policies('crm_appointments');
CREATE POLICY crm_appointments_read ON public.crm_appointments FOR SELECT TO authenticated
  USING (public.crm_user_has_module_access('appointments')
         OR (public.crm_user_has_module_access('call_center') AND public.crm_can_work_prospect(prospect_id)));
CREATE POLICY crm_appointments_insert ON public.crm_appointments FOR INSERT TO authenticated
  WITH CHECK (created_by = auth.uid()
              AND public.crm_user_has_module_access('call_center')
              AND public.crm_can_work_prospect(prospect_id));
CREATE POLICY crm_appointments_update ON public.crm_appointments FOR UPDATE TO authenticated
  USING (public.crm_user_has_module_access('appointments')
         OR (public.crm_user_has_module_access('call_center') AND public.crm_can_work_prospect(prospect_id)))
  WITH CHECK (public.crm_user_has_module_access('appointments')
         OR (public.crm_user_has_module_access('call_center') AND public.crm_can_work_prospect(prospect_id)));
CREATE POLICY crm_appointments_delete ON public.crm_appointments FOR DELETE TO authenticated
  USING (created_by = auth.uid() AND public.crm_user_has_module_access('call_center'));

DROP TRIGGER IF EXISTS trg_crm_appointments_updated_at ON public.crm_appointments;
CREATE TRIGGER trg_crm_appointments_updated_at BEFORE UPDATE ON public.crm_appointments
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Supprimer un utilisateur ne doit plus être bloqué par ses rendez-vous.
ALTER TABLE public.crm_appointments ALTER COLUMN assigned_to DROP NOT NULL;
ALTER TABLE public.crm_appointments ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE public.crm_appointments DROP CONSTRAINT IF EXISTS crm_appointments_assigned_to_fkey;
ALTER TABLE public.crm_appointments ADD CONSTRAINT crm_appointments_assigned_to_fkey
  FOREIGN KEY (assigned_to) REFERENCES public.profiles(id) ON DELETE SET NULL;
ALTER TABLE public.crm_appointments DROP CONSTRAINT IF EXISTS crm_appointments_created_by_fkey;
ALTER TABLE public.crm_appointments ADD CONSTRAINT crm_appointments_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
