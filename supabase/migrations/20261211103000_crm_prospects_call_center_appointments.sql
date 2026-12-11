ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_role_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check CHECK (
  role IN (
    'Directeur',
    'Directeur adjoint',
    'Responsable',
    'Commercial',
    'Caissier',
    'Gerant',
    'Encaisseur',
    'SuperAdmin'
  )
);

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS service_id UUID REFERENCES public.services(id) ON DELETE SET NULL;

ALTER TABLE public.prospects
  ADD COLUMN IF NOT EXISTS call_center_assignee_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS converted_client_id UUID REFERENCES public.clients(id) ON DELETE SET NULL;

ALTER TABLE public.prospect_activities
  ADD COLUMN IF NOT EXISTS outcome TEXT,
  ADD COLUMN IF NOT EXISTS duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds >= 0);

ALTER TABLE public.prospect_follow_ups
  ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'Relance',
  ADD COLUMN IF NOT EXISTS assigned_to UUID REFERENCES public.profiles(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.crm_appointments (
  id UUID PRIMARY KEY,
  prospect_id UUID NOT NULL REFERENCES public.prospects(id) ON DELETE CASCADE,
  scheduled_at TIMESTAMPTZ NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 5 AND 480),
  assigned_to UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'Planifié'
    CHECK (status IN ('Planifié', 'Effectué', 'Annulé', 'Non honoré')),
  result_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_prospects_call_center_assignee
  ON public.prospects(call_center_assignee_id);
CREATE INDEX IF NOT EXISTS idx_prospects_converted_client
  ON public.prospects(converted_client_id);
CREATE INDEX IF NOT EXISTS idx_prospect_follow_ups_assignee_date
  ON public.prospect_follow_ups(assigned_to, date, time);
CREATE INDEX IF NOT EXISTS idx_crm_appointments_assignee_date
  ON public.crm_appointments(assigned_to, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_crm_appointments_prospect
  ON public.crm_appointments(prospect_id);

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
            OR p_call_center_assignee_id = p.id
          )
        )
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.crm_can_access_prospect(p_prospect_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.prospects lead
    WHERE lead.id = p_prospect_id
      AND public.crm_can_access_prospect_fields(
        lead.commercial_id,
        lead.responsible_id,
        lead.call_center_assignee_id
      )
  );
$$;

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

  IF v_role IS NULL OR v_role NOT IN ('Commercial', 'Responsable') THEN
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

REVOKE ALL ON FUNCTION public.crm_can_access_prospect(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crm_can_access_prospect(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.crm_can_access_prospect_fields(UUID, UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crm_can_access_prospect_fields(UUID, UUID, UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.convert_prospect_to_client(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.convert_prospect_to_client(UUID, UUID) TO authenticated;

DO $$
DECLARE
  policy_row RECORD;
BEGIN
  FOR policy_row IN
    SELECT policyname, tablename
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('prospects', 'prospect_activities', 'prospect_follow_ups', 'crm_appointments')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', policy_row.policyname, policy_row.tablename);
  END LOOP;
END;
$$;

ALTER TABLE public.prospects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prospect_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prospect_follow_ups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_appointments ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_appointments TO authenticated;

CREATE POLICY prospects_operational_select ON public.prospects
  FOR SELECT TO authenticated
  USING (public.crm_can_access_prospect(id));
CREATE POLICY prospects_operational_insert ON public.prospects
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.active = true
        AND p.role IN ('Commercial', 'Responsable')
        AND (p.role = 'Responsable' OR commercial_id = p.id OR responsible_id = p.id)
    )
  );
CREATE POLICY prospects_operational_update ON public.prospects
  FOR UPDATE TO authenticated
  USING (public.crm_can_access_prospect(id))
  WITH CHECK (public.crm_can_access_prospect_fields(commercial_id, responsible_id, call_center_assignee_id));
CREATE POLICY prospects_operational_delete ON public.prospects
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.active = true
        AND (
          p.role = 'Responsable'
          OR (p.role = 'Commercial' AND (commercial_id = p.id OR responsible_id = p.id))
        )
    )
  );

CREATE POLICY prospect_activities_operational_select ON public.prospect_activities
  FOR SELECT TO authenticated
  USING (public.crm_can_access_prospect(prospect_id));
CREATE POLICY prospect_activities_operational_insert ON public.prospect_activities
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = auth.uid()
    AND public.crm_can_access_prospect(prospect_id)
  );
CREATE POLICY prospect_activities_operational_update ON public.prospect_activities
  FOR UPDATE TO authenticated
  USING (public.crm_can_access_prospect(prospect_id))
  WITH CHECK (public.crm_can_access_prospect(prospect_id));
CREATE POLICY prospect_activities_operational_delete ON public.prospect_activities
  FOR DELETE TO authenticated
  USING (created_by = auth.uid() AND public.crm_can_access_prospect(prospect_id));

CREATE POLICY prospect_follow_ups_operational_select ON public.prospect_follow_ups
  FOR SELECT TO authenticated
  USING (public.crm_can_access_prospect(prospect_id));
CREATE POLICY prospect_follow_ups_operational_insert ON public.prospect_follow_ups
  FOR INSERT TO authenticated
  WITH CHECK (public.crm_can_access_prospect(prospect_id));
CREATE POLICY prospect_follow_ups_operational_update ON public.prospect_follow_ups
  FOR UPDATE TO authenticated
  USING (public.crm_can_access_prospect(prospect_id))
  WITH CHECK (public.crm_can_access_prospect(prospect_id));
CREATE POLICY prospect_follow_ups_operational_delete ON public.prospect_follow_ups
  FOR DELETE TO authenticated
  USING (public.crm_can_access_prospect(prospect_id));

CREATE POLICY crm_appointments_operational_select ON public.crm_appointments
  FOR SELECT TO authenticated
  USING (public.crm_can_access_prospect(prospect_id));
CREATE POLICY crm_appointments_operational_insert ON public.crm_appointments
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = auth.uid()
    AND public.crm_can_access_prospect(prospect_id)
  );
CREATE POLICY crm_appointments_operational_update ON public.crm_appointments
  FOR UPDATE TO authenticated
  USING (public.crm_can_access_prospect(prospect_id))
  WITH CHECK (public.crm_can_access_prospect(prospect_id));
CREATE POLICY crm_appointments_operational_delete ON public.crm_appointments
  FOR DELETE TO authenticated
  USING (created_by = auth.uid() AND public.crm_can_access_prospect(prospect_id));
