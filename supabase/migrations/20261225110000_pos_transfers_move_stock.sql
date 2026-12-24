-- Transferts entre boutiques qui déplacent réellement le stock (décision de l'utilisateur, 24/12/2026).
--
-- Modèle de stock par boutique (aucune donnée existante modifiée) :
--  - pos_products.quantity reste le stock total en boutique, utilisé par toutes les opérations actuelles
--    (ventes, retours, approvisionnements, inventaires) ;
--  - les boutiques secondaires ont leur stock dans pos_stock_magasin ;
--  - la boutique principale (is_default) n'a pas de lignes : son stock est le total moins le stock
--    des boutiques secondaires. Les éventuelles lignes de la boutique principale sont ignorées.
--  - un transfert expédié sort la marchandise de la boutique de départ (total diminué : elle est
--    « en transit », non vendable) ; la réception l'ajoute à la boutique d'arrivée ; l'annulation
--    d'un transfert expédié la remet dans la boutique de départ.
--
-- Les écritures passent par trois fonctions atomiques réservées à la Direction et à la Gérance
-- (mêmes rôles que les règles actuelles de pos_stock_transfers). Migration additive.
-- Retour arrière : DROP FUNCTION des cinq fonctions ci-dessous.

CREATE OR REPLACE FUNCTION public.pos_transfer_manager()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.active IS TRUE
      AND p.role IN ('SuperAdmin', 'Directeur', 'Directeur adjoint', 'Gerant')
  );
$function$;

-- Stock disponible de chaque produit stocké dans une boutique.
CREATE OR REPLACE FUNCTION public.pos_store_stock(p_magasin_id uuid)
RETURNS TABLE (product_id uuid, quantity numeric)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_default boolean;
BEGIN
  IF NOT public.pos_user_can_operate() THEN
    RAISE EXCEPTION 'Accès POS refusé' USING ERRCODE = '42501';
  END IF;
  SELECT m.is_default INTO v_default FROM public.pos_magasins m WHERE m.id = p_magasin_id;
  IF v_default IS NULL THEN
    RAISE EXCEPTION 'Boutique introuvable.' USING ERRCODE = 'P0002';
  END IF;
  IF v_default THEN
    RETURN QUERY
      SELECT p.id, GREATEST(0, COALESCE(p.quantity, 0) - COALESCE((
               SELECT sum(s.quantite_stock) FROM public.pos_stock_magasin s
               JOIN public.pos_magasins m ON m.id = s.magasin_id AND m.is_default IS NOT TRUE
               WHERE s.product_id = p.id), 0))::numeric
      FROM public.pos_products p
      WHERE p.family IS DISTINCT FROM 'Service';
  ELSE
    RETURN QUERY
      SELECT s.product_id, sum(GREATEST(0, COALESCE(s.quantite_stock, 0)))::numeric
      FROM public.pos_stock_magasin s
      WHERE s.magasin_id = p_magasin_id
      GROUP BY s.product_id;
  END IF;
END;
$function$;

-- Ajoute (ou retire) une quantité au stock d'une boutique, total compris. Usage interne.
CREATE OR REPLACE FUNCTION public.pos_store_move(
  p_magasin_id uuid, p_product_id uuid, p_delta numeric, p_op_id text,
  p_reference text, p_notes text, p_author text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_default boolean;
  v_row uuid;
BEGIN
  SELECT is_default INTO v_default FROM public.pos_magasins WHERE id = p_magasin_id;
  INSERT INTO public.pos_stock_ops (op_id, product_id, delta, magasin_id)
  VALUES (p_op_id, p_product_id, p_delta, p_magasin_id)
  ON CONFLICT (op_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN; -- déjà appliqué
  END IF;
  UPDATE public.pos_products SET quantity = GREATEST(0, COALESCE(quantity, 0) + p_delta), updated_at = now()
  WHERE id = p_product_id;
  IF v_default IS NOT TRUE THEN
    SELECT id INTO v_row FROM public.pos_stock_magasin
    WHERE magasin_id = p_magasin_id AND product_id = p_product_id
    ORDER BY created_at NULLS LAST LIMIT 1 FOR UPDATE;
    IF v_row IS NULL THEN
      INSERT INTO public.pos_stock_magasin (id, magasin_id, product_id, quantite_stock, quantite_reserve, seuil_alerte)
      VALUES (gen_random_uuid(), p_magasin_id, p_product_id, GREATEST(0, p_delta), 0, 5);
    ELSE
      UPDATE public.pos_stock_magasin SET quantite_stock = GREATEST(0, COALESCE(quantite_stock, 0) + p_delta), updated_at = now()
      WHERE id = v_row;
    END IF;
  END IF;
  INSERT INTO public.pos_stock_movements (id, product_id, type, quantity, reference, date, created_by, notes, magasin_id)
  VALUES (gen_random_uuid(), p_product_id, 'Transfert', p_delta, p_reference, now(), p_author, p_notes, p_magasin_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_pos_stock_transfer(
  p_source uuid, p_dest uuid, p_lines jsonb, p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_src public.pos_magasins%ROWTYPE;
  v_dst public.pos_magasins%ROWTYPE;
  v_id uuid := gen_random_uuid();
  v_number text;
  v_author text;
  v_lines jsonb := '[]'::jsonb;
  v_avail numeric;
  r record;
BEGIN
  IF NOT public.pos_transfer_manager() THEN
    RAISE EXCEPTION 'Transferts réservés à la Direction et à la Gérance.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_src FROM public.pos_magasins WHERE id = p_source;
  SELECT * INTO v_dst FROM public.pos_magasins WHERE id = p_dest;
  IF v_src.id IS NULL OR v_dst.id IS NULL THEN
    RAISE EXCEPTION 'Boutique introuvable.' USING ERRCODE = 'P0002';
  END IF;
  IF p_source = p_dest THEN
    RAISE EXCEPTION 'La boutique de départ et la boutique d’arrivée doivent être différentes.' USING ERRCODE = '22023';
  END IF;
  IF v_src.actif IS FALSE OR v_dst.actif IS FALSE THEN
    RAISE EXCEPTION 'Une des deux boutiques est désactivée.' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'Ajoutez au moins un article à transférer.' USING ERRCODE = '22023';
  END IF;
  SELECT name INTO v_author FROM public.profiles WHERE id = auth.uid();

  -- Lignes regroupées par produit, produits verrouillés dans un ordre stable.
  FOR r IN
    SELECT (l->>'productId')::uuid AS pid, sum((l->>'quantity')::numeric) AS qty
    FROM jsonb_array_elements(p_lines) l
    GROUP BY 1 ORDER BY 1
  LOOP
    IF r.qty IS NULL OR r.qty <= 0 OR r.qty <> trunc(r.qty) THEN
      RAISE EXCEPTION 'Quantité invalide (nombre entier, au moins 1).' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM public.pos_products WHERE id = r.pid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Produit introuvable dans le catalogue.' USING ERRCODE = 'P0002';
    END IF;
  END LOOP;

  FOR r IN
    SELECT p.id AS pid, p.name, p.reference, p.family, sum((l->>'quantity')::numeric) AS qty
    FROM jsonb_array_elements(p_lines) l
    JOIN public.pos_products p ON p.id = (l->>'productId')::uuid
    GROUP BY p.id, p.name, p.reference, p.family ORDER BY p.id
  LOOP
    IF r.family = 'Service' THEN
      RAISE EXCEPTION 'Un service ne se transfère pas : « % ».', r.name USING ERRCODE = '22023';
    END IF;
    SELECT s.quantity INTO v_avail FROM public.pos_store_stock(p_source) s WHERE s.product_id = r.pid;
    IF COALESCE(v_avail, 0) < r.qty THEN
      RAISE EXCEPTION 'Stock insuffisant dans « % » pour « % » : disponible %, demandé %.',
        v_src.nom, r.name, COALESCE(v_avail, 0)::bigint, r.qty::bigint USING ERRCODE = 'P0001';
    END IF;
    v_lines := v_lines || jsonb_build_object('id', r.pid, 'productId', r.pid, 'productName', r.name, 'reference', r.reference, 'quantity', r.qty);
  END LOOP;

  -- Numéro au format actuel (TRF- + 6 chiffres), nouvel essai en cas de collision.
  FOR i IN 1..10 LOOP
    v_number := 'TRF-' || lpad((floor(random() * 1000000))::int::text, 6, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.pos_stock_transfers WHERE transfer_number = v_number);
  END LOOP;

  INSERT INTO public.pos_stock_transfers (id, transfer_number, magasin_source_id, magasin_dest_id, status, shipped_by, shipped_at, notes, lines)
  VALUES (v_id, v_number, p_source, p_dest, 'Expédié', auth.uid(), now(), NULLIF(trim(COALESCE(p_notes, '')), ''), v_lines);

  FOR r IN SELECT (l->>'productId')::uuid AS pid, (l->>'quantity')::numeric AS qty FROM jsonb_array_elements(v_lines) l LOOP
    PERFORM public.pos_store_move(p_source, r.pid, -r.qty, 'trf-ship:' || v_id || ':' || r.pid,
      v_number, 'Expédition vers « ' || v_dst.nom || ' »', v_author);
  END LOOP;

  RETURN jsonb_build_object('id', v_id, 'transfer_number', v_number);
END;
$function$;

CREATE OR REPLACE FUNCTION public.receive_pos_stock_transfer(p_transfer uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_t public.pos_stock_transfers%ROWTYPE;
  v_src text;
  v_author text;
  r record;
BEGIN
  IF NOT public.pos_transfer_manager() THEN
    RAISE EXCEPTION 'Transferts réservés à la Direction et à la Gérance.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_t FROM public.pos_stock_transfers WHERE id = p_transfer FOR UPDATE;
  IF v_t.id IS NULL THEN
    RAISE EXCEPTION 'Bon de transfert introuvable.' USING ERRCODE = 'P0002';
  END IF;
  IF v_t.status <> 'Expédié' THEN
    RAISE EXCEPTION 'Le bon % est « % » : seul un bon expédié peut être réceptionné.', v_t.transfer_number, v_t.status USING ERRCODE = 'P0001';
  END IF;
  SELECT nom INTO v_src FROM public.pos_magasins WHERE id = v_t.magasin_source_id;
  SELECT name INTO v_author FROM public.profiles WHERE id = auth.uid();
  FOR r IN SELECT (l->>'productId')::uuid AS pid, (l->>'quantity')::numeric AS qty, l->>'productName' AS pname
           FROM jsonb_array_elements(v_t.lines) l ORDER BY 1 LOOP
    PERFORM 1 FROM public.pos_products WHERE id = r.pid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Produit « % » introuvable (supprimé ou fusionné) : réception impossible.', r.pname USING ERRCODE = 'P0002';
    END IF;
    PERFORM public.pos_store_move(v_t.magasin_dest_id, r.pid, r.qty, 'trf-recv:' || v_t.id || ':' || r.pid,
      v_t.transfer_number, 'Réception depuis « ' || v_src || ' »', v_author);
  END LOOP;
  UPDATE public.pos_stock_transfers
     SET status = 'Réceptionné', received_by = auth.uid(), received_at = now(), updated_at = now()
   WHERE id = p_transfer;
  RETURN jsonb_build_object('transfer_number', v_t.transfer_number);
END;
$function$;

CREATE OR REPLACE FUNCTION public.cancel_pos_stock_transfer(p_transfer uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_t public.pos_stock_transfers%ROWTYPE;
  v_author text;
  r record;
BEGIN
  IF NOT public.pos_transfer_manager() THEN
    RAISE EXCEPTION 'Transferts réservés à la Direction et à la Gérance.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_t FROM public.pos_stock_transfers WHERE id = p_transfer FOR UPDATE;
  IF v_t.id IS NULL THEN
    RAISE EXCEPTION 'Bon de transfert introuvable.' USING ERRCODE = 'P0002';
  END IF;
  IF v_t.status <> 'Expédié' THEN
    RAISE EXCEPTION 'Le bon % est « % » : seul un bon expédié peut être annulé.', v_t.transfer_number, v_t.status USING ERRCODE = 'P0001';
  END IF;
  SELECT name INTO v_author FROM public.profiles WHERE id = auth.uid();
  FOR r IN SELECT (l->>'productId')::uuid AS pid, (l->>'quantity')::numeric AS qty
           FROM jsonb_array_elements(v_t.lines) l ORDER BY 1 LOOP
    PERFORM 1 FROM public.pos_products WHERE id = r.pid FOR UPDATE;
    IF FOUND THEN
      PERFORM public.pos_store_move(v_t.magasin_source_id, r.pid, r.qty, 'trf-cancel:' || v_t.id || ':' || r.pid,
        v_t.transfer_number, 'Annulation du transfert : retour en boutique', v_author);
    END IF;
  END LOOP;
  UPDATE public.pos_stock_transfers SET status = 'Annulé', updated_at = now() WHERE id = p_transfer;
  RETURN jsonb_build_object('transfer_number', v_t.transfer_number);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.pos_transfer_manager() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.pos_store_stock(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.pos_store_move(uuid, uuid, numeric, text, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.create_pos_stock_transfer(uuid, uuid, jsonb, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.receive_pos_stock_transfer(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.cancel_pos_stock_transfer(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pos_transfer_manager() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pos_store_stock(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pos_store_move(uuid, uuid, numeric, text, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_pos_stock_transfer(uuid, uuid, jsonb, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.receive_pos_stock_transfer(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_pos_stock_transfer(uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
