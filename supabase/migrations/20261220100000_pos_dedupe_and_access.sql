-- POS : fin des ventes en double et séparation des accès CRM / POS.
--
-- 1. Une vente renvoyée sous un autre identifiant (même numéro, même montant,
--    même caissier, même instant) n'est plus enregistrée une seconde fois. La
--    règle de renumérotation de 20261215120000 ne vaut plus que pour deux ventes
--    réellement différentes.
-- 2. Les données du POS sont réservées à la direction, aux gérants, caissiers,
--    encaisseurs et comptes ayant un rôle POS. Le catalogue public reste lisible
--    par tous, sans prix d'achat ni fournisseur.

-- ─── 1. Correspondance « identifiant écarté → identifiant conservé » ─────────
CREATE TABLE IF NOT EXISTS public.pos_id_aliases (
  entity text NOT NULL CHECK (entity IN ('sale', 'session')),
  old_id uuid NOT NULL,
  kept_id uuid NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity, old_id),
  CHECK (old_id <> kept_id)
);
ALTER TABLE public.pos_id_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_id_aliases FROM anon, authenticated;
GRANT SELECT ON public.pos_id_aliases TO authenticated;
DROP POLICY IF EXISTS pos_id_aliases_read ON public.pos_id_aliases;
CREATE POLICY pos_id_aliases_read ON public.pos_id_aliases FOR SELECT TO authenticated
  USING (public.pos_user_can_read());

-- Un poste qui garde l'ancien identifiant en local ne peut pas recréer la ligne.
CREATE OR REPLACE FUNCTION public.pos_skip_aliased_row()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_kept uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.pos_id_aliases WHERE entity = TG_ARGV[0] AND old_id = NEW.id) THEN
    RETURN NULL;
  END IF;
  IF TG_ARGV[0] = 'sale' AND NEW.session_id IS NOT NULL THEN
    SELECT kept_id INTO v_kept FROM public.pos_id_aliases WHERE entity = 'session' AND old_id = NEW.session_id;
    IF v_kept IS NOT NULL THEN NEW.session_id := v_kept; END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.pos_skip_aliased_row() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_pos_transactions_skip_aliased ON public.pos_transactions;
CREATE TRIGGER trg_pos_transactions_skip_aliased BEFORE INSERT ON public.pos_transactions
  FOR EACH ROW EXECUTE FUNCTION public.pos_skip_aliased_row('sale');
DROP TRIGGER IF EXISTS trg_pos_cash_sessions_skip_aliased ON public.pos_cash_sessions;
CREATE TRIGGER trg_pos_cash_sessions_skip_aliased BEFORE INSERT ON public.pos_cash_sessions
  FOR EACH ROW EXECUTE FUNCTION public.pos_skip_aliased_row('session');

CREATE OR REPLACE FUNCTION public.process_pos_transaction(p_transaction jsonb, p_lines jsonb, p_payments jsonb, p_stock_entry jsonb, p_stock_entry_lines jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  line record;
  v_tx_id uuid := (p_transaction->>'id')::uuid;
  v_number text := p_transaction->>'transaction_number';
  v_existing_id uuid;
  v_kept_id uuid;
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

  -- Vente déjà reconnue comme la copie d'une autre : on travaille sur la vente
  -- conservée, jamais sur une seconde vente.
  SELECT a.kept_id INTO v_kept_id FROM public.pos_id_aliases a
  WHERE a.entity = 'sale' AND a.old_id = v_tx_id;

  IF v_kept_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.pos_transactions WHERE id = v_tx_id) THEN
    SELECT t.id INTO v_existing_id FROM public.pos_transactions t WHERE t.transaction_number = v_number;
    IF v_existing_id IS NOT NULL THEN
      -- MÊME vente renvoyée sous un autre id (même numéro, même montant, même
      -- caissier, même instant) : elle est déjà enregistrée.
      SELECT t.id INTO v_kept_id FROM public.pos_transactions t
      WHERE t.id = v_existing_id
        AND t.total = (p_transaction->>'total')::numeric
        AND t.cashier_id IS NOT DISTINCT FROM NULLIF(p_transaction->>'cashier_id', '')::uuid
        AND abs(extract(epoch FROM (t.date - (p_transaction->>'date')::timestamptz))) <= 2;
      IF v_kept_id IS NOT NULL THEN
        INSERT INTO public.pos_id_aliases (entity, old_id, kept_id, reason)
        VALUES ('sale', v_tx_id, v_kept_id, 'renvoi ' || v_number)
        ON CONFLICT (entity, old_id) DO NOTHING;
      ELSE
        -- Vraie collision : deux ventes différentes portent le même numéro.
        v_number := v_number || '-' || substr(v_tx_id::text, 1, 8);
        RAISE NOTICE 'Numéro % en collision, vente % renumérotée %', p_transaction->>'transaction_number', v_tx_id, v_number;
      END IF;
    END IF;
  END IF;

  IF v_kept_id IS NOT NULL THEN
    -- Vente conservée supprimée depuis : rien à recréer.
    IF NOT EXISTS (SELECT 1 FROM public.pos_transactions WHERE id = v_kept_id) THEN
      RETURN;
    END IF;
    -- On complète seulement ce qui manque entièrement (lignes ou paiements).
    v_tx_id := v_kept_id;
    IF EXISTS (SELECT 1 FROM public.pos_transaction_lines WHERE transaction_id = v_tx_id) THEN
      p_lines := NULL;
    END IF;
    IF EXISTS (SELECT 1 FROM public.pos_payments WHERE transaction_id = v_tx_id) THEN
      p_payments := NULL;
    END IF;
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

-- ─── 2. Accès ────────────────────────────────────────────────────────────────
-- Un Responsable sans rôle POS ne lit plus les ventes.
CREATE OR REPLACE FUNCTION public.pos_user_can_read()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT public.pos_user_can_operate();
$$;

-- Les policies « tout compte connecté » (dont certaines au nom mal encodé) sont
-- retirées d'après leur contenu, puis remplacées.
DO $$
DECLARE
  t text;
  p record;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'pos_products', 'pos_categories', 'pos_brands', 'pos_suppliers', 'pos_discounts', 'pos_settings',
    'pos_stock_entries', 'pos_stock_entry_lines', 'pos_inventories', 'pos_inventory_lines',
    'pos_stock_movements', 'import_sessions', 'import_errors', 'product_completions'
  ] LOOP
    FOR p IN SELECT policyname FROM pg_policies
             WHERE schemaname = 'public' AND tablename = t AND cmd = 'ALL' AND qual = 'true'
    LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, t);
    END LOOP;
    EXECUTE format('DROP POLICY IF EXISTS pos_staff_all ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY pos_staff_all ON public.%I FOR ALL TO authenticated USING ((SELECT public.pos_user_can_operate())) WITH CHECK ((SELECT public.pos_user_can_operate()))', t);
    -- Un visiteur non connecté n'écrit jamais dans le POS.
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.%I FROM anon', t);
  END LOOP;

  -- Rayons, marques et réglages d'affichage (couleur, coordonnées) : déjà publics
  -- pour un visiteur, donc lisibles aussi une fois connecté.
  FOREACH t IN ARRAY ARRAY['pos_categories', 'pos_brands', 'pos_settings'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS pos_public_read ON public.%I', t);
    EXECUTE format('CREATE POLICY pos_public_read ON public.%I FOR SELECT TO authenticated USING (true)', t);
  END LOOP;
END $$;

-- Visiteur : colonnes publiques du catalogue seulement.
REVOKE SELECT ON public.pos_products FROM anon;
GRANT SELECT (id, reference, barcode, isbn, name, family, category_id, brand_id, selling_price, quantity,
  min_stock, image_url, description, status, is_active, unit, created_at, updated_at)
  ON public.pos_products TO anon;

-- Même catalogue pour tout le monde, connecté ou non.
CREATE OR REPLACE FUNCTION public.get_public_catalog()
RETURNS TABLE (id uuid, reference text, barcode text, isbn text, name text, family text, category_id uuid,
  brand_id uuid, selling_price numeric, quantity numeric, min_stock numeric, image_url text, description text,
  status text, is_active boolean, unit text, created_at timestamptz, updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT p.id, p.reference, p.barcode, p.isbn, p.name, p.family, p.category_id, p.brand_id, p.selling_price,
         p.quantity, p.min_stock, p.image_url, p.description, p.status, p.is_active, p.unit, p.created_at, p.updated_at
  FROM public.pos_products p
  WHERE COALESCE(p.is_active, true)
  ORDER BY p.id;
$$;
REVOKE ALL ON FUNCTION public.get_public_catalog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_catalog() TO anon, authenticated;

-- Photos des produits : lecture publique inchangée, écriture réservée au POS.
DROP POLICY IF EXISTS product_images_authenticated_insert ON storage.objects;
DROP POLICY IF EXISTS product_images_authenticated_update ON storage.objects;
DROP POLICY IF EXISTS product_images_authenticated_delete ON storage.objects;
CREATE POLICY product_images_authenticated_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'product-images' AND public.pos_user_can_operate());
CREATE POLICY product_images_authenticated_update ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'product-images' AND public.pos_user_can_operate())
  WITH CHECK (bucket_id = 'product-images' AND public.pos_user_can_operate());
CREATE POLICY product_images_authenticated_delete ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'product-images' AND public.pos_user_can_operate());

NOTIFY pgrst, 'reload schema';
