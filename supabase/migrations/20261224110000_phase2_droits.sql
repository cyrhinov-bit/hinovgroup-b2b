-- Phase 2 — sécurisation des droits (aucun changement pour un usage normal).
--
-- 1. Visiteurs non connectés (anon) : plus aucun droit d'écriture sur les tables
--    (aucune policy ne les autorisait ; défense en profondeur). Lecture inchangée.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM anon;

-- 2. Fonctions SECURITY DEFINER : plus exécutables par un visiteur, sauf le
--    catalogue public. Les comptes connectés gardent l'accès.
DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND p.prokind = 'f'
      AND p.proname <> 'get_public_catalog'
      AND has_function_privilege('anon', p.oid, 'EXECUTE')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f.sig);
  END LOOP;
END $$;

-- 3. search_path fixé (fonction SECURITY DEFINER qui ne l'avait pas).
ALTER FUNCTION public.check_profile_admin_fields() SET search_path TO 'public';

-- 4. Accès POS : un compte désactivé n'opère plus ; un Gérant ou Directeur
--    POS (pos_role) est « manager » comme un Gérant par rôle.
CREATE OR REPLACE FUNCTION public.pos_user_can_operate()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.active IS TRUE
      AND (
        p.role IN ('SuperAdmin', 'Directeur', 'Directeur adjoint', 'Gerant', 'Caissier', 'Encaisseur')
        OR p.pos_role IS NOT NULL
      )
  );
$f$;

CREATE OR REPLACE FUNCTION public.pos_user_is_manager()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $f$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.active IS TRUE
      AND (p.role IN ('SuperAdmin', 'Directeur', 'Directeur adjoint', 'Gerant')
           OR p.pos_role IN ('Directeur', 'Gerant'))
  );
$f$;

-- 5. Facture dont la commission a été versée : changement de commercial refusé.
CREATE OR REPLACE FUNCTION public.invoices_guard_commission()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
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

  -- Commission déjà versée : la facture ne peut plus changer de bénéficiaire
  -- (sinon le montant payé passait au nouveau commercial).
  IF TG_OP = 'UPDATE' AND auth.uid() IS NOT NULL
     AND NEW.commercial_id IS DISTINCT FROM OLD.commercial_id
     AND EXISTS (SELECT 1 FROM public.commission_payout_lines l WHERE l.invoice_id = OLD.id) THEN
    RAISE EXCEPTION 'Une commission a déjà été versée sur cette facture : annulez d''abord ce paiement (module Commissions) avant de changer de commercial.'
      USING ERRCODE = '23514';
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
END $function$;

NOTIFY pgrst, 'reload schema';
