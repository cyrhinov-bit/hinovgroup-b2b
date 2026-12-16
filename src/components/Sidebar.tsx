import React, { useState, useEffect } from 'react';
import { db } from '../lib/db';
import { 
  Home, Users, Briefcase, FileText, Folder, Shield, PieChart, Settings, 
  UserCircle, LogOut, Receipt, Coins, Target, ShoppingCart, Package, Truck, 
  ClipboardList, ClipboardCheck, Warehouse, Tag, BarChart3, DollarSign, RotateCcw, 
  FileSpreadsheet, Wallet, ToggleRight, Trophy, Sparkles, Bot, Building2, ShieldAlert,
  History, ShoppingBag, Wrench, UserCheck, Award, Store, ArrowUpDown, CalendarDays
} from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useAppContext } from '../context/AppContext';
import { InstallButton } from './InstallButton';
import './Sidebar.css';
import type { User } from '../context/AppContext';
import { CRM_MODULE_ACCESS, isCrmModuleAlwaysOn, isCrmUserGrantModule } from '../config/crmModuleAccess';
import { getSavedCrmMenuOrder, loadCrmMenuOrder, CRM_MENU_ORDER_EVENT } from '../utils/crmMenuOrder';
import toast from 'react-hot-toast';

interface NavItemConfig {
  label: string;
  icon: React.ElementType;
  path: string;
  color: string;
  bg: string;
  roles: readonly ('Directeur' | 'Responsable' | 'Commercial' | 'Directeur adjoint' | 'SuperAdmin' | 'Gerant' | 'Caissier' | 'Encaisseur')[];
  permissionKey?: keyof User;
}

export function Sidebar({ mobileOpen, setMobileOpen }: { mobileOpen?: boolean; setMobileOpen?: (val: boolean) => void }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { currentUser: authUser, logout } = useAuth();
  const { posWorkspace, services, users, notifications } = useAppContext();
  const currentUser = users.find(u => u.id === authUser?.id) || authUser;
  const [clickedPath, setClickedPath] = useState<string | null>(null);
  const [syncErrorsCount, setSyncErrorsCount] = useState<number>(0);
  const [customMenuOrder, setCustomMenuOrder] = useState<string[] | null>(() => getSavedCrmMenuOrder(currentUser?.id));

  // Charger l'ordre sauvegardé et écouter ses modifications.
  useEffect(() => {
    const userId = currentUser?.id;
    let active = true;
    setCustomMenuOrder(getSavedCrmMenuOrder(userId));

    const handleOrderChange = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string; paths?: string[] | null }>).detail;
      if (detail?.userId === userId) {
        setCustomMenuOrder(detail.paths ?? null);
      }
    };
    window.addEventListener(CRM_MENU_ORDER_EVENT, handleOrderChange);

    if (userId) {
      void loadCrmMenuOrder(userId).then((paths) => {
        if (active) setCustomMenuOrder(paths);
      }).catch((error: unknown) => {
        console.error('Erreur lors du chargement de l’ordre du menu CRM :', error);
        if (active) {
          toast.error('L’ordre du menu n’a pas pu être chargé depuis votre compte. Vérifiez votre connexion.');
        }
      });
    }

    return () => {
      active = false;
      window.removeEventListener(CRM_MENU_ORDER_EVENT, handleOrderChange);
    };
  }, [currentUser?.id]);

  const isDirection = ['Directeur', 'Directeur adjoint', 'SuperAdmin'].includes(currentUser?.role || '');

  // Compteur Supervision Équipe : nouveaux rapports reçus pour les profils autorisés
  const unreadDirectionReportsCount = React.useMemo(() => {
    const isSupervisionAuthorized = isDirection
      ? currentUser?.crmTeamReportsEnabled !== false
      : currentUser?.crmTeamReportsEnabled === true;
    if (!currentUser || !isSupervisionAuthorized) return 0;
    return (notifications || []).filter(n =>
      n.user_id === currentUser.id &&
      !n.is_read &&
      (n.title === "Nouveau rapport d'activité reçu" || (n.link?.includes('rapports-equipe') ?? false))
    ).length;
  }, [notifications, currentUser, isDirection]);

  // Compteur collaborateur : rappels Direction + validations de ses rapports
  const unreadMyReportsCount = React.useMemo(() => {
    if (!currentUser || isDirection) return 0;
    return (notifications || []).filter(n =>
      n.user_id === currentUser.id &&
      !n.is_read &&
      ((n.link?.startsWith('/crm/rapports?') ?? false) && !n.link?.includes('rapports-equipe'))
    ).length;
  }, [notifications, currentUser, isDirection]);

  useEffect(() => {
    const checkErrors = async () => {
      try {
        const stored = (await db.syncErrors.getItem<any[]>('errors')) || [];
        setSyncErrorsCount(stored.length);
      } catch {
        setSyncErrorsCount(0);
      }
    };

    checkErrors();

    const handleErrorsUpdated = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (detail && typeof detail.count === 'number') {
        setSyncErrorsCount(detail.count);
      } else {
        checkErrors();
      }
    };

    window.addEventListener('sync-errors-updated', handleErrorsUpdated);
    window.addEventListener('sync-critical-error', checkErrors);
    const interval = setInterval(checkErrors, 10000);

    return () => {
      window.removeEventListener('sync-errors-updated', handleErrorsUpdated);
      window.removeEventListener('sync-critical-error', checkErrors);
      clearInterval(interval);
    };
  }, []);

  const currentService = services.find(s => s.id === currentUser?.serviceId);
  const serviceName = currentService?.name || null;

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const handleItemClick = (path: string) => {
    setClickedPath(path);
    setTimeout(() => {
      setClickedPath(null);
    }, 500);

    if (setMobileOpen) {
      setMobileOpen(false);
    }
  };

  // CRM nav items
  const crmNavItems: NavItemConfig[] = [
    { label: 'Dashboard', icon: Home, path: '/', color: '#2563EB', bg: '#EFF6FF', roles: ['Directeur', 'Responsable', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Dashboard', icon: Home, path: '/commercial', color: '#2563EB', bg: '#EFF6FF', roles: ['Commercial'] },
    // Bascule SuperAdmin vers le dashboard Responsable (l'espace commercial lui est interdit)
    { label: 'Dashboard Responsable', icon: Home, path: '/responsable', color: '#7C3AED', bg: '#FAF5FF', roles: ['SuperAdmin'] },
    // Modules CRM Responsables de Service & Collaborateurs
    { label: 'Commandes', icon: ShoppingBag, path: '/crm/prestations', color: '#10B981', bg: '#ECFDF5', roles: CRM_MODULE_ACCESS.crmPrestationsEnabled, permissionKey: 'crmPrestationsEnabled' },
    { label: 'Caisse & Dépenses', icon: Wallet, path: '/crm/caisse', color: '#EF4444', bg: '#FEF2F2', roles: CRM_MODULE_ACCESS.crmCaisseEnabled, permissionKey: 'crmCaisseEnabled' },
    { label: 'Maintenance', icon: Wrench, path: '/crm/maintenance', color: '#F59E0B', bg: '#FFFBEB', roles: CRM_MODULE_ACCESS.crmMaintenanceEnabled, permissionKey: 'crmMaintenanceEnabled' },
    { label: 'Prospects', icon: Target, path: '/crm/prospects', color: '#2563EB', bg: '#EFF6FF', roles: CRM_MODULE_ACCESS.crmProspectsEnabled, permissionKey: 'crmProspectsEnabled' },
    { label: 'Call Center', icon: History, path: '/crm/call-center', color: '#0891B2', bg: '#ECFEFF', roles: CRM_MODULE_ACCESS.crmCallCenterEnabled, permissionKey: 'crmCallCenterEnabled' },
    { label: 'Rendez-vous', icon: CalendarDays, path: '/crm/rendez-vous', color: '#7C3AED', bg: '#F5F3FF', roles: CRM_MODULE_ACCESS.crmAppointmentsEnabled, permissionKey: 'crmAppointmentsEnabled' },
    { label: 'Stocks Métier', icon: Package, path: '/crm/stocks', color: '#6366F1', bg: '#EEF2FF', roles: CRM_MODULE_ACCESS.crmStocksEnabled, permissionKey: 'crmStocksEnabled' },
    { label: 'Tiers & Apporteurs', icon: Users, path: '/crm/tiers', color: '#8B5CF6', bg: '#F5F3FF', roles: CRM_MODULE_ACCESS.crmTiersEnabled, permissionKey: 'crmTiersEnabled' },
    { label: 'Commerciaux', icon: UserCheck, path: '/crm/commerciaux', color: '#0D9488', bg: '#F0FDFA', roles: CRM_MODULE_ACCESS.crmCommerciauxEnabled, permissionKey: 'crmCommerciauxEnabled' },
    { label: 'Commissions', icon: Award, path: '/crm/commissions', color: '#D97706', bg: '#FFFBEB', roles: CRM_MODULE_ACCESS.crmCommissionsEnabled, permissionKey: 'crmCommissionsEnabled' },
    // Modules CRM Standard
    { label: 'Devis', icon: FileText, path: '/devis', color: '#D97706', bg: '#FFFBEB', roles: ['Directeur', 'Responsable', 'Commercial', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Bon de Livraison', icon: Receipt, path: '/bon-livraison', color: '#F59E0B', bg: '#FFFBEB', roles: ['Directeur', 'Responsable', 'Commercial', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Suivi des factures', icon: Receipt, path: '/factures', color: '#0284C7', bg: '#F0F9FF', roles: CRM_MODULE_ACCESS.crmFacturationEnabled, permissionKey: 'crmFacturationEnabled' },
    { label: 'Factures Fournisseurs', icon: Truck, path: '/fournisseurs-factures', color: '#EA580C', bg: '#FFF7ED', roles: CRM_MODULE_ACCESS.crmSupFacturesEnabled, permissionKey: 'crmSupFacturesEnabled' },
    { label: 'Rapports Hebdo', icon: ClipboardList, path: '/crm/rapports', color: '#059669', bg: '#ECFDF5', roles: CRM_MODULE_ACCESS.crmReportsEnabled, permissionKey: 'crmReportsEnabled' },
    { label: 'Rapport Supervision Équipe', icon: ClipboardCheck, path: '/crm/rapports-equipe', color: '#7C3AED', bg: '#FAF5FF', roles: CRM_MODULE_ACCESS.crmTeamReportsEnabled, permissionKey: 'crmTeamReportsEnabled' },
    { label: 'Erreurs Sync', icon: Shield, path: '/crm/sync-errors', color: '#DC2626', bg: '#FEF2F2', roles: ['Directeur', 'Responsable', 'Commercial', 'Directeur adjoint', 'SuperAdmin', 'Gerant', 'Caissier', 'Encaisseur'] },
    { label: 'Clients', icon: Users, path: '/clients', color: '#8B5CF6', bg: '#F5F3FF', roles: ['Directeur', 'Responsable', 'Commercial', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Services', icon: Briefcase, path: '/services', color: '#4F46E5', bg: '#EEF2FF', roles: ['Directeur', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Prestations', icon: FileText, path: '/prestations', color: '#6366F1', bg: '#EEF2FF', roles: ['Directeur', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Documents (GED)', icon: Folder, path: '/documents', color: '#0284C7', bg: '#F0F9FF', roles: ['Directeur', 'Responsable', 'Commercial', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Activation Modules', icon: ToggleRight, path: '/crm/modules', color: '#3B82F6', bg: '#EFF6FF', roles: ['Directeur', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Organisation Menu', icon: ArrowUpDown, path: '/crm/menu-order', color: '#0891B2', bg: '#ECFEFF', roles: CRM_MODULE_ACCESS.crmMenuOrderEnabled, permissionKey: 'crmMenuOrderEnabled' },
    { label: 'Exports Excel', icon: FileSpreadsheet, path: '/export', color: '#059669', bg: '#ECFDF5', roles: ['Directeur', 'Responsable', 'Directeur adjoint', 'SuperAdmin'] },
    { label: 'Utilisateurs', icon: Shield, path: '/utilisateurs', color: '#475569', bg: '#F8FAFC', roles: ['Directeur', 'SuperAdmin'] },
    { label: 'Paramètres', icon: Settings, path: '/parametres', color: '#64748B', bg: '#F1F5F9', roles: ['Directeur'] },
  ];

  // POS nav items avec couleurs distinctives
  const posNavItems: NavItemConfig[] = [
    { label: 'Dashboard', icon: Home, path: '/pos', color: '#2563EB', bg: '#EFF6FF', roles: ['Directeur', 'Gerant'] },
    { label: 'Copilot Direction IA', icon: Bot, path: '/pos/copilot-ia', color: '#8B5CF6', bg: '#F5F3FF', roles: ['Directeur', 'Gerant'] },
    { label: 'Audit & Anti-Fraude IA', icon: ShieldAlert, path: '/pos/audit-ia', color: '#EF4444', bg: '#FEF2F2', roles: ['Directeur', 'Gerant'] },
    { label: 'Finance', icon: DollarSign, path: '/pos/finance', color: '#10B981', bg: '#ECFDF5', roles: ['Directeur', 'Gerant'] },
    { label: 'Caisse', icon: ShoppingCart, path: '/pos/terminal', color: '#0D9488', bg: '#F0FDFA', roles: ['Caissier'] },
    { label: 'Catalogue', icon: Package, path: '/pos/products', color: '#8B5CF6', bg: '#F5F3FF', roles: ['Directeur', 'Gerant', 'Caissier'] },
    { label: 'Mouvements Stock', icon: Package, path: '/pos/stock-movements', color: '#6366F1', bg: '#EEF2FF', roles: ['Directeur', 'Gerant', 'Caissier'] },
    { label: 'Retours', icon: RotateCcw, path: '/pos/returns', color: '#F43F5E', bg: '#FFF1F2', roles: ['Directeur', 'Gerant', 'Caissier'] },
    { label: 'Gestion de caisse', icon: Wallet, path: '/pos/cash', color: '#059669', bg: '#ECFDF5', roles: ['Caissier'] },
    { label: 'Mes Versements', icon: Receipt, path: '/pos/versements/caissier', color: '#0891B2', bg: '#ECFEFF', roles: ['Caissier'] },
    { label: 'Historique', icon: Receipt, path: '/pos/transactions', color: '#0284C7', bg: '#F0F9FF', roles: ['Directeur', 'Caissier'] },
    { label: 'Paramètres IA Gemini', icon: Bot, path: '/pos/parametres-ia', color: '#D946EF', bg: '#FDF4FF', roles: ['Directeur', 'Gerant', 'Caissier'] },
    { label: 'Versements', icon: Receipt, path: '/pos/versements', color: '#0891B2', bg: '#ECFEFF', roles: ['Encaisseur'] },
    // Administration Directeur
    { label: 'Boutiques & Transferts', icon: Store, path: '/pos/magasins', color: '#0D9488', bg: '#F0FDFA', roles: ['Directeur', 'Gerant', 'SuperAdmin'] },
    { label: 'Paramètres', icon: Settings, path: '/pos/settings', color: '#64748B', bg: '#F1F5F9', roles: ['Directeur'] },
    { label: 'Utilisateurs', icon: Shield, path: '/pos/users', color: '#475569', bg: '#F8FAFC', roles: ['Directeur', 'Gerant'] },
    { label: 'Modules Caissier', icon: ToggleRight, path: '/pos/cashier-modules', color: '#3B82F6', bg: '#EFF6FF', roles: ['Directeur', 'Gerant'] },
    { label: 'Versements', icon: Receipt, path: '/pos/versements/admin', color: '#0891B2', bg: '#ECFEFF', roles: ['Directeur', 'SuperAdmin'] },
    { label: 'Erreurs Sync', icon: Shield, path: '/pos/sync-errors', color: '#DC2626', bg: '#FEF2F2', roles: ['Directeur', 'Gerant', 'Caissier'] },
    { label: 'Remises', icon: Tag, path: '/pos/discounts', color: '#D97706', bg: '#FFFBEB', roles: ['Directeur'] },
    { label: 'Rapports', icon: BarChart3, path: '/pos/reports', color: '#06B6D4', bg: '#ECFEFF', roles: ['Directeur'] },
    { label: 'Exports Excel', icon: FileSpreadsheet, path: '/export', color: '#059669', bg: '#ECFDF5', roles: ['Directeur', 'Gerant'] },
    // Gestion catalogue Gérant
    { label: 'Produits à compléter', icon: FileSpreadsheet, path: '/pos/products?tab=complete', color: '#F59E0B', bg: '#FFFBEB', roles: ['Gerant'] },
    { label: 'Fournisseurs', icon: Truck, path: '/pos/suppliers', color: '#7C3AED', bg: '#F5F3FF', roles: ['Directeur', 'Gerant'] },
    { label: 'Stock', icon: Warehouse, path: '/pos/stock', color: '#4F46E5', bg: '#EEF2FF', roles: ['Directeur', 'Gerant', 'Caissier'] },
    { label: 'Approvisionnement', icon: Truck, path: '/pos/supply', color: '#EA580C', bg: '#FFF7ED', roles: ['Directeur', 'Gerant', 'Caissier'] },
    { label: 'Inventaire', icon: ClipboardList, path: '/pos/inventory', color: '#0D9488', bg: '#F0FDFA', roles: ['Directeur', 'Gerant', 'Caissier'] },
  ];

  const normalizeRole = (role?: string | null): string => {
    if (!role) return '';
    const r = role.toLowerCase().trim();
    if (r.includes('commercial')) return 'Commercial';
    if (r.includes('directeur adjoint') || r.includes('adjoint')) return 'Directeur adjoint';
    if (r.includes('directeur')) return 'Directeur';
    if (r.includes('responsable')) return 'Responsable';
    if (r.includes('superadmin') || r.includes('admin')) return 'SuperAdmin';
    if (r.includes('caissier')) return 'Caissier';
    if (r.includes('gerant') || r.includes('gérant')) return 'Gerant';
    if (r.includes('encaisseur')) return 'Encaisseur';
    return role;
  };

  const userRole = normalizeRole(currentUser?.role);
  const userPosRole = normalizeRole(currentUser?.posRole);
  const isCommercial = userRole === 'Commercial';
  const userModuleNavItems = crmNavItems.filter(item =>
    item.permissionKey && isCrmUserGrantModule(item.permissionKey)
  );

  const isCrmRoute = location.pathname.startsWith('/commercial') ||
                     location.pathname.startsWith('/responsable') || 
                     location.pathname.startsWith('/crm') || 
                     location.pathname.startsWith('/devis') || 
                     location.pathname.startsWith('/bon-livraison') ||
                     location.pathname.startsWith('/clients') || 
                     location.pathname.startsWith('/documents') || 
                      location.pathname.startsWith('/factures') ||
                      location.pathname.startsWith('/fournisseurs-factures') ||
                     location.pathname.startsWith('/services') ||
                     location.pathname.startsWith('/prestations') ||
                     location.pathname.startsWith('/utilisateurs') ||
                     location.pathname.startsWith('/parametres');

  // Le mode POS ne s'active que pour les rôles autorisés et jamais pour un commercial pur ou sur route CRM
  // (sauf les rôles POS principaux qui gardent leur menu POS lorsqu'ils ouvrent un module activable comme Call Center)
  const canAccessPos = isDirection || userRole === 'Caissier' || userRole === 'Gerant' || userRole === 'Encaisseur' || !!userPosRole;
  const isPosPrimaryRole = ['Caissier', 'Gerant', 'Encaisseur'].includes(userRole);
  const isPos = canAccessPos && !isCommercial && (
    isPosPrimaryRole || (!isCrmRoute && (location.pathname.startsWith('/pos') || posWorkspace.active))
  );
  const navItems = isPos ? [...posNavItems, ...userModuleNavItems] : crmNavItems;
  const effectiveRole = (isPos && userPosRole) ? userPosRole : userRole;

  // Filtrer les éléments selon le rôle de l'utilisateur connecté et ses permissions
  const visibleNavItems = navItems.filter(item => {
    if (!currentUser) return false;

    // Espace Commercial (Commercial connecté uniquement)
    if (isCommercial) {
      if (item.path === '/') return false;
      const hasCommercialRole = item.roles.some(r => r.toLowerCase() === 'commercial');
      if (!hasCommercialRole) return false;

      // Par défaut actif pour les commerciaux sauf si explicitement désactivé à false
      // (sauf les modules sur attribution stricte : Prospects, Call Center, Rendez-vous)
      if (item.permissionKey) {
        if (isCrmUserGrantModule(item.permissionKey)) {
          if (currentUser[item.permissionKey] !== true) return false;
        } else if (!isCrmModuleAlwaysOn(item.permissionKey) && currentUser[item.permissionKey] === false) {
          return false;
        }
        if (item.permissionKey === 'crmTeamReportsEnabled' && !currentUser.crmTeamReportsEnabled) return false;
      }
      return true;
    }

    // Vue SuperAdmin standard (l'espace commercial lui est interdit : cf. rôles des routes)
    const hasRole = item.roles.some(r => r.toLowerCase() === effectiveRole.toLowerCase());
    if (!hasRole) return false;

    // Permissions CRM granulaires pour tous les collaborateurs
    if (item.permissionKey) {
      if (isCrmUserGrantModule(item.permissionKey)) {
        if (currentUser[item.permissionKey] !== true) return false;
      } else if (!isPos && !isCrmModuleAlwaysOn(item.permissionKey) && currentUser[item.permissionKey] === false) {
        return false;
      }
      if (!isPos && item.permissionKey === 'crmTeamReportsEnabled' && !currentUser.crmTeamReportsEnabled && !isDirection) return false;
    }

    if (isPos && effectiveRole === 'Caissier') {
      // Miroir exact des gardes RequirePosModule (App.tsx) : seul `false` explicite bloque.
      // `undefined`/`null` = opt-out actif, comme partout ailleurs (CRM, guards in-page).
      if (item.label === 'Catalogue' && currentUser.posCatalogueEnabled === false) return false;
      if (item.label === 'Retours' && currentUser.posReturnsEnabled === false) return false;
      if (item.label === 'Approvisionnement' && currentUser.posSupplyEnabled === false) return false;
      if (item.label === 'Inventaire' && currentUser.posInventoryEnabled === false) return false;
      if ((item.label === 'Stock' || item.label === 'Mouvements Stock') && currentUser.posStockEnabled === false) return false;
    }
    return true;
  });

  // Unique paths for POS (some items share the same path for different roles)
  const uniqueVisibleNavItems = visibleNavItems.filter((item, index, self) => 
    index === self.findIndex(i => i.path === item.path)
  );

  // Appliquer l'ordre personnalisé pour le menu CRM si défini
  const finalVisibleNavItems = React.useMemo(() => {
    if (isPos || !customMenuOrder || customMenuOrder.length === 0) {
      return uniqueVisibleNavItems;
    }
    const orderMap = new Map<string, number>();
    customMenuOrder.forEach((path, idx) => {
      orderMap.set(path, idx);
    });

    return [...uniqueVisibleNavItems].sort((a, b) => {
      const indexA = orderMap.has(a.path) ? orderMap.get(a.path)! : 999;
      const indexB = orderMap.has(b.path) ? orderMap.get(b.path)! : 999;
      return indexA - indexB;
    });
  }, [uniqueVisibleNavItems, isPos, customMenuOrder]);

  return (
    <aside className={`sidebar ${mobileOpen ? "mobile-open" : ""}`}>
      <div className="user-profile">
        <div className="avatar">
          <UserCircle size={44} />
        </div>
        <div className="user-info">
          <div className="user-name">{currentUser?.name || 'Utilisateur'}</div>
          <div className="user-role">{currentUser?.role || 'Aucun rôle'}</div>
          {serviceName && (
            <div className="sidebar-service-badge" title={`Pôle / Service rattaché : ${serviceName}`}>
              <Building2 size={12} style={{ flexShrink: 0 }} />
              <span>{serviceName}</span>
            </div>
          )}
        </div>
      </div>

      <nav className="nav-menu">
        <ul className="nav-list">
          {finalVisibleNavItems.map((item) => {
            const isActive = location.pathname === item.path || 
              (item.path === '/crm/rapports-equipe' && (location.pathname === '/crm/rapports-equipe' || (location.pathname === '/crm/rapports' && location.search.includes('tab=supervision')))) ||
              (item.path === '/crm/rapports' && location.pathname === '/crm/rapports' && !location.search.includes('tab=supervision')) ||
              (item.path !== '/' && item.path !== '/crm/rapports' && item.path !== '/crm/rapports-equipe' && location.pathname.startsWith(item.path));
            const isClicked = clickedPath === item.path;

            return (
              <li key={item.path} className={`nav-item ${isActive ? 'active' : ''}`}>
                <Link 
                  to={item.path} 
                  className={`nav-link ${isClicked ? 'clicked' : ''}`}
                  onClick={() => handleItemClick(item.path)}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
                >
                  <div style={{ display: 'flex', alignItems: 'center' }}>
                    <span 
                      className="nav-icon-badge" 
                      style={{ 
                        backgroundColor: item.bg, 
                        color: item.color,
                        boxShadow: isActive ? `0 4px 12px ${item.color}35` : undefined
                      }}
                    >
                      <item.icon size={18} />
                    </span>
                    <span>{item.label}</span>
                  </div>
                  {(item.path === '/pos/sync-errors' || item.path === '/crm/sync-errors') && syncErrorsCount > 0 && (
                    <span className="sidebar-sync-badge" title={`${syncErrorsCount} action(s) en erreur`}>
                      {syncErrorsCount > 99 ? '99+' : syncErrorsCount}
                    </span>
                  )}
                  {item.path === '/crm/rapports-equipe' && unreadDirectionReportsCount > 0 && (
                    <span className="sidebar-report-badge" title={`${unreadDirectionReportsCount} nouveau(x) rapport(s) d'activité reçu(s)`}>
                      {unreadDirectionReportsCount > 99 ? '99+' : unreadDirectionReportsCount}
                    </span>
                  )}
                  {item.path === '/crm/rapports' && unreadMyReportsCount > 0 && (
                    <span className="sidebar-report-badge" title={`${unreadMyReportsCount} notification(s) : rappel ou retour Direction`}>
                      {unreadMyReportsCount > 99 ? '99+' : unreadMyReportsCount}
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <div style={{ padding: '16px', marginTop: 'auto', borderTop: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <InstallButton />
        <button 
          onClick={handleLogout}
          style={{ 
            width: '100%', 
            display: 'flex', 
            alignItems: 'center', 
            justifyContent: 'center', 
            gap: '8px', 
            padding: '10px',
            backgroundColor: 'var(--color-primary, #0D9488)',
            border: 'none',
            borderRadius: '8px',
            color: 'white',
            fontWeight: 600,
            fontSize: '0.9rem',
            cursor: 'pointer',
            transition: 'opacity 0.2s, transform 0.1s'
          }}
          onMouseOver={e => e.currentTarget.style.opacity = '0.92'}
          onMouseOut={e => e.currentTarget.style.opacity = '1'}
          onMouseDown={e => e.currentTarget.style.transform = 'scale(0.98)'}
          onMouseUp={e => e.currentTarget.style.transform = 'scale(1)'}
        >
          <LogOut size={16} /> Déconnexion
        </button>
      </div>
    </aside>
  );
}
