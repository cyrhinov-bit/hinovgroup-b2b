-- ════════════════════════════════════════════════════════════════════════════
-- Commissions sur factures (suivi factures)
--   • commission = montant fixé sur la facture (Direction uniquement)
--   • bénéficiaire = invoices.commercial_id (compte utilisateur obligatoire)
--   • acquise au prorata de l'encaissé : commission × payé / total
--   • paiements par la Direction via pay_invoice_commissions() (atomique)
--   • facture annulée après paiement : le trop-perçu est retenu sur les
--     commissions suivantes (solde négatif du bénéficiaire)
-- ════════════════════════════════════════════════════════════════════════════

-- ─── 1. Reprise des données ────────────────────────────────────────────────
-- Factures importées avec un simple nom texte « Yacouba  OUATTARA » : rattachées
-- au compte du Directeur (décision : commissions de la Direction avec compte).
UPDATE public.invoices
   SET commercial_id = '5772b672-7dda-40fd-88ab-481b3c2a130a',
       commercial_nom = 'Yacouba OUATTARA'
 WHERE commercial_id IS NULL
   AND lower(regexp_replace(trim(coalesce(commercial_nom, '')), '\s+', ' ', 'g')) = 'yacouba ouattara';

-- Taux incohérent avec un montant nul (FAC-2026-06-6182 : 10 % pour 0 F).
UPDATE public.invoices SET commission_rate = 0
 WHERE commission_amount = 0 AND commission_rate <> 0;

-- ─── 2. Garde serveur sur les champs de commission ─────────────────────────
-- Seule la Direction fixe le montant, le taux et le bénéficiaire d'une
-- commission. Pour les autres comptes, les valeurs sont neutralisées
-- (création : 0 ; modification : valeurs d'origine conservées) plutôt que
-- refusées, pour ne pas bloquer en erreur les files de synchronisation.
CREATE OR REPLACE FUNCTION public.invoices_guard_commission()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_trusted boolean := current_user IN ('postgres', 'service_role', 'supabase_admin')
                       OR auth.uid() IS NULL OR public.is_direction();
BEGIN
  IF NOT v_trusted THEN
    IF TG_OP = 'INSERT' THEN
      NEW.commission_amount := 0;
      NEW.commission_rate := 0;
    ELSE
      NEW.commission_amount := OLD.commission_amount;
      NEW.commission_rate := OLD.commission_rate;
      NEW.commercial_id := OLD.commercial_id;
      NEW.commercial_nom := OLD.commercial_nom;
    END IF;
  END IF;

  NEW.commission_amount := GREATEST(0, COALESCE(NEW.commission_amount, 0));
  NEW.gross_margin := GREATEST(0, COALESCE(NEW.total_amount, 0) - COALESCE(NEW.cost_amount, 0));
  NEW.hinov_margin := GREATEST(0, NEW.gross_margin - NEW.commission_amount);
  -- Taux d'affichage (2 décimales) dérivé du montant : le montant saisi fait foi.
  NEW.commission_rate := CASE WHEN NEW.gross_margin > 0
    THEN round(NEW.commission_amount * 100 / NEW.gross_margin, 2) ELSE 0 END;

  IF NEW.commission_amount > 0 AND NEW.commercial_id IS NULL THEN
    RAISE EXCEPTION 'Commission sans bénéficiaire : choisissez le commercial de la facture.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_invoices_guard_commission ON public.invoices;
CREATE TRIGGER trg_invoices_guard_commission
  BEFORE INSERT OR UPDATE ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.invoices_guard_commission();

-- Recalcul des taux existants au nouveau format (montant inchangé).
UPDATE public.invoices SET commission_amount = commission_amount;

-- ─── 3. Paiements de commissions ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.commission_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  beneficiary_id uuid NOT NULL REFERENCES public.profiles(id),
  amount numeric NOT NULL CHECK (amount > 0),
  method text NOT NULL DEFAULT 'ESPECES',
  payment_date date NOT NULL DEFAULT CURRENT_DATE,
  reference text,
  notes text,
  paid_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  mouvement_caisse_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS commission_payouts_beneficiary_idx ON public.commission_payouts (beneficiary_id, payment_date DESC);

CREATE TABLE IF NOT EXISTS public.commission_payout_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id uuid NOT NULL REFERENCES public.commission_payouts(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES public.invoices(id) ON DELETE RESTRICT,
  amount numeric NOT NULL CHECK (amount > 0)
);
CREATE INDEX IF NOT EXISTS commission_payout_lines_invoice_idx ON public.commission_payout_lines (invoice_id);
CREATE INDEX IF NOT EXISTS commission_payout_lines_payout_idx ON public.commission_payout_lines (payout_id);

ALTER TABLE public.commission_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commission_payout_lines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.commission_payouts, public.commission_payout_lines FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.commission_payouts, public.commission_payout_lines FROM authenticated;
GRANT SELECT ON public.commission_payouts, public.commission_payout_lines TO authenticated;

DROP POLICY IF EXISTS commission_payouts_read ON public.commission_payouts;
CREATE POLICY commission_payouts_read ON public.commission_payouts FOR SELECT TO authenticated
  USING (public.is_direction() OR beneficiary_id = auth.uid());
DROP POLICY IF EXISTS commission_payout_lines_read ON public.commission_payout_lines;
CREATE POLICY commission_payout_lines_read ON public.commission_payout_lines FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.commission_payouts p
                  WHERE p.id = commission_payout_lines.payout_id
                    AND (public.is_direction() OR p.beneficiary_id = auth.uid())));
-- Écritures uniquement via les fonctions ci-dessous (aucune politique INSERT/UPDATE/DELETE).

-- ─── 4. Vue des commissions par facture ────────────────────────────────────
CREATE OR REPLACE VIEW public.invoice_commissions WITH (security_invoker = true) AS
WITH paid AS (
  SELECT invoice_id, sum(amount) AS paid_amount FROM public.commission_payout_lines GROUP BY invoice_id
), base AS (
  SELECT i.id AS invoice_id, i.invoice_number, i.client_nom, i.commercial_id AS beneficiary_id,
         i.service_id, i.period_year, i.period_month, i.issue_date, i.status AS invoice_status,
         i.total_amount, i.amount_paid AS invoice_paid, i.gross_margin, i.commission_rate,
         i.commission_amount,
         CASE WHEN i.status = 'ANNULÉE' THEN 0 ELSE i.commission_amount END AS due_amount,
         CASE WHEN i.status = 'ANNULÉE' OR COALESCE(i.total_amount, 0) <= 0 THEN 0
              ELSE round(i.commission_amount * LEAST(COALESCE(i.amount_paid, 0), i.total_amount) / i.total_amount)
         END AS earned_amount,
         COALESCE(p.paid_amount, 0) AS paid_amount
    FROM public.invoices i
    LEFT JOIN paid p ON p.invoice_id = i.id
   WHERE (i.commission_amount > 0 OR p.paid_amount > 0)
     AND i.commercial_id IS NOT NULL
     AND (public.is_direction() OR i.commercial_id = auth.uid())
)
SELECT b.*,
       b.earned_amount - b.paid_amount AS balance,
       CASE
         WHEN b.earned_amount - b.paid_amount < 0 THEN 'A_RETENIR'
         WHEN b.invoice_status = 'ANNULÉE' THEN 'ANNULEE'
         WHEN b.due_amount > 0 AND b.paid_amount >= b.due_amount THEN 'PAYEE'
         WHEN b.earned_amount > b.paid_amount THEN 'ACQUISE'
         WHEN b.paid_amount > 0 THEN 'PARTIELLE'
         ELSE 'A_VENIR'
       END AS commission_status
  FROM base b;

REVOKE ALL ON public.invoice_commissions FROM anon;
GRANT SELECT ON public.invoice_commissions TO authenticated;

-- ─── 5. Paiement (Direction) ───────────────────────────────────────────────
-- Montant réparti sur les commissions acquises non payées (plus anciennes
-- d'abord, ou uniquement sur p_invoice_ids). Plafonné au solde net du
-- bénéficiaire (les retenues d'annulation viennent en déduction).
CREATE OR REPLACE FUNCTION public.pay_invoice_commissions(
  p_beneficiary uuid,
  p_amount numeric,
  p_method text DEFAULT 'ESPECES',
  p_payment_date date DEFAULT CURRENT_DATE,
  p_reference text DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_invoice_ids uuid[] DEFAULT NULL,
  p_record_cash boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_payout uuid := gen_random_uuid();
  v_net numeric;
  v_available numeric;
  v_left numeric;
  v_part numeric;
  v_name text;
  v_payer_name text;
  v_mvt text;
  r record;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_direction() THEN
    RAISE EXCEPTION 'Accès refusé : seul la Direction peut payer des commissions.' USING ERRCODE = '42501';
  END IF;
  p_amount := round(COALESCE(p_amount, 0));
  IF p_amount <= 0 THEN
    RAISE EXCEPTION 'Montant de paiement invalide.' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('commission_payout:' || p_beneficiary::text));

  CREATE TEMP TABLE _items ON COMMIT DROP AS
  SELECT i.id AS invoice_id, i.issue_date, i.created_at,
         (CASE WHEN i.status = 'ANNULÉE' OR COALESCE(i.total_amount, 0) <= 0 THEN 0
               ELSE round(i.commission_amount * LEAST(COALESCE(i.amount_paid, 0), i.total_amount) / i.total_amount) END)
         - COALESCE((SELECT sum(l.amount) FROM public.commission_payout_lines l WHERE l.invoice_id = i.id), 0) AS remaining
    FROM public.invoices i
   WHERE i.commercial_id = p_beneficiary;

  SELECT COALESCE(sum(remaining), 0) INTO v_net FROM _items;
  SELECT COALESCE(sum(remaining), 0) INTO v_available FROM _items
   WHERE remaining > 0 AND (p_invoice_ids IS NULL OR invoice_id = ANY (p_invoice_ids));

  IF p_amount > LEAST(v_net, v_available) THEN
    RAISE EXCEPTION 'Montant supérieur aux commissions acquises restant à payer (% F).', GREATEST(0, LEAST(v_net, v_available))
      USING ERRCODE = '22023';
  END IF;

  SELECT name INTO v_name FROM public.profiles WHERE id = p_beneficiary;
  SELECT name INTO v_payer_name FROM public.profiles WHERE id = auth.uid();

  IF p_record_cash THEN
    v_mvt := gen_random_uuid()::text;
    INSERT INTO public.mouvements_caisse (id, type, categorie, montant, date_mouvement, mode_reglement, motif,
                                          module_code, beneficiaire_emetteur, reference_piece, cree_par, cree_par_nom, created_at)
    VALUES (v_mvt, 'SORTIE', 'COMMISSION', p_amount, p_payment_date::text, COALESCE(p_method, 'ESPECES'),
            'Règlement commissions factures - ' || COALESCE(v_name, ''), 'COMMISSIONS', v_name,
            COALESCE(p_reference, 'COMM-' || left(v_payout::text, 8)), auth.uid()::text, v_payer_name, now());
  END IF;

  INSERT INTO public.commission_payouts (id, beneficiary_id, amount, method, payment_date, reference, notes, paid_by, mouvement_caisse_id)
  VALUES (v_payout, p_beneficiary, p_amount, COALESCE(p_method, 'ESPECES'), COALESCE(p_payment_date, CURRENT_DATE),
          NULLIF(trim(COALESCE(p_reference, '')), ''), NULLIF(trim(COALESCE(p_notes, '')), ''), auth.uid(), v_mvt);

  v_left := p_amount;
  FOR r IN SELECT * FROM _items
            WHERE remaining > 0 AND (p_invoice_ids IS NULL OR invoice_id = ANY (p_invoice_ids))
            ORDER BY issue_date NULLS LAST, created_at, invoice_id LOOP
    EXIT WHEN v_left <= 0;
    v_part := LEAST(v_left, r.remaining);
    INSERT INTO public.commission_payout_lines (payout_id, invoice_id, amount) VALUES (v_payout, r.invoice_id, v_part);
    v_left := v_left - v_part;
  END LOOP;

  INSERT INTO public.notifications (id, user_id, title, message, type, link, sender_id, is_read)
  VALUES (gen_random_uuid(), p_beneficiary, 'Commission payée',
          'Un paiement de ' || replace(to_char(p_amount, 'FM999G999G999'), ',', ' ') || ' F de commissions vous a été versé.',
          'info', '/crm/commissions', auth.uid(), false);

  RETURN v_payout;
END $$;

-- Annulation d'un paiement saisi par erreur (Direction) : supprime le paiement,
-- ses lignes et la sortie de caisse associée.
CREATE OR REPLACE FUNCTION public.cancel_commission_payout(p_payout uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_mvt text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_direction() THEN
    RAISE EXCEPTION 'Accès refusé : seul la Direction peut annuler un paiement de commission.' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.commission_payouts WHERE id = p_payout RETURNING mouvement_caisse_id INTO v_mvt;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Paiement introuvable.' USING ERRCODE = 'P0002';
  END IF;
  IF v_mvt IS NOT NULL THEN
    DELETE FROM public.mouvements_caisse WHERE id = v_mvt;
  END IF;
END $$;

REVOKE EXECUTE ON FUNCTION public.pay_invoice_commissions(uuid, numeric, text, date, text, text, uuid[], boolean) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.cancel_commission_payout(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.invoices_guard_commission() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay_invoice_commissions(uuid, numeric, text, date, text, text, uuid[], boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_commission_payout(uuid) TO authenticated;
