-- =============================================================================
-- Audit CRM du 15/12/2026 : corrections sécurité et intégrité
--  C1  profiles : suppression de la policy « Activer tout » (auto-promotion
--      SuperAdmin par suppression/recréation de son propre profil).
--  C2  RPC SECURITY DEFINER exécutables sans connexion (anon) : droits retirés ;
--      upsert_quote_with_lines contrôle désormais les droits de l'appelant.
--  C3  settings / services / prestations / categories : écriture Direction.
--  C4  Documents CRM (table, dossiers, stockage) : propriétaire / partagé / Direction.
--  H2  invoices : un upsert (modification) par la Direction ou le commercial
--      propriétaire n'est plus refusé par le contrôle d'insertion.
--  H4  Montant payé / reste / statut des factures tenus par le serveur
--      (incrément atomique à chaque règlement : plus d'écrasement entre postes).
--  H5  ventes / vente_lines / vente_echeances / commissions : policies scopées
--      (ventes et vente_lines n'en avaient plus aucune depuis le 12/10).
--  M2  Lecture des factures scopée (propriétaire, service du Responsable,
--      Direction) ; les Responsables voient les devis de leur service.
--  M3  mouvements_caisse : lecture propriétaire + Direction.
--  M4  notifications : expéditeur tracé et non usurpable.
--  Rapports historiques (activity_reports, weekly_reports) : scopés à l'auteur.
-- =============================================================================

-- Supprime toutes les policies d'une table (noms historiques à encodage mixte).
CREATE OR REPLACE FUNCTION pg_temp.drop_all_policies(p_table text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = p_table LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, p_table);
  END LOOP;
END $$;

-- ─── C1. profiles ───────────────────────────────────────────────────────────
-- Restent : lecture (authenticated), modification de soi (colonnes sensibles
-- protégées par trg_prevent_privilege_escalation), écriture/suppression Direction.
-- Aucune policy INSERT : les profils sont créés par l'Edge Function create-user.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies
           WHERE schemaname = 'public' AND tablename = 'profiles'
             AND (policyname LIKE 'Activer tout%' OR (cmd = 'ALL' AND qual = 'true'))
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.profiles', r.policyname);
  END LOOP;
END $$;

-- ─── C2. Fonctions SECURITY DEFINER ─────────────────────────────────────────
-- Internes (appelées seulement par d'autres fonctions SECURITY DEFINER / service_role).
REVOKE EXECUTE ON FUNCTION public.pos_apply_magasin_delta(UUID, UUID, NUMERIC) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.calculer_echeances_caissier(UUID, DATE, DATE) FROM PUBLIC, anon, authenticated;
-- Réservées aux utilisateurs connectés.
REVOKE EXECUTE ON FUNCTION public.next_quote_number(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.next_quote_number(INTEGER) TO authenticated;
DO $$
BEGIN
  IF to_regprocedure('public.next_delivery_number(integer)') IS NOT NULL THEN
    EXECUTE 'REVOKE EXECUTE ON FUNCTION public.next_delivery_number(INTEGER) FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.next_delivery_number(INTEGER) TO authenticated';
  END IF;
END $$;

-- Devis : mêmes règles que la RLS de quotes (propriétaire ou Direction), qui
-- était contournée par cette fonction SECURITY DEFINER.
CREATE OR REPLACE FUNCTION public.upsert_quote_with_lines(p_quote jsonb, p_lines jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_quote_id UUID := (p_quote->>'id')::UUID;
  v_kept_ids UUID[];
  v_new_commercial UUID := NULLIF(p_quote->>'commercial_id', '')::UUID;
  v_existing_commercial UUID;
  v_exists BOOLEAN;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentification requise' USING ERRCODE = '42501';
  END IF;
  IF NOT public.is_director() THEN
    SELECT true, commercial_id INTO v_exists, v_existing_commercial FROM public.quotes WHERE id = v_quote_id;
    IF COALESCE(v_exists, false) AND v_existing_commercial IS NOT NULL AND v_existing_commercial <> auth.uid() THEN
      RAISE EXCEPTION 'Accès refusé : devis d''un autre commercial' USING ERRCODE = '42501';
    END IF;
    IF v_new_commercial IS NOT NULL AND v_new_commercial <> auth.uid() THEN
      RAISE EXCEPTION 'Accès refusé : attribution du devis à un autre commercial' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.quotes (
    id, quote_number, client_id, commercial_id, service_id, affaire_id,
    subject, subtotal, vat, total, status, date,
    valid_until, payment_terms, notes, signatory_name, signatory_role,
    style, accent_color, discount_percent, discount_amount, client_comment
  ) VALUES (
    v_quote_id,
    p_quote->>'quote_number',
    NULLIF(p_quote->>'client_id', '')::UUID,
    v_new_commercial,
    NULLIF(p_quote->>'service_id', '')::UUID,
    NULLIF(p_quote->>'affaire_id', '')::UUID,
    p_quote->>'subject',
    COALESCE((p_quote->>'subtotal')::NUMERIC, 0),
    COALESCE((p_quote->>'vat')::NUMERIC, 0),
    COALESCE((p_quote->>'total')::NUMERIC, 0),
    COALESCE(p_quote->>'status', 'Brouillon'),
    (p_quote->>'date')::DATE,
    NULLIF(p_quote->>'valid_until', '')::DATE,
    p_quote->>'payment_terms',
    p_quote->>'notes',
    p_quote->>'signatory_name',
    p_quote->>'signatory_role',
    p_quote->>'style',
    p_quote->>'accent_color',
    COALESCE((p_quote->>'discount_percent')::NUMERIC, 0),
    COALESCE((p_quote->>'discount_amount')::NUMERIC, 0),
    p_quote->>'client_comment'
  )
  ON CONFLICT (id) DO UPDATE SET
    quote_number = EXCLUDED.quote_number,
    client_id = EXCLUDED.client_id,
    commercial_id = EXCLUDED.commercial_id,
    service_id = EXCLUDED.service_id,
    affaire_id = EXCLUDED.affaire_id,
    subject = EXCLUDED.subject,
    subtotal = EXCLUDED.subtotal,
    vat = EXCLUDED.vat,
    total = EXCLUDED.total,
    status = EXCLUDED.status,
    date = EXCLUDED.date,
    valid_until = EXCLUDED.valid_until,
    payment_terms = EXCLUDED.payment_terms,
    notes = EXCLUDED.notes,
    signatory_name = EXCLUDED.signatory_name,
    signatory_role = EXCLUDED.signatory_role,
    style = EXCLUDED.style,
    accent_color = EXCLUDED.accent_color,
    discount_percent = EXCLUDED.discount_percent,
    discount_amount = EXCLUDED.discount_amount,
    client_comment = EXCLUDED.client_comment;

  -- Lignes : upsert puis suppression des lignes retirées (jamais de devis vide par échec partiel)
  SELECT COALESCE(array_agg((value->>'id')::UUID), '{}')
  INTO v_kept_ids
  FROM jsonb_array_elements(COALESCE(p_lines, '[]'::JSONB)) AS value
  WHERE value->>'id' IS NOT NULL AND value->>'id' <> '';

  INSERT INTO public.quote_lines (
    id, quote_id, prestation_id, description, quantity, unit,
    unit_price, discount_percent, cost_price, total
  )
  SELECT
    (value->>'id')::UUID,
    v_quote_id,
    NULLIF(value->>'prestation_id', '')::UUID,
    COALESCE(value->>'description', ''),
    COALESCE((value->>'quantity')::NUMERIC, 0),
    value->>'unit',
    COALESCE((value->>'unit_price')::NUMERIC, 0),
    COALESCE((value->>'discount_percent')::NUMERIC, 0),
    COALESCE((value->>'cost_price')::NUMERIC, 0),
    COALESCE((value->>'total')::NUMERIC, 0)
  FROM jsonb_array_elements(COALESCE(p_lines, '[]'::JSONB)) AS value
  ON CONFLICT (id) DO UPDATE SET
    prestation_id = EXCLUDED.prestation_id,
    description = EXCLUDED.description,
    quantity = EXCLUDED.quantity,
    unit = EXCLUDED.unit,
    unit_price = EXCLUDED.unit_price,
    discount_percent = EXCLUDED.discount_percent,
    cost_price = EXCLUDED.cost_price,
    total = EXCLUDED.total
  -- Une ligne d'un AUTRE devis n'est jamais déplacée vers celui-ci.
  WHERE public.quote_lines.quote_id = v_quote_id;

  DELETE FROM public.quote_lines
  WHERE quote_id = v_quote_id
    AND NOT (id = ANY (v_kept_ids));
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.upsert_quote_with_lines(jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_quote_with_lines(jsonb, jsonb) TO authenticated;

-- ─── C3. Référentiels et paramètres : lecture tous, écriture Direction ──────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['settings', 'services', 'prestations', 'categories'] LOOP
    PERFORM pg_temp.drop_all_policies(t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (true)', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (public.is_direction())', t || '_insert_direction', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (public.is_direction()) WITH CHECK (public.is_direction())', t || '_update_direction', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING (public.is_direction())', t || '_delete_direction', t);
  END LOOP;
END $$;

-- ─── C4. Documents CRM ──────────────────────────────────────────────────────
SELECT pg_temp.drop_all_policies('crm_documents');
CREATE POLICY crm_documents_read ON public.crm_documents FOR SELECT TO authenticated
  USING (public.is_direction() OR is_shared OR uploader_id IS NULL OR uploader_id = auth.uid());
CREATE POLICY crm_documents_insert ON public.crm_documents FOR INSERT TO authenticated
  WITH CHECK (public.is_direction() OR uploader_id IS NULL OR uploader_id = auth.uid());
CREATE POLICY crm_documents_update ON public.crm_documents FOR UPDATE TO authenticated
  USING (public.is_direction() OR uploader_id IS NULL OR uploader_id = auth.uid())
  WITH CHECK (public.is_direction() OR uploader_id IS NULL OR uploader_id = auth.uid());
CREATE POLICY crm_documents_delete ON public.crm_documents FOR DELETE TO authenticated
  USING (public.is_direction() OR uploader_id IS NULL OR uploader_id = auth.uid());

SELECT pg_temp.drop_all_policies('crm_folders');
CREATE POLICY crm_folders_read ON public.crm_folders FOR SELECT TO authenticated
  USING (public.is_direction() OR is_shared OR owner_id IS NULL OR owner_id = auth.uid());
CREATE POLICY crm_folders_insert ON public.crm_folders FOR INSERT TO authenticated
  WITH CHECK (public.is_direction() OR owner_id IS NULL OR owner_id = auth.uid());
CREATE POLICY crm_folders_update ON public.crm_folders FOR UPDATE TO authenticated
  USING (public.is_direction() OR owner_id IS NULL OR owner_id = auth.uid())
  WITH CHECK (public.is_direction() OR owner_id IS NULL OR owner_id = auth.uid());
CREATE POLICY crm_folders_delete ON public.crm_folders FOR DELETE TO authenticated
  USING (public.is_direction() OR owner_id IS NULL OR owner_id = auth.uid());

-- Stockage : chemin « <uploader>/<id>_<nom> » (ou « shared/... »). Les fichiers
-- historiques hors convention restent accessibles via leur fiche document.
DROP POLICY IF EXISTS "Acces complet aux documents pour utilisateurs authentifies" ON storage.objects;
DROP POLICY IF EXISTS crm_documents_storage_read ON storage.objects;
DROP POLICY IF EXISTS crm_documents_storage_insert ON storage.objects;
DROP POLICY IF EXISTS crm_documents_storage_update ON storage.objects;
DROP POLICY IF EXISTS crm_documents_storage_delete ON storage.objects;
CREATE POLICY crm_documents_storage_read ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'crm_documents' AND (
    public.is_direction()
    OR (storage.foldername(name))[1] = auth.uid()::text
    OR EXISTS (SELECT 1 FROM public.crm_documents d
               WHERE d.file_path = storage.objects.name
                 AND (d.is_shared OR d.uploader_id IS NULL OR d.uploader_id = auth.uid()))
  ));
CREATE POLICY crm_documents_storage_insert ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'crm_documents' AND (
    public.is_direction()
    OR (storage.foldername(name))[1] = auth.uid()::text
    OR (storage.foldername(name))[1] = 'shared'
  ));
CREATE POLICY crm_documents_storage_update ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'crm_documents' AND (
    public.is_direction()
    OR (storage.foldername(name))[1] = auth.uid()::text
    OR (storage.foldername(name))[1] = 'shared'
  ))
  WITH CHECK (bucket_id = 'crm_documents' AND (
    public.is_direction()
    OR (storage.foldername(name))[1] = auth.uid()::text
    OR (storage.foldername(name))[1] = 'shared'
  ));
CREATE POLICY crm_documents_storage_delete ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'crm_documents' AND (
    public.is_direction()
    OR (storage.foldername(name))[1] = auth.uid()::text
    OR EXISTS (SELECT 1 FROM public.crm_documents d
               WHERE d.file_path = storage.objects.name AND d.uploader_id = auth.uid())
  ));

-- ─── H2 + M2. Factures ──────────────────────────────────────────────────────
DROP POLICY IF EXISTS invoices_authenticated_insert ON public.invoices;
DROP POLICY IF EXISTS invoices_authenticated_select ON public.invoices;
DROP POLICY IF EXISTS invoices_scoped_select ON public.invoices;
DROP POLICY IF EXISTS invoices_owner_insert ON public.invoices;
-- Un upsert (chemin de modification du client) passe aussi par ce contrôle :
-- la Direction et le commercial propriétaire doivent pouvoir réenregistrer.
CREATE POLICY invoices_owner_insert ON public.invoices FOR INSERT TO authenticated
  WITH CHECK (public.is_director() OR created_by = auth.uid() OR commercial_id = auth.uid());
CREATE POLICY invoices_scoped_select ON public.invoices FOR SELECT TO authenticated
  USING (
    public.is_director()
    OR created_by = auth.uid()
    OR commercial_id = auth.uid()
    OR (public.get_auth_role() = 'Responsable' AND service_id IS NOT NULL AND service_id = public.get_auth_service_id())
  );

DROP POLICY IF EXISTS invoice_items_authenticated_select ON public.invoice_items;
DROP POLICY IF EXISTS invoice_items_scoped_select ON public.invoice_items;
CREATE POLICY invoice_items_scoped_select ON public.invoice_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_items.invoice_id));

DROP POLICY IF EXISTS invoice_payments_authenticated_select ON public.invoice_payments;
DROP POLICY IF EXISTS invoice_payments_scoped_select ON public.invoice_payments;
CREATE POLICY invoice_payments_scoped_select ON public.invoice_payments FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = invoice_payments.invoice_id));

-- Devis : les Responsables voient ceux de leur service (lecture seule).
DROP POLICY IF EXISTS quotes_select_service_manager ON public.quotes;
CREATE POLICY quotes_select_service_manager ON public.quotes FOR SELECT TO authenticated
  USING (public.get_auth_role() = 'Responsable' AND service_id IS NOT NULL AND service_id = public.get_auth_service_id());
DROP POLICY IF EXISTS quote_lines_select_service_manager ON public.quote_lines;
CREATE POLICY quote_lines_select_service_manager ON public.quote_lines FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.quotes q WHERE q.id = quote_lines.quote_id));

-- ─── H4. Montants des factures tenus par le serveur ─────────────────────────
-- Reste à payer et statut dérivés à chaque écriture (sauf ANNULÉE / BROUILLON,
-- statuts manuels). Même règle que computeInvoiceStatus côté client.
CREATE OR REPLACE FUNCTION public.invoices_derive_amounts()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  NEW.amount_paid := GREATEST(0, COALESCE(NEW.amount_paid, 0));
  NEW.remaining_amount := GREATEST(0, COALESCE(NEW.total_amount, 0) - NEW.amount_paid);
  IF COALESCE(NEW.status, '') NOT IN ('ANNULÉE', 'BROUILLON') THEN
    NEW.status := CASE
      WHEN COALESCE(NEW.total_amount, 0) > 0 AND NEW.amount_paid >= NEW.total_amount THEN 'PAYÉE'
      WHEN NEW.amount_paid > 0 THEN 'PARTIELLEMENT_PAYÉE'
      WHEN NEW.due_date IS NOT NULL AND NEW.due_date < CURRENT_DATE THEN 'EN_RETARD'
      ELSE 'ÉMISE'
    END;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_invoices_derive_amounts ON public.invoices;
CREATE TRIGGER trg_invoices_derive_amounts
  BEFORE INSERT OR UPDATE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.invoices_derive_amounts();

-- Règlements : incrément atomique (verrou de ligne) au lieu d'un instantané
-- client. Un rejeu (upsert du même règlement) a un delta nul : idempotent.
-- SECURITY DEFINER : le règlement a déjà passé sa propre RLS.
CREATE OR REPLACE FUNCTION public.invoice_payments_sync_invoice()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_invoice uuid := COALESCE(NEW.invoice_id, OLD.invoice_id);
  v_delta numeric := 0;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_delta := COALESCE(NEW.amount, 0);
  ELSIF TG_OP = 'DELETE' THEN
    v_delta := -COALESCE(OLD.amount, 0);
  ELSE
    IF NEW.invoice_id IS DISTINCT FROM OLD.invoice_id THEN
      UPDATE public.invoices SET amount_paid = GREATEST(0, COALESCE(amount_paid, 0) - COALESCE(OLD.amount, 0))
       WHERE id = OLD.invoice_id;
      v_delta := COALESCE(NEW.amount, 0);
    ELSE
      v_delta := COALESCE(NEW.amount, 0) - COALESCE(OLD.amount, 0);
    END IF;
  END IF;

  UPDATE public.invoices i
     SET amount_paid = GREATEST(0, COALESCE(i.amount_paid, 0) + v_delta),
         payment_date = COALESCE(
           (SELECT max(p.payment_date) FROM public.invoice_payments p WHERE p.invoice_id = v_invoice),
           CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE i.payment_date END),
         updated_at = now()
   WHERE i.id = v_invoice;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION public.invoice_payments_sync_invoice() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_invoice_payments_sync_invoice ON public.invoice_payments;
CREATE TRIGGER trg_invoice_payments_sync_invoice
  AFTER INSERT OR UPDATE OR DELETE ON public.invoice_payments
  FOR EACH ROW EXECUTE FUNCTION public.invoice_payments_sync_invoice();

-- Statuts figés depuis l'échéance (ÉMISE échue → EN_RETARD) : recalcul unique.
UPDATE public.invoices SET status = status
 WHERE status = 'ÉMISE' AND due_date < CURRENT_DATE AND COALESCE(remaining_amount, 0) > 0;

-- ─── H5. Ventes (circuit historique) et commissions ─────────────────────────
SELECT pg_temp.drop_all_policies('ventes');
CREATE POLICY ventes_read ON public.ventes FOR SELECT TO authenticated
  USING (public.can_access_vente(id));
CREATE POLICY ventes_insert ON public.ventes FOR INSERT TO authenticated
  WITH CHECK (public.is_director() OR commercial_id = auth.uid());
CREATE POLICY ventes_update ON public.ventes FOR UPDATE TO authenticated
  USING (public.is_director() OR commercial_id = auth.uid())
  WITH CHECK (public.is_director() OR commercial_id = auth.uid());
CREATE POLICY ventes_delete ON public.ventes FOR DELETE TO authenticated
  USING (public.is_director());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vente_lines', 'vente_echeances'] LOOP
    PERFORM pg_temp.drop_all_policies(t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.can_access_vente(vente_id))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (EXISTS (SELECT 1 FROM public.ventes v WHERE v.id = vente_id AND (public.is_director() OR v.commercial_id = auth.uid())))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (EXISTS (SELECT 1 FROM public.ventes v WHERE v.id = vente_id AND (public.is_director() OR v.commercial_id = auth.uid()))) WITH CHECK (EXISTS (SELECT 1 FROM public.ventes v WHERE v.id = vente_id AND (public.is_director() OR v.commercial_id = auth.uid())))', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING (EXISTS (SELECT 1 FROM public.ventes v WHERE v.id = vente_id AND (public.is_director() OR v.commercial_id = auth.uid())))', t || '_delete', t);
  END LOOP;
END $$;

SELECT pg_temp.drop_all_policies('commissions');
CREATE POLICY commissions_read ON public.commissions FOR SELECT TO authenticated
  USING (
    public.is_director()
    OR commercial_id = auth.uid()
    OR (public.get_auth_role() = 'Responsable' AND service_id IS NOT NULL AND service_id = public.get_auth_service_id())
  );
CREATE POLICY commissions_insert ON public.commissions FOR INSERT TO authenticated
  WITH CHECK (public.is_director() OR commercial_id = auth.uid());
-- Validation / paiement d'une commission : Direction uniquement.
CREATE POLICY commissions_update ON public.commissions FOR UPDATE TO authenticated
  USING (public.is_director()) WITH CHECK (public.is_director());
CREATE POLICY commissions_delete ON public.commissions FOR DELETE TO authenticated
  USING (public.is_director());

-- ─── M3. Mouvements de caisse CRM : lecture propriétaire + Direction ────────
DROP POLICY IF EXISTS crm_select_mouvements_caisse ON public.mouvements_caisse;
CREATE POLICY crm_select_mouvements_caisse ON public.mouvements_caisse FOR SELECT TO authenticated
  USING (public.is_direction() OR cree_par = auth.uid()::text);

-- ─── M4. Notifications : expéditeur tracé, non usurpable ────────────────────
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS sender_id UUID DEFAULT auth.uid();
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT policyname FROM pg_policies
           WHERE schemaname = 'public' AND tablename = 'notifications' AND cmd = 'INSERT'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.notifications', r.policyname);
  END LOOP;
END $$;
CREATE POLICY notifications_insert_sender ON public.notifications FOR INSERT TO authenticated
  WITH CHECK (sender_id = auth.uid());

-- ─── Rapports historiques : auteur, Responsables et Direction ───────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['activity_reports', 'weekly_reports'] LOOP
    PERFORM pg_temp.drop_all_policies(t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (author_id = auth.uid() OR public.is_direction() OR public.get_auth_role() = ''Responsable'')', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (author_id = auth.uid())', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (author_id = auth.uid() OR public.is_direction()) WITH CHECK (author_id = auth.uid() OR public.is_direction())', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING (author_id = auth.uid() OR public.is_direction())', t || '_delete', t);
  END LOOP;
END $$;
