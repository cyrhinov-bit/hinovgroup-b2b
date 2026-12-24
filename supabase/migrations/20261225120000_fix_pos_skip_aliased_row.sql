-- Correctif : depuis 20261220100000, toute insertion dans pos_cash_sessions échouait
-- (« record "new" has no field "session_id" », 42703) : PL/pgSQL n'évalue pas
-- « TG_ARGV[0] = 'sale' AND NEW.session_id … » en court-circuit. Conséquence : aucune caisse
-- ne pouvait être créée en base, et les ventes (clé étrangère session_id) restaient bloquées
-- sur les postes. Même logique, colonne lue seulement pour les ventes.
CREATE OR REPLACE FUNCTION public.pos_skip_aliased_row()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_kept uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.pos_id_aliases WHERE entity = TG_ARGV[0] AND old_id = NEW.id) THEN
    RETURN NULL;
  END IF;
  -- NEW.session_id n'existe que sur pos_transactions : PL/pgSQL n'évalue pas « AND » en
  -- court-circuit, la colonne ne doit donc être lue que dans un IF imbriqué.
  IF TG_ARGV[0] = 'sale' THEN
    IF NEW.session_id IS NOT NULL THEN
      SELECT kept_id INTO v_kept FROM public.pos_id_aliases WHERE entity = 'session' AND old_id = NEW.session_id;
      IF v_kept IS NOT NULL THEN NEW.session_id := v_kept; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
