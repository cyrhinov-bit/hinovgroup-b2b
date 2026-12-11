ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS crm_prospects_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS crm_call_center_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS crm_appointments_enabled BOOLEAN NOT NULL DEFAULT false;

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
        p.role = 'Responsable'
        OR (
          p.role = 'Commercial'
          AND (
            p_commercial_id = p.id
            OR p_responsible_id = p.id
            OR (
              p.crm_call_center_enabled IS TRUE
              AND p_call_center_assignee_id = p.id
            )
          )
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
      AND p.role IN ('Commercial', 'Responsable')
      AND CASE p_module
        WHEN 'prospects' THEN
          p.crm_prospects_enabled IS TRUE
        WHEN 'call_center' THEN
          p.crm_call_center_enabled IS TRUE
        WHEN 'appointments' THEN
          p.crm_appointments_enabled IS TRUE
        WHEN 'prospect_data' THEN
          p.crm_prospects_enabled IS TRUE
          OR p.crm_call_center_enabled IS TRUE
          OR p.crm_appointments_enabled IS TRUE
        WHEN 'prospect_work' THEN
          p.crm_prospects_enabled IS TRUE
          OR p.crm_call_center_enabled IS TRUE
        ELSE false
      END
  );
$$;

REVOKE ALL ON FUNCTION public.crm_user_has_module_access(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crm_user_has_module_access(TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.convert_prospect_to_client(
  p_prospect_id UUID,
  p_client_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role TEXT;
  v_prospect public.prospects%ROWTYPE;
BEGIN
  SELECT role INTO v_role
  FROM public.profiles
  WHERE id = auth.uid() AND active = true;

  IF v_role IS NULL
    OR v_role NOT IN ('Commercial', 'Responsable')
    OR NOT public.crm_user_has_module_access('prospects')
  THEN
    RAISE EXCEPTION 'Accès refusé pour convertir ce prospect';
  END IF;

  SELECT * INTO v_prospect
  FROM public.prospects
  WHERE id = p_prospect_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Prospect introuvable ou inaccessible';
  END IF;

  IF v_role = 'Commercial'
    AND v_prospect.commercial_id IS DISTINCT FROM auth.uid()
    AND v_prospect.responsible_id IS DISTINCT FROM auth.uid()
  THEN
    RAISE EXCEPTION 'Prospect non affecté à cet utilisateur';
  END IF;

  IF v_prospect.converted_client_id IS NOT NULL THEN
    RETURN v_prospect.converted_client_id;
  END IF;

  IF v_prospect.status = 'Converti' THEN
    RAISE EXCEPTION 'Ce prospect est déjà converti mais aucun client lié n’est enregistré';
  END IF;

  INSERT INTO public.clients (
    id, name, email, phone, contact, company, address, status,
    commercial_id, service_id, created_at
  ) VALUES (
    p_client_id,
    v_prospect.name,
    v_prospect.email,
    v_prospect.phone,
    v_prospect.name,
    COALESCE(v_prospect.company, ''),
    COALESCE(v_prospect.address, ''),
    'Actif',
    v_prospect.commercial_id,
    v_prospect.service_id,
    now()
  );

  UPDATE public.prospects
  SET status = 'Converti',
      converted_client_id = p_client_id,
      updated_at = now()
  WHERE id = p_prospect_id;

  RETURN p_client_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_non_superadmin_crm_module_grants()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF session_user = 'postgres' THEN
    RETURN NEW;
  END IF;

  IF (
    NEW.crm_prospects_enabled IS DISTINCT FROM OLD.crm_prospects_enabled
    OR NEW.crm_call_center_enabled IS DISTINCT FROM OLD.crm_call_center_enabled
    OR NEW.crm_appointments_enabled IS DISTINCT FROM OLD.crm_appointments_enabled
  ) AND public.get_auth_role() IS DISTINCT FROM 'SuperAdmin' THEN
    RAISE EXCEPTION 'Accès refusé : seul le SuperAdmin peut modifier les accès Prospects, Call Center et Rendez-vous.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_non_superadmin_crm_module_grants ON public.profiles;
CREATE TRIGGER trg_prevent_non_superadmin_crm_module_grants
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.prevent_non_superadmin_crm_module_grants();

DROP POLICY IF EXISTS prospects_operational_select ON public.prospects;
CREATE POLICY prospects_operational_select ON public.prospects
  FOR SELECT TO authenticated
  USING (
    public.crm_can_access_prospect(id)
    AND public.crm_user_has_module_access('prospect_data')
  );

DROP POLICY IF EXISTS prospects_operational_insert ON public.prospects;
CREATE POLICY prospects_operational_insert ON public.prospects
  FOR INSERT TO authenticated
  WITH CHECK (
    public.crm_user_has_module_access('prospects')
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.active = true
        AND (p.role = 'Responsable' OR commercial_id = p.id OR responsible_id = p.id)
    )
  );

DROP POLICY IF EXISTS prospects_operational_update ON public.prospects;
CREATE POLICY prospects_operational_update ON public.prospects
  FOR UPDATE TO authenticated
  USING (
    public.crm_can_access_prospect(id)
    AND public.crm_user_has_module_access('prospect_work')
  )
  WITH CHECK (
    public.crm_user_has_module_access('prospect_work')
    AND public.crm_can_access_prospect_fields(commercial_id, responsible_id, call_center_assignee_id)
  );

DROP POLICY IF EXISTS prospects_operational_delete ON public.prospects;
CREATE POLICY prospects_operational_delete ON public.prospects
  FOR DELETE TO authenticated
  USING (
    public.crm_user_has_module_access('prospects')
    AND EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.active = true
        AND (
          p.role = 'Responsable'
          OR (p.role = 'Commercial' AND (commercial_id = p.id OR responsible_id = p.id))
        )
    )
  );

DROP POLICY IF EXISTS prospect_activities_operational_select ON public.prospect_activities;
CREATE POLICY prospect_activities_operational_select ON public.prospect_activities
  FOR SELECT TO authenticated
  USING (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS prospect_activities_operational_insert ON public.prospect_activities;
CREATE POLICY prospect_activities_operational_insert ON public.prospect_activities
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = auth.uid()
    AND public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS prospect_activities_operational_update ON public.prospect_activities;
CREATE POLICY prospect_activities_operational_update ON public.prospect_activities
  FOR UPDATE TO authenticated
  USING (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  )
  WITH CHECK (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS prospect_activities_operational_delete ON public.prospect_activities;
CREATE POLICY prospect_activities_operational_delete ON public.prospect_activities
  FOR DELETE TO authenticated
  USING (
    created_by = auth.uid()
    AND public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS prospect_follow_ups_operational_select ON public.prospect_follow_ups;
CREATE POLICY prospect_follow_ups_operational_select ON public.prospect_follow_ups
  FOR SELECT TO authenticated
  USING (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS prospect_follow_ups_operational_insert ON public.prospect_follow_ups;
CREATE POLICY prospect_follow_ups_operational_insert ON public.prospect_follow_ups
  FOR INSERT TO authenticated
  WITH CHECK (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS prospect_follow_ups_operational_update ON public.prospect_follow_ups;
CREATE POLICY prospect_follow_ups_operational_update ON public.prospect_follow_ups
  FOR UPDATE TO authenticated
  USING (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  )
  WITH CHECK (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS prospect_follow_ups_operational_delete ON public.prospect_follow_ups;
CREATE POLICY prospect_follow_ups_operational_delete ON public.prospect_follow_ups
  FOR DELETE TO authenticated
  USING (
    public.crm_can_access_prospect(prospect_id)
    AND public.crm_user_has_module_access('prospect_work')
  );

DROP POLICY IF EXISTS crm_appointments_operational_select ON public.crm_appointments;
CREATE POLICY crm_appointments_operational_select ON public.crm_appointments
  FOR SELECT TO authenticated
  USING (
    public.crm_can_access_prospect(prospect_id)
    AND (
      public.crm_user_has_module_access('appointments')
      OR public.crm_user_has_module_access('call_center')
    )
  );

DROP POLICY IF EXISTS crm_appointments_operational_insert ON public.crm_appointments;
CREATE POLICY crm_appointments_operational_insert ON public.crm_appointments
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = auth.uid()
    AND public.crm_can_access_prospect(prospect_id)
    AND (
      public.crm_user_has_module_access('appointments')
      OR public.crm_user_has_module_access('call_center')
    )
  );

DROP POLICY IF EXISTS crm_appointments_operational_update ON public.crm_appointments;
CREATE POLICY crm_appointments_operational_update ON public.crm_appointments
  FOR UPDATE TO authenticated
  USING (
    public.crm_can_access_prospect(prospect_id)
    AND (
      public.crm_user_has_module_access('appointments')
      OR public.crm_user_has_module_access('call_center')
    )
  )
  WITH CHECK (
    public.crm_can_access_prospect(prospect_id)
    AND (
      public.crm_user_has_module_access('appointments')
      OR public.crm_user_has_module_access('call_center')
    )
  );

DROP POLICY IF EXISTS crm_appointments_operational_delete ON public.crm_appointments;
CREATE POLICY crm_appointments_operational_delete ON public.crm_appointments
  FOR DELETE TO authenticated
  USING (
    created_by = auth.uid()
    AND public.crm_can_access_prospect(prospect_id)
    AND (
      public.crm_user_has_module_access('appointments')
      OR public.crm_user_has_module_access('call_center')
    )
  );
