-- ============================================================================
-- Durcissement synchronisation POS / caisse (audit du 2026-12-15)
-- ----------------------------------------------------------------------------
--  1. Contrôle d'accès POS (helpers SECURITY DEFINER réutilisés partout).
--  2. Journal de stock idempotent pos_stock_ops + apply_pos_stock_delta :
--     chaque mouvement porte un op_id ; un rejeu (timeout, multi-onglets,
--     réconciliation) n'applique jamais deux fois le même delta.
--  3. process_pos_transaction : contrôle d'accès, magasin_id, journal de stock,
--     numéro de ticket en collision renuméroté au lieu d'ignorer la vente.
--  4. Sessions de caisse : une session clôturée est figée (un rejeu
--     d'ouverture ne peut plus la rouvrir).
--  5. Purge transactionnelle purge_pos_sales + table pos_purges (pierres
--     tombales lues par les postes pour ne plus ressusciter les ventes purgées).
--  6. RLS des tables de ventes POS restreinte aux rôles POS.
-- Idempotente : rejouable sans effet de bord.
-- ============================================================================

-- ─── 1. Helpers d'accès ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.pos_user_can_operate()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND (
        p.role IN ('SuperAdmin', 'Directeur', 'Directeur adjoint', 'Gerant', 'Caissier', 'Encaisseur')
        OR p.pos_role IS NOT NULL
      )
  );
$fn$;

CREATE OR REPLACE FUNCTION public.pos_user_can_read()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $fn$
  SELECT public.pos_user_can_operate() OR EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid() AND p.role = 'Responsable'
  );
$fn$;

CREATE OR REPLACE FUNCTION public.pos_user_is_manager()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.role IN ('SuperAdmin', 'Directeur', 'Directeur adjoint', 'Gerant')
  );
$fn$;

GRANT EXECUTE ON FUNCTION public.pos_user_can_operate() TO authenticated;
GRANT EXECUTE ON FUNCTION public.pos_user_can_read() TO authenticated;
GRANT EXECUTE ON FUNCTION public.pos_user_is_manager() TO authenticated;

-- ─── 2. Journal de stock idempotent ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_stock_ops (
  op_id       TEXT PRIMARY KEY,
  product_id  UUID,
  delta       NUMERIC NOT NULL,
  magasin_id  UUID,
  created_by  UUID DEFAULT auth.uid(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_stock_ops_product ON public.pos_stock_ops(product_id);
ALTER TABLE public.pos_stock_ops ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pos_stock_ops_read ON public.pos_stock_ops;
CREATE POLICY pos_stock_ops_read ON public.pos_stock_ops
  FOR SELECT TO authenticated USING (public.pos_user_can_read());
-- Aucune écriture directe : uniquement via les fonctions SECURITY DEFINER.

-- Répercussion best-effort sur le stock par magasin (ligne existante uniquement).
CREATE OR REPLACE FUNCTION public.pos_apply_magasin_delta(p_magasin_id UUID, p_product_id UUID, p_delta NUMERIC)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
BEGIN
  IF p_magasin_id IS NULL OR p_product_id IS NULL OR COALESCE(p_delta, 0) = 0 THEN
    RETURN;
  END IF;
  UPDATE public.pos_stock_magasin
  SET quantite_stock = GREATEST(0, COALESCE(quantite_stock, 0) + p_delta),
      updated_at = now()
  WHERE magasin_id = p_magasin_id AND product_id = p_product_id;
END;
$fn$;
REVOKE ALL ON FUNCTION public.pos_apply_magasin_delta(UUID, UUID, NUMERIC) FROM PUBLIC;

-- Applique un delta de stock UNE SEULE FOIS par op_id. Renvoie true si appliqué.
CREATE OR REPLACE FUNCTION public.apply_pos_stock_delta(
  p_op_id TEXT,
  p_product_id UUID,
  p_delta NUMERIC,
  p_magasin_id UUID DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_mag UUID;
BEGIN
  IF NOT public.pos_user_can_operate() THEN
    RAISE EXCEPTION 'Accès POS refusé' USING ERRCODE = '42501';
  END IF;
  IF p_op_id IS NULL OR p_op_id = '' OR p_product_id IS NULL OR COALESCE(p_delta, 0) = 0 THEN
    RETURN false;
  END IF;
  SELECT id INTO v_mag FROM public.pos_magasins WHERE id = p_magasin_id;

  INSERT INTO public.pos_stock_ops (op_id, product_id, delta, magasin_id)
  VALUES (p_op_id, p_product_id, p_delta, v_mag)
  ON CONFLICT (op_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN false; -- déjà appliqué (rejeu)
  END IF;

  UPDATE public.pos_products
  SET quantity = GREATEST(0, COALESCE(quantity, 0) + p_delta)
  WHERE id = p_product_id
    AND (family IS NULL OR family <> 'Service');

  PERFORM public.pos_apply_magasin_delta(v_mag, p_product_id, p_delta);
  RETURN true;
END;
$fn$;
GRANT EXECUTE ON FUNCTION public.apply_pos_stock_delta(TEXT, UUID, NUMERIC, UUID) TO authenticated;

-- increment_pos_stock (legacy, non idempotent) : conservé pour compatibilité
-- des anciens clients, mais désormais soumis au contrôle d'accès POS.
CREATE OR REPLACE FUNCTION public.increment_pos_stock(p_product_id UUID, p_delta NUMERIC)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
BEGIN
  IF NOT public.pos_user_can_operate() THEN
    RAISE EXCEPTION 'Accès POS refusé' USING ERRCODE = '42501';
  END IF;
  UPDATE public.pos_products
  SET quantity = GREATEST(0, COALESCE(quantity, 0) + COALESCE(p_delta, 0))
  WHERE id = p_product_id;
END;
$fn$;
GRANT EXECUTE ON FUNCTION public.increment_pos_stock(UUID, NUMERIC) TO authenticated;

-- ─── 3. process_pos_transaction durci ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.process_pos_transaction(
  p_transaction jsonb,
  p_lines jsonb,
  p_payments jsonb,
  p_stock_entry jsonb,
  p_stock_entry_lines jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  line record;
  v_tx_id uuid := (p_transaction->>'id')::uuid;
  v_number text := p_transaction->>'transaction_number';
  v_existing_id uuid;
  v_affected integer := 0;
  v_mag uuid;
  v_status text := p_transaction->>'status';
BEGIN
  IF NOT public.pos_user_can_operate() THEN
    RAISE EXCEPTION 'Accès POS refusé' USING ERRCODE = '42501';
  END IF;

  -- Magasin : uniquement s'il existe (sinon NULL, jamais d'échec FK).
  SELECT id INTO v_mag FROM public.pos_magasins
  WHERE id = NULLIF(p_transaction->>'magasin_id', '')::uuid;

  -- Numéro déjà porté par une AUTRE vente : la vente n'est plus ignorée
  -- (perte silencieuse), elle est renumérotée de façon déterministe.
  SELECT id INTO v_existing_id FROM public.pos_transactions WHERE transaction_number = v_number;
  IF FOUND AND v_existing_id IS DISTINCT FROM v_tx_id THEN
    v_number := v_number || '-' || substr(v_tx_id::text, 1, 8);
    RAISE NOTICE 'Numéro % en collision, vente % renumérotée %', p_transaction->>'transaction_number', v_tx_id, v_number;
  END IF;

  -- 1. Entête : insertion unique, silencieuse si déjà présente (rejeu).
  INSERT INTO public.pos_transactions (id, transaction_number, cashier_id, session_id, magasin_id, date, subtotal, discount_amount, total, status)
  VALUES (
    v_tx_id,
    v_number,
    NULLIF(p_transaction->>'cashier_id', '')::uuid,
    NULLIF(p_transaction->>'session_id', '')::uuid,
    v_mag,
    (p_transaction->>'date')::timestamp with time zone,
    (p_transaction->>'subtotal')::numeric,
    COALESCE(NULLIF(p_transaction->>'discount_amount', '')::numeric, 0),
    (p_transaction->>'total')::numeric,
    v_status
  )
  ON CONFLICT (id) DO NOTHING;

  -- Rejeu : renseigne le magasin s'il manquait (sans écraser une valeur existante).
  IF v_mag IS NOT NULL THEN
    UPDATE public.pos_transactions SET magasin_id = v_mag WHERE id = v_tx_id AND magasin_id IS NULL;
  END IF;

  -- 2. Lignes idempotentes ; le stock n'est décrémenté qu'une fois par ligne
  --    (ligne nouvellement insérée ET opération de journal nouvelle).
  IF p_lines IS NOT NULL AND jsonb_array_length(p_lines) > 0 THEN
    FOR line IN SELECT * FROM jsonb_array_elements(p_lines)
    LOOP
      INSERT INTO public.pos_transaction_lines (id, transaction_id, product_id, description, quantity, unit_price, discount_percent, discount_amount, total, cost_price)
      VALUES (
        (line.value->>'id')::uuid,
        v_tx_id,
        NULLIF(line.value->>'product_id', '')::uuid,
        line.value->>'description',
        (line.value->>'quantity')::numeric,
        (line.value->>'unit_price')::numeric,
        COALESCE(NULLIF(line.value->>'discount_percent', '')::numeric, 0),
        COALESCE(NULLIF(line.value->>'discount_amount', '')::numeric, 0),
        (line.value->>'total')::numeric,
        COALESCE(NULLIF(line.value->>'cost_price', '')::numeric, 0)
      )
      ON CONFLICT (id) DO NOTHING;

      GET DIAGNOSTICS v_affected = ROW_COUNT;
      IF v_affected = 1
         AND NULLIF(line.value->>'product_id', '') IS NOT NULL
         AND COALESCE(v_status, '') <> 'Annulée' THEN
        INSERT INTO public.pos_stock_ops (op_id, product_id, delta, magasin_id)
        VALUES ('sale:' || (line.value->>'id'), (line.value->>'product_id')::uuid, -((line.value->>'quantity')::numeric), v_mag)
        ON CONFLICT (op_id) DO NOTHING;
        IF FOUND THEN
          UPDATE public.pos_products
          SET quantity = GREATEST(0, COALESCE(quantity, 0) - (line.value->>'quantity')::numeric)
          WHERE id = (line.value->>'product_id')::uuid
            AND (family IS NULL OR family <> 'Service');
          PERFORM public.pos_apply_magasin_delta(v_mag, (line.value->>'product_id')::uuid, -((line.value->>'quantity')::numeric));
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- 3. Paiements idempotents.
  IF p_payments IS NOT NULL AND jsonb_array_length(p_payments) > 0 THEN
    FOR line IN SELECT * FROM jsonb_array_elements(p_payments)
    LOOP
      INSERT INTO public.pos_payments (id, transaction_id, method, amount, reference)
      VALUES (
        (line.value->>'id')::uuid,
        v_tx_id,
        line.value->>'method',
        (line.value->>'amount')::numeric,
        line.value->>'reference'
      )
      ON CONFLICT (id) DO NOTHING;
    END LOOP;
  END IF;

  -- 4. Entrée de stock éventuelle (inchangé).
  IF p_stock_entry IS NOT NULL THEN
    BEGIN
      INSERT INTO public.pos_stock_entries (id, reference, date, total_amount, status, notes, created_by)
      VALUES (
        (p_stock_entry->>'id')::uuid,
        p_stock_entry->>'reference',
        (p_stock_entry->>'date')::date,
        (p_stock_entry->>'total_amount')::numeric,
        p_stock_entry->>'status',
        p_stock_entry->>'notes',
        NULLIF(p_stock_entry->>'created_by', '')::uuid
      )
      ON CONFLICT (id) DO NOTHING;
    EXCEPTION WHEN unique_violation THEN
      RAISE NOTICE 'Entrée de stock % déjà enregistrée (reference), ignorée.', p_stock_entry->>'reference';
    END;

    IF p_stock_entry_lines IS NOT NULL AND jsonb_array_length(p_stock_entry_lines) > 0 THEN
      FOR line IN SELECT * FROM jsonb_array_elements(p_stock_entry_lines)
      LOOP
        INSERT INTO public.pos_stock_entry_lines (id, entry_id, product_id, quantity, purchase_price, total)
        VALUES (
          (line.value->>'id')::uuid,
          (line.value->>'entry_id')::uuid,
          NULLIF(line.value->>'product_id', '')::uuid,
          (line.value->>'quantity')::numeric,
          (line.value->>'purchase_price')::numeric,
          (line.value->>'total')::numeric
        )
        ON CONFLICT (id) DO NOTHING;
      END LOOP;
    END IF;
  END IF;
END;
$function$;
GRANT EXECUTE ON FUNCTION public.process_pos_transaction(JSONB, JSONB, JSONB, JSONB, JSONB) TO authenticated;

-- ─── 4. Session clôturée = figée ────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.pos_cash_sessions_freeze_closed()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF OLD.status = 'Fermée' THEN
    -- Un rejeu d'ouverture (upsert status='Ouverte') ne peut plus rouvrir
    -- ni réécrire une clôture. Seul magasin_id manquant peut être complété.
    NEW.status          := OLD.status;
    NEW.opened_at       := OLD.opened_at;
    NEW.closed_at       := OLD.closed_at;
    NEW.initial_fund    := OLD.initial_fund;
    NEW.final_amount    := OLD.final_amount;
    NEW.expected_amount := OLD.expected_amount;
    NEW.difference      := OLD.difference;
    NEW.cashier_id      := OLD.cashier_id;
    NEW.magasin_id      := COALESCE(OLD.magasin_id, NEW.magasin_id);
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_pos_cash_sessions_freeze_closed ON public.pos_cash_sessions;
CREATE TRIGGER trg_pos_cash_sessions_freeze_closed
  BEFORE UPDATE ON public.pos_cash_sessions
  FOR EACH ROW EXECUTE FUNCTION public.pos_cash_sessions_freeze_closed();

-- ─── 5. Purges transactionnelles + pierres tombales ─────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_purges (
  id                   UUID PRIMARY KEY,
  start_date           DATE,
  end_date             DATE,
  magasin_id           UUID,
  tz                   TEXT NOT NULL DEFAULT 'UTC',
  deleted_transactions INTEGER NOT NULL DEFAULT 0,
  skipped_transactions INTEGER NOT NULL DEFAULT 0,
  deleted_returns      INTEGER NOT NULL DEFAULT 0,
  deleted_sessions     INTEGER NOT NULL DEFAULT 0,
  created_by           UUID DEFAULT auth.uid(),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.pos_purges ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS pos_purges_read ON public.pos_purges;
CREATE POLICY pos_purges_read ON public.pos_purges
  FOR SELECT TO authenticated USING (public.pos_user_can_read());

-- Supprime atomiquement les ventes / retours / sessions d'une période
-- (p_start/p_end NULL = sans borne), éventuellement limitée à un magasin
-- (magasin NULL en base = magasin principal). Les ventes rattachées à un
-- versement (encaissement_transactions) sont conservées et comptées.
CREATE OR REPLACE FUNCTION public.purge_pos_sales(
  p_purge_id UUID,
  p_start DATE DEFAULT NULL,
  p_end DATE DEFAULT NULL,
  p_magasin_id UUID DEFAULT NULL,
  p_tz TEXT DEFAULT 'UTC'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_default_mag CONSTANT uuid := '00000000-0000-0000-0000-000000000001';
  v_tz text := COALESCE(NULLIF(p_tz, ''), 'UTC');
  v_tx uuid[];
  v_skipped integer := 0;
  v_ret uuid[];
  v_sessions integer := 0;
  v_prev public.pos_purges;
  s record;
BEGIN
  IF NOT public.pos_user_is_manager() THEN
    RAISE EXCEPTION 'Purge réservée à la direction' USING ERRCODE = '42501';
  END IF;
  IF p_purge_id IS NULL THEN
    RAISE EXCEPTION 'p_purge_id requis';
  END IF;

  -- Idempotence : une purge déjà exécutée renvoie son résultat.
  SELECT * INTO v_prev FROM public.pos_purges WHERE id = p_purge_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'already_done', true,
      'deleted_transactions', v_prev.deleted_transactions,
      'skipped_transactions', v_prev.skipped_transactions,
      'deleted_returns', v_prev.deleted_returns,
      'deleted_sessions', v_prev.deleted_sessions
    );
  END IF;

  BEGIN
    PERFORM now() AT TIME ZONE v_tz;
  EXCEPTION WHEN others THEN
    v_tz := 'UTC';
  END;

  -- Ventes ciblées (hors ventes rattachées à un versement).
  SELECT COALESCE(array_agg(t.id), '{}') INTO v_tx
  FROM public.pos_transactions t
  LEFT JOIN public.pos_cash_sessions cs ON cs.id = t.session_id
  WHERE (p_start IS NULL OR (t.date AT TIME ZONE v_tz)::date >= p_start)
    AND (p_end   IS NULL OR (t.date AT TIME ZONE v_tz)::date <= p_end)
    AND (p_magasin_id IS NULL OR COALESCE(t.magasin_id, cs.magasin_id, v_default_mag) = p_magasin_id)
    AND NOT EXISTS (SELECT 1 FROM public.encaissement_transactions et WHERE et.transaction_id = t.id);

  SELECT count(*) INTO v_skipped
  FROM public.pos_transactions t
  LEFT JOIN public.pos_cash_sessions cs ON cs.id = t.session_id
  WHERE (p_start IS NULL OR (t.date AT TIME ZONE v_tz)::date >= p_start)
    AND (p_end   IS NULL OR (t.date AT TIME ZONE v_tz)::date <= p_end)
    AND (p_magasin_id IS NULL OR COALESCE(t.magasin_id, cs.magasin_id, v_default_mag) = p_magasin_id)
    AND EXISTS (SELECT 1 FROM public.encaissement_transactions et WHERE et.transaction_id = t.id);

  -- Retours : ceux de la période + ceux rattachés aux ventes purgées.
  SELECT COALESCE(array_agg(r.id), '{}') INTO v_ret
  FROM public.pos_returns r
  LEFT JOIN public.pos_transactions t ON t.id = r.transaction_id
  LEFT JOIN public.pos_cash_sessions cs ON cs.id = COALESCE(r.session_id, t.session_id)
  WHERE r.transaction_id = ANY (v_tx)
     OR (
       (p_start IS NULL OR (r.date AT TIME ZONE v_tz)::date >= p_start)
       AND (p_end IS NULL OR (r.date AT TIME ZONE v_tz)::date <= p_end)
       AND (p_magasin_id IS NULL OR COALESCE(r.magasin_id, t.magasin_id, cs.magasin_id, v_default_mag) = p_magasin_id)
     );

  -- Les retours conservés ne doivent plus pointer vers un complément purgé.
  UPDATE public.pos_returns SET complement_transaction_id = NULL
  WHERE complement_transaction_id = ANY (v_tx) AND NOT (id = ANY (v_ret));

  DELETE FROM public.pos_return_lines WHERE return_id = ANY (v_ret);
  DELETE FROM public.pos_returns WHERE id = ANY (v_ret);
  DELETE FROM public.pos_payments WHERE transaction_id = ANY (v_tx);
  DELETE FROM public.pos_transaction_lines WHERE transaction_id = ANY (v_tx);
  DELETE FROM public.pos_transactions WHERE id = ANY (v_tx);

  -- Sessions de la période devenues vides (jamais une session encore référencée).
  FOR s IN
    SELECT cs.id FROM public.pos_cash_sessions cs
    WHERE (p_start IS NULL OR (cs.opened_at AT TIME ZONE v_tz)::date >= p_start)
      AND (p_end   IS NULL OR (cs.opened_at AT TIME ZONE v_tz)::date <= p_end)
      AND (p_magasin_id IS NULL OR COALESCE(cs.magasin_id, v_default_mag) = p_magasin_id)
      AND NOT EXISTS (SELECT 1 FROM public.pos_transactions t WHERE t.session_id = cs.id)
      AND NOT EXISTS (SELECT 1 FROM public.pos_returns r WHERE r.session_id = cs.id)
  LOOP
    BEGIN
      DELETE FROM public.pos_cash_sessions WHERE id = s.id;
      v_sessions := v_sessions + 1;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'Session % conservée (référencée ailleurs).', s.id;
    END;
  END LOOP;

  INSERT INTO public.pos_purges (id, start_date, end_date, magasin_id, tz, deleted_transactions, skipped_transactions, deleted_returns, deleted_sessions)
  VALUES (p_purge_id, p_start, p_end, p_magasin_id, v_tz, COALESCE(array_length(v_tx, 1), 0), v_skipped, COALESCE(array_length(v_ret, 1), 0), v_sessions);

  RETURN jsonb_build_object(
    'already_done', false,
    'deleted_transactions', COALESCE(array_length(v_tx, 1), 0),
    'skipped_transactions', v_skipped,
    'deleted_returns', COALESCE(array_length(v_ret, 1), 0),
    'deleted_sessions', v_sessions
  );
END;
$fn$;
GRANT EXECUTE ON FUNCTION public.purge_pos_sales(UUID, DATE, DATE, UUID, TEXT) TO authenticated;

-- ─── 6. RLS des tables de ventes POS ────────────────────────────────────────
-- Remplace les policies historiques USING(true) (tout utilisateur connecté,
-- CRM compris, pouvait lire/modifier/supprimer les ventes et sessions).
DO $$
DECLARE
  r RECORD;
  t TEXT;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('pos_cash_sessions', 'pos_transactions', 'pos_transaction_lines', 'pos_payments', 'pos_returns', 'pos_return_lines')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['pos_cash_sessions', 'pos_transactions', 'pos_transaction_lines', 'pos_payments', 'pos_returns', 'pos_return_lines']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY pos_sales_read ON public.%I FOR SELECT TO authenticated USING (public.pos_user_can_read())', t);
    EXECUTE format('CREATE POLICY pos_sales_insert ON public.%I FOR INSERT TO authenticated WITH CHECK (public.pos_user_can_operate())', t);
    EXECUTE format('CREATE POLICY pos_sales_update ON public.%I FOR UPDATE TO authenticated USING (public.pos_user_can_operate()) WITH CHECK (public.pos_user_can_operate())', t);
    EXECUTE format('CREATE POLICY pos_sales_delete ON public.%I FOR DELETE TO authenticated USING (public.pos_user_is_manager())', t);
  END LOOP;
END $$;

-- ─── 7. Diffusion temps réel des purges (pierres tombales) ──────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'pos_purges'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.pos_purges;
  END IF;
EXCEPTION WHEN others THEN
  RAISE NOTICE 'Publication realtime pos_purges ignorée : %', SQLERRM;
END $$;
