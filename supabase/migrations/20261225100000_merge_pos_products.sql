-- Fusion atomique de doublons du catalogue POS (demandée par l'utilisateur le 24/12/2026).
--
-- Avant : la fusion était faite par l'application en plusieurs appels successifs
-- (rattachement de l'historique table par table, cumul du stock, suppression) : une
-- coupure réseau au milieu laissait une fusion à moitié faite.
-- Maintenant : une seule transaction, avec verrou sur les deux produits.
--
-- Migration additive : aucune table ni donnée existante n'est modifiée par ce fichier.
-- Retour arrière : DROP FUNCTION public.merge_pos_products(uuid, uuid);

CREATE OR REPLACE FUNCTION public.merge_pos_products(p_loser uuid, p_keeper uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_loser  public.pos_products%ROWTYPE;
  v_keeper public.pos_products%ROWTYPE;
  v_moved  integer := 0;
  v_n      integer;
  v_qty    numeric;
  r        record;
BEGIN
  -- Mêmes droits que l'écran : Direction et Gérance actives (rôle principal ou rôle POS).
  IF NOT public.pos_user_is_manager() THEN
    RAISE EXCEPTION 'Fusion réservée à la Direction et à la Gérance.' USING ERRCODE = '42501';
  END IF;
  IF p_loser IS NULL OR p_keeper IS NULL OR p_loser = p_keeper THEN
    RAISE EXCEPTION 'Sélection invalide : choisissez deux produits différents.' USING ERRCODE = '22023';
  END IF;

  -- Verrou des deux fiches, dans un ordre stable (pas d'interblocage entre deux fusions).
  PERFORM 1 FROM public.pos_products WHERE id IN (p_loser, p_keeper) ORDER BY id FOR UPDATE;
  SELECT * INTO v_loser FROM public.pos_products WHERE id = p_loser;
  SELECT * INTO v_keeper FROM public.pos_products WHERE id = p_keeper;
  IF v_loser.id IS NULL OR v_keeper.id IS NULL THEN
    RAISE EXCEPTION 'Produit introuvable (déjà fusionné ou supprimé).' USING ERRCODE = 'P0002';
  END IF;

  -- Historique rattaché au produit gardé.
  UPDATE public.pos_transaction_lines SET product_id = p_keeper WHERE product_id = p_loser;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_moved := v_moved + v_n;
  UPDATE public.pos_stock_entry_lines SET product_id = p_keeper WHERE product_id = p_loser;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_moved := v_moved + v_n;
  UPDATE public.pos_inventory_lines SET product_id = p_keeper WHERE product_id = p_loser;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_moved := v_moved + v_n;
  UPDATE public.pos_return_lines SET product_id = p_keeper WHERE product_id = p_loser;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_moved := v_moved + v_n;
  UPDATE public.pos_stock_movements SET product_id = p_keeper WHERE product_id = p_loser;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_moved := v_moved + v_n;
  UPDATE public.product_completions SET product_id = p_keeper WHERE product_id = p_loser;
  GET DIAGNOSTICS v_n = ROW_COUNT; v_moved := v_moved + v_n;

  -- Stock par magasin : cumulé si le produit gardé a déjà une ligne pour ce magasin, sinon rattaché.
  FOR r IN SELECT * FROM public.pos_stock_magasin WHERE product_id = p_loser LOOP
    UPDATE public.pos_stock_magasin
       SET quantite_stock = COALESCE(quantite_stock, 0) + COALESCE(r.quantite_stock, 0),
           quantite_reserve = COALESCE(quantite_reserve, 0) + COALESCE(r.quantite_reserve, 0),
           updated_at = now()
     WHERE product_id = p_keeper AND magasin_id IS NOT DISTINCT FROM r.magasin_id;
    IF FOUND THEN
      DELETE FROM public.pos_stock_magasin WHERE id = r.id;
    ELSE
      UPDATE public.pos_stock_magasin SET product_id = p_keeper, updated_at = now() WHERE id = r.id;
    END IF;
  END LOOP;

  -- Stocks cumulés (un service n'a pas de stock).
  v_qty := CASE WHEN v_keeper.family = 'Service' THEN 0
                ELSE GREATEST(0, COALESCE(v_keeper.quantity, 0) + COALESCE(v_loser.quantity, 0)) END;
  UPDATE public.pos_products SET quantity = v_qty, updated_at = now() WHERE id = p_keeper;

  DELETE FROM public.pos_products WHERE id = p_loser;

  RETURN jsonb_build_object(
    'moved_lines', v_moved,
    'quantity', v_qty,
    'loser_name', v_loser.name,
    'keeper_name', v_keeper.name
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.merge_pos_products(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merge_pos_products(uuid, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
