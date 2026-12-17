-- Factures saisies ou importées avec le seul nom du client (client_id vide) :
-- rattachement à la fiche client portant le même nom (casse et espaces ignorés),
-- uniquement quand une seule fiche correspond. Évite les doublons de client dans
-- le bilan financier (ex. CORIS, CNPTIR).
WITH candidates AS (
  SELECT i.id AS invoice_id, min(c.id::text)::uuid AS client_id, count(*) AS n
    FROM public.invoices i
    JOIN public.clients c
      ON lower(regexp_replace(trim(coalesce(nullif(c.company, ''), c.name)), '\s+', ' ', 'g'))
       = lower(regexp_replace(trim(i.client_nom), '\s+', ' ', 'g'))
   WHERE i.client_id IS NULL
     AND coalesce(trim(i.client_nom), '') <> ''
   GROUP BY i.id
)
UPDATE public.invoices i
   SET client_id = c.client_id
  FROM candidates c
 WHERE c.invoice_id = i.id
   AND c.n = 1;
