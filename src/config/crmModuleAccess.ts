export type CrmRole =
  | 'Directeur'
  | 'Directeur adjoint'
  | 'Responsable'
  | 'Commercial'
  | 'Gerant'
  | 'Caissier'
  | 'Encaisseur'
  | 'SuperAdmin';

export type CrmModuleKey =
  | 'crmProspectsEnabled'
  | 'crmCallCenterEnabled'
  | 'crmAppointmentsEnabled'
  | 'crmPrestationsEnabled'
  | 'crmCaisseEnabled'
  | 'crmMaintenanceEnabled'
  | 'crmStocksEnabled'
  | 'crmTiersEnabled'
  | 'crmCommerciauxEnabled'
  | 'crmCommissionsEnabled'
  | 'crmFacturationEnabled'
  | 'crmSupFacturesEnabled'
  | 'crmReportsEnabled'
  | 'crmTeamReportsEnabled'
  | 'crmMenuOrderEnabled';

const DIRECTION: readonly CrmRole[] = ['Directeur', 'Directeur adjoint', 'SuperAdmin'];
const DIRECTION_AND_RESPONSABLE: readonly CrmRole[] = [...DIRECTION, 'Responsable'];
const OPERATIONAL_CRM: readonly CrmRole[] = [...DIRECTION_AND_RESPONSABLE, 'Commercial'];
const PROSPECT_ROLES: readonly CrmRole[] = ['Commercial', 'Responsable'];
export const CRM_USER_MODULE_ROLES: readonly CrmRole[] = [
  'Directeur',
  'Directeur adjoint',
  'Responsable',
  'Commercial',
  'Gerant',
  'Caissier',
  'Encaisseur',
  'SuperAdmin',
];

export function isCrmUserModuleRole(role: string): boolean {
  return CRM_USER_MODULE_ROLES.some(allowedRole => allowedRole === role);
}

export const CRM_USER_GRANT_MODULES = [
  'crmProspectsEnabled',
  'crmCallCenterEnabled',
  'crmAppointmentsEnabled',
] as const;
export type CrmUserGrantModuleKey = typeof CRM_USER_GRANT_MODULES[number];

// Qui peut attribuer Prospects / Call Center / Rendez-vous : la Direction
// (aligné sur le trigger serveur prevent_non_superadmin_crm_module_grants).
export const CRM_USER_GRANT_MANAGER_ROLES = ['SuperAdmin', 'Directeur', 'Directeur adjoint'] as const;
export function canGrantCrmUserModules(role?: string | null): boolean {
  return CRM_USER_GRANT_MANAGER_ROLES.some(allowed => allowed === role);
}

export function isCrmUserGrantModule(moduleKey: string): moduleKey is CrmUserGrantModuleKey {
  return CRM_USER_GRANT_MODULES.some(key => key === moduleKey);
}

export const CRM_MODULE_ACCESS = {
  crmProspectsEnabled: PROSPECT_ROLES,
  crmCallCenterEnabled: CRM_USER_MODULE_ROLES,
  crmAppointmentsEnabled: CRM_USER_MODULE_ROLES,
  crmPrestationsEnabled: OPERATIONAL_CRM,
  crmCaisseEnabled: DIRECTION_AND_RESPONSABLE,
  crmMaintenanceEnabled: DIRECTION_AND_RESPONSABLE,
  crmStocksEnabled: DIRECTION_AND_RESPONSABLE,
  crmTiersEnabled: OPERATIONAL_CRM,
  crmCommerciauxEnabled: DIRECTION_AND_RESPONSABLE,
  crmCommissionsEnabled: OPERATIONAL_CRM,
  crmFacturationEnabled: OPERATIONAL_CRM,
  crmSupFacturesEnabled: OPERATIONAL_CRM,
  crmReportsEnabled: OPERATIONAL_CRM,
  crmTeamReportsEnabled: OPERATIONAL_CRM,
  crmMenuOrderEnabled: OPERATIONAL_CRM,
} satisfies Record<CrmModuleKey, readonly CrmRole[]>;

/**
 * Modules toujours ouverts (sans activation par utilisateur) pour les rôles qui y
 * ont accès : le suivi des commissions, en lecture, pour chaque bénéficiaire.
 */
export const CRM_ALWAYS_ON_MODULES = ['crmCommissionsEnabled'] as const;
export function isCrmModuleAlwaysOn(moduleKey: string): boolean {
  return (CRM_ALWAYS_ON_MODULES as readonly string[]).includes(moduleKey);
}

export function isCrmModuleAvailable(moduleKey: CrmModuleKey, role: string): boolean {
  return CRM_MODULE_ACCESS[moduleKey].some(allowedRole => allowedRole === role);
}

/** Rôles qui fixent les commissions des factures et les paient (miroir de is_direction()). */
export const COMMISSION_MANAGER_ROLES = ['SuperAdmin', 'Directeur', 'Directeur adjoint'] as const;

export function isCommissionManagerRole(role?: string | null): boolean {
  return !!role && (COMMISSION_MANAGER_ROLES as readonly string[]).includes(role);
}

/** Rôles pouvant être bénéficiaires d'une commission de facture. */
export const COMMISSION_BENEFICIARY_ROLES = ['Commercial', 'Responsable', 'Directeur', 'Directeur adjoint'] as const;
