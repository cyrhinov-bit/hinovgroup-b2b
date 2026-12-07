/**
 * Utilitaire de gestion de l'ordre personnalisé des onglets du menu CRM.
 * Supabase est la source persistante ; le localStorage sert de cache local.
 */

import { supabase } from '../lib/supabase';

const STORAGE_PREFIX = 'crm_menu_order_';
export const CRM_MENU_ORDER_EVENT = 'crm-menu-order-changed';

function parsePaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((path) => typeof path === 'string')) return null;
  return value;
}

function cacheCrmMenuOrder(userId: string, paths: string[]): void {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${userId}`, JSON.stringify(paths));
  } catch (error) {
    console.error('Erreur lors de la mise en cache de l’ordre du menu CRM :', error);
  }
}

async function persistCrmMenuOrder(userId: string, paths: string[]): Promise<void> {
  const { error } = await supabase
    .from('crm_menu_orders')
    .upsert({ user_id: userId, paths }, { onConflict: 'user_id' });
  if (error) throw error;
}

/**
 * Récupère l'ordre sauvegardé des chemins pour un utilisateur
 */
export function getSavedCrmMenuOrder(userId?: string): string[] | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${userId}`);
    if (!raw) return null;
    return parsePaths(JSON.parse(raw));
  } catch (error) {
    console.error('Erreur lors de la lecture de l’ordre du menu CRM :', error);
    return null;
  }
}

/**
 * Charge l'ordre depuis Supabase et migre vers le cloud un éventuel ordre local existant.
 */
export async function loadCrmMenuOrder(userId?: string): Promise<string[] | null> {
  if (!userId) return null;

  const localPaths = getSavedCrmMenuOrder(userId);
  const { data, error } = await supabase
    .from('crm_menu_orders')
    .select('paths')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;

  const remotePaths = parsePaths(data?.paths);
  if (remotePaths !== null) {
    cacheCrmMenuOrder(userId, remotePaths);
    return remotePaths;
  }

  if (localPaths?.length) {
    await persistCrmMenuOrder(userId, localPaths);
    return localPaths;
  }

  return null;
}

/**
 * Sauvegarde dans le cache local et dans Supabase pour un utilisateur.
 */
export async function saveCrmMenuOrder(userId: string, paths: string[]): Promise<void> {
  if (!userId) return;
  cacheCrmMenuOrder(userId, paths);
  window.dispatchEvent(new CustomEvent(CRM_MENU_ORDER_EVENT, { detail: { userId, paths } }));
  await persistCrmMenuOrder(userId, paths);
}

/**
 * Réinitialise l'ordre aux valeurs par défaut pour un utilisateur.
 */
export async function resetCrmMenuOrder(userId: string): Promise<void> {
  if (!userId) return;

  try {
    localStorage.removeItem(`${STORAGE_PREFIX}${userId}`);
  } catch (error) {
    console.error('Erreur lors de la suppression du cache de l’ordre du menu CRM :', error);
    throw error;
  }

  const { error } = await supabase
    .from('crm_menu_orders')
    .delete()
    .eq('user_id', userId);
  if (error) throw error;

  window.dispatchEvent(new CustomEvent(CRM_MENU_ORDER_EVENT, { detail: { userId, paths: null } }));
}
