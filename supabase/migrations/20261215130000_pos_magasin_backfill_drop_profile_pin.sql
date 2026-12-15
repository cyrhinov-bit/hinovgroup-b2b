-- =============================================================================
-- Fin des corrections POS / sécurité
--  1. Backfill magasin_id des données historiques (sessions, ventes, retours,
--     mouvements de stock) vers le magasin par défaut / le magasin de la session.
--  2. Suppression de profiles.pin : le PIN est le mot de passe Supabase Auth et
--     la colonne était lisible par tout utilisateur authentifié (prise de compte).
--     Le PIN n'est plus conservé que par Supabase Auth (haché) ; le hors-ligne
--     s'appuie sur un vérificateur PBKDF2 local (src/lib/offlinePin.ts).
-- =============================================================================

DO $$
DECLARE
  v_default CONSTANT uuid := '00000000-0000-0000-0000-000000000001';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.pos_magasins WHERE id = v_default) THEN
    RAISE NOTICE 'Magasin par défaut absent : backfill magasin_id ignoré.';
    RETURN;
  END IF;

  -- Sessions (le trigger de gel autorise la complétion d'un magasin_id NULL)
  UPDATE public.pos_cash_sessions SET magasin_id = v_default WHERE magasin_id IS NULL;

  -- Transactions : magasin de la session, sinon défaut
  UPDATE public.pos_transactions t
     SET magasin_id = COALESCE(cs.magasin_id, v_default)
    FROM public.pos_cash_sessions cs
   WHERE t.magasin_id IS NULL AND cs.id = t.session_id;
  UPDATE public.pos_transactions SET magasin_id = v_default WHERE magasin_id IS NULL;

  -- Retours : magasin de la transaction d'origine, sinon défaut
  UPDATE public.pos_returns r
     SET magasin_id = COALESCE(t.magasin_id, v_default)
    FROM public.pos_transactions t
   WHERE r.magasin_id IS NULL AND t.id = r.transaction_id;
  UPDATE public.pos_returns SET magasin_id = v_default WHERE magasin_id IS NULL;

  -- Mouvements de stock
  UPDATE public.pos_stock_movements SET magasin_id = v_default WHERE magasin_id IS NULL;
END $$;

ALTER TABLE public.profiles DROP COLUMN IF EXISTS pin;
