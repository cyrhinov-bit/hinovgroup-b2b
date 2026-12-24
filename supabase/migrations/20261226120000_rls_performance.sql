-- Performance des règles d'accès (autorisé par l'utilisateur le 24/12/2026).
--
-- 98 règles sur 44 tables appelaient les fonctions de droits (is_direction(), auth.uid(),
-- get_auth_role(), pos_user_can_read()…) pour CHAQUE ligne lue. Écrites « ( SELECT f() ) »,
-- elles sont évaluées une seule fois par requête (recommandation Supabase). Le sens de chaque
-- règle est inchangé : mêmes conditions, mêmes rôles, même commande ; seules les expressions
-- USING / WITH CHECK sont réécrites. Retour arrière : DOCUMENTATION/retour-arriere-rls-perf.sql.

ALTER POLICY "activity_reports_delete" ON public."activity_reports" USING (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() )));
ALTER POLICY "activity_reports_read" ON public."activity_reports" USING (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() ) OR (( SELECT get_auth_role() ) = 'Responsable'::text)));
ALTER POLICY "activity_reports_update" ON public."activity_reports" USING (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() ))) WITH CHECK (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() )));
ALTER POLICY "Insertion affaires" ON public."affaires" WITH CHECK (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id = ( SELECT get_auth_service_id() ))) OR ((( SELECT get_auth_role() ) = 'Commercial'::text) AND (commercial_id = ( SELECT auth.uid() )) AND (service_id = ( SELECT get_auth_service_id() )))));
ALTER POLICY "Modification affaires autorisees" ON public."affaires" USING (can_access_affaire(id)) WITH CHECK (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id = ( SELECT get_auth_service_id() ))) OR ((( SELECT get_auth_role() ) = 'Commercial'::text) AND (commercial_id = ( SELECT auth.uid() )) AND (service_id = ( SELECT get_auth_service_id() )))));
ALTER POLICY "Users can view their own activities" ON public."ai_daily_activities" USING (((( SELECT auth.uid() ) = user_id) OR ( SELECT is_direction() )));
ALTER POLICY "Users can view their own reports and directors can view all" ON public."ai_weekly_reports" USING (((( SELECT auth.uid() ) = user_id) OR ( SELECT is_direction() )));
ALTER POLICY "categories_delete_direction" ON public."categories" USING (( SELECT is_direction() ));
ALTER POLICY "categories_insert_direction" ON public."categories" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "categories_update_direction" ON public."categories" USING (( SELECT is_direction() )) WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "Calcul classements Direction" ON public."classements" USING ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text]))) WITH CHECK ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])));
ALTER POLICY "commission_payout_lines_read" ON public."commission_payout_lines" USING ((EXISTS ( SELECT 1
   FROM commission_payouts p
  WHERE ((p.id = commission_payout_lines.payout_id) AND (( SELECT is_direction() ) OR (p.beneficiary_id = ( SELECT auth.uid() )))))));
ALTER POLICY "commission_payouts_read" ON public."commission_payouts" USING ((( SELECT is_direction() ) OR (beneficiary_id = ( SELECT auth.uid() ))));
ALTER POLICY "commissions_read" ON public."commissions" USING ((( SELECT is_director() ) OR (commercial_id = ( SELECT auth.uid() )) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id IS NOT NULL) AND (service_id = ( SELECT get_auth_service_id() )))));
ALTER POLICY "Insertion couts" ON public."couts" WITH CHECK (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id = ( SELECT get_auth_service_id() )))));
ALTER POLICY "Lecture couts autorises" ON public."couts" USING (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id = ( SELECT get_auth_service_id() ))) OR ((( SELECT get_auth_role() ) = 'Commercial'::text) AND (cost_type = 'DIRECT'::cost_type_enum) AND can_access_affaire(affaire_id))));
ALTER POLICY "Modification couts" ON public."couts" USING (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id = ( SELECT get_auth_service_id() ))))) WITH CHECK (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id = ( SELECT get_auth_service_id() )))));
ALTER POLICY "crm_documents_delete" ON public."crm_documents" USING ((( SELECT is_direction() ) OR (uploader_id IS NULL) OR (uploader_id = ( SELECT auth.uid() ))));
ALTER POLICY "crm_documents_insert" ON public."crm_documents" WITH CHECK ((( SELECT is_direction() ) OR (uploader_id IS NULL) OR (uploader_id = ( SELECT auth.uid() ))));
ALTER POLICY "crm_documents_read" ON public."crm_documents" USING ((( SELECT is_direction() ) OR is_shared OR (uploader_id IS NULL) OR (uploader_id = ( SELECT auth.uid() ))));
ALTER POLICY "crm_documents_update" ON public."crm_documents" USING ((( SELECT is_direction() ) OR (uploader_id IS NULL) OR (uploader_id = ( SELECT auth.uid() )))) WITH CHECK ((( SELECT is_direction() ) OR (uploader_id IS NULL) OR (uploader_id = ( SELECT auth.uid() ))));
ALTER POLICY "crm_folders_delete" ON public."crm_folders" USING ((( SELECT is_direction() ) OR (owner_id IS NULL) OR (owner_id = ( SELECT auth.uid() ))));
ALTER POLICY "crm_folders_insert" ON public."crm_folders" WITH CHECK ((( SELECT is_direction() ) OR (owner_id IS NULL) OR (owner_id = ( SELECT auth.uid() ))));
ALTER POLICY "crm_folders_read" ON public."crm_folders" USING ((( SELECT is_direction() ) OR is_shared OR (owner_id IS NULL) OR (owner_id = ( SELECT auth.uid() ))));
ALTER POLICY "crm_folders_update" ON public."crm_folders" USING ((( SELECT is_direction() ) OR (owner_id IS NULL) OR (owner_id = ( SELECT auth.uid() )))) WITH CHECK ((( SELECT is_direction() ) OR (owner_id IS NULL) OR (owner_id = ( SELECT auth.uid() ))));
ALTER POLICY "encaissement_affectations_insert" ON public."encaissement_affectations" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "encaissement_affectations_select" ON public."encaissement_affectations" USING ((( SELECT is_direction() ) OR (caissier_id = ( SELECT auth.uid() )) OR (encaisseur_id = ( SELECT auth.uid() ))));
ALTER POLICY "encaissement_affectations_update" ON public."encaissement_affectations" USING (( SELECT is_direction() ));
ALTER POLICY "encaissement_audit_log_select" ON public."encaissement_audit_log" USING ((( SELECT is_direction() ) OR (utilisateur_id = ( SELECT auth.uid() ))));
ALTER POLICY "encaissement_declarations_insert" ON public."encaissement_declarations" WITH CHECK ((( SELECT is_direction() ) OR (utilisateur_id = ( SELECT auth.uid() ))));
ALTER POLICY "encaissement_declarations_select" ON public."encaissement_declarations" USING ((( SELECT is_direction() ) OR (utilisateur_id = ( SELECT auth.uid() )) OR (EXISTS ( SELECT 1
   FROM encaissement_dossiers d
  WHERE ((d.id = encaissement_declarations.dossier_id) AND ((d.caissier_id = ( SELECT auth.uid() )) OR (d.encaisseur_id = ( SELECT auth.uid() ))))))));
ALTER POLICY "encaissement_dossiers_insert" ON public."encaissement_dossiers" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "encaissement_dossiers_select" ON public."encaissement_dossiers" USING ((( SELECT is_direction() ) OR (caissier_id = ( SELECT auth.uid() )) OR (encaisseur_id = ( SELECT auth.uid() ))));
ALTER POLICY "encaissement_dossiers_update" ON public."encaissement_dossiers" USING (( SELECT is_direction() )) WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "encaissement_echeances_select" ON public."encaissement_echeances" USING ((( SELECT is_direction() ) OR (caissier_id = ( SELECT auth.uid() ))));
ALTER POLICY "encaissement_frequences_insert" ON public."encaissement_frequences" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "encaissement_frequences_select" ON public."encaissement_frequences" USING ((( SELECT is_direction() ) OR ((caissier_id IS NOT NULL) AND (caissier_id = ( SELECT auth.uid() ))) OR (caissier_id IS NULL)));
ALTER POLICY "encaissement_frequences_update" ON public."encaissement_frequences" USING (( SELECT is_direction() ));
ALTER POLICY "encaissement_litiges_insert" ON public."encaissement_litiges" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "encaissement_litiges_select" ON public."encaissement_litiges" USING ((( SELECT is_direction() ) OR (arbitre_id = ( SELECT auth.uid() )) OR (EXISTS ( SELECT 1
   FROM encaissement_dossiers d
  WHERE ((d.id = encaissement_litiges.dossier_id) AND ((d.caissier_id = ( SELECT auth.uid() )) OR (d.encaisseur_id = ( SELECT auth.uid() ))))))));
ALTER POLICY "encaissement_litiges_update" ON public."encaissement_litiges" USING (( SELECT is_direction() ));
ALTER POLICY "encaissement_recomptages_insert" ON public."encaissement_recomptages" WITH CHECK ((( SELECT is_direction() ) OR (EXISTS ( SELECT 1
   FROM encaissement_dossiers d
  WHERE ((d.id = encaissement_recomptages.dossier_id) AND ((d.caissier_id = ( SELECT auth.uid() )) OR (d.encaisseur_id = ( SELECT auth.uid() ))))))));
ALTER POLICY "encaissement_recomptages_select" ON public."encaissement_recomptages" USING ((( SELECT is_direction() ) OR (EXISTS ( SELECT 1
   FROM encaissement_dossiers d
  WHERE ((d.id = encaissement_recomptages.dossier_id) AND ((d.caissier_id = ( SELECT auth.uid() )) OR (d.encaisseur_id = ( SELECT auth.uid() ))))))));
ALTER POLICY "encaissement_transactions_insert" ON public."encaissement_transactions" WITH CHECK ((( SELECT is_direction() ) OR (EXISTS ( SELECT 1
   FROM encaissement_dossiers d
  WHERE ((d.id = encaissement_transactions.dossier_id) AND (d.caissier_id = ( SELECT auth.uid() )))))));
ALTER POLICY "encaissement_transactions_select" ON public."encaissement_transactions" USING ((( SELECT is_direction() ) OR (EXISTS ( SELECT 1
   FROM encaissement_dossiers d
  WHERE ((d.id = encaissement_transactions.dossier_id) AND ((d.caissier_id = ( SELECT auth.uid() )) OR (d.encaisseur_id = ( SELECT auth.uid() ))))))));
ALTER POLICY "Insertion paiements" ON public."facture_paiements" WITH CHECK (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND can_access_vente(vente_id))));
ALTER POLICY "invoices_scoped_select" ON public."invoices" USING ((( SELECT is_director() ) OR (created_by = ( SELECT auth.uid() )) OR (commercial_id = ( SELECT auth.uid() )) OR ((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id IS NOT NULL) AND (service_id = ( SELECT get_auth_service_id() )))));
ALTER POLICY "crm_select_mouvements_caisse" ON public."mouvements_caisse" USING ((( SELECT is_direction() ) OR (cree_par = (( SELECT auth.uid() ))::text)));
ALTER POLICY "Gestion objectifs Direction" ON public."objectifs" USING ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text]))) WITH CHECK ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])));
ALTER POLICY "Lecture objectifs" ON public."objectifs" USING (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((target_type = 'SERVICE'::text) AND (service_id = ( SELECT get_auth_service_id() ))) OR ((target_type = 'COMMERCIAL'::text) AND (commercial_id = ( SELECT auth.uid() )))));
ALTER POLICY "pos_sales_delete" ON public."pos_cash_sessions" USING (( SELECT pos_user_is_manager() ));
ALTER POLICY "pos_sales_insert" ON public."pos_cash_sessions" WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_read" ON public."pos_cash_sessions" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_update" ON public."pos_cash_sessions" USING (( SELECT pos_user_can_operate() )) WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_id_aliases_read" ON public."pos_id_aliases" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_delete" ON public."pos_payments" USING (( SELECT pos_user_is_manager() ));
ALTER POLICY "pos_sales_insert" ON public."pos_payments" WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_read" ON public."pos_payments" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_update" ON public."pos_payments" USING (( SELECT pos_user_can_operate() )) WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_purges_read" ON public."pos_purges" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_delete" ON public."pos_return_lines" USING (( SELECT pos_user_is_manager() ));
ALTER POLICY "pos_sales_insert" ON public."pos_return_lines" WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_read" ON public."pos_return_lines" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_update" ON public."pos_return_lines" USING (( SELECT pos_user_can_operate() )) WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_delete" ON public."pos_returns" USING (( SELECT pos_user_is_manager() ));
ALTER POLICY "pos_sales_insert" ON public."pos_returns" WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_read" ON public."pos_returns" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_update" ON public."pos_returns" USING (( SELECT pos_user_can_operate() )) WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_stock_ops_read" ON public."pos_stock_ops" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_delete" ON public."pos_transaction_lines" USING (( SELECT pos_user_is_manager() ));
ALTER POLICY "pos_sales_insert" ON public."pos_transaction_lines" WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_read" ON public."pos_transaction_lines" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_update" ON public."pos_transaction_lines" USING (( SELECT pos_user_can_operate() )) WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_delete" ON public."pos_transactions" USING (( SELECT pos_user_is_manager() ));
ALTER POLICY "pos_sales_insert" ON public."pos_transactions" WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_sales_read" ON public."pos_transactions" USING (( SELECT pos_user_can_read() ));
ALTER POLICY "pos_sales_update" ON public."pos_transactions" USING (( SELECT pos_user_can_operate() )) WITH CHECK (( SELECT pos_user_can_operate() ));
ALTER POLICY "pos_user_magasins_managers_write" ON public."pos_user_magasins" USING (( SELECT is_direction() )) WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "prestations_delete_direction" ON public."prestations" USING (( SELECT is_direction() ));
ALTER POLICY "prestations_insert_direction" ON public."prestations" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "prestations_update_direction" ON public."prestations" USING (( SELECT is_direction() )) WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "Insertion audit primes" ON public."prime_audit_logs" WITH CHECK ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text])));
ALTER POLICY "Lecture audit primes Direction" ON public."prime_audit_logs" USING ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])));
ALTER POLICY "Arbitrage primes Direction" ON public."primes" USING ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text]))) WITH CHECK ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text])));
ALTER POLICY "Lecture primes autorisees" ON public."primes" USING (((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])) OR ((beneficiary_type = 'SERVICE'::text) AND (service_id = ( SELECT get_auth_service_id() ))) OR ((beneficiary_type = 'COMMERCIAL'::text) AND (commercial_id = ( SELECT auth.uid() )))));
ALTER POLICY "profiles_delete_direction" ON public."profiles" USING (( SELECT is_direction() ));
ALTER POLICY "profiles_write_direction" ON public."profiles" USING (( SELECT is_direction() )) WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "quotes_select_service_manager" ON public."quotes" USING (((( SELECT get_auth_role() ) = 'Responsable'::text) AND (service_id IS NOT NULL) AND (service_id = ( SELECT get_auth_service_id() ))));
ALTER POLICY "Gestion regles scoring Direction" ON public."scoring_rules" USING ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text]))) WITH CHECK ((( SELECT get_auth_role() ) = ANY (ARRAY['SuperAdmin'::text, 'Directeur'::text, 'Directeur adjoint'::text])));
ALTER POLICY "services_delete_direction" ON public."services" USING (( SELECT is_direction() ));
ALTER POLICY "services_insert_direction" ON public."services" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "services_update_direction" ON public."services" USING (( SELECT is_direction() )) WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "settings_delete_direction" ON public."settings" USING (( SELECT is_direction() ));
ALTER POLICY "settings_insert_direction" ON public."settings" WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "settings_update_direction" ON public."settings" USING (( SELECT is_direction() )) WITH CHECK (( SELECT is_direction() ));
ALTER POLICY "weekly_reports_delete" ON public."weekly_reports" USING (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() )));
ALTER POLICY "weekly_reports_read" ON public."weekly_reports" USING (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() ) OR (( SELECT get_auth_role() ) = 'Responsable'::text)));
ALTER POLICY "weekly_reports_update" ON public."weekly_reports" USING (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() ))) WITH CHECK (((author_id = ( SELECT auth.uid() )) OR ( SELECT is_direction() )));
