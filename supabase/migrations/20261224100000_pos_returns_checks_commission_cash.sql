-- 1. Retours POS : les contraintes de statut et de type contenaient du texte
--    doublement encodé (« TraitÃ© », « Retour avec Ã©change »). Les valeurs
--    envoyées par l'application (« Traité », « Retour avec échange ») étaient
--    refusées : aucun retour n'a jamais été enregistré sur le serveur (table vide).
ALTER TABLE public.pos_returns DROP CONSTRAINT IF EXISTS pos_returns_status_check;
ALTER TABLE public.pos_returns ADD CONSTRAINT pos_returns_status_check
  CHECK (status = ANY (ARRAY['En attente', 'Traité', 'Annulé']));
ALTER TABLE public.pos_returns DROP CONSTRAINT IF EXISTS pos_returns_type_check;
ALTER TABLE public.pos_returns ADD CONSTRAINT pos_returns_type_check
  CHECK (type = ANY (ARRAY['Retour simple', 'Retour avec échange']));

-- 2. Paiement des commissions : une sortie de caisse ne peut plus dépasser le
--    solde de la caisse de la personne qui paie (contrôle retiré par erreur en
--    20261216100000). Le paiement sans sortie de caisse reste possible.
CREATE OR REPLACE FUNCTION public.pay_invoice_commissions(p_beneficiary uuid, p_amount numeric, p_method text DEFAULT 'ESPECES'::text, p_payment_date date DEFAULT CURRENT_DATE, p_reference text DEFAULT NULL::text, p_notes text DEFAULT NULL::text, p_invoice_ids uuid[] DEFAULT NULL::uuid[], p_record_cash boolean DEFAULT false)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_payout uuid := gen_random_uuid();
  v_net numeric;
  v_available numeric;
  v_left numeric;
  v_part numeric;
  v_name text;
  v_payer_name text;
  v_mvt text;
  v_cash numeric;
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

  DROP TABLE IF EXISTS _items;  -- appel répété dans une même transaction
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
    -- Provision : la sortie est inscrite dans la caisse de la personne qui paie ;
    -- elle ne peut pas la rendre négative (même règle que l'écran Caisse).
    PERFORM pg_advisory_xact_lock(hashtext('caisse_crm:' || auth.uid()::text));
    SELECT COALESCE(sum(CASE WHEN type = 'ENTREE' THEN montant WHEN type = 'SORTIE' THEN -montant ELSE 0 END), 0)
      INTO v_cash
      FROM public.mouvements_caisse
     WHERE cree_par = auth.uid()::text;
    IF p_amount > v_cash THEN
      RAISE EXCEPTION 'Provision insuffisante : le solde de votre caisse est de % F. Enregistrez d''abord l''entrée de fonds, ou payez sans sortie de caisse (virement, Mobile Money).',
        replace(to_char(v_cash, 'FM999G999G999G990'), ',', ' ')
        USING ERRCODE = '22023';
    END IF;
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
END $function$;
