-- Let management roles manage all client invoices while preserving owner-only
-- writes for other authenticated users.

DROP POLICY IF EXISTS "invoices_owner_update" ON public.invoices;
CREATE POLICY "invoices_owner_update" ON public.invoices
  FOR UPDATE TO authenticated
  USING (public.is_director() OR COALESCE(commercial_id, created_by) = auth.uid())
  WITH CHECK (public.is_director() OR COALESCE(commercial_id, created_by) = auth.uid());

DROP POLICY IF EXISTS "invoices_owner_delete" ON public.invoices;
CREATE POLICY "invoices_owner_delete" ON public.invoices
  FOR DELETE TO authenticated
  USING (public.is_director() OR COALESCE(commercial_id, created_by) = auth.uid());

DROP POLICY IF EXISTS "invoice_items_owner_insert" ON public.invoice_items;
CREATE POLICY "invoice_items_owner_insert" ON public.invoice_items
  FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.invoices i
    WHERE i.id = invoice_items.invoice_id
      AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
  ));

DROP POLICY IF EXISTS "invoice_items_owner_update" ON public.invoice_items;
CREATE POLICY "invoice_items_owner_update" ON public.invoice_items
  FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.invoices i
    WHERE i.id = invoice_items.invoice_id
      AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.invoices i
    WHERE i.id = invoice_items.invoice_id
      AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
  ));

DROP POLICY IF EXISTS "invoice_items_owner_delete" ON public.invoice_items;
CREATE POLICY "invoice_items_owner_delete" ON public.invoice_items
  FOR DELETE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.invoices i
    WHERE i.id = invoice_items.invoice_id
      AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
  ));

DROP POLICY IF EXISTS "invoice_payments_owner_insert" ON public.invoice_payments;
CREATE POLICY "invoice_payments_owner_insert" ON public.invoice_payments
  FOR INSERT TO authenticated
  WITH CHECK (
    created_by = auth.uid()
    AND EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.id = invoice_payments.invoice_id
        AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
    )
  );

DROP POLICY IF EXISTS "invoice_payments_owner_update" ON public.invoice_payments;
CREATE POLICY "invoice_payments_owner_update" ON public.invoice_payments
  FOR UPDATE TO authenticated
  USING (
    (public.is_director() OR created_by = auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.id = invoice_payments.invoice_id
        AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
    )
  )
  WITH CHECK (
    (public.is_director() OR created_by = auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.id = invoice_payments.invoice_id
        AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
    )
  );

DROP POLICY IF EXISTS "invoice_payments_owner_delete" ON public.invoice_payments;
CREATE POLICY "invoice_payments_owner_delete" ON public.invoice_payments
  FOR DELETE TO authenticated
  USING (
    (public.is_director() OR created_by = auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.invoices i
      WHERE i.id = invoice_payments.invoice_id
        AND (public.is_director() OR COALESCE(i.commercial_id, i.created_by) = auth.uid())
    )
  );
