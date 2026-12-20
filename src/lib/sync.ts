import { v4 as uuidv4 } from 'uuid';
import { db, ensureDbHealth } from './db';
import { supabase } from './supabase';

const isUuid = (value?: string) => !!value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export const LEGACY_SERVICE_ID_MAP: Record<string, string> = {
  'srv-photocopie-nb-recto': '11111111-0000-0000-0000-000000000001',
  'srv-photocopie-nb-rv': '11111111-0000-0000-0000-000000000002',
  'srv-impression-nb': '11111111-0000-0000-0000-000000000003',
  'srv-impression-col': '11111111-0000-0000-0000-000000000004',
  'srv-scan-a4': '11111111-0000-0000-0000-000000000005',
  'srv-plast-a4': '11111111-0000-0000-0000-000000000006',
  'srv-reliure': '11111111-0000-0000-0000-000000000007',
  'SRV-COP-NB-R': '11111111-0000-0000-0000-000000000001',
  'SRV-COP-NB-RV': '11111111-0000-0000-0000-000000000002',
  'SRV-IMP-NB': '11111111-0000-0000-0000-000000000003',
  'SRV-IMP-COL': '11111111-0000-0000-0000-000000000004',
  'SRV-SCAN-A4': '11111111-0000-0000-0000-000000000005',
  'SRV-PLAST-A4': '11111111-0000-0000-0000-000000000006',
  'SRV-RELIURE': '11111111-0000-0000-0000-000000000007',
};

export const resolveProductUuid = (id?: string, reference?: string): string => {
  if (isUuid(id)) return id!;
  if (id && LEGACY_SERVICE_ID_MAP[id]) return LEGACY_SERVICE_ID_MAP[id];
  if (reference && LEGACY_SERVICE_ID_MAP[reference]) return LEGACY_SERVICE_ID_MAP[reference];
  return id || '';
};

// Table de remappage catalogue fantôme → produit serveur (persistée).
// Quand le poste détient des doublons locaux (même référence, UUID différent),
// leurs actions ne doivent JAMAIS repartir avec l'ancien UUID : ventes et
// mouvements sont réécrits vers le gardien, les upserts produit du fantôme
// sont abandonnés (le gardien fait foi côté serveur).
const PRODUCT_REMAP_KEY = 'hinov_product_remap_v1';

export const getProductRemap = (): Record<string, string> => {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PRODUCT_REMAP_KEY) : null;
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

export const setProductRemap = (map: Record<string, string>): void => {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PRODUCT_REMAP_KEY, JSON.stringify(map));
    }
  } catch { /* non bloquant */ }
};

export const remapProductId = (id?: string | null): string | null | undefined => {
  if (!id) return id;
  const map = getProductRemap();
  return map[id] || id;
};

const remapLines = (lines: any[] | undefined): any[] | undefined => {
  if (!Array.isArray(lines)) return lines;
  const map = getProductRemap();
  if (Object.keys(map).length === 0) return lines;
  let changed = false;
  const next = lines.map((l: any) => {
    if (!l || typeof l !== 'object') return l;
    const pid = l.productId ?? l.product_id;
    if (typeof pid === 'string' && map[pid]) {
      changed = true;
      const out = { ...l };
      if ('productId' in out) out.productId = map[pid];
      if ('product_id' in out) out.product_id = map[pid];
      return out;
    }
    return l;
  });
  return changed ? next : lines;
};

/**
 * Applique le remappage à une action avant enfilage.
 * Retourne null si l'action doit être abandonnée (upsert/suppression d'un
 * fantôme : le gardien serveur fait foi), sinon le payload (cloné si modifié).
 */
export const applyProductRemapToAction = (type: SyncActionType, payload: any): { drop: boolean; payload: any } => {
  const map = getProductRemap();
  if (Object.keys(map).length === 0 || !payload || typeof payload !== 'object') {
    return { drop: false, payload };
  }
  const mappedId = (id: any) => (typeof id === 'string' && map[id] ? map[id] : id);
  switch (type) {
    case 'INSERT_POS_PRODUCT':
    case 'UPDATE_POS_PRODUCT':
    case 'DELETE_POS_PRODUCT': {
      const id = payload.id;
      if (typeof id === 'string' && map[id]) {
        console.info(`[Sync] Action ${type} abandonnée (produit fantôme remappé) :`, id);
        return { drop: true, payload };
      }
      return { drop: false, payload };
    }
    case 'INSERT_POS_TRANSACTION':
    case 'UPDATE_POS_TRANSACTION':
    case 'INSERT_POS_RETURN':
    case 'UPDATE_POS_RETURN':
    case 'INSERT_POS_STOCK_ENTRY':
    case 'UPDATE_POS_STOCK_ENTRY':
    case 'INSERT_POS_INVENTORY':
    case 'UPDATE_POS_INVENTORY': {
      const lines = remapLines(payload.lines);
      const exchangeLines = remapLines(payload.exchangeLines);
      if (lines === payload.lines && exchangeLines === payload.exchangeLines) {
        return { drop: false, payload };
      }
      return { drop: false, payload: { ...payload, lines, exchangeLines } };
    }
    case 'INSERT_POS_STOCK_MOVEMENT': {
      if (typeof payload.productId === 'string' && map[payload.productId]) {
        return { drop: false, payload: { ...payload, productId: map[payload.productId] } };
      }
      return { drop: false, payload };
    }
    default:
      // Autres actions : remappe l'id produit direct s'il existe (mouvements CRM, etc.)
      if (typeof payload.productId === 'string' && map[payload.productId]) {
        return { drop: false, payload: { ...payload, productId: mappedId(payload.productId) } };
      }
      return { drop: false, payload };
  }
};

// Cache court des IDs produits serveur : évite qu'une ligne référençant un
// produit inconnu (supprimé, créé sur un autre poste pas encore synchronisé)
// fasse échouer toute la vente (FK) → vente enregistrée mais « 0 articles ».
let serverProductIdsCache: { at: number; ids: Set<string> } | null = null;
async function fetchServerProductIds(force = false): Promise<Set<string> | null> {
  const now = Date.now();
  if (!force && serverProductIdsCache && now - serverProductIdsCache.at < 60_000) return serverProductIdsCache.ids;
  try {
    const rows = await fetchAllRemoteRows('pos_products', 'id');
    const ids = new Set<string>(rows.map((r: any) => String(r.id)));
    serverProductIdsCache = { at: now, ids };
    return ids;
  } catch {
    return null;
  }
}
// Neutralise les product_id inconnus du serveur : la ligne est conservée
// (description/quantité/prix, produit détaché) au lieu de perdre toutes les lignes.
// Ne touche à rien si le catalogue serveur est injoignable (ids null).
function sanitizeSaleLines<T extends { product_id?: string | null; description?: string }>(p_lines: T[], serverIds: Set<string> | null): { lines: T[]; neutralized: string[] } {
  const neutralized: string[] = [];
  if (!serverIds) return { lines: p_lines, neutralized };
  const lines = (p_lines || []).map((l) => {
    const pid = (l as any).product_id;
    if (pid && !serverIds.has(String(pid))) {
      neutralized.push(`${(l as any).description || 'Article'} (${String(pid).slice(0, 8)})`);
      return { ...(l as any), product_id: null };
    }
    return l;
  });
  return { lines, neutralized };
}
// Lecture paginée STABLE (PostgREST limite à 1000 lignes) : tri par id sur
// TOUTES les pages. Sans ordre, Postgres ne garantit pas l'ordre entre deux
// requêtes .range() : des lignes étaient sautées ou lues deux fois, et la
// réconciliation croyait des ventes absentes (re-push + double décrément).
async function fetchAllRemoteRows(table: string, select: string): Promise<any[]> {
  const out: any[] = [];
  const PAGE = 1000;
  for (let page = 0; page < 200; page++) {
    const from = page * PAGE;
    const { data, error } = await supabase.from(table).select(select).order('id', { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw new Error(`[NetworkError] ${error.message}`);
    const rows = (data || []) as any[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}
async function fetchAllRemoteIds(table: string): Promise<Set<string>> {
  const rows = await fetchAllRemoteRows(table, 'id');
  return new Set(rows.filter((r: any) => r?.id).map((r: any) => String(r.id)));
}

// ─── Stock serveur idempotent ───────────────────────────────────────────────
// Tout mouvement de stock serveur passe par apply_pos_stock_delta(op_id, …) :
// un même op_id n'est appliqué qu'une fois (rejeu, timeout, multi-onglets,
// réconciliation). Plus aucune quantité absolue n'est poussée vers le serveur.
// Repli sur increment_pos_stock (non idempotent) si la migration
// 20261215120000_pos_sync_hardening n'est pas encore déployée.
let stockLedgerAvailable: boolean | null = null;
export const applyServerStockDelta = async (
  opId: string,
  productId: string | null | undefined,
  delta: number,
  magasinId?: string | null
): Promise<{ error: any }> => {
  const d = Number(delta);
  if (!opId || !productId || !isUuid(productId) || !Number.isFinite(d) || d === 0) return { error: null };
  if (stockLedgerAvailable !== false) {
    const { error } = await supabase.rpc('apply_pos_stock_delta', {
      p_op_id: opId,
      p_product_id: productId,
      p_delta: d,
      p_magasin_id: magasinId && isUuid(magasinId) ? magasinId : null,
    });
    if (!error) {
      stockLedgerAvailable = true;
      return { error: null };
    }
    const code = String(error.code || '');
    if (code !== '42883' && code !== 'PGRST202') return { error };
    stockLedgerAvailable = false;
    console.warn('[Sync] apply_pos_stock_delta absent (migration non déployée) : repli increment_pos_stock non idempotent.');
  }
  const { error } = await supabase.rpc('increment_pos_stock', { p_product_id: productId, p_delta: d });
  return { error };
};

// ─── Pierres tombales des purges POS ────────────────────────────────────────
// Une purge (historique ou période) est enregistrée côté serveur dans
// pos_purges. Chaque poste l'applique à son cache et ne repousse plus jamais
// une vente/retour/session couverte (sinon : ventes ressuscitées + stock
// décrémenté une seconde fois depuis un autre poste).
export const DEFAULT_POS_MAGASIN_ID = '00000000-0000-0000-0000-000000000001';
export interface PosPurge {
  id: string;
  startDate: string | null;
  endDate: string | null;
  magasinId: string | null;
  tz: string;
  createdAt: string;
}
let purgesCache: { at: number; list: PosPurge[] } | null = null;
export const fetchPosPurges = async (force = false): Promise<PosPurge[]> => {
  const now = Date.now();
  if (!force && purgesCache && now - purgesCache.at < 60_000) return purgesCache.list;
  try {
    const { data, error } = await supabase.from('pos_purges').select('id,start_date,end_date,magasin_id,tz,created_at');
    if (error) return purgesCache?.list || [];
    const list: PosPurge[] = ((data || []) as any[]).map(p => ({
      id: p.id,
      startDate: p.start_date || null,
      endDate: p.end_date || null,
      magasinId: p.magasin_id || null,
      tz: p.tz || 'UTC',
      createdAt: p.created_at,
    }));
    purgesCache = { at: now, list };
    return list;
  } catch {
    return purgesCache?.list || [];
  }
};
// Identifiants écartés (« copie » d'une vente ou d'une session déjà enregistrée
// sous un autre id) → identifiant conservé. Lecture seule, cache d'une minute.
export interface PosIdAliases { sale: Map<string, string>; session: Map<string, string> }
let aliasesCache: { at: number; value: PosIdAliases } | null = null;
export const fetchPosIdAliases = async (force = false): Promise<PosIdAliases> => {
  const now = Date.now();
  const fallback = aliasesCache?.value || { sale: new Map(), session: new Map() };
  if (!force && aliasesCache && now - aliasesCache.at < 60_000) return aliasesCache.value;
  try {
    const value: PosIdAliases = { sale: new Map(), session: new Map() };
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase.from('pos_id_aliases').select('entity,old_id,kept_id')
        .order('entity').order('old_id').range(from, from + PAGE - 1);
      if (error) return fallback;
      const rows = (data || []) as any[];
      for (const row of rows) {
        (row.entity === 'session' ? value.session : value.sale).set(String(row.old_id), String(row.kept_id));
      }
      if (rows.length < PAGE) break;
    }
    aliasesCache = { at: now, value };
    return value;
  } catch {
    return fallback;
  }
};
/** Même vente sous un autre id : même montant, même caissier, même instant (à 2 s près). */
const isSameSale = (a: any, b: any): boolean =>
  Number(a.total) === Number(b.total)
  && (a.cashier_id || null) === (b.cashier_id || null)
  && Math.abs(new Date(a.date).getTime() - new Date(b.date).getTime()) <= 2000;
export const localTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};
const dayKeyInTz = (iso: string, tz: string): string => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  } catch {
    return String(iso).slice(0, 10);
  }
};
// Marge anti-décalage d'horloge : un élément créé dans les 10 min précédant la
// purge n'est PAS considéré couvert (mieux vaut un doublon à repurger qu'une
// vente réelle perdue à cause d'une horloge de poste en retard).
const PURGE_CLOCK_MARGIN_MS = 10 * 60 * 1000;
export const isCoveredByPurge = (
  dateIso: string | undefined | null,
  magasinId: string | undefined | null,
  purges: PosPurge[]
): boolean => {
  if (!dateIso || purges.length === 0) return false;
  const t = Date.parse(dateIso);
  if (!Number.isFinite(t)) return false;
  return purges.some(p => {
    const purgedAt = Date.parse(p.createdAt);
    if (!Number.isFinite(purgedAt) || t > purgedAt - PURGE_CLOCK_MARGIN_MS) return false;
    if (p.magasinId && (magasinId || DEFAULT_POS_MAGASIN_ID) !== p.magasinId) return false;
    const day = dayKeyInTz(dateIso, p.tz || 'UTC');
    if (p.startDate && day < p.startDate) return false;
    if (p.endDate && day > p.endDate) return false;
    return true;
  });
};
// Résout un productId local (legacy / fantôme remappé) vers l'UUID serveur.
const resolveReconciledProductId = (raw?: string | null, reference?: string | null): string | null => {
  const remapped = remapProductId(raw ?? undefined);
  const resolved = resolveProductUuid(typeof remapped === 'string' ? remapped : undefined, reference ?? undefined);
  return isUuid(resolved) ? resolved : null;
};
// Insertion des lignes une par une : une ligne en échec ne fait plus perdre
// les autres. Sur violation FK produit, la ligne est rejouée détachée (product_id null).
// Insertion des lignes de retour une par une : même blindage (une ligne au
// produit inconnu est conservée détachée au lieu de perdre tout le retour).
async function upsertReturnLinesResilient(allLinesData: any[]): Promise<{ ok: boolean; neutralized: string[] }> {
  const neutralized: string[] = [];
  let ok = true;
  for (const line of allLinesData) {
    const { error } = await supabase.from('pos_return_lines').upsert([line], { onConflict: 'id' });
    if (!error) continue;
    if (isAuthError(error)) throw new Error(`[AuthError] ${error.message}`);
    if (isNetworkOrTransientError(error)) throw new Error(`[NetworkError] ${error.message}`);
    if (/foreign key|clé étrangère|violates foreign|product_id/i.test(error.message)) {
      const retry = { ...line, product_id: null };
      const { error: retryErr } = await supabase.from('pos_return_lines').upsert([retry], { onConflict: 'id' });
      if (!retryErr) {
        neutralized.push(`${line.description || 'Article'} (${String(line.product_id || '').slice(0, 8)})`);
        console.warn('[Sync] Ligne retour détachée du produit inconnu (retour préservé) :', line.description, line.product_id);
        continue;
      }
      if (isAuthError(retryErr)) throw new Error(`[AuthError] ${retryErr.message}`);
      if (isNetworkOrTransientError(retryErr)) throw new Error(`[NetworkError] ${retryErr.message}`);
      console.error('[Sync] Erreur insertion pos_return_lines :', retryErr.message);
      ok = false;
    } else {
      console.error('[Sync] Erreur insertion pos_return_lines :', error.message);
      ok = false;
    }
  }
  return { ok, neutralized };
}
async function upsertSaleLinesResilient(p_lines: any[]): Promise<{ ok: boolean; neutralized: string[]; errors: string[] }> {
  const neutralized: string[] = [];
  const errors: string[] = [];
  let ok = true;
  for (const line of p_lines) {
    const { error } = await supabase.from('pos_transaction_lines').upsert([line], { onConflict: 'id' });
    if (!error) continue;
    if (isAuthError(error)) throw new Error(`[AuthError] ${error.message}`);
    if (isNetworkOrTransientError(error)) throw new Error(`[NetworkError] ${error.message}`);
    if (/foreign key|clé étrangère|violates foreign|product_id/i.test(error.message)) {
      const retry = { ...line, product_id: null };
      const { error: retryErr } = await supabase.from('pos_transaction_lines').upsert([retry], { onConflict: 'id' });
      if (!retryErr) {
        neutralized.push(`${line.description || 'Article'} (${String(line.product_id || '').slice(0, 8)})`);
        console.warn('[Sync] Ligne vente détachée du produit inconnu (vente préservée) :', line.description, line.product_id);
        continue;
      }
      if (isAuthError(retryErr)) throw new Error(`[AuthError] ${retryErr.message}`);
      if (isNetworkOrTransientError(retryErr)) throw new Error(`[NetworkError] ${retryErr.message}`);
      console.error('[Sync] Erreur insertion pos_transaction_lines :', retryErr.message);
      errors.push(retryErr.message);
      ok = false;
    } else {
      console.error('[Sync] Erreur insertion pos_transaction_lines :', error.message);
      errors.push(error.message);
      ok = false;
    }
  }
  return { ok, neutralized, errors };
}

// ─── Envoi d'une vente / d'un retour POS (chemin UNIQUE) ────────────────────
// Partagé par la file et la réconciliation : avant, les deux chemins
// divergeaient (cost_price, magasin, champs de retour, stock).
const throwIfTransient = (err: any) => {
  if (!err) return;
  if (isAuthError(err)) throw new Error(`[AuthError] ${err.message}`);
  if (isNetworkOrTransientError(err)) throw new Error(`[NetworkError] ${err.message}`);
};

export const mapPosTransactionForServer = (txData: any) => {
  const txId = txData.id || uuidv4();
  const p_transaction: any = {
    id: txId,
    transaction_number: txData.transactionNumber,
    cashier_id: isUuid(txData.cashierId) ? txData.cashierId : null,
    session_id: isUuid(txData.sessionId) ? txData.sessionId : null,
    magasin_id: isUuid(txData.magasinId) ? txData.magasinId : null,
    date: txData.date,
    subtotal: Number(txData.subtotal) || 0,
    discount_amount: Number(txData.discountAmount) || 0,
    total: Number(txData.total) || 0,
    status: txData.status || 'Validée'
  };
  const p_lines = (txData.lines || []).map((l: any) => ({
    id: l.id || uuidv4(),
    transaction_id: txId,
    product_id: resolveReconciledProductId(l.productId ?? l.product_id, l.reference),
    description: l.description || l.name || l.product_name || 'Article',
    quantity: Number(l.quantity) || 1,
    unit_price: Number(l.unitPrice ?? l.unit_price ?? 0),
    discount_percent: Number(l.discountPercent ?? l.discount_percent ?? 0),
    discount_amount: Number(l.discountAmount ?? l.discount_amount ?? 0),
    total: Number(l.total ?? (Number(l.quantity || 1) * Number(l.unitPrice ?? l.unit_price ?? 0))),
    cost_price: Number(l.costPrice ?? l.cost_price ?? 0)
  }));
  const p_payments = (txData.payments || []).map((p: any) => ({
    id: p.id || uuidv4(),
    transaction_id: txId,
    method: p.method || 'Espèces',
    amount: Number(p.amount ?? p_transaction.total),
    reference: p.reference || null
  }));
  return { p_transaction, p_lines, p_payments };
};

/** Pousse une vente (RPC atomique, repli résilient). Lève [NetworkError]/[AuthError] sur erreur transitoire. */
export async function syncPosTransactionToServer(txData: any): Promise<{ ok: boolean; neutralized: string[] }> {
  const { p_transaction, p_lines, p_payments } = mapPosTransactionForServer(txData);
  const neutralized: string[] = [];

  // Garde B7 : produits inconnus du serveur détachés AVANT le RPC (sinon la FK
  // fait échouer toute la vente).
  try {
    const serverIds = await fetchServerProductIds();
    if (serverIds) {
      const s = sanitizeSaleLines(p_lines, serverIds);
      if (s.neutralized.length > 0) {
        neutralized.push(...s.neutralized);
        p_lines.splice(0, p_lines.length, ...s.lines);
        console.warn('[Sync] Produits inconnus détachés avant envoi (vente préservée) :', s.neutralized.join(', '));
      }
    }
  } catch { /* catalogue injoignable : le repli résilient prendra le relais */ }

  const { error } = await supabase.rpc('process_pos_transaction', {
    p_transaction, p_lines, p_payments, p_stock_entry: null, p_stock_entry_lines: null
  });
  if (!error) return { ok: true, neutralized };
  throwIfTransient(error);

  // Rejeu sous un compte sans droits caisse : si la vente est déjà complète sur
  // le serveur (synchronisée par le caissier), l'action est simplement soldée.
  noteSyncFailure(error);
  if (error.code === '42501' || /Accès POS refusé/i.test(error.message || '')) {
    const { data: serverTx } = await supabase.from('pos_transactions').select('id').eq('id', p_transaction.id).maybeSingle();
    if (serverTx) {
      const { count } = await supabase.from('pos_transaction_lines').select('id', { count: 'exact', head: true }).eq('transaction_id', p_transaction.id);
      if ((count ?? 0) >= p_lines.length) {
        console.info('[Sync] Vente déjà présente sur le serveur, rejeu soldé :', p_transaction.transaction_number);
        return { ok: true, neutralized };
      }
    }
    return { ok: false, neutralized };
  }
  console.warn('[Sync] RPC process_pos_transaction échoué, repli sur insertion directe :', error.message);

  // Repli. Si l'entête existe déjà (rejeu), on ne la réécrit pas (un statut
  // Annulée/Retournée posé depuis ne doit pas redevenir Validée) et on ne
  // décrémente pas le stock des lignes legacy (sans journal).
  let txPreExists = false;
  {
    const { data: preTx, error: preErr } = await supabase.from('pos_transactions').select('id').eq('id', p_transaction.id).maybeSingle();
    throwIfTransient(preErr);
    txPreExists = !!preTx;
  }
  if (!txPreExists) {
    let header: any = { ...p_transaction };
    let { error: txErr } = await supabase.from('pos_transactions').insert([header]);
    if (txErr && isForeignKeyError(txErr) && header.magasin_id) {
      header = { ...header, magasin_id: null };
      ({ error: txErr } = await supabase.from('pos_transactions').insert([header]));
    }
    if (txErr && isUniqueViolationError(txErr) && /transaction_number/i.test(`${txErr.message} ${txErr.details || ''}`)) {
      // Même vente déjà enregistrée sous un autre id (renvoi) : soldée, jamais dupliquée.
      const { data: holder, error: holderErr } = await supabase.from('pos_transactions')
        .select('id,total,cashier_id,date').eq('transaction_number', header.transaction_number).maybeSingle();
      throwIfTransient(holderErr);
      if (holder && isSameSale(holder, header)) return { ok: true, neutralized };
      // Numéro en collision avec une AUTRE vente : renumérotation déterministe.
      header = { ...header, transaction_number: `${header.transaction_number}-${String(header.id).slice(0, 8)}` };
      ({ error: txErr } = await supabase.from('pos_transactions').insert([header]));
    }
    if (txErr && isUniqueViolationError(txErr) && !/transaction_number/i.test(`${txErr.message} ${txErr.details || ''}`)) {
      txErr = null; // inséré entre-temps (autre poste) : on complète les enfants
      txPreExists = true;
    }
    if (txErr) {
      throwIfTransient(txErr);
      noteSyncFailure(txErr);
      console.error('[Sync] Insertion directe pos_transactions échouée :', txErr.message);
      return { ok: false, neutralized };
    }
  }

  let childrenOk = true;
  if (p_lines.length > 0) {
    const res = await upsertSaleLinesResilient(p_lines);
    if (!res.ok) childrenOk = false;
    neutralized.push(...res.neutralized);
  }
  if (p_payments.length > 0) {
    const { error: payErr } = await supabase.from('pos_payments').upsert(p_payments, { onConflict: 'id' });
    if (payErr) {
      throwIfTransient(payErr);
      console.error('[Sync] Erreur insertion pos_payments :', payErr.message);
      childrenOk = false;
    }
  }
  if (p_transaction.status !== 'Annulée' && !txPreExists) {
    for (const l of p_lines) {
      if (!l.product_id || !(Number(l.quantity) > 0)) continue;
      // Même op_id que le RPC ('sale:<ligne>') : jamais deux décréments.
      const { error: stErr } = await applyServerStockDelta(`sale:${l.id}`, l.product_id, -Number(l.quantity), p_transaction.magasin_id);
      if (stErr) {
        throwIfTransient(stErr);
        console.error('[Sync] Stock vente non remonté :', stErr.message);
        childrenOk = false;
      }
    }
  }
  if (!childrenOk) console.error('[Sync] Insertion directe pos_transactions incomplète (lignes/paiements/stock).');
  if (neutralized.length > 0) console.warn('[Sync] Vente synchronisée avec lignes détachées (produits inconnus) :', neutralized.join(', '));
  return { ok: childrenOk, neutralized };
}

/** Pousse un retour (entête + lignes + stock idempotent). Lève sur erreur transitoire. */
export async function syncPosReturnToServer(returnData: any): Promise<{ ok: boolean }> {
  const lines: any[] = returnData.lines || [];
  const exchangeLines: any[] = returnData.exchangeLines || [];
  // Anti-double-comptage legacy : retour déjà Traité côté serveur avant nous.
  let preStatus: string | null = null;
  {
    const { data: preRet, error: preErr } = await supabase.from('pos_returns').select('status').eq('id', returnData.id).maybeSingle();
    throwIfTransient(preErr);
    preStatus = (preRet as any)?.status ?? null;
  }
  const magasinId = isUuid(returnData.magasinId) ? returnData.magasinId : null;
  if (preStatus === null) {
    let header: any = {
      id: returnData.id, return_number: returnData.returnNumber,
      transaction_id: isUuid(returnData.transactionId) ? returnData.transactionId : null,
      session_id: isUuid(returnData.sessionId) ? returnData.sessionId : null,
      magasin_id: magasinId,
      date: returnData.date,
      type: returnData.type, total_refund: returnData.totalRefund ?? 0,
      total_exchange: returnData.totalExchange ?? 0,
      amount_to_pay: returnData.amountToPay ?? 0,
      refund_method: returnData.refundMethod || 'Espèces',
      complement_transaction_id: isUuid(returnData.complementTransactionId) ? returnData.complementTransactionId : null,
      status: returnData.status,
      notes: returnData.notes || null,
      created_by: isUuid(returnData.createdBy) ? returnData.createdBy : null
    };
    let { error } = await supabase.from('pos_returns').upsert([header], { onConflict: 'id' });
    if (error && isForeignKeyError(error)) {
      // magasin / complément / session pas encore côté serveur : entête sans ces liens.
      header = { ...header, magasin_id: null, complement_transaction_id: null };
      ({ error } = await supabase.from('pos_returns').upsert([header], { onConflict: 'id' }));
    }
    if (error) {
      throwIfTransient(error);
      console.error('[Sync] INSERT_POS_RETURN échoué :', error.message);
      return { ok: false };
    }
  }
  let ok = true;
  const allLinesData: any[] = [
    ...lines.map((l: any) => ({
      id: l.id || uuidv4(), return_id: returnData.id,
      product_id: resolveReconciledProductId(l.productId, l.reference),
      description: l.description, quantity: l.quantity, unit_price: l.unitPrice,
      total: l.total, reason: l.reason || 'Retour'
    })),
    ...exchangeLines.map((l: any) => ({
      id: l.id || uuidv4(), return_id: returnData.id,
      product_id: resolveReconciledProductId(l.productId, l.reference),
      description: l.description, quantity: l.quantity, unit_price: l.unitPrice,
      total: l.total, reason: 'Échange'
    })),
  ];
  if (allLinesData.length > 0) {
    const res = await upsertReturnLinesResilient(allLinesData);
    if (!res.ok) ok = false;
    if (res.neutralized.length > 0) console.warn('[Sync] Retour synchronisé avec lignes détachées :', res.neutralized.join(', '));
  }
  // Stock : retours +, échanges − ; op_id par ligne (idempotent), sauf retour
  // déjà Traité côté serveur avant nous (traité par l'ancien code, sans journal).
  if (returnData.status === 'Traité' && preStatus !== 'Traité') {
    for (const l of allLinesData) {
      if (!l.product_id || !(Number(l.quantity) > 0)) continue;
      const isExchange = l.reason === 'Échange';
      const { error: stErr } = await applyServerStockDelta(`${isExchange ? 'exch' : 'ret'}:${l.id}`, l.product_id, isExchange ? -Number(l.quantity) : Number(l.quantity), magasinId);
      if (stErr) {
        throwIfTransient(stErr);
        console.error('[Sync] Stock retour non remonté :', stErr.message);
        ok = false;
      }
    }
  }
  return { ok };
}

export type SyncActionType = 'INSERT_CLIENT' | 'UPDATE_CLIENT' | 'DELETE_CLIENT' |
                              'INSERT_FACTURE_PAIEMENT' |
                             'INSERT_COUT' | 'UPDATE_COUT' | 'DELETE_COUT' |
                             'INSERT_OBJECTIF' | 'UPDATE_OBJECTIF' | 'DELETE_OBJECTIF' |
                             'INSERT_PRIME' | 'UPDATE_PRIME_STATUS' |
                             'INSERT_PRIME_AUDIT_LOG' |
                             'UPDATE_SCORING_RULE' | 'UPSERT_CLASSEMENT' |
                             'INSERT_QUOTE' | 'UPDATE_QUOTE' | 'DELETE_QUOTE' |
                             'UPSERT_DELIVERY_NOTE' | 'DELETE_DELIVERY_NOTE' |
                             'INSERT_SALE' | 'UPDATE_SALE' | 'DELETE_SALE' |
                             'INSERT_COMMISSION' | 'UPDATE_COMMISSION' | 'DELETE_COMMISSION' |
                             'INSERT_INSTALLMENT' | 'UPDATE_INSTALLMENT' | 'DELETE_INSTALLMENT' |
                             'INSERT_PROSPECT' | 'UPDATE_PROSPECT' | 'DELETE_PROSPECT' | 'CONVERT_PROSPECT' |
                             'INSERT_PROSPECT_ACTIVITY' | 'DELETE_PROSPECT_ACTIVITY' |
                             'INSERT_PROSPECT_FOLLOW_UP' | 'UPDATE_PROSPECT_FOLLOW_UP' | 'DELETE_PROSPECT_FOLLOW_UP' |
                             'INSERT_CRM_APPOINTMENT' | 'UPDATE_CRM_APPOINTMENT' |
                             'INSERT_ACTIVITY_REPORT' | 'UPDATE_ACTIVITY_REPORT' | 'DELETE_ACTIVITY_REPORT' |
                             'INSERT_WEEKLY_REPORT' | 'UPDATE_WEEKLY_REPORT' |
                             'INSERT_V2_DAILY_REPORT' | 'UPDATE_V2_DAILY_REPORT' | 'DELETE_V2_DAILY_REPORT' |
                             'INSERT_V2_WEEKLY_REPORT' | 'UPDATE_V2_WEEKLY_REPORT' | 'DELETE_V2_WEEKLY_REPORT' |
                             'INSERT_CATEGORY' | 'DELETE_CATEGORY' |
                             'UPDATE_SETTINGS' | 'UPDATE_PROFILE' | 'DELETE_PROFILE' |
                             'INSERT_PRESTATION' | 'UPDATE_PRESTATION' | 'DELETE_PRESTATION' |
                             'INSERT_SERVICE' | 'UPDATE_SERVICE' | 'DELETE_SERVICE' |
                             'INSERT_POS_CATEGORY' | 'UPDATE_POS_CATEGORY' | 'DELETE_POS_CATEGORY' |
                             'INSERT_POS_BRAND' | 'UPDATE_POS_BRAND' | 'DELETE_POS_BRAND' |
                             'INSERT_POS_SUPPLIER' | 'UPDATE_POS_SUPPLIER' | 'DELETE_POS_SUPPLIER' |
                             'INSERT_POS_PRODUCT' | 'UPDATE_POS_PRODUCT' | 'DELETE_POS_PRODUCT' |
                             'INSERT_POS_STOCK_ENTRY' | 'UPDATE_POS_STOCK_ENTRY' | 'DELETE_POS_STOCK_ENTRY' |
                             'INSERT_POS_STOCK_MOVEMENT' | 'ADJUST_POS_STOCK' |
                             'INSERT_POS_INVENTORY' | 'UPDATE_POS_INVENTORY' | 'DELETE_POS_INVENTORY' |
                             'INSERT_POS_CASH_SESSION' | 'UPDATE_POS_CASH_SESSION' |
                             'INSERT_POS_TRANSACTION' | 'UPDATE_POS_TRANSACTION' | 'CLEAR_POS_SALES_HISTORY' | 'DELETE_POS_MOVEMENTS_BY_RANGE' |
                              'INSERT_POS_PAYMENT' |
                               'INSERT_POS_DISCOUNT' | 'UPDATE_POS_DISCOUNT' | 'DELETE_POS_DISCOUNT' |
                               'UPDATE_POS_SETTINGS' |
                               'UPSERT_INVOICE' | 'DELETE_INVOICE' |
                               'UPSERT_INVOICE_PAYMENT' | 'DELETE_INVOICE_PAYMENT' |
                               'INSERT_POS_RETURN' | 'UPDATE_POS_RETURN' |
                              'INSERT_PRODUCT_COMPLETION' | 'UPDATE_PRODUCT_COMPLETION' | 'DELETE_PRODUCT_COMPLETION' |
                              'INSERT_IMPORT_SESSION' | 'UPDATE_IMPORT_SESSION' | 'DELETE_IMPORT_SESSION' |
                              'INSERT_IMPORT_ERROR' |
                               'INSERT_DOCUMENT' | 'UPDATE_DOCUMENT' | 'DELETE_DOCUMENT' |
                               'INSERT_CRM_FOLDER' | 'UPDATE_CRM_FOLDER' | 'DELETE_CRM_FOLDER' |
                               'INSERT_NOTIFICATION' | 'MARK_NOTIFICATION_READ' | 'MARK_ALL_NOTIFICATIONS_READ' |
                               'INSERT_CRM_TIER' | 'UPDATE_CRM_TIER' | 'DELETE_CRM_TIER' |
                               'INSERT_CRM_COMMERCIAL' | 'UPDATE_CRM_COMMERCIAL' | 'DELETE_CRM_COMMERCIAL' |
                               'INSERT_CRM_PRESTATION' | 'UPDATE_CRM_PRESTATION' | 'DELETE_CRM_PRESTATION' |
                               'INSERT_CRM_MOUVEMENT' | 'DELETE_CRM_MOUVEMENT' |
                               'UPSERT_CRM_COMMISSION' | 'UPDATE_CRM_COMMISSION' | 'DELETE_CRM_COMMISSION' |
                               'INSERT_CRM_ARTICLE' | 'UPDATE_CRM_ARTICLE' | 'DELETE_CRM_ARTICLE' |
                               'INSERT_CRM_STOCK_MOUVEMENT' |
                               'INSERT_CRM_INTERVENTION' | 'UPDATE_CRM_INTERVENTION' | 'DELETE_CRM_INTERVENTION' |
                               'INSERT_CRM_TECHNICIEN' | 'UPDATE_CRM_TECHNICIEN' | 'DELETE_CRM_TECHNICIEN';

export interface SyncAction {
  id: string;
  type: SyncActionType;
  payload: any;
  timestamp: number;
  retryCount?: number;
  /** Compte qui a produit l'action : elle n'est envoyée qu'avec ce compte. */
  ownerId?: string;
  ownerName?: string;
}

// ─── Propriétaire des actions et des erreurs ─────────────────────────────────
// La file et les erreurs sont stockées par appareil. Chaque action porte le
// compte qui l'a produite : elle n'est envoyée qu'avec la session de ce compte,
// et ses erreurs ne sont visibles que par lui (et la Direction, pour dépanner).
export interface SyncActor { id: string; name?: string; role?: string }
let syncActor: SyncActor | null = null;
const SYNC_DIRECTION_ROLES = ['SuperAdmin', 'Directeur', 'Directeur adjoint'];

/** Appelé par AuthContext à chaque changement de compte connecté. */
export const setSyncActor = (actor: SyncActor | null) => {
  const changed = (syncActor?.id || null) !== (actor?.id || null);
  syncActor = actor && actor.id ? { id: actor.id, name: actor.name, role: actor.role } : null;
  if (changed && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: {} }));
  }
};
export const getSyncActor = (): SyncActor | null => syncActor;
export const isSyncDirectionActor = (actor: SyncActor | null = syncActor): boolean =>
  !!actor?.role && SYNC_DIRECTION_ROLES.includes(actor.role);

/**
 * Compte propriétaire d'une action. Les actions enregistrées avant ce marquage
 * sont rattachées à leur auteur quand la donnée l'indique (créations : caissier
 * ou créateur) ; sinon elles n'ont pas de propriétaire (visibles par la Direction).
 */
export const resolveActionOwnerId = (action: Partial<SyncAction> | null | undefined): string | undefined => {
  if (!action) return undefined;
  if (action.ownerId) return action.ownerId;
  if (!String(action.type || '').startsWith('INSERT_')) return undefined;
  const p = action.payload || {};
  for (const candidate of [p.cashierId, p.cashier_id, p.createdBy, p.created_by, p.cree_par]) {
    if (isUuid(candidate)) return candidate;
  }
  return undefined;
};

/** Une erreur (ou action en file) est visible par son propriétaire et par la Direction. */
export const isSyncEntryVisibleTo = (entry: any, actor: SyncActor | null = syncActor): boolean => {
  if (!actor) return false;
  if (isSyncDirectionActor(actor)) return true;
  const action = entry?.action ?? entry;
  const owner = entry?.ownerId || resolveActionOwnerId(action);
  return !!owner && owner === actor.id;
};

/** Nombre d'erreurs visibles par le compte connecté (badges). */
export const countVisibleSyncErrors = async (actor: SyncActor | null = syncActor): Promise<number> => {
  try {
    const errors = (await db.syncErrors.getItem<any[]>('errors')) || [];
    return errors.filter(e => isSyncEntryVisibleTo(e, actor)).length;
  } catch {
    return 0;
  }
};

// ─── Détail de l'échec serveur ───────────────────────────────────────────────
// Le message serveur exact (code Postgres, détail) est conservé avec l'erreur et
// traduit en cause probable + piste de correction sur la page des erreurs.
export interface SyncFailureDetail { code?: string; message?: string; details?: string; hint?: string }
let lastSyncFailure: SyncFailureDetail | null = null;
const noteSyncFailure = (err: any) => {
  if (!err) return;
  if (typeof err === 'string') { lastSyncFailure = { message: err }; return; }
  lastSyncFailure = {
    code: err.code ? String(err.code) : lastSyncFailure?.code,
    message: String(err.message || err.error_description || err.msg || JSON.stringify(err)).slice(0, 500),
    details: err.details ? String(err.details).slice(0, 500) : undefined,
    hint: err.hint ? String(err.hint).slice(0, 300) : undefined,
  };
};

export const explainSyncFailure = (detail?: SyncFailureDetail | null): { cause: string; fix: string } => {
  const code = detail?.code || '';
  const msg = `${detail?.message || ''} ${detail?.details || ''}`.toLowerCase();
  if (code === '42501' || code === 'RLS_DENIED' || msg.includes('row-level security') || msg.includes('refusé') || msg.includes('permission denied')) {
    return { cause: 'Droits insuffisants : le serveur refuse cette opération pour ce compte.', fix: "Réessayez avec le compte qui a saisi la donnée, ou demandez à la Direction d'activer le module ou le droit nécessaire." };
  }
  if (code === '23505' || msg.includes('duplicate key')) {
    return { cause: 'Doublon : cet élément (ou son numéro) existe déjà sur le serveur.', fix: "Vérifiez s'il apparaît déjà en ligne ; si oui, archivez cette erreur." };
  }
  if (code === '23503' || msg.includes('foreign key')) {
    return { cause: "Élément lié introuvable sur le serveur (client, produit, session…) : il n'a pas encore été envoyé ou a été supprimé.", fix: "Envoyez d'abord l'élément lié (bouton « Pousser les données en attente »), puis réessayez." };
  }
  if (code === '23502' || msg.includes('null value')) {
    return { cause: 'Champ obligatoire manquant.', fix: "Rouvrez l'élément dans l'application, complétez-le et enregistrez à nouveau." };
  }
  if (code === '23514' || msg.includes('check constraint') || code === 'P0001') {
    return { cause: 'Valeur refusée par une règle de gestion du serveur.', fix: 'Corrigez la valeur indiquée dans le message serveur puis réenregistrez.' };
  }
  if (code === '22P02' || msg.includes('invalid input syntax')) {
    return { cause: 'Identifiant ou format de donnée invalide (souvent une ancienne donnée locale).', fix: 'Corrigez ou recréez l’élément ; si la donnée est obsolète, archivez cette erreur.' };
  }
  if (code === '42703' || code === 'PGRST204' || msg.includes('column')) {
    return { cause: "Version de l'application différente de celle du serveur.", fix: "Mettez l'application à jour, puis réessayez." };
  }
  return { cause: detail?.message ? 'Rejet du serveur.' : "Rejet du serveur (détail non communiqué).", fix: 'Réessayez ; si le problème persiste, copiez le détail et transmettez-le au support.' };
};

export const isAuthError = (err: any): boolean => {
  if (!err) return false;
  const msg = (typeof err === 'string' ? err : err.message || err.error_description || JSON.stringify(err)).toLowerCase();
  const code = String(err.code || err.status || '');
  return code === '401' || code === 'PGRST301' ||
    msg.includes('jwt expired') ||
    msg.includes('auth session missing') ||
    msg.includes('invalid claim: exp claim is in the past') ||
    msg.includes('invalid jwt') ||
    msg.includes('expired') && msg.includes('jwt');
};

export const isNetworkOrTransientError = (err: any): boolean => {
  if (!err) return false;
  // Les erreurs d'auth (JWT expiré) ne sont PAS réseau : elles demandent un
  // refresh de session (isAuthError), pas un skip silencieux.
  if (isAuthError(err)) return false;
  const msg = (typeof err === 'string' ? err : err.message || err.error_description || JSON.stringify(err)).toLowerCase();
  const status = err.status || err.code || err.statusCode;
  
  if (
    msg.includes('failed to fetch') ||
    msg.includes('network') ||
    msg.includes('connection') ||
    msg.includes('timeout') ||
    msg.includes('délai') ||
    msg.includes('econnrefused') ||
    msg.includes('err_') ||
    msg.includes('abort') ||
    msg.includes('offline') ||
    msg.includes('gateway') ||
    msg.includes('load failed') ||
    msg.includes('fetch error')
  ) return true;

  if (status === 502 || status === 503 || status === 504 || status === 520 || status === 521 || status === 522 || status === 524 || status === 408 || status === 429) {
    return true;
  }

  return false;
};

export const isForeignKeyError = (err: any): boolean => {
  if (!err) return false;
  const msg = (typeof err === 'string' ? err : err.message || err.details || JSON.stringify(err)).toLowerCase();
  const code = err.code || err.status;
  return code === '23503' || msg.includes('foreign key') || msg.includes('violates foreign key constraint') || msg.includes('clé étrangère');
};

export const isUniqueViolationError = (err: any): boolean => {
  if (!err) return false;
  const msg = (typeof err === 'string' ? err : err.message || err.details || JSON.stringify(err)).toLowerCase();
  const code = err.code || err.status;
  return code === '23505' || msg.includes('duplicate key') || msg.includes('already exists') || msg.includes('doublon');
};

// Tables CRM dont la reference/code est contraint UNIQUE cote serveur
// (uq_prestations_reference, uq_articles_code, uq_interventions_reference).
// Les references sont generees en local en `length+1` : apres suppression ou
// depuis un autre poste, une collision 23505 est possible. En cas de conflit,
// on regenere une reference suffixee (-bisXXXX, meme convention que
// l'anti-collision locale d'AppContext) et on rejoue une fois, puis on
// repercute la correction dans le store local pour garder l'UI coherente.
interface UniqueFieldRepair {
  table: string;
  field: string;
  storeKey: 'crmPrestations' | 'crmArticles' | 'crmMaintenance' | 'crmCommissions' | 'quotes' | 'prospects';
}
const withUniqueRepairSuffix = (base: string): string => {
  const root = String(base || '').split('-bis')[0] || 'REF';
  return `${root}-bis${Math.floor(1000 + Math.random() * 9000)}`;
};

const backfillLocalUniqueField = async (storeKey: UniqueFieldRepair['storeKey'], id: string, field: string, value: string) => {
  try {
    const store = (db as any)[storeKey];
    if (!store || !id) return;
    const rows: any[] = (await store.getItem('data')) || [];
    const next = rows.map(r => (r.id === id ? { ...r, [field]: value } : r));
    await store.setItem('data', next);
  } catch (e) {
    console.warn('[Sync] backfill local reference impossible :', e);
  }
};

const repairUniqueAndRetry = async (
  table: string,
  row: any,
  repair: UniqueFieldRepair,
  doUpsert: (candidate: any) => Promise<{ error: any }>
): Promise<{ error: any; repairedValue?: string }> => {
  const current = row?.[repair.field];
  if (!current) return { error: { message: 'valeur vide' } };
  // Eviter de boucler sur une valeur deja suffixee qui echoue encore
  // (vrai doublon metier) : un seul rejeu.
  const candidate = { ...row, [repair.field]: withUniqueRepairSuffix(current) };
  const { error } = await doUpsert(candidate);
  if (!error) return { error: null, repairedValue: candidate[repair.field] };
  return { error };
};

// Quotes : upsert atomique via RPC (quote + lignes en une transaction).
// Si la fonction n'est pas encore déployée, repli sur le chemin historique.
const isMissingRpcError = (err: any): boolean => {
  if (!err) return false;
  const msg = (typeof err === 'string' ? err : err.message || err.details || JSON.stringify(err)).toLowerCase();
  const code = String(err.code || '');
  // 42883/PGRST202 = fonction absente ; 42501/PGRST301/permission denied =
  // GRANT manquant (fonction présente mais inexécutable) → même repli résilient.
  return code === '42883' || code === 'PGRST202' || code === '42501' || code === 'PGRST301' ||
    msg.includes('permission denied') || msg.includes('not authorized') ||
    (msg.includes('function') && (msg.includes('does not exist') || msg.includes("n'existe pas") || msg.includes('could not find') || msg.includes('introuvable')));
};

const backfillLocalQuoteNumber = async (id: string, value: string) => {
  try {
    const rows: any[] = (await db.quotes.getItem('data')) || [];
    await db.quotes.setItem('data', rows.map(r => (r.id === id ? { ...r, quoteNumber: value } : r)));
  } catch (e) {
    console.warn('[Sync] backfill quote_number impossible :', e);
  }
};

// Réparation 23505 rapports V2 : UNIQUE(author_id, week_start|date, project).
// Deux brouillons locaux (ids Date.now() re-mintés en UUID à chaque save,
// lookups désynchronisés entre écrans) désignent la même clé naturelle :
// le 2e INSERT échoue en doublon. On adopte la ligne serveur existante
// (UPDATE par son id) et on rabat le doublon local vers cet id — sinon
// erreur permanente + doublons UI + resoumissions fantômes.
// Garde : si le serveur a déjà tranché (Validé/Relu) et que l'entrant est un
// brouillon, on ne l'écrase pas — on rabat juste le local.
const backfillLocalReportId = async (store: any, dupId: string, serverId: string, patch: any, tag: string) => {
  if (!store || !dupId || !serverId || dupId === serverId) return;
  try {
    const rows: any[] = (await store.getItem('data')) || [];
    const next = rows.filter(rr => rr?.id !== dupId);
    const merged = { ...patch, id: serverId };
    const idx = next.findIndex(rr => rr?.id === serverId);
    if (idx >= 0) next[idx] = { ...next[idx], ...merged };
    else next.unshift(merged);
    await store.setItem('data', next);
  } catch (e) {
    console.warn(`[Sync] backfill id ${tag} impossible :`, e);
  }
};

const repairWeeklyUniqueAndUpdate = async (insertPayload: any, dupId: string): Promise<{ error: any }> => {
  try {
    const { data: srv } = await supabase.from('v2_weekly_reports')
      .select('id,status').eq('author_id', insertPayload.author_id)
      .eq('week_start', insertPayload.week_start).eq('project', insertPayload.project)
      .limit(1).maybeSingle();
    const serverId = (srv as any)?.id;
    if (!serverId || !isUuid(String(serverId))) return { error: { message: 'doublon sans ligne serveur retrouvée' } };
    const serverStatus = (srv as any)?.status;
    const serverLocked = serverStatus === 'Validé' || serverStatus === 'Relu';
    const incomingDraft = insertPayload.status === 'Brouillon';
    let error: any = null;
    if (!(serverLocked && incomingDraft)) {
      const { id: _drop, ...fields } = insertPayload;
      const upd = await supabase.from('v2_weekly_reports')
        .update({ ...fields, updated_at: new Date().toISOString() }).eq('id', serverId);
      error = upd.error;
    } else {
      console.warn('[Sync] INSERT_V2_WEEKLY_REPORT doublon sur rapport déjà tranché, rabattement local seul :', serverId);
    }
    if (!error) {
      await backfillLocalReportId(
        db.v2WeeklyReports, dupId, String(serverId),
        { ...insertPayload, id: String(serverId), status: (serverLocked && incomingDraft) ? serverStatus : insertPayload.status },
        'weekly'
      );
    }
    return { error };
  } catch (e: any) {
    if (isNetworkOrTransientError(e) || isAuthError(e)) throw e;
    return { error: e };
  }
};

const repairDailyUniqueAndUpdate = async (insertFields: any, dupId: string): Promise<{ error: any }> => {
  try {
    const { data: srv } = await supabase.from('v2_daily_reports')
      .select('id,status').eq('author_id', insertFields.author_id)
      .eq('date', insertFields.date).eq('project', insertFields.project)
      .limit(1).maybeSingle();
    const serverId = (srv as any)?.id;
    if (!serverId || !isUuid(String(serverId))) return { error: { message: 'doublon sans ligne serveur retrouvée' } };
    const serverLocked = (srv as any)?.status === 'Validé';
    const incomingDraft = insertFields.status === 'Brouillon';
    let error: any = null;
    if (!(serverLocked && incomingDraft)) {
      const { id: _drop, ...fields } = insertFields;
      const upd = await supabase.from('v2_daily_reports')
        .update({ ...fields, updated_at: new Date().toISOString() }).eq('id', serverId);
      error = upd.error;
    } else {
      console.warn('[Sync] INSERT_V2_DAILY_REPORT doublon sur rapport déjà tranché, rabattement local seul :', serverId);
    }
    if (!error) {
      await backfillLocalReportId(
        db.v2DailyReports, dupId, String(serverId),
        { ...insertFields, id: String(serverId), status: (serverLocked && incomingDraft) ? (srv as any).status : insertFields.status },
        'daily'
      );
    }
    return { error };
  } catch (e: any) {
    if (isNetworkOrTransientError(e) || isAuthError(e)) throw e;
    return { error: e };
  }
};

const nextQuoteNumberCandidate = (base: string): string => {
  const m = String(base || '').match(/^(DV-\d{4}-)(\d+)$/);
  if (m) {
    const n = parseInt(m[2], 10) + 1;
    return `${m[1]}${String(isNaN(n) ? 1 : n).padStart(4, '0')}`;
  }
  return `${base || 'DV'}-bis${Math.floor(1000 + Math.random() * 9000)}`;
};

const nextServerQuoteNumber = async (quoteData: any, previousNumber: string): Promise<string> => {
  const numberYear = String(previousNumber || '').match(/^DV-(\d{4})-/)?.[1];
  const dateYear = String(quoteData.date || '').match(/^(\d{4})-/)?.[1];
  const year = Number(numberYear || dateYear);
  if (Number.isInteger(year) && year > 0) {
    const { data, error } = await supabase.rpc('next_quote_number', { p_year: year });
    if (!error && typeof data === 'string' && data !== previousNumber) return data;
    if (error && (isNetworkOrTransientError(error) || isAuthError(error))) throw error;
    if (error && !isMissingRpcError(error)) {
      console.warn('[Sync] Allocation du numéro de devis côté serveur échouée :', error.message);
    }
  }
  return nextQuoteNumberCandidate(previousNumber);
};

const buildQuoteRpcPayload = (quoteData: any, lines: any[]) => ({
  p_quote: {
    id: quoteData.id,
    quote_number: quoteData.quoteNumber,
    client_id: isUuid(quoteData.clientId) ? quoteData.clientId : null,
    commercial_id: isUuid(quoteData.commercialId) ? quoteData.commercialId : null,
    service_id: isUuid(quoteData.serviceId) ? quoteData.serviceId : null,
    affaire_id: null,
    subject: quoteData.subject,
    subtotal: quoteData.subtotal,
    vat: quoteData.vat ?? 0,
    total: quoteData.total,
    status: quoteData.status,
    date: quoteData.date,
    valid_until: quoteData.validUntil || null,
    payment_terms: quoteData.paymentTerms || null,
    notes: quoteData.notes || null,
    signatory_name: quoteData.signatoryName || null,
    signatory_role: quoteData.signatoryRole || null,
    style: quoteData.style,
    accent_color: quoteData.accentColor,
    discount_percent: quoteData.discountPercent || 0,
    discount_amount: quoteData.discountAmount || 0,
    client_comment: quoteData.clientComment || null,
  },
  p_lines: (lines || []).map((l: any) => ({
    id: isUuid(l.id) ? l.id : uuidv4(),
    prestation_id: isUuid(l.prestationId) ? l.prestationId : null,
    description: l.description,
    quantity: l.quantity,
    unit: l.unit || null,
    unit_price: l.unitPrice,
    discount_percent: l.discountPercent || 0,
    cost_price: l.costPrice || 0,
    total: l.total,
  })),
});

const tryRpcQuoteUpsert = async (quoteData: any, lines: any[], tag: string): Promise<'ok' | 'missing' | 'error'> => {
  try {
    const { error } = await supabase.rpc('upsert_quote_with_lines', buildQuoteRpcPayload(quoteData, lines));
    if (!error) return 'ok';
    if (isMissingRpcError(error)) return 'missing';
    if (isUniqueViolationError(error)) {
      let candidateBase = quoteData.quoteNumber;
      let lastError = error;
      // Numéros pris localement peuvent être loin derrière le compteur serveur.
      // Recalcule côté serveur à chaque conflit (les tentatives répétées réutilisent
      // le même payload et doivent donc pouvoir dépasser plusieurs doublons).
      for (let attempt = 0; attempt < 5 && isUniqueViolationError(lastError); attempt++) {
        const retryNumber = await nextServerQuoteNumber(quoteData, candidateBase);
        console.warn(`[Sync] ${tag} numéro en doublon, régénération ${candidateBase} -> ${retryNumber}`);
        const retry = await supabase.rpc('upsert_quote_with_lines', buildQuoteRpcPayload({ ...quoteData, quoteNumber: retryNumber }, lines));
        if (!retry.error) {
          await backfillLocalQuoteNumber(quoteData.id, retryNumber);
          return 'ok';
        }
        if (isMissingRpcError(retry.error)) return 'missing';
        lastError = retry.error;
        candidateBase = retryNumber;
      }
      console.error(`[Sync] ${tag} RPC échouée :`, lastError.message);
      return 'error';
    }
    console.error(`[Sync] ${tag} RPC échouée :`, error.message);
    return 'error';
  } catch (e: any) {
    if (isNetworkOrTransientError(e)) throw e;
    return 'error';
  }
};


// Vérifie si le retour Supabase est une erreur réseau (lance exception) ou logique (renvoie false)
const checkResult = (error: any): boolean => {
  if (!error) return true;
  noteSyncFailure(error);
  if (isAuthError(error)) {
    throw new Error(`[AuthError] ${error.message || JSON.stringify(error)}`);
  }
  if (isNetworkOrTransientError(error)) {
    throw new Error(`[NetworkError] ${error.message || JSON.stringify(error)}`);
  }
  return false;
};

// Un UPDATE/DELETE refusé par la RLS ne renvoie PAS d'erreur : il touche 0 ligne.
// Sans ce contrôle, l'action quittait la file comme « réussie » alors que le
// serveur n'avait pas changé (divergence silencieuse local/serveur).
// - lignes touchées > 0            → succès
// - 0 ligne et la ligne existe     → refus (droits) : échec visible, page Erreurs
// - 0 ligne et la ligne est absente → déjà supprimée ailleurs : succès (idempotent)
const ensureRowsAffected = async (
  table: string,
  id: string,
  rows: any[] | null | undefined,
  op: 'update' | 'delete'
): Promise<boolean> => {
  if (Array.isArray(rows) && rows.length > 0) return true;
  if (!id) return true;
  const { data, error } = await supabase.from(table).select('id').eq('id', id).maybeSingle();
  if (error) {
    if (isNetworkOrTransientError(error)) throw new Error(`[NetworkError] ${error.message}`);
    return true;
  }
  if (data) {
    noteSyncFailure({ code: 'RLS_DENIED', message: `${op === 'update' ? 'Modification' : 'Suppression'} refusée par le serveur (droits insuffisants) : ${table}` });
    console.error(`[Sync] ${op === 'update' ? 'Modification' : 'Suppression'} refusée par le serveur (droits insuffisants) : ${table} ${id}`);
    return false;
  }
  if (op === 'update') console.warn(`[Sync] ${table} ${id} absent du serveur (supprimé ailleurs) : modification ignorée`);
  return true;
};

// ─── Helpers génériques modules CRM (tiers, commerciaux, prestations, caisse,
// commissions, stocks, maintenance) ──────────────────────────────────────────
// Les colonnes FK sont en UUID côté Supabase : toute valeur non-UUID (id local,
// chaîne vide) est neutralisée à null pour éviter les 23503. En cas de violation
// FK résiduelle (parent pas encore synchronisé), on rejoue sans les relations.
const sanitizeCrmUuids = (row: any, uuidFields: string[]): any => {
  const clean: any = { ...(row || {}) };
  for (const f of uuidFields) {
    if (clean[f] !== undefined && clean[f] !== null && clean[f] !== '') {
      if (!isUuid(clean[f])) clean[f] = null;
    } else if (clean[f] === '') {
      clean[f] = null;
    }
  }
  return clean;
};

const syncCrmUpsert = async (table: string, row: any, uuidFields: string[], tag: string, repair?: UniqueFieldRepair): Promise<boolean> => {
  const clean = sanitizeCrmUuids(row, uuidFields);
  let { error } = await supabase.from(table).upsert(clean, { onConflict: 'id' });
  if (error && isForeignKeyError(error)) {
    // Parent pas encore synchronise (ordre de file) ou supprime : on NE nullifie plus
    // les relations (orphelins silencieux). L'action reste en erreur visible et sera
    // rejouee quand le parent arrivera.
    console.warn(`[Sync] ${tag} violation FK, rejeu differe (relations conservees)`);
  }
  if (error && repair && isUniqueViolationError(error)) {
    console.warn(`[Sync] ${tag} reference en doublon, regeneration et rejeu`);
    const retry = await repairUniqueAndRetry(table, clean, repair, async (candidate) => {
      const r = await supabase.from(table).upsert(candidate, { onConflict: 'id' });
      return { error: r.error };
    });
    error = retry.error;
    if (!error && retry.repairedValue && clean.id) {
      await backfillLocalUniqueField(repair.storeKey, clean.id, repair.field, retry.repairedValue);
    }
  }
  if (error) console.error(`[Sync] ${tag} échoué :`, error.message);
  return checkResult(error);
};

const syncCrmUpdate = async (table: string, id: string, updates: any, uuidFields: string[], tag: string, repair?: UniqueFieldRepair): Promise<boolean> => {
  const clean = sanitizeCrmUuids(updates, uuidFields);
  delete clean.id;
  let { error, data: affectedRows } = await supabase.from(table).update(clean).eq('id', id).select('id');
  if (error && isForeignKeyError(error)) {
    // Idem upsert : pas de nullification silencieuse, echec visible + rejeu.
    console.warn(`[Sync] ${tag} violation FK, rejeu differe (relations conservees)`);
  }
  if (error && repair && isUniqueViolationError(error) && clean[repair.field]) {
    console.warn(`[Sync] ${tag} reference en doublon, regeneration et rejeu`);
    const candidate = { ...clean, [repair.field]: withUniqueRepairSuffix(clean[repair.field]) };
    const r2 = await supabase.from(table).update(candidate).eq('id', id).select('id');
    error = r2.error;
    affectedRows = r2.data;
    if (!error) {
      await backfillLocalUniqueField(repair.storeKey, id, repair.field, candidate[repair.field]);
    }
  }
  if (error) console.error(`[Sync] ${tag} échoué :`, error.message);
  return checkResult(error) && await ensureRowsAffected(table, id, affectedRows, 'update');
};

const syncCrmDelete = async (table: string, id: string, tag: string): Promise<boolean> => {
  const { error, data: affectedRows } = await supabase.from(table).delete().eq('id', id).select('id');
  if (error) console.error(`[Sync] ${tag} échoué :`, error.message);
  return checkResult(error) && await ensureRowsAffected(table, id, affectedRows, 'delete');
};

// Ordre de priorité topologique pour respecter les dépendances de clés étrangères
// Toute action non listée hérite de la priorité de sa famille (défaut 5) afin de
// ne jamais passer APRÈS les suppressions (6) : un INSERT doit toujours précéder
// le DELETE de son parent.
const ACTION_PRIORITY: Record<string, number> = {
  // 1. Paramètres, Catégories, Marques, Fournisseurs, Dossiers CRM, Remises
  'UPDATE_SETTINGS': 1,
  'UPDATE_POS_SETTINGS': 1,
  'UPDATE_PROFILE': 1,
  'DELETE_PROFILE': 6,
  'INSERT_CATEGORY': 1,
  'DELETE_CATEGORY': 6,
  'INSERT_SERVICE': 1,
  'UPDATE_SERVICE': 1,
  'INSERT_CRM_FOLDER': 1,
  'UPDATE_CRM_FOLDER': 1,
  'DELETE_CRM_FOLDER': 6,
  'INSERT_POS_CATEGORY': 1,
  'UPDATE_POS_CATEGORY': 1,
  'INSERT_POS_BRAND': 1,
  'UPDATE_POS_BRAND': 1,
  'INSERT_POS_SUPPLIER': 1,
  'UPDATE_POS_SUPPLIER': 1,
  'INSERT_POS_DISCOUNT': 1,
  'UPDATE_POS_DISCOUNT': 1,
  'UPDATE_SCORING_RULE': 1,
  'UPSERT_CLASSEMENT': 1,
  'INSERT_NOTIFICATION': 1,
  'MARK_NOTIFICATION_READ': 5,
  'MARK_ALL_NOTIFICATIONS_READ': 5,
  // 2. Profils, Clients, Produits, Prestations
  'INSERT_CLIENT': 2,
  'UPDATE_CLIENT': 2,
  'DELETE_CLIENT': 6,
  'INSERT_POS_PRODUCT': 2,
  'UPDATE_POS_PRODUCT': 2,
  'INSERT_PRESTATION': 2,
  'UPDATE_PRESTATION': 2,
  'DELETE_PRESTATION': 6,
  'INSERT_PRODUCT_COMPLETION': 2,
  'UPDATE_PRODUCT_COMPLETION': 2,
  'DELETE_PRODUCT_COMPLETION': 6,
  'INSERT_IMPORT_SESSION': 2,
  'UPDATE_IMPORT_SESSION': 2,
  'DELETE_IMPORT_SESSION': 6,
  'INSERT_IMPORT_ERROR': 2,
  'INSERT_CRM_TIER': 2,
  'UPDATE_CRM_TIER': 2,
  'INSERT_CRM_COMMERCIAL': 2,
  'UPDATE_CRM_COMMERCIAL': 2,
  'INSERT_CRM_ARTICLE': 2,
  'UPDATE_CRM_ARTICLE': 2,
  'INSERT_CRM_TECHNICIEN': 2,
  'UPDATE_CRM_TECHNICIEN': 2,
  'INSERT_DOCUMENT': 2,
  'UPDATE_DOCUMENT': 2,
  'DELETE_DOCUMENT': 6,
  // 3. Sessions de caisse (indispensable avant les transactions POS)
  'INSERT_POS_CASH_SESSION': 3,
  'UPDATE_POS_CASH_SESSION': 3,
  // 4. Devis, Ventes, Transactions, Documents CRM
  'INSERT_QUOTE': 4,
  'UPDATE_QUOTE': 4,
  'DELETE_QUOTE': 6,
  'UPSERT_DELIVERY_NOTE': 5,
  'DELETE_DELIVERY_NOTE': 6,
  'INSERT_SALE': 4,
  'UPDATE_SALE': 4,
  'DELETE_SALE': 6,
  'INSERT_POS_TRANSACTION': 4,
  'UPDATE_POS_TRANSACTION': 4,
  'INSERT_CRM_PRESTATION': 4,
  'UPDATE_CRM_PRESTATION': 4,
  'INSERT_CRM_INTERVENTION': 4,
  'UPDATE_CRM_INTERVENTION': 4,
  'INSERT_PROSPECT': 4,
  'UPDATE_PROSPECT': 4,
  'CONVERT_PROSPECT': 5,
  'DELETE_PROSPECT': 6,
  'INSERT_PROSPECT_ACTIVITY': 4,
  'DELETE_PROSPECT_ACTIVITY': 6,
  'INSERT_PROSPECT_FOLLOW_UP': 4,
  'UPDATE_PROSPECT_FOLLOW_UP': 4,
  'DELETE_PROSPECT_FOLLOW_UP': 6,
  'INSERT_CRM_APPOINTMENT': 4,
  'UPDATE_CRM_APPOINTMENT': 4,
  'INSERT_ACTIVITY_REPORT': 4,
  'UPDATE_ACTIVITY_REPORT': 4,
  'DELETE_ACTIVITY_REPORT': 6,
  'INSERT_WEEKLY_REPORT': 4,
  'UPDATE_WEEKLY_REPORT': 4,
  'INSERT_V2_DAILY_REPORT': 4,
  'UPDATE_V2_DAILY_REPORT': 4,
  'DELETE_V2_DAILY_REPORT': 6,
  'INSERT_V2_WEEKLY_REPORT': 4,
  'UPDATE_V2_WEEKLY_REPORT': 4,
  'DELETE_V2_WEEKLY_REPORT': 6,
  'INSERT_OBJECTIF': 4,
  'UPDATE_OBJECTIF': 4,
  'DELETE_OBJECTIF': 6,
  'INSERT_PRIME': 4,
  'UPDATE_PRIME_STATUS': 4,
  'INSERT_PRIME_AUDIT_LOG': 4,
  'INSERT_COUT': 4,
  'UPDATE_COUT': 4,
  'DELETE_COUT': 6,
  'INSERT_COMMISSION': 4,
  'UPDATE_COMMISSION': 4,
  'DELETE_COMMISSION': 6,
  'INSERT_INSTALLMENT': 4,
  'UPDATE_INSTALLMENT': 4,
  'DELETE_INSTALLMENT': 6,
  'UPSERT_INVOICE': 4,
  'DELETE_INVOICE': 6,
  'UPSERT_INVOICE_PAYMENT': 5,
  'DELETE_INVOICE_PAYMENT': 6,
  // 5. Paiements, Retours, Mouvements de stock, Entrées stock, Inventaires
  'INSERT_POS_PAYMENT': 5,
  'INSERT_FACTURE_PAIEMENT': 5,
  'INSERT_POS_STOCK_ENTRY': 5,
  'UPDATE_POS_STOCK_ENTRY': 5,
  'INSERT_POS_STOCK_MOVEMENT': 5,
  // Delta de stock idempotent (commutatif : l'ordre n'importe pas).
  'ADJUST_POS_STOCK': 5,
  'INSERT_POS_INVENTORY': 5,
  'UPDATE_POS_INVENTORY': 5,
  'INSERT_POS_RETURN': 5,
  'UPDATE_POS_RETURN': 5,
  'INSERT_CRM_MOUVEMENT': 5,
  'INSERT_CRM_STOCK_MOUVEMENT': 5,
  'UPSERT_CRM_COMMISSION': 5,
  'UPDATE_CRM_COMMISSION': 5,
  'DELETE_CRM_COMMISSION': 6,
  // 6. Suppressions et purges finales
  'DELETE_CRM_TIER': 6,
  'DELETE_CRM_COMMERCIAL': 6,
  'DELETE_CRM_PRESTATION': 6,
  'DELETE_CRM_MOUVEMENT': 6,
  'DELETE_CRM_ARTICLE': 6,
  'DELETE_CRM_INTERVENTION': 6,
  'DELETE_CRM_TECHNICIEN': 6,
  // 6. Suppressions et purges finales
  'DELETE_POS_DISCOUNT': 6,
  'DELETE_POS_CATEGORY': 6,
  'DELETE_POS_BRAND': 6,
  'DELETE_POS_SUPPLIER': 6,
  'DELETE_POS_PRODUCT': 6,
  'DELETE_POS_STOCK_ENTRY': 6,
  'DELETE_POS_INVENTORY': 6,
  'CLEAR_POS_SALES_HISTORY': 6,
  'DELETE_POS_MOVEMENTS_BY_RANGE': 6,
};

// Helper pour détecter les actions liées au module services/photocopies retiré
export const isRetiredServicePayload = (type: SyncActionType, payload: any): boolean => {
  if (!payload) return false;
  if (type === 'INSERT_POS_PRODUCT' || type === 'UPDATE_POS_PRODUCT' || type === 'DELETE_POS_PRODUCT') {
    const id = payload.id ? String(payload.id).toLowerCase() : '';
    const ref = payload.reference ? String(payload.reference).toUpperCase() : '';
    const fam = payload.family ? String(payload.family).toLowerCase() : '';
    if (fam === 'service' || ref.startsWith('SRV-') || id.startsWith('srv-') || id === '00000000-0000-0000-0000-000000000000') {
      return true;
    }
  }
  if (type === 'INSERT_POS_CATEGORY' || type === 'UPDATE_POS_CATEGORY' || type === 'DELETE_POS_CATEGORY') {
    const fam = payload.family ? String(payload.family).toLowerCase() : '';
    const id = payload.id ? String(payload.id).toLowerCase() : '';
    if (fam === 'service' || id === 'cat-services') {
      return true;
    }
  }
  if (type === 'INSERT_POS_STOCK_MOVEMENT') {
    const pid = payload.productId ? String(payload.productId).toLowerCase() : '';
    const ref = payload.reference ? String(payload.reference).toUpperCase() : '';
    if (ref.startsWith('SRV-') || pid.startsWith('srv-') || pid === '00000000-0000-0000-0000-000000000000' || !pid || !isUuid(resolveProductUuid(payload.productId, payload.reference))) {
      return true;
    }
  }
  return false;
};

// Ajouter une action à la file d'attente
export const queueSyncAction = async (
  type: SyncActionType,
  payload: any,
  options?: { processImmediately?: boolean; ownerId?: string; ownerName?: string }
) => {
  // Ignorer immédiatement les actions portant sur l'ancien module services/photocopies
  if (isRetiredServicePayload(type, payload)) {
    console.log('[Sync] Action ignorée car liée au module de services retiré :', type);
    return;
  }

  // Notifications : ne jamais enfiler un payload insynchronisable (échec 22P02/23503 garanti).
  if (type === 'INSERT_NOTIFICATION' && (!isUuid(payload?.id) || !isUuid(payload?.user_id))) {
    console.warn('[Sync] INSERT_NOTIFICATION non enfilée (id/user_id non-UUID).', { id: payload?.id, user_id: payload?.user_id });
    return;
  }

  // Remappage catalogue fantôme : réécrit les UUID locaux vers les gardiens
  // serveur, abandonne les upserts de fantômes (jamais de doublon recréé).
  const remapped = applyProductRemapToAction(type, payload);
  if (remapped.drop) return;
  const finalPayload = remapped.payload;

  // Sérialise les read-modify-write sur la file (localforage sans transaction :
  // 2 appels concurrents = 1 action perdue).
  queueChain = queueChain.then(async () => {
    // Base locale réparée d'abord (conflit de version IndexedDB = écriture perdue sinon).
    await ensureDbHealth().catch(() => {});
    // Propriétaire : celui transmis (rejeu d'une erreur, prise en charge par la
    // Direction) ou, par défaut, le compte connecté qui produit l'action.
    const ownerId = options?.ownerId || syncActor?.id;
    const ownerName = options?.ownerId ? options?.ownerName : syncActor?.name;
    const action: SyncAction = {
      id: uuidv4(),
      type,
      payload: finalPayload,
      timestamp: Date.now(),
      ...(ownerId ? { ownerId, ownerName } : {}),
    };

    const currentQueue: SyncAction[] = (await db.syncQueue.getItem('queue')) || [];
    currentQueue.push(action);
    await db.syncQueue.setItem('queue', currentQueue);
  }).catch(err => console.error('[Sync] queueSyncAction file corrompue :', err));
  await queueChain;

  // Tenter de synchroniser immédiatement si on est en ligne
  if (options?.processImmediately !== false && navigator.onLine) {
    processSyncQueue();
  }
};

// Helper de timeout adaptatif pour éviter qu'une action réseau ne bloque la file en cas de coupure
const withSyncTimeout = async <T,>(promise: Promise<T>, ms: number = 20000): Promise<T> => {
  let timer: any;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('[NetworkError] Délai réseau dépassé lors de la synchronisation')), ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
};

// Vérifie et rétablit l'authentification Supabase si le token JWT a expiré pendant une coupure
export const ensureSupabaseAuth = async (): Promise<boolean> => {
  if (typeof window === 'undefined' || !navigator.onLine) return false;
  try {
    const { data } = await supabase.auth.getSession();
    if (data?.session && data.session.expires_at && Math.floor(Date.now() / 1000) < (data.session.expires_at - 30)) {
      return true;
    }
    // Si la session est absente ou expirée, tenter de la renouveler via refresh_token
    if (data?.session?.refresh_token) {
      const { data: refData, error: refError } = await supabase.auth.refreshSession();
      if (!refError && refData?.session) {
        return true;
      }
    }
    // Plus de reconnexion silencieuse par PIN stocké en clair (localStorage) :
    // les actions restent en file et l'utilisateur est invité à se reconnecter.
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('sync-auth-required'));
    }
  } catch (err) {
    console.warn('[SyncAuth] Échec vérification auth session :', err);
  }
  return false;
};

// Verrou anti-réentrance : empêche deux processSyncQueue simultanés
let syncLock = false;
// Chaîne de sérialisation des écritures file (read-modify-write atomique)
let queueChain: Promise<void> = Promise.resolve();

/**
 * Réécriture sérialisée de la file (seul point d'écriture autorisé hors
 * queueSyncAction) : une action enfilée en parallèle n'est plus écrasée.
 */
export const mutateSyncQueue = async (fn: (queue: SyncAction[]) => SyncAction[] | Promise<SyncAction[]>): Promise<void> => {
  const task = async () => {
    await ensureDbHealth().catch(() => {});
    const current: SyncAction[] = (await db.syncQueue.getItem<SyncAction[]>('queue')) || [];
    const next = await fn([...current]);
    await db.syncQueue.setItem('queue', next);
  };
  queueChain = queueChain.then(task, task);
  await queueChain;
};

/**
 * Exclusion mutuelle de la synchro : dans l'onglet (syncLock) ET entre onglets /
 * fenêtres Electron (Web Locks API). Sans cela, deux onglets vidaient la même
 * file en parallèle (doublons d'envoi, double décrément de stock).
 */
const SYNC_WEB_LOCK = 'hinov-sync-queue';
const runExclusive = async <T,>(fn: () => Promise<T>): Promise<{ ran: boolean; result?: T }> => {
  if (syncLock) return { ran: false };
  syncLock = true;
  try {
    const locks: any = typeof navigator !== 'undefined' ? (navigator as any).locks : null;
    if (locks && typeof locks.request === 'function') {
      let ran = false;
      let result: T | undefined;
      await locks.request(SYNC_WEB_LOCK, { ifAvailable: true }, async (lock: any) => {
        if (!lock) return; // un autre onglet synchronise déjà
        ran = true;
        result = await fn();
      });
      return { ran, result };
    }
    return { ran: true, result: await fn() };
  } finally {
    syncLock = false;
  }
};

// ── Anti-boucle toasts (cause n°1 des messages en boucle) ────────────────────
// Le store syncErrors est vidé à chaque rejeu (réconciliation), ce qui remettait
// les compteurs `attempts` à zéro : backoff jamais atteint, rejeu + toast infinis.
// 1) errorToastTrack suit les échecs par entité EN MÉMOIRE (indépendant du store) :
//    au-delà de 3 échecs en 30 min, plus de toast — le badge d'erreurs reste la
//    seule surface. 2) carriedAttempts transporte le compteur à travers le
//    vide-remise-en-file pour que le backoff de réconciliation s'enclenche vraiment.
const ERROR_TOAST_BACKOFF_ATTEMPTS = 3;
const ERROR_TOAST_BACKOFF_MS = 30 * 60 * 1000;
const errorToastTrack = new Map<string, { attempts: number; lastTried: number }>();
const carriedAttempts = new Map<string, number>();
const shouldToastError = (key: string): boolean => {
  const t = errorToastTrack.get(key);
  if (!t) return true;
  return !(t.attempts >= ERROR_TOAST_BACKOFF_ATTEMPTS && Date.now() - t.lastTried < ERROR_TOAST_BACKOFF_MS);
};
// Alerte unique par entité, mémorisée sur l'appareil (survit aux rechargements
// et aux rejeux de réconciliation) : une erreur déjà signalée n'affiche plus de
// toast, elle reste consultable dans la page des erreurs / le badge.
const NOTIFIED_SYNC_ERRORS_KEY = 'hinov.syncErrorsNotified';
const NOTIFIED_SYNC_ERRORS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const readNotifiedSyncErrors = (): Record<string, number> => {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(NOTIFIED_SYNC_ERRORS_KEY) : null;
    return raw ? (JSON.parse(raw) as Record<string, number>) || {} : {};
  } catch {
    return {};
  }
};
const wasSyncErrorNotified = (key: string): boolean => {
  const at = readNotifiedSyncErrors()[key];
  return !!at && Date.now() - at < NOTIFIED_SYNC_ERRORS_TTL_MS;
};
const rememberSyncErrorNotified = (key: string) => {
  try {
    const now = Date.now();
    const all = readNotifiedSyncErrors();
    for (const [k, at] of Object.entries(all)) {
      if (now - at > NOTIFIED_SYNC_ERRORS_TTL_MS) delete all[k];
    }
    all[key] = now;
    const entries = Object.entries(all).sort((a, b) => b[1] - a[1]).slice(0, 1000);
    localStorage.setItem(NOTIFIED_SYNC_ERRORS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* stockage indisponible : repli sur l'anti-boucle en mémoire */ }
};
const markErrorSeen = (key: string) => {
  const now = Date.now();
  if (errorToastTrack.size > 500) {
    for (const [k, v] of errorToastTrack) {
      if (now - v.lastTried > 24 * 60 * 60 * 1000) errorToastTrack.delete(k);
    }
  }
  const t = errorToastTrack.get(key);
  errorToastTrack.set(key, { attempts: (t?.attempts || 0) + 1, lastTried: now });
};

// ── Avertissements non bloquants (ex: flags UPDATE_PROFILE écartés) ──────────
// Id stable → dédupliqués au lieu de s'empiler (`warn-<ts>` unique à chaque fois
// créait une entrée neuve à chaque passage). Jamais remis en file, jamais toastés.
const upsertSyncWarning = async (warnId: string, type: SyncActionType, payload: any, warning: string) => {
  try {
    const errors = (await db.syncErrors.getItem<any[]>('errors')) || [];
    const entry = { action: { id: warnId, type, payload, timestamp: Date.now() }, failedAt: new Date().toISOString(), warning };
    const idx = errors.findIndex(e => e?.action?.id === warnId);
    if (idx >= 0) errors[idx] = entry;
    else errors.push(entry);
    await db.syncErrors.setItem('errors', errors);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: { count: errors.length } }));
    }
  } catch { /* non bloquant */ }
};
const isSyncWarning = (e: any): boolean =>
  !!e?.warning || String(e?.action?.id || '').startsWith('warn-') || !!e?.action?.payload?.droppedFlags;

// Vider la file d'attente
// ─── Actions d'un autre profil ────────────────────────────────────────────────
// La file et les erreurs sont stockées par appareil, pas par compte : des ventes
// enregistrées par un caissier restent dans le navigateur et sont rejouées sous
// le compte connecté ensuite. Un compte CRM sans droits caisse se voyait alors
// refuser ces actions (« Accès POS refusé », 42501) → erreurs de synchronisation
// en boucle, alors que les ventes étaient souvent déjà sur le serveur.
const isPosActionType = (type: string) => type.includes('_POS_');
let posOperateCache: { at: number; userId: string | null; allowed: boolean | null } | null = null;
async function currentUserCanOperatePos(): Promise<boolean | null> {
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const userId = sessionData?.session?.user?.id ?? null;
    if (!userId) return null;
    if (posOperateCache && posOperateCache.userId === userId && Date.now() - posOperateCache.at < 5 * 60_000) {
      return posOperateCache.allowed;
    }
    const { data, error } = await supabase.rpc('pos_user_can_operate');
    const allowed = error ? null : data === true;
    posOperateCache = { at: Date.now(), userId, allowed };
    return allowed;
  } catch {
    return null;
  }
}

/**
 * Rejoue des erreurs en conservant leur propriétaire (retirées du store une fois
 * remises en file ; archivées pour traçabilité). `takeOver` : la Direction les
 * reprend à son compte (auteur absent ou supprimé).
 */
export const requeueSyncErrors = async (
  predicate: (entry: any) => boolean,
  opts?: { takeOver?: boolean }
): Promise<number> => {
  const errors = (await db.syncErrors.getItem<any[]>('errors')) || [];
  const selected = errors.filter(e => e?.action && !isSyncWarning(e) && predicate(e));
  if (selected.length === 0) return 0;
  for (const e of selected) {
    const owner = opts?.takeOver ? syncActor : null;
    await queueSyncAction(e.action.type, e.action.payload, {
      processImmediately: false,
      ownerId: owner?.id || e.ownerId || resolveActionOwnerId(e.action),
      ownerName: owner?.name || e.ownerName || e.action.ownerName,
    });
  }
  const latest = (await db.syncErrors.getItem<any[]>('errors')) || [];
  const selectedIds = new Set(selected.map(e => e.action.id));
  const remaining = latest.filter(e => !selectedIds.has(e?.action?.id));
  const archived = (await db.syncErrors.getItem<any[]>('archived')) || [];
  await db.syncErrors.setItem('archived', [...selected, ...archived].slice(0, 200));
  await db.syncErrors.setItem('errors', remaining);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: { total: remaining.length } }));
  }
  return selected.length;
};

/** Archive des erreurs (restaurables), sans toucher aux autres. */
export const archiveSyncErrors = async (predicate: (entry: any) => boolean): Promise<number> => {
  const errors = (await db.syncErrors.getItem<any[]>('errors')) || [];
  const selected = errors.filter(predicate);
  if (selected.length === 0) return 0;
  const archived = (await db.syncErrors.getItem<any[]>('archived')) || [];
  await db.syncErrors.setItem('archived', [...selected, ...archived].slice(0, 200));
  await db.syncErrors.setItem('errors', errors.filter(e => !selected.includes(e)));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: {} }));
  }
  return selected.length;
};

/** Restaure les archives visibles par le compte connecté. */
export const restoreArchivedSyncErrors = async (): Promise<number> => {
  const archived = (await db.syncErrors.getItem<any[]>('archived')) || [];
  const mine = archived.filter(e => isSyncEntryVisibleTo(e));
  if (mine.length === 0) return 0;
  const current = (await db.syncErrors.getItem<any[]>('errors')) || [];
  await db.syncErrors.setItem('errors', [...mine, ...current].slice(0, 300));
  await db.syncErrors.setItem('archived', archived.filter(e => !mine.includes(e)));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: {} }));
  }
  return mine.length;
};

/** La Direction reprend à son compte des actions en file d'un autre compte. */
export const takeOverQueuedActions = async (predicate: (action: SyncAction) => boolean): Promise<number> => {
  const actor = syncActor;
  if (!actor || !isSyncDirectionActor(actor)) return 0;
  let n = 0;
  await mutateSyncQueue(q => q.map(a => {
    if (!predicate(a)) return a;
    n++;
    return { ...a, ownerId: actor.id, ownerName: actor.name };
  }));
  return n;
};

export const processSyncQueue = async (): Promise<boolean> => {
  const r = await runExclusive(() => processSyncQueueInner());
  return r.ran;
};

async function processSyncQueueInner(): Promise<void> {
  try {
    // Base locale réparée d'abord (sinon file illisible = run fantôme).
    await ensureDbHealth().catch(() => {});
    if (navigator.onLine) {
      await ensureSupabaseAuth().catch(() => {});
    }

    const currentQueue: SyncAction[] = (await db.syncQueue.getItem('queue')) || [];
    if (currentQueue.length === 0) return;
    // Sonde rapide : manifestement hors-ligne, on n'entame pas le run.
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;

    // Purge automatique des anciennes erreurs liées aux services retirés
    // + purge des erreurs notifications déjà stockées (non-critiques : le toast
    // "Échec de synchronisation : INSERT_NOTIFICATION" ne doit plus réapparaître).
    try {
      const storedErrors = (await db.syncErrors.getItem<any[]>('errors')) || [];
      const cleanErrors = storedErrors.filter(e => !isRetiredServicePayload(e.action?.type, e.action?.payload)
        && e.action?.type !== 'INSERT_NOTIFICATION'
        && e.action?.type !== 'MARK_NOTIFICATION_READ'
        && e.action?.type !== 'MARK_ALL_NOTIFICATIONS_READ');
      if (cleanErrors.length !== storedErrors.length) {
        await db.syncErrors.setItem('errors', cleanErrors);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: { count: cleanErrors.length } }));
        }
      }
    } catch {}

    // Purge file : jette les notifications invalides déjà enfilées (id/user_id
    // non-UUID → échec Postgres garanti). Évite de rejouer en boucle.
    try {
      const invalidNotifIds = new Set(
        currentQueue
          .filter(a => a.type === 'INSERT_NOTIFICATION' && (!isUuid(a.payload?.id) || !isUuid(a.payload?.user_id)))
          .map(a => a.id)
      );
      if (invalidNotifIds.size > 0) {
        console.warn(`[Sync] Purge file : ${invalidNotifIds.size} notification(s) invalide(s) jetée(s).`);
        // Écriture sérialisée : une vente enfilée entre-temps n'est pas écrasée.
        await mutateSyncQueue(q => q.filter(a => !invalidNotifIds.has(a.id)));
        const nextQueue = currentQueue.filter(a => !invalidNotifIds.has(a.id));
        currentQueue.length = 0;
        currentQueue.push(...nextQueue);
      }
    } catch {}

    // Pierres tombales : une vente / un retour / une session couverts par une
    // purge serveur (faite depuis un autre poste) ne sont jamais repoussés.
    let activePurges: PosPurge[] = [];
    if (currentQueue.some(a => a.type === 'INSERT_POS_TRANSACTION' || a.type === 'INSERT_POS_RETURN' || a.type === 'INSERT_POS_CASH_SESSION')) {
      activePurges = await fetchPosPurges().catch(() => []);
    }
    const purgedDateOf = (a: SyncAction): string | undefined =>
      a.type === 'INSERT_POS_CASH_SESSION' ? a.payload?.openedAt : a.payload?.date;

    // Tri ordonné selon les dépendances (ex: configurations et sessions avant transactions)
    const sortedQueue = [...currentQueue].sort((a, b) => {
      const pA = ACTION_PRIORITY[a.type] ?? 5;
      const pB = ACTION_PRIORITY[b.type] ?? 5;
      if (pA !== pB) return pA - pB;
      return (a.timestamp || 0) - (b.timestamp || 0);
    });

    const processedIds = new Set<string>();
    // Compte de la session Supabase qui exécute réellement les envois.
    let sessionUserId: string | null = null;
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      sessionUserId = sessionData?.session?.user?.id ?? null;
    } catch { /* sans session, les envois échoueront en auth et resteront en file */ }
    let heldForOtherAccounts = 0;
    // Compteur d'échecs réseau consécutifs (head-of-line : on saute l'action
    // fautive au lieu de bloquer toute la file ; arrêt après 5 d'affilée).
    let consecutiveNetworkErrors = 0;

    for (const action of sortedQueue) {
      if (isRetiredServicePayload(action.type, action.payload)) {
        processedIds.add(action.id);
        continue;
      }
      if (activePurges.length > 0
        && (action.type === 'INSERT_POS_TRANSACTION' || action.type === 'INSERT_POS_RETURN' || action.type === 'INSERT_POS_CASH_SESSION')
        && isCoveredByPurge(purgedDateOf(action), action.payload?.magasinId, activePurges)) {
        console.warn(`[Sync] ${action.type} ${action.payload?.id} couvert par une purge serveur : non repoussé.`);
        processedIds.add(action.id);
        continue;
      }
      // Action d'un autre compte : conservée en file, envoyée quand son auteur
      // se reconnecte sur cet appareil (ou prise en charge par la Direction).
      if (action.ownerId && sessionUserId && action.ownerId !== sessionUserId) {
        heldForOtherAccounts++;
        continue;
      }
      lastSyncFailure = null;
      try {
        let success = false;
        
        const executeAction = async (): Promise<boolean> => {
        switch (action.type) {
        case 'INSERT_CLIENT': {
          const { error } = await supabase.from('clients').upsert([{
            id: action.payload.id,
            name: action.payload.name,
            email: action.payload.email || null,
            phone: action.payload.phone || null,
            contact: action.payload.contact || null,
            company: action.payload.company || null,
            address: action.payload.address || null,
            status: action.payload.status || 'Actif',
            commercial_id: action.payload.commercialId || null,
            service_id: action.payload.serviceId || null,
            created_at: action.payload.createdAt || new Date().toISOString()
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_CLIENT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_CLIENT': {
          const { id, ...data } = action.payload;
          const mappedData: any = {};
          if (data.name !== undefined) mappedData.name = data.name;
          if (data.email !== undefined) mappedData.email = data.email;
          if (data.phone !== undefined) mappedData.phone = data.phone;
          if (data.contact !== undefined) mappedData.contact = data.contact;
          if (data.company !== undefined) mappedData.company = data.company;
          if (data.address !== undefined) mappedData.address = data.address;
          if (data.status !== undefined) mappedData.status = data.status;
          if (data.serviceId !== undefined) mappedData.service_id = data.serviceId || null;
          if (data.commercialId !== undefined) mappedData.commercial_id = data.commercialId;
          const { error, data: affectedRows } = await supabase.from('clients').update(mappedData).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_CLIENT échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('clients', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_CLIENT': {
          const { error, data: affectedRows } = await supabase.from('clients').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('clients', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_FACTURE_PAIEMENT': {
          const payment = action.payload;
          const { error } = await supabase.from('facture_paiements').upsert([{
            id: payment.id,
            payment_number: payment.paymentNumber,
            payment_type: payment.paymentType,
            vente_id: isUuid(payment.venteId) ? payment.venteId : null,
            echeance_id: isUuid(payment.echeanceId) ? payment.echeanceId : null,
            client_id: isUuid(payment.clientId) ? payment.clientId : null,
            payment_date: payment.paymentDate,
            amount: payment.amount,
            payment_method: payment.paymentMethod,
            reference: payment.reference || null,
            proof_document_id: payment.proofDocumentId || null,
            notes: payment.notes || null,
            status: payment.status || 'VALIDE',
            recorded_by: isUuid(payment.recordedBy) ? payment.recordedBy : null,
            created_at: payment.createdAt || new Date().toISOString()
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_FACTURE_PAIEMENT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'INSERT_COUT': {
          const cout = action.payload;
          const { error } = await supabase.from('couts').upsert([{
            id: cout.id,
            reference: cout.reference,
            cost_type: cout.costType,
            category: cout.category,
            amount_ht: cout.amountHt,
            vat_rate: cout.vatRate || 0,
            vat_amount: cout.vatAmount || 0,
            amount_ttc: cout.amountTtc,
            date: cout.date,
            affaire_id: isUuid(cout.affaireId) ? cout.affaireId : null,
            service_id: isUuid(cout.serviceId) ? cout.serviceId : null,
            supplier_name: cout.supplierName || null,
            invoice_ref: cout.invoiceRef || null,
            description: cout.description,
            proof_document_id: cout.proofDocumentId || null,
            status: cout.status || 'VALIDE',
            created_by: isUuid(cout.createdBy) ? cout.createdBy : null,
            created_at: cout.createdAt || new Date().toISOString(),
            updated_at: cout.updatedAt || new Date().toISOString()
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_COUT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_COUT': {
          const { id, ...cData } = action.payload;
          const mappedCout: any = {};
          if (cData.costType !== undefined) mappedCout.cost_type = cData.costType;
          if (cData.category !== undefined) mappedCout.category = cData.category;
          if (cData.amountHt !== undefined) mappedCout.amount_ht = cData.amountHt;
          if (cData.vatRate !== undefined) mappedCout.vat_rate = cData.vatRate;
          if (cData.vatAmount !== undefined) mappedCout.vat_amount = cData.vatAmount;
          if (cData.amountTtc !== undefined) mappedCout.amount_ttc = cData.amountTtc;
          if (cData.date !== undefined) mappedCout.date = cData.date;
          if (cData.affaireId !== undefined) mappedCout.affaire_id = isUuid(cData.affaireId) ? cData.affaireId : null;
          if (cData.serviceId !== undefined) mappedCout.service_id = isUuid(cData.serviceId) ? cData.serviceId : null;
          if (cData.supplierName !== undefined) mappedCout.supplier_name = cData.supplierName;
          if (cData.invoiceRef !== undefined) mappedCout.invoice_ref = cData.invoiceRef;
          if (cData.description !== undefined) mappedCout.description = cData.description;
          if (cData.status !== undefined) mappedCout.status = cData.status;
          mappedCout.updated_at = new Date().toISOString();
          const { error, data: affectedRows } = await supabase.from('couts').update(mappedCout).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_COUT échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('couts', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_COUT': {
          const { error, data: affectedRows } = await supabase.from('couts').delete().eq('id', action.payload.id).select('id');
          if (error) console.error('[Sync] DELETE_COUT échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('couts', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_OBJECTIF': {
          const obj = action.payload;
          const { error } = await supabase.from('objectifs').upsert([{
            id: obj.id,
            profile_id: isUuid(obj.profileId) ? obj.profileId : null,
            service_id: isUuid(obj.serviceId) ? obj.serviceId : null,
            period_type: obj.periodType,
            start_date: obj.startDate,
            end_date: obj.endDate,
            target_revenue_ht: obj.targetRevenueHt,
            target_margin_ht: obj.targetMarginHt,
            target_deals_count: obj.targetDealsCount || 0,
            target_new_clients: obj.targetNewClients || 0,
            status: obj.status || 'EN_COURS',
            created_by: isUuid(obj.createdBy) ? obj.createdBy : null,
            created_at: obj.createdAt || new Date().toISOString()
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_OBJECTIF échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_OBJECTIF': {
          const { id, ...data } = action.payload;
          const mapped: any = {};
          if (data.targetRevenueHt !== undefined) mapped.target_revenue_ht = data.targetRevenueHt;
          if (data.targetMarginHt !== undefined) mapped.target_margin_ht = data.targetMarginHt;
          if (data.targetDealsCount !== undefined) mapped.target_deals_count = data.targetDealsCount;
          if (data.targetNewClients !== undefined) mapped.target_new_clients = data.targetNewClients;
          if (data.status !== undefined) mapped.status = data.status;
          if (data.startDate !== undefined) mapped.start_date = data.startDate;
          if (data.endDate !== undefined) mapped.end_date = data.endDate;
          const { error, data: affectedRows } = await supabase.from('objectifs').update(mapped).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_OBJECTIF échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('objectifs', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_OBJECTIF': {
          const { error, data: affectedRows } = await supabase.from('objectifs').delete().eq('id', action.payload.id).select('id');
          if (error) console.error('[Sync] DELETE_OBJECTIF échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('objectifs', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_PRIME': {
          const prime = action.payload;
          const { error } = await supabase.from('primes').upsert([{
            id: prime.id,
            reference: prime.reference,
            profile_id: isUuid(prime.profileId) ? prime.profileId : null,
            service_id: isUuid(prime.serviceId) ? prime.serviceId : null,
            period_key: prime.periodKey,
            prime_type: prime.primeType,
            amount: prime.amount,
            status: prime.status || 'PROPOSEE',
            calculated_by: isUuid(prime.calculatedBy) ? prime.calculatedBy : null,
            validated_by: isUuid(prime.validatedBy) ? prime.validatedBy : null,
            justification: prime.justification || null,
            created_at: prime.createdAt || new Date().toISOString(),
            updated_at: prime.updatedAt || new Date().toISOString()
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_PRIME échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_PRIME_STATUS': {
          const { id, status, validatedBy, justification } = action.payload;
          const mapped: any = { status, updated_at: new Date().toISOString() };
          if (validatedBy !== undefined) mapped.validated_by = isUuid(validatedBy) ? validatedBy : null;
          if (justification !== undefined) mapped.justification = justification;
          const { error, data: affectedRows } = await supabase.from('primes').update(mapped).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_PRIME_STATUS échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('primes', id, affectedRows, 'update');
          break;
        }
        case 'INSERT_PRIME_AUDIT_LOG': {
          const log = action.payload;
          const { error } = await supabase.from('prime_audit_logs').upsert([{
            id: log.id,
            prime_id: isUuid(log.primeId) ? log.primeId : null,
            action: log.action,
            actor_id: isUuid(log.actorId) ? log.actorId : null,
            actor_role: log.actorRole,
            previous_state: log.previousState || null,
            new_state: log.newState || null,
            comment: log.comment || null,
            created_at: log.createdAt || new Date().toISOString()
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_PRIME_AUDIT_LOG échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_SCORING_RULE': {
          const { id, ...data } = action.payload;
          const mapped: any = {};
          if (data.weightMargin !== undefined) mapped.weight_margin = data.weightMargin;
          if (data.weightRevenue !== undefined) mapped.weight_revenue = data.weightRevenue;
          if (data.weightVolume !== undefined) mapped.weight_volume = data.weightVolume;
          if (data.weightConversion !== undefined) mapped.weight_conversion = data.weightConversion;
          if (data.isActive !== undefined) mapped.is_active = data.isActive;
          const { error, data: affectedRows } = await supabase.from('scoring_rules').update(mapped).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_SCORING_RULE échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('scoring_rules', id, affectedRows, 'update');
          break;
        }
        case 'UPSERT_CLASSEMENT': {
          const cl = action.payload;
          const { error } = await supabase.from('classements').upsert([{
            id: cl.id,
            profile_id: isUuid(cl.profileId) ? cl.profileId : null,
            service_id: isUuid(cl.serviceId) ? cl.serviceId : null,
            period_type: cl.periodType,
            period_key: cl.periodKey,
            score: cl.score,
            rank: cl.rank,
            revenue_achieved_ht: cl.revenueAchievedHt,
            margin_achieved_ht: cl.marginAchievedHt,
            deals_won_count: cl.dealsWonCount,
            conversion_rate: cl.conversionRate,
            updated_at: new Date().toISOString()
          }]);
          if (error) console.error('[Sync] UPSERT_CLASSEMENT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'INSERT_QUOTE': {
          const { lines, ...quoteData } = action.payload;
          // Chemin préféré : RPC atomique (évite devis sans lignes / doublons)
          const rpcResult = await tryRpcQuoteUpsert(quoteData, lines || [], 'INSERT_QUOTE');
          if (rpcResult === 'ok') { success = true; break; }
          if (rpcResult === 'error') { success = false; break; }
          // Repli historique (RPC non déployée)
          let { error } = await supabase.from('quotes').upsert([{
            id: quoteData.id,
            quote_number: quoteData.quoteNumber,
            client_id: isUuid(quoteData.clientId) ? quoteData.clientId : null,
            commercial_id: isUuid(quoteData.commercialId) ? quoteData.commercialId : null,
            service_id: isUuid(quoteData.serviceId) ? quoteData.serviceId : null,
            affaire_id: null,
            subject: quoteData.subject,
            subtotal: quoteData.subtotal,
            vat: quoteData.vat ?? 0,
            total: quoteData.total,
            status: quoteData.status,
            date: quoteData.date,
            valid_until: quoteData.validUntil || null,
            payment_terms: quoteData.paymentTerms || null,
            notes: quoteData.notes || null,
            signatory_name: quoteData.signatoryName || null,
            signatory_role: quoteData.signatoryRole || null,
            style: quoteData.style,
            accent_color: quoteData.accentColor,
            discount_percent: quoteData.discountPercent || 0,
            discount_amount: quoteData.discountAmount || 0,
            client_comment: quoteData.clientComment || null
          }], { onConflict: 'id' });

          if (error && isUniqueViolationError(error)) {
            const retryNumber = await nextServerQuoteNumber(quoteData, quoteData.quoteNumber);
            console.warn(`[Sync] INSERT_QUOTE numéro en doublon, régénération ${quoteData.quoteNumber} -> ${retryNumber}`);
            const retry = await supabase.from('quotes').upsert([{
              id: quoteData.id,
              quote_number: retryNumber,
              client_id: isUuid(quoteData.clientId) ? quoteData.clientId : null,
              commercial_id: isUuid(quoteData.commercialId) ? quoteData.commercialId : null,
              service_id: isUuid(quoteData.serviceId) ? quoteData.serviceId : null,
              affaire_id: null,
              subject: quoteData.subject,
              subtotal: quoteData.subtotal,
              vat: quoteData.vat ?? 0,
              total: quoteData.total,
              status: quoteData.status,
              date: quoteData.date,
              valid_until: quoteData.validUntil || null,
              payment_terms: quoteData.paymentTerms || null,
              notes: quoteData.notes || null,
              signatory_name: quoteData.signatoryName || null,
              signatory_role: quoteData.signatoryRole || null,
              style: quoteData.style,
              accent_color: quoteData.accentColor,
              discount_percent: quoteData.discountPercent || 0,
              discount_amount: quoteData.discountAmount || 0,
              client_comment: quoteData.clientComment || null
            }], { onConflict: 'id' });
            error = retry.error;
            if (!error) await backfillLocalQuoteNumber(quoteData.id, retryNumber);
          }

          if (!error && lines && lines.length > 0) {
            const linesData = lines.map((l: any) => ({
              id: isUuid(l.id) ? l.id : uuidv4(),
              quote_id: quoteData.id,
              prestation_id: isUuid(l.prestationId) ? l.prestationId : null,
              description: l.description,
              quantity: l.quantity,
              unit: l.unit || null,
              unit_price: l.unitPrice,
              discount_percent: l.discountPercent || 0,
              cost_price: l.costPrice || 0,
              total: l.total
            }));
            const { error: lineErr } = await supabase.from('quote_lines').upsert(linesData, { onConflict: 'id' });
            if (lineErr && isNetworkOrTransientError(lineErr)) throw new Error(`[NetworkError] ${lineErr.message}`);
            if (lineErr) {
              console.error('[Sync] INSERT_QUOTE lignes échouées :', lineErr.message);
              success = checkResult(lineErr);
              break;
            }
          }
          if (error) console.error('[Sync] INSERT_QUOTE échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_QUOTE': {
          const { lines, ...quoteData } = action.payload;
          // Chemin préféré : RPC atomique (remplace le delete+insert non transactionnel)
          const rpcResult = await tryRpcQuoteUpsert(quoteData, lines || [], 'UPDATE_QUOTE');
          if (rpcResult === 'ok') { success = true; break; }
          if (rpcResult === 'error') { success = false; break; }
          // Repli historique
          const { error } = await supabase.from('quotes').update({
            quote_number: quoteData.quoteNumber,
            client_id: isUuid(quoteData.clientId) ? quoteData.clientId : null,
            commercial_id: isUuid(quoteData.commercialId) ? quoteData.commercialId : null,
            service_id: isUuid(quoteData.serviceId) ? quoteData.serviceId : null,
            affaire_id: null,
            subject: quoteData.subject,
            subtotal: quoteData.subtotal,
            vat: quoteData.vat ?? 0,
            total: quoteData.total,
            status: quoteData.status,
            date: quoteData.date,
            valid_until: quoteData.validUntil !== undefined ? quoteData.validUntil : null,
            payment_terms: quoteData.paymentTerms !== undefined ? quoteData.paymentTerms : null,
            notes: quoteData.notes !== undefined ? quoteData.notes : null,
            signatory_name: quoteData.signatoryName !== undefined ? quoteData.signatoryName : null,
            signatory_role: quoteData.signatoryRole !== undefined ? quoteData.signatoryRole : null,
            style: quoteData.style,
            accent_color: quoteData.accentColor,
            discount_percent: quoteData.discountPercent || 0,
            discount_amount: quoteData.discountAmount || 0,
            client_comment: quoteData.clientComment !== undefined ? quoteData.clientComment : null
          }).eq('id', quoteData.id);

          if (!error) {
            // Repli historique : upsert d'abord, suppression des obsolètes après
            // succès (jamais de delete-first : un échec laisserait 0 ligne).
            if (lines && lines.length > 0) {
              const linesData = lines.map((l: any) => ({
                id: isUuid(l.id) ? l.id : uuidv4(),
                quote_id: quoteData.id,
                prestation_id: isUuid(l.prestationId) ? l.prestationId : null,
                description: l.description,
                quantity: l.quantity,
                unit: l.unit || null,
                unit_price: l.unitPrice,
                discount_percent: l.discountPercent || 0,
                cost_price: l.costPrice || 0,
                total: l.total
              }));
              const { error: insLinesErr } = await supabase.from('quote_lines').upsert(linesData, { onConflict: 'id' });
              if (insLinesErr) {
                if (isNetworkOrTransientError(insLinesErr)) throw new Error(`[NetworkError] ${insLinesErr.message}`);
                console.error('[Sync] UPDATE_QUOTE lignes échouées :', insLinesErr.message);
                success = checkResult(insLinesErr);
                break;
              }
              try {
                const { data: existing } = await supabase.from('quote_lines').select('id').eq('quote_id', quoteData.id);
                const keep = new Set(linesData.map((l: any) => l.id));
                const doomed = ((existing as any[]) || []).map(r => r.id).filter((lid: string) => !keep.has(lid));
                if (doomed.length > 0) {
                  const { error: delErr } = await supabase.from('quote_lines').delete().in('id', doomed);
                  if (delErr) {
                    if (isNetworkOrTransientError(delErr)) throw new Error(`[NetworkError] ${delErr.message}`);
                    console.error('[Sync] UPDATE_QUOTE purge obsolètes échouée :', delErr.message);
                  }
                }
              } catch (e: any) {
                if (String(e?.message || '').startsWith('[NetworkError]')) throw e;
              }
            }
          }
          if (error) console.error('[Sync] UPDATE_QUOTE échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_QUOTE': {
          const { error, data: affectedRows } = await supabase.from('quotes').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('quotes', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'UPSERT_DELIVERY_NOTE': {
          const note = action.payload;
          const nowIso = new Date().toISOString();
          const { error } = await supabase.from('delivery_notes').upsert([{
            id: note.id,
            delivery_number: note.deliveryNumber,
            quote_id: isUuid(note.quoteId) ? note.quoteId : null,
            quote_number: note.quoteNumber || '',
            client_id: isUuid(note.clientId) ? note.clientId : null,
            client_name: note.clientName || null,
            commercial_id: isUuid(note.commercialId) ? note.commercialId : null,
            service_id: isUuid(note.serviceId) ? note.serviceId : null,
            date: note.date || null,
            lines: Array.isArray(note.lines) ? note.lines : [],
            total: Number(note.total) || 0,
            status: note.status || 'Émis',
            created_by: isUuid(note.createdBy) ? note.createdBy : null,
            created_at: note.createdAt || nowIso,
            updated_at: note.updatedAt || nowIso,
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] UPSERT_DELIVERY_NOTE échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_DELIVERY_NOTE': {
          const { error, data: affectedRows } = await supabase.from('delivery_notes').delete().eq('id', action.payload.id).select('id');
          if (error) console.error('[Sync] DELETE_DELIVERY_NOTE échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('delivery_notes', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_SALE': {
          const { lines, ...saleData } = action.payload;
          const { error } = await supabase.from('ventes').upsert([{
            id: saleData.id,
            sale_number: saleData.saleNumber,
            quote_id: isUuid(saleData.quoteId) ? saleData.quoteId : null,
            affaire_id: null,
            client_id: isUuid(saleData.clientId) ? saleData.clientId : null,
            service_id: isUuid(saleData.serviceId) ? saleData.serviceId : null,
            commercial_id: isUuid(saleData.commercialId) ? saleData.commercialId : null,
            due_date: saleData.dueDate || null,
            subtotal: saleData.subtotal,
            vat: saleData.vat ?? 0,
            total: saleData.total,
            status: saleData.status,
            date: saleData.date,
            notes: saleData.notes || null
          }], { onConflict: 'id' });
          
          if (!error && lines && lines.length > 0) {
            const linesData = lines.map((l: any) => ({
              id: isUuid(l.id) ? l.id : uuidv4(),
              vente_id: saleData.id,
              description: l.description,
              quantity: l.quantity,
              unit_price: l.unitPrice,
              cost_price: l.costPrice || 0,
              total: l.total
            }));
            const { error: lineErr } = await supabase.from('vente_lines').upsert(linesData, { onConflict: 'id' });
            if (lineErr && isNetworkOrTransientError(lineErr)) throw new Error(`[NetworkError] ${lineErr.message}`);
            if (lineErr) {
              console.error('[Sync] INSERT_SALE lignes échouées :', lineErr.message);
              success = checkResult(lineErr);
              break;
            }
          }
          if (error) console.error('[Sync] INSERT_SALE échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_SALE': {
          const { lines, ...saleData } = action.payload;
          const { error } = await supabase.from('ventes').update({
            sale_number: saleData.saleNumber,
            quote_id: isUuid(saleData.quoteId) ? saleData.quoteId : null,
            affaire_id: null,
            client_id: isUuid(saleData.clientId) ? saleData.clientId : null,
            service_id: isUuid(saleData.serviceId) ? saleData.serviceId : null,
            commercial_id: isUuid(saleData.commercialId) ? saleData.commercialId : null,
            due_date: saleData.dueDate !== undefined ? saleData.dueDate : null,
            subtotal: saleData.subtotal,
            vat: saleData.vat ?? 0,
            total: saleData.total,
            status: saleData.status,
            date: saleData.date,
            notes: saleData.notes || null
          }).eq('id', saleData.id);

          if (!error) {
            // Upsert d'abord, purge des obsolètes après succès (jamais de delete-first).
            if (lines && lines.length > 0) {
              const linesData = lines.map((l: any) => ({
                id: isUuid(l.id) ? l.id : uuidv4(),
                vente_id: saleData.id,
                description: l.description,
                quantity: l.quantity,
                unit_price: l.unitPrice,
                cost_price: l.costPrice || 0,
                total: l.total
              }));
              const { error: insLinesErr } = await supabase.from('vente_lines').upsert(linesData, { onConflict: 'id' });
              if (insLinesErr) {
                if (isNetworkOrTransientError(insLinesErr)) throw new Error(`[NetworkError] ${insLinesErr.message}`);
                console.error('[Sync] UPDATE_SALE lignes échouées :', insLinesErr.message);
                success = checkResult(insLinesErr);
                break;
              }
              try {
                const { data: existing } = await supabase.from('vente_lines').select('id').eq('vente_id', saleData.id);
                const keep = new Set(linesData.map((l: any) => l.id));
                const doomed = ((existing as any[]) || []).map(r => r.id).filter((lid: string) => !keep.has(lid));
                if (doomed.length > 0) {
                  const { error: delErr } = await supabase.from('vente_lines').delete().in('id', doomed);
                  if (delErr) {
                    if (isNetworkOrTransientError(delErr)) throw new Error(`[NetworkError] ${delErr.message}`);
                    console.error('[Sync] UPDATE_SALE purge obsolètes échouée :', delErr.message);
                  }
                }
              } catch (e: any) {
                if (String(e?.message || '').startsWith('[NetworkError]')) throw e;
              }
            }
          }
          if (error) console.error('[Sync] UPDATE_SALE échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_SALE': {
          const { error } = await supabase.from('ventes').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'INSERT_COMMISSION': {
          const { error } = await supabase.from('commissions').upsert([{
            id: action.payload.id,
            vente_id: isUuid(action.payload.saleId) ? action.payload.saleId : null,
            affaire_id: null,
            client_id: isUuid(action.payload.clientId) ? action.payload.clientId : null,
            commercial_id: isUuid(action.payload.commercialId) ? action.payload.commercialId : null,
            service_id: isUuid(action.payload.serviceId) ? action.payload.serviceId : null,
            total_ht: action.payload.totalHt,
            cost_total: action.payload.costTotal,
            margin_amount: action.payload.marginAmount,
            margin_percent: action.payload.marginPercent,
            commission_percent: action.payload.commissionPercent,
            commission_amount: action.payload.commissionAmount,
            paid_amount: action.payload.paidAmount || 0,
            status: action.payload.status
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_COMMISSION échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_COMMISSION': {
          const { id, ...updateData } = action.payload;
          const mappedData: any = {};
          if (updateData.totalHt !== undefined) mappedData.total_ht = updateData.totalHt;
          if (updateData.costTotal !== undefined) mappedData.cost_total = updateData.costTotal;
          if (updateData.marginAmount !== undefined) mappedData.margin_amount = updateData.marginAmount;
          if (updateData.marginPercent !== undefined) mappedData.margin_percent = updateData.marginPercent;
          if (updateData.commissionPercent !== undefined) mappedData.commission_percent = updateData.commissionPercent;
          if (updateData.commissionAmount !== undefined) mappedData.commission_amount = updateData.commissionAmount;
          if (updateData.status !== undefined) mappedData.status = updateData.status;
          if (updateData.paidAmount !== undefined) mappedData.paid_amount = updateData.paidAmount;
          const { error, data: affectedRows } = await supabase.from('commissions').update(mappedData).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_COMMISSION échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('commissions', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_COMMISSION': {
          const { error, data: affectedRows } = await supabase.from('commissions').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('commissions', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_INSTALLMENT': {
          const { error } = await supabase.from('vente_echeances').upsert([{
            id: action.payload.id,
            vente_id: isUuid(action.payload.saleId) ? action.payload.saleId : null,
            amount: action.payload.amount,
            due_date: action.payload.dueDate,
            paid_amount: action.payload.paidAmount || 0,
            status: action.payload.status,
            paid_at: action.payload.paidAt || null
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_INSTALLMENT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_INSTALLMENT': {
          const { error } = await supabase.from('vente_echeances').update({
            amount: action.payload.amount,
            due_date: action.payload.dueDate,
            paid_amount: action.payload.paidAmount,
            status: action.payload.status,
            paid_at: action.payload.paidAt || null
          }).eq('id', action.payload.id);
          if (error) console.error('[Sync] UPDATE_INSTALLMENT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_INSTALLMENT': {
          const { error } = await supabase.from('vente_echeances').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'INSERT_PROSPECT': {
          const prospectRow = {
            id: action.payload.id,
            prospect_number: action.payload.prospectNumber,
            commercial_id: isUuid(action.payload.commercialId) ? action.payload.commercialId : null,
            service_id: isUuid(action.payload.serviceId) ? action.payload.serviceId : null,
            category_id: isUuid(action.payload.categoryId) ? action.payload.categoryId : null,
            type: action.payload.type,
            name: action.payload.name,
            company: action.payload.company || null,
            phone: action.payload.phone || null,
            email: action.payload.email || null,
            address: action.payload.address || null,
            city: action.payload.city || null,
            source: action.payload.source || null,
            interest_level: action.payload.interestLevel,
            budget: action.payload.budget || 0,
            need: action.payload.need || null,
            comments: action.payload.comments || null,
            status: action.payload.status,
            responsible_id: isUuid(action.payload.responsibleId) ? action.payload.responsibleId : null,
            call_center_assignee_id: isUuid(action.payload.callCenterAssigneeId) ? action.payload.callCenterAssigneeId : null,
            sent_to_call_center_at: action.payload.sentToCallCenterAt || null,
            callback_date: action.payload.callbackDate || null,
            converted_client_id: isUuid(action.payload.convertedClientId) ? action.payload.convertedClientId : null
          };
          let { error } = await supabase.from('prospects').upsert([prospectRow], { onConflict: 'id' });
          if (error && isUniqueViolationError(error) && prospectRow.prospect_number) {
            // Numéro déjà pris (autre poste) : régénéré une fois + report local.
            const repaired = `${String(prospectRow.prospect_number).split('-R')[0]}-R${Math.floor(1000 + Math.random() * 9000)}`;
            const retry = await supabase.from('prospects').upsert([{ ...prospectRow, prospect_number: repaired }], { onConflict: 'id' });
            error = retry.error;
            if (!error) await backfillLocalUniqueField('prospects', prospectRow.id, 'prospectNumber', repaired);
          }
          if (error) console.error('[Sync] INSERT_PROSPECT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_PROSPECT': {
          const { id, ...updateData } = action.payload;
          const mappedData: any = {};
          if (updateData.type !== undefined) mappedData.type = updateData.type;
          if (updateData.name !== undefined) mappedData.name = updateData.name;
          if (updateData.company !== undefined) mappedData.company = updateData.company;
          if (updateData.phone !== undefined) mappedData.phone = updateData.phone;
          if (updateData.email !== undefined) mappedData.email = updateData.email;
          if (updateData.address !== undefined) mappedData.address = updateData.address;
          if (updateData.city !== undefined) mappedData.city = updateData.city;
          if (updateData.source !== undefined) mappedData.source = updateData.source;
          if (updateData.interestLevel !== undefined) mappedData.interest_level = updateData.interestLevel;
          if (updateData.budget !== undefined) mappedData.budget = updateData.budget;
          if (updateData.need !== undefined) mappedData.need = updateData.need;
          if (updateData.comments !== undefined) mappedData.comments = updateData.comments;
          if (updateData.status !== undefined) mappedData.status = updateData.status;
          // Champs nullables : la PRÉSENCE de la clé suffit (« Non affecté » = undefined/'' → null).
          // Avant, une valeur vidée n'était jamais envoyée et revenait au pull suivant.
          if ('categoryId' in updateData) mappedData.category_id = isUuid(updateData.categoryId) ? updateData.categoryId : null;
          if (updateData.commercialId !== undefined) mappedData.commercial_id = isUuid(updateData.commercialId) ? updateData.commercialId : null;
          if ('serviceId' in updateData) mappedData.service_id = isUuid(updateData.serviceId) ? updateData.serviceId : null;
          if ('responsibleId' in updateData) mappedData.responsible_id = isUuid(updateData.responsibleId) ? updateData.responsibleId : null;
          if ('callCenterAssigneeId' in updateData) mappedData.call_center_assignee_id = isUuid(updateData.callCenterAssigneeId) ? updateData.callCenterAssigneeId : null;
          if ('sentToCallCenterAt' in updateData) mappedData.sent_to_call_center_at = updateData.sentToCallCenterAt || null;
          if ('callbackDate' in updateData) mappedData.callback_date = updateData.callbackDate || null;
          if (updateData.convertedClientId !== undefined) mappedData.converted_client_id = isUuid(updateData.convertedClientId) ? updateData.convertedClientId : null;
          if (updateData.updated_at !== undefined) mappedData.updated_at = updateData.updated_at;
          const { error, data: affectedRows } = await supabase.from('prospects').update(mappedData).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_PROSPECT échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('prospects', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_PROSPECT': {
          const { error, data: affectedRows } = await supabase.from('prospects').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('prospects', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'CONVERT_PROSPECT': {
          const { error } = await supabase.rpc('convert_prospect_to_client', {
            p_prospect_id: action.payload.prospectId,
            p_client_id: action.payload.clientId
          });
          if (error) console.error('[Sync] CONVERT_PROSPECT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'INSERT_PROSPECT_ACTIVITY': {
          const { error } = await supabase.from('prospect_activities').upsert([{
            id: action.payload.id,
            prospect_id: isUuid(action.payload.prospectId) ? action.payload.prospectId : null,
            type: action.payload.type,
            description: action.payload.description || null,
            date: action.payload.date,
            created_by: isUuid(action.payload.createdBy) ? action.payload.createdBy : null,
            outcome: action.payload.outcome || null,
            duration_seconds: action.payload.durationSeconds ?? null
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_PROSPECT_ACTIVITY échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_PROSPECT_ACTIVITY': {
          const { error, data: affectedRows } = await supabase.from('prospect_activities').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('prospect_activities', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_PROSPECT_FOLLOW_UP': {
          const { error } = await supabase.from('prospect_follow_ups').upsert([{
            id: action.payload.id,
            prospect_id: isUuid(action.payload.prospectId) ? action.payload.prospectId : null,
            date: action.payload.date,
            time: action.payload.time || null,
            priority: action.payload.priority,
            observation: action.payload.observation || null,
            type: action.payload.type || 'Relance',
            assigned_to: isUuid(action.payload.assignedTo) ? action.payload.assignedTo : null,
            status: action.payload.status
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_PROSPECT_FOLLOW_UP échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_PROSPECT_FOLLOW_UP': {
          const { id, ...updateData } = action.payload;
          const mappedData: Record<string, unknown> = {};
          if (updateData.date !== undefined) mappedData.date = updateData.date;
          if (updateData.time !== undefined) mappedData.time = updateData.time;
          if (updateData.priority !== undefined) mappedData.priority = updateData.priority;
          if (updateData.observation !== undefined) mappedData.observation = updateData.observation;
          if (updateData.status !== undefined) mappedData.status = updateData.status;
          if (updateData.type !== undefined) mappedData.type = updateData.type;
          if (updateData.assignedTo !== undefined) mappedData.assigned_to = isUuid(updateData.assignedTo) ? updateData.assignedTo : null;
          const { error, data: affectedRows } = await supabase.from('prospect_follow_ups').update(mappedData).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_PROSPECT_FOLLOW_UP échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('prospect_follow_ups', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_PROSPECT_FOLLOW_UP': {
          const { error, data: affectedRows } = await supabase.from('prospect_follow_ups').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('prospect_follow_ups', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_CRM_APPOINTMENT': {
          const { error } = await supabase.from('crm_appointments').upsert([{
            id: action.payload.id,
            prospect_id: action.payload.prospectId,
            scheduled_at: action.payload.scheduledAt,
            duration_minutes: action.payload.durationMinutes,
            assigned_to: isUuid(action.payload.assignedTo) ? action.payload.assignedTo : null,
            created_by: action.payload.createdBy,
            status: action.payload.status,
            location: action.payload.location || null,
            result_notes: action.payload.resultNotes || null,
            created_at: action.payload.createdAt,
            updated_at: action.payload.updatedAt
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_CRM_APPOINTMENT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_CRM_APPOINTMENT': {
          const { id, ...data } = action.payload;
          const mappedData: Record<string, unknown> = {};
          if (data.scheduledAt !== undefined) mappedData.scheduled_at = data.scheduledAt;
          if (data.durationMinutes !== undefined) mappedData.duration_minutes = data.durationMinutes;
          if ('assignedTo' in data) mappedData.assigned_to = isUuid(data.assignedTo) ? data.assignedTo : null;
          if (data.status !== undefined) mappedData.status = data.status;
          if (data.resultNotes !== undefined) mappedData.result_notes = data.resultNotes || null;
          if ('location' in data) mappedData.location = data.location || null;
          if (data.updatedAt !== undefined) mappedData.updated_at = data.updatedAt;
          const { error, data: affectedRows } = await supabase.from('crm_appointments').update(mappedData).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_CRM_APPOINTMENT échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('crm_appointments', id, affectedRows, 'update');
          break;
        }
        case 'INSERT_CATEGORY': {
          const { error } = await supabase.from('categories').upsert([{
            id: action.payload.id,
            service_id: isUuid(action.payload.serviceId) ? action.payload.serviceId : null,
            name: action.payload.name
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_CATEGORY échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_CATEGORY': {
          const { error, data: affectedRows } = await supabase.from('categories').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('categories', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'UPDATE_SETTINGS': {
          const { error } = await supabase.from('settings').upsert({
            id: 1,
            company_name: action.payload.companyName,
            company_logo: action.payload.companyLogo,
            company_address: action.payload.companyAddress,
            company_siret: action.payload.companySiret,
            company_tva: action.payload.companyTva,
            default_terms: action.payload.defaultTerms,
            header_logo_base64: action.payload.headerLogoBase64 ?? null,
            company_stamp_base64: action.payload.companyStampBase64 ?? null,
            default_validity: action.payload.defaultValidity ?? null,
            site_url: action.payload.siteUrl ?? null,
            commission_rate: action.payload.commissionRate ?? null,
            company_capital: action.payload.companyCapital ?? null,
            company_phone: action.payload.companyPhone ?? null,
            company_email: action.payload.companyEmail ?? null,
            bank_iban: action.payload.bankIban ?? null,
          });
          if (error) console.error('[Sync] UPDATE_SETTINGS échoué :', error.message);
          success = checkResult(error);
          break;
        }

        case 'INSERT_ACTIVITY_REPORT': { // @deprecated V1
          const { error } = await supabase.from('activity_reports').upsert([{
            id: action.payload.id,
            author_id: action.payload.authorId,
            role: action.payload.role,
            type: action.payload.type,
            date: action.payload.date,
            realisations: action.payload.realisations || null,
            difficultes: action.payload.difficultes || null,
            remarques: action.payload.remarques || null
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_ACTIVITY_REPORT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_ACTIVITY_REPORT': { // @deprecated V1
          const { error } = await supabase.from('activity_reports').update({
            role: action.payload.role,
            type: action.payload.type,
            date: action.payload.date,
            realisations: action.payload.realisations || null,
            difficultes: action.payload.difficultes || null,
            remarques: action.payload.remarques || null,
            updated_at: action.payload.updatedAt || new Date().toISOString()
          }).eq('id', action.payload.id);
          if (error) console.error('[Sync] UPDATE_ACTIVITY_REPORT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_ACTIVITY_REPORT': { // @deprecated V1
          const { error, data: affectedRows } = await supabase.from('activity_reports').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('activity_reports', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_WEEKLY_REPORT': { // @deprecated V1
          const { error } = await supabase.from('weekly_reports').upsert([{
            id: action.payload.id,
            author_id: action.payload.authorId,
            role: action.payload.role,
            week_start: action.payload.weekStart,
            sections: action.payload.sections || [],
            kpis: action.payload.kpis || {},
            status: action.payload.status || 'Brouillon'
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_WEEKLY_REPORT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_WEEKLY_REPORT': { // @deprecated V1 - Always needed for markWeeklyReportRead by managers on old reports
          const { sent_at, status, ...rest } = action.payload;
          const mapped: any = {};
          if (rest.sections !== undefined) mapped.sections = rest.sections;
          if (rest.kpis !== undefined) mapped.kpis = rest.kpis;
          if (status !== undefined) mapped.status = status;
          if (sent_at !== undefined) mapped.sent_at = sent_at;
          const { error, data: affectedRows } = await supabase.from('weekly_reports').update(mapped).eq('id', action.payload.id).select('id');
          if (error) console.error('[Sync] UPDATE_WEEKLY_REPORT échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('weekly_reports', action.payload.id, affectedRows, 'update');
          break;
        }
        case 'INSERT_V2_DAILY_REPORT': {
          const payload = action.payload;
          let { error } = await supabase.from('v2_daily_reports').upsert([{
            id: payload.id, 
            author_id: payload.authorId, 
            date: payload.date, 
            project: payload.project || 'HINOV GROUP',
            objectives: payload.objectives || '', 
            tasks: payload.tasks || [], 
            results: payload.results || '',
            difficulties: payload.difficulties || '', 
            observations: payload.observations || '',
            status: payload.status || 'Brouillon',
            is_locked: !!payload.isLocked,
            category: payload.category || 'Opérationnel'
          }], { onConflict: 'id' });

          if (error && (error.code === '42703' || error.message?.includes('column'))) {
            const fallbackRes = await supabase.from('v2_daily_reports').upsert([{
              id: payload.id, 
              author_id: payload.authorId, 
              date: payload.date, 
              project: payload.project || 'Général',
              objectives: payload.objectives || '', 
              tasks: payload.tasks || [], 
              results: payload.results || '',
              difficulties: payload.difficulties || '', 
              observations: payload.observations || ''
            }], { onConflict: 'id' });
            error = fallbackRes.error;
          }

          // Auto-réparation 23505 : doublon naturel (author_id, date, project) —
          // deux brouillons locaux pour le même jour (ids re-mintés à chaque save).
          if (error && isUniqueViolationError(error)) {
            console.warn('[Sync] INSERT_V2_DAILY_REPORT doublon naturel, rabattement sur la ligne serveur');
            const rep = await repairDailyUniqueAndUpdate({
              author_id: payload.authorId,
              date: payload.date,
              project: payload.project || 'HINOV GROUP',
              objectives: payload.objectives || '',
              tasks: payload.tasks || [],
              results: payload.results || '',
              difficulties: payload.difficulties || '',
              observations: payload.observations || '',
              status: payload.status || 'Brouillon',
              is_locked: !!payload.isLocked,
              category: payload.category || 'Opérationnel'
            }, payload.id);
            error = rep.error;
          }

          if (error) console.error('[Sync] INSERT_V2_DAILY_REPORT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_V2_DAILY_REPORT': {
          const payload = action.payload;
          const mapped: any = {
            date: payload.date, 
            project: payload.project,
            objectives: payload.objectives, 
            tasks: payload.tasks, 
            results: payload.results,
            difficulties: payload.difficulties, 
            observations: payload.observations,
            status: payload.status || undefined,
            updated_at: payload.updatedAt || new Date().toISOString()
          };
          if (payload.isLocked !== undefined) mapped.is_locked = !!payload.isLocked;
          if (payload.category !== undefined) mapped.category = payload.category;
          if (mapped.status === undefined) delete mapped.status;

          let { error } = await supabase.from('v2_daily_reports').update(mapped).eq('id', payload.id);

          if (error && (error.code === '42703' || error.message?.includes('column'))) {
            delete mapped.is_locked;
            delete mapped.category;
            delete mapped.status;
            const fallbackRes = await supabase.from('v2_daily_reports').update(mapped).eq('id', payload.id);
            error = fallbackRes.error;
          }

          if (error) console.error('[Sync] UPDATE_V2_DAILY_REPORT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'INSERT_V2_WEEKLY_REPORT': {
          const r = action.payload;
          const insertPayload: any = {
            id: r.id,
            author_id: r.authorId,
            week_start: r.weekStart,
            week_end: r.weekEnd || null,
            project: r.project || 'Général',
            daily_report_ids: r.dailyReportIds || [],
            weekly_objectives: r.weeklyObjectives || '',
            tasks_by_day: r.tasksByDay || {},
            pending_tasks: r.pendingTasks || [],
            summary: r.summary || r.aiSummary || '',
            ai_summary: r.aiSummary || r.summary || '',
            achievements: r.achievements || '',
            difficulties: r.difficulties || '',
            next_week_objectives: r.nextWeekObjectives || '',
            conclusion: r.conclusion || '',
            director_comment: r.directorComment || null,
            submitted_at: r.submittedAt || null,
            reviewed_at: r.reviewedAt || null,
            reviewed_by: (r.reviewedBy && isUuid(r.reviewedBy)) ? r.reviewedBy : null,
            status: r.status || 'Brouillon',
            is_locked: !!r.isLocked,
            pdf_url: r.pdfUrl || null
          };

          let { error } = await supabase.from('v2_weekly_reports').upsert([insertPayload], { onConflict: 'id' });

          // Auto-réparation 1 : Erreur contrainte CHECK de statut
          if (error && (error.code === '23514' || error.message?.includes('check constraint') || error.message?.includes('status'))) {
            console.warn('[Sync] INSERT_V2_WEEKLY_REPORT contrainte de statut, auto-réparation avec statut compatible');
            insertPayload.status = (insertPayload.status === 'Validé' || insertPayload.status === 'Relu') ? 'Validé' : 'Brouillon';
            const fallbackRes = await supabase.from('v2_weekly_reports').upsert([insertPayload], { onConflict: 'id' });
            error = fallbackRes.error;
          }

          // Auto-réparation 2 : Colonnes manquantes dans la table
          if (error && (error.code === '42703' || error.message?.includes('column') || error.message?.includes('schema'))) {
            console.warn('[Sync] INSERT_V2_WEEKLY_REPORT colonnes manquantes, repli sur le schéma de base');
            const safeBaseInsert: any = {
              id: r.id,
              author_id: r.authorId,
              week_start: r.weekStart,
              project: r.project || 'Général',
              daily_report_ids: r.dailyReportIds || [],
              weekly_objectives: r.weeklyObjectives || '',
              tasks_by_day: r.tasksByDay || {},
              pending_tasks: r.pendingTasks || [],
              summary: [
                r.summary || r.aiSummary || '',
                r.achievements ? `\n\n[Réalisations]\n${r.achievements}` : '',
                r.difficulties ? `\n\n[Difficultés]\n${r.difficulties}` : '',
                r.directorComment ? `\n\n[Commentaire Direction]\n${r.directorComment}` : ''
              ].filter(Boolean).join(''),
              next_week_objectives: r.nextWeekObjectives || '',
              conclusion: r.conclusion || '',
              status: (r.status === 'Validé' || r.status === 'Relu') ? 'Validé' : 'Brouillon'
            };
            const fallbackRes = await supabase.from('v2_weekly_reports').upsert([safeBaseInsert], { onConflict: 'id' });
            error = fallbackRes.error;
          }

          // Auto-réparation 3 : doublon naturel UNIQUE(author_id, week_start, project) —
          // deux brouillons locaux pour la même semaine (ids re-mintés, lookups
          // désynchronisés entre écrans). Rabattu sur la ligne serveur existante.
          if (error && isUniqueViolationError(error)) {
            console.warn('[Sync] INSERT_V2_WEEKLY_REPORT doublon naturel, rabattement sur la ligne serveur');
            const rep = await repairWeeklyUniqueAndUpdate(insertPayload, r.id);
            error = rep.error;
          }

          if (error) console.error('[Sync] INSERT_V2_WEEKLY_REPORT échoué après auto-réparation :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_V2_WEEKLY_REPORT': {
          const r = action.payload;
          const mapped: any = { updated_at: r.updatedAt || new Date().toISOString() };
          if (r.project !== undefined) mapped.project = r.project;
          if (r.weekEnd !== undefined) mapped.week_end = r.weekEnd;
          if (r.dailyReportIds !== undefined) mapped.daily_report_ids = r.dailyReportIds;
          if (r.weeklyObjectives !== undefined) mapped.weekly_objectives = r.weeklyObjectives;
          if (r.tasksByDay !== undefined) mapped.tasks_by_day = r.tasksByDay;
          if (r.pendingTasks !== undefined) mapped.pending_tasks = r.pendingTasks;
          if (r.summary !== undefined || r.aiSummary !== undefined) {
            mapped.summary = r.summary || r.aiSummary || '';
            mapped.ai_summary = r.aiSummary || r.summary || '';
          }
          if (r.achievements !== undefined) mapped.achievements = r.achievements;
          if (r.difficulties !== undefined) mapped.difficulties = r.difficulties;
          if (r.nextWeekObjectives !== undefined) mapped.next_week_objectives = r.nextWeekObjectives;
          if (r.conclusion !== undefined) mapped.conclusion = r.conclusion;
          if (r.directorComment !== undefined) mapped.director_comment = r.directorComment;
          if (r.submittedAt !== undefined) mapped.submitted_at = r.submittedAt;
          if (r.reviewedAt !== undefined) mapped.reviewed_at = r.reviewedAt;
          if (r.reviewedBy !== undefined && isUuid(r.reviewedBy)) mapped.reviewed_by = r.reviewedBy;
          if (r.status !== undefined) mapped.status = r.status;
          if (r.isLocked !== undefined) mapped.is_locked = !!r.isLocked;
          if (r.pdfUrl !== undefined) mapped.pdf_url = r.pdfUrl;

          let { error } = await supabase.from('v2_weekly_reports').update(mapped).eq('id', r.id);

          // Auto-réparation 1 : Si erreur de contrainte CHECK sur le statut (ex: status='Soumis' ou 'Relu' non supporté par l'ancien schéma)
          if (error && (error.code === '23514' || error.message?.includes('check constraint') || error.message?.includes('status'))) {
            console.warn('[Sync] UPDATE_V2_WEEKLY_REPORT contrainte de statut détectée, auto-réparation avec statut compatible');
            const safeStatus = (mapped.status === 'Validé' || mapped.status === 'Relu') ? 'Validé' : 'Brouillon';
            const fallbackMapped = { ...mapped, status: safeStatus };
            const fallbackRes = await supabase.from('v2_weekly_reports').update(fallbackMapped).eq('id', r.id);
            error = fallbackRes.error;
          }

          // Auto-réparation 2 : Si colonnes récentes manquantes (ex: 42703 / PGRST204 column does not exist)
          if (error && (error.code === '42703' || error.message?.includes('column') || error.message?.includes('schema'))) {
            console.warn('[Sync] UPDATE_V2_WEEKLY_REPORT colonnes manquantes détectées, repli sur le schéma de base');
            const safeBaseMapped: any = {
              updated_at: mapped.updated_at,
              weekly_objectives: mapped.weekly_objectives,
              tasks_by_day: mapped.tasks_by_day,
              pending_tasks: mapped.pending_tasks,
              summary: [
                mapped.summary || '',
                mapped.achievements ? `\n\n[Réalisations]\n${mapped.achievements}` : '',
                mapped.difficulties ? `\n\n[Difficultés]\n${mapped.difficulties}` : '',
                mapped.director_comment ? `\n\n[Commentaire Direction]\n${mapped.director_comment}` : ''
              ].filter(Boolean).join(''),
              next_week_objectives: mapped.next_week_objectives,
              conclusion: mapped.conclusion,
              status: (mapped.status === 'Validé' || mapped.status === 'Relu') ? 'Validé' : 'Brouillon'
            };
            if (mapped.project) safeBaseMapped.project = mapped.project;
            if (mapped.daily_report_ids) safeBaseMapped.daily_report_ids = mapped.daily_report_ids;
            
            const fallbackRes = await supabase.from('v2_weekly_reports').update(safeBaseMapped).eq('id', r.id);
            error = fallbackRes.error;
          }

          if (error) console.error('[Sync] UPDATE_V2_WEEKLY_REPORT échoué après auto-réparation :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_V2_WEEKLY_REPORT': {
          const { error, data: affectedRows } = await supabase.from('v2_weekly_reports').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('v2_weekly_reports', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'DELETE_V2_DAILY_REPORT': {
          const { error, data: affectedRows } = await supabase.from('v2_daily_reports').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('v2_daily_reports', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_CRM_FOLDER': {
          const folder = action.payload;
          let { error } = await supabase.from('crm_folders').upsert([{
            id: folder.id,
            name: folder.name,
            owner_id: isUuid(folder.ownerId) ? folder.ownerId : null,
            parent_id: isUuid(folder.parentId) ? folder.parentId : null,
            color: folder.color || '#0D9488',
            is_shared: !!folder.isShared
          }], { onConflict: 'id' });
          if (error && isForeignKeyError(error)) {
            console.warn('[Sync] INSERT_CRM_FOLDER violation FK détectée, auto-réparation avec relations nulles');
            const fallback = await supabase.from('crm_folders').upsert([{
              id: folder.id,
              name: folder.name,
              owner_id: null,
              parent_id: null,
              color: folder.color || '#0D9488',
              is_shared: !!folder.isShared
            }], { onConflict: 'id' });
            error = fallback.error;
          }
          if (error) console.error('[Sync] INSERT_CRM_FOLDER échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_CRM_FOLDER': {
          let { error, data: folderRows } = await supabase.from('crm_folders').update({
            name: action.payload.name,
            parent_id: isUuid(action.payload.parentId) ? action.payload.parentId : null,
            color: action.payload.color,
            is_shared: action.payload.isShared,
            updated_at: new Date().toISOString()
          }).eq('id', action.payload.id).select('id');
          if (error && isForeignKeyError(error)) {
            console.warn('[Sync] UPDATE_CRM_FOLDER violation FK détectée, auto-réparation');
            const fallback = await supabase.from('crm_folders').update({
              name: action.payload.name,
              parent_id: null,
              color: action.payload.color,
              is_shared: action.payload.isShared,
              updated_at: new Date().toISOString()
            }).eq('id', action.payload.id).select('id');
            error = fallback.error;
            folderRows = fallback.data;
          }
          if (error) console.error('[Sync] UPDATE_CRM_FOLDER échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('crm_folders', action.payload.id, folderRows, 'update');
          break;
        }
        case 'DELETE_CRM_FOLDER': {
          // Détacher d'abord les documents et sous-dossiers liés pour éviter les erreurs de clé étrangère
          await supabase.from('crm_documents').update({ folder_id: null }).eq('folder_id', action.payload.id);
          await supabase.from('crm_folders').update({ parent_id: null }).eq('parent_id', action.payload.id);
          const { error, data: affectedRows } = await supabase.from('crm_folders').delete().eq('id', action.payload.id).select('id');
          if (error) console.error('[Sync] DELETE_CRM_FOLDER échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('crm_folders', action.payload.id, affectedRows, 'delete');
          break;
        }
        // ─── Modules CRM Responsables : Tiers ───
        case 'INSERT_CRM_TIER': {
          success = await syncCrmUpsert('clients_fournisseurs', action.payload, ['cree_par'], 'INSERT_CRM_TIER');
          break;
        }
        case 'UPDATE_CRM_TIER': {
          const { id, ...updates } = action.payload;
          success = await syncCrmUpdate('clients_fournisseurs', id, updates, ['cree_par'], 'UPDATE_CRM_TIER');
          break;
        }
        case 'DELETE_CRM_TIER': {
          success = await syncCrmDelete('clients_fournisseurs', action.payload.id, 'DELETE_CRM_TIER');
          break;
        }
        // ─── Modules CRM : Commerciaux ───
        case 'INSERT_CRM_COMMERCIAL': {
          success = await syncCrmUpsert('agents_commerciaux', action.payload, ['cree_par'], 'INSERT_CRM_COMMERCIAL');
          break;
        }
        case 'UPDATE_CRM_COMMERCIAL': {
          const { id, ...updates } = action.payload;
          success = await syncCrmUpdate('agents_commerciaux', id, updates, ['cree_par'], 'UPDATE_CRM_COMMERCIAL');
          break;
        }
        case 'DELETE_CRM_COMMERCIAL': {
          success = await syncCrmDelete('agents_commerciaux', action.payload.id, 'DELETE_CRM_COMMERCIAL');
          break;
        }
        // ─── Modules CRM : Prestations & Commandes ───
        case 'INSERT_CRM_PRESTATION': {
           success = await syncCrmUpsert('prestations_commandes', action.payload, ['client_id', 'apporteur_id', 'commercial_id', 'cree_par', 'resp_service_id', 'responsable_service_id'], 'INSERT_CRM_PRESTATION', { table: 'prestations_commandes', field: 'reference', storeKey: 'crmPrestations' });
          break;
        }
        case 'UPDATE_CRM_PRESTATION': {
          const { id, ...updates } = action.payload;
           success = await syncCrmUpdate('prestations_commandes', id, updates, ['client_id', 'apporteur_id', 'commercial_id', 'cree_par', 'resp_service_id', 'responsable_service_id'], 'UPDATE_CRM_PRESTATION', { table: 'prestations_commandes', field: 'reference', storeKey: 'crmPrestations' });
          break;
        }
        case 'DELETE_CRM_PRESTATION': {
          // Les commissions liées sont conservées (traçabilité) mais détachées si la FK l'exige
          success = await syncCrmDelete('prestations_commandes', action.payload.id, 'DELETE_CRM_PRESTATION');
          break;
        }
        // ─── Modules CRM : Caisse ───
        case 'INSERT_CRM_MOUVEMENT': {
          success = await syncCrmUpsert('mouvements_caisse', action.payload, ['tier_id', 'cree_par'], 'INSERT_CRM_MOUVEMENT');
          break;
        }
        case 'DELETE_CRM_MOUVEMENT': {
          success = await syncCrmDelete('mouvements_caisse', action.payload.id, 'DELETE_CRM_MOUVEMENT');
          break;
        }
        // ─── Modules CRM : Commissions (générées auto par prestation) ───
        // Les colonnes prestation_ref / montant_prestation / montant_commission
        // sont NOT NULL sans défaut : les payloads créés avant le correctif
        // ne les contiennent pas → on les reconstitue ici pour soigner la file.
        case 'UPSERT_CRM_COMMISSION': {
          const healed = { ...(action.payload || {}) };
          if (!healed.prestation_ref || healed.montant_prestation == null || healed.montant_commission == null) {
            try {
              const locals: any[] = (await db.crmPrestations.getItem('data')) || [];
              const prest = locals.find(p => p.id === healed.prestation_id);
              if (!healed.prestation_ref) healed.prestation_ref = prest?.reference || healed.prestation_id || 'N/A';
              if (healed.montant_prestation == null) healed.montant_prestation = Number(prest?.prix_client_final ?? prest?.montant_total_vente ?? healed.montant) || 0;
              if (healed.montant_commission == null) healed.montant_commission = Number(healed.montant) || 0;
            } catch {}
            if (!healed.prestation_ref) healed.prestation_ref = healed.prestation_id || 'N/A';
            if (healed.montant_prestation == null) healed.montant_prestation = Number(healed.montant) || 0;
            if (healed.montant_commission == null) healed.montant_commission = Number(healed.montant) || 0;
          }
          success = await syncCrmUpsert('commissions_prestations', healed, ['prestation_id', 'beneficiaire_id', 'mouvement_caisse_id'], 'UPSERT_CRM_COMMISSION');
          break;
        }
        case 'UPDATE_CRM_COMMISSION': {
          const { id, updates } = action.payload;
          success = await syncCrmUpdate('commissions_prestations', id, updates || {}, ['prestation_id', 'beneficiaire_id', 'mouvement_caisse_id'], 'UPDATE_CRM_COMMISSION');
          break;
        }
        case 'DELETE_CRM_COMMISSION': {
          success = await syncCrmDelete('commissions_prestations', action.payload.id, 'DELETE_CRM_COMMISSION');
          break;
        }
        // ─── Modules CRM : Stocks / Catalogue articles ───
        case 'INSERT_CRM_ARTICLE': {
          success = await syncCrmUpsert('catalogue_articles', action.payload, ['fournisseur_id', 'cree_par'], 'INSERT_CRM_ARTICLE', { table: 'catalogue_articles', field: 'code_article', storeKey: 'crmArticles' });
          break;
        }
        case 'UPDATE_CRM_ARTICLE': {
          const { id, ...updates } = action.payload;
          success = await syncCrmUpdate('catalogue_articles', id, updates, ['fournisseur_id', 'cree_par'], 'UPDATE_CRM_ARTICLE', { table: 'catalogue_articles', field: 'code_article', storeKey: 'crmArticles' });
          break;
        }
        case 'DELETE_CRM_ARTICLE': {
          success = await syncCrmDelete('catalogue_articles', action.payload.id, 'DELETE_CRM_ARTICLE');
          break;
        }
        // ─── Modules CRM : Stocks / Journal des mouvements (traçabilité, ajout seul) ───
        case 'INSERT_CRM_STOCK_MOUVEMENT': {
          success = await syncCrmUpsert('mouvements_stock', action.payload, ['article_id', 'cree_par'], 'INSERT_CRM_STOCK_MOUVEMENT');
          break;
        }
        // ─── Modules CRM : Maintenance ───
        // La colonne legacy `prix` est NOT NULL sans défaut : les payloads
        // créés avant le correctif ne la contiennent pas → miroir du total.
        case 'INSERT_CRM_INTERVENTION': {
          const healed = { ...(action.payload || {}) };
          if (healed.prix == null) {
            healed.prix = Number(healed.prix_total ?? healed.prix_unitaire) || 0;
            if (healed.id) await backfillLocalUniqueField('crmMaintenance', healed.id, 'prix', healed.prix);
          }
          success = await syncCrmUpsert('interventions_maintenance', healed, ['client_id', 'cree_par'], 'INSERT_CRM_INTERVENTION', { table: 'interventions_maintenance', field: 'reference', storeKey: 'crmMaintenance' });
          break;
        }
        case 'UPDATE_CRM_INTERVENTION': {
          const { id, ...updates } = action.payload;
          const healed = { ...updates };
          if (healed.prix == null && (healed.prix_total != null || healed.prix_unitaire != null)) {
            healed.prix = Number(healed.prix_total ?? healed.prix_unitaire) || 0;
          }
          success = await syncCrmUpdate('interventions_maintenance', id, healed, ['client_id', 'cree_par'], 'UPDATE_CRM_INTERVENTION', { table: 'interventions_maintenance', field: 'reference', storeKey: 'crmMaintenance' });
          break;
        }
        case 'DELETE_CRM_INTERVENTION': {
          success = await syncCrmDelete('interventions_maintenance', action.payload.id, 'DELETE_CRM_INTERVENTION');
          break;
        }
        case 'INSERT_CRM_TECHNICIEN': {
          success = await syncCrmUpsert('techniciens_maintenance', action.payload, [], 'INSERT_CRM_TECHNICIEN');
          break;
        }
        case 'UPDATE_CRM_TECHNICIEN': {
          const { id, ...updates } = action.payload;
          success = await syncCrmUpdate('techniciens_maintenance', id, updates, [], 'UPDATE_CRM_TECHNICIEN');
          break;
        }
        case 'DELETE_CRM_TECHNICIEN': {
          success = await syncCrmDelete('techniciens_maintenance', action.payload.id, 'DELETE_CRM_TECHNICIEN');
          break;
        }
        case 'INSERT_DOCUMENT': {
          const { id, name, type, sizeBytes, filePath, uploaderId, folderId, clientId, category, isShared } = action.payload;
          const fileData: Blob | null = await db.documentFiles.getItem(id);
          
          if (fileData && filePath) {
            try {
              const { error: storageError } = await supabase.storage.from('crm_documents').upload(filePath, fileData, { upsert: true });
              if (storageError) {
                console.error('[Sync] INSERT_DOCUMENT Storage Error:', storageError);
                if (isNetworkOrTransientError(storageError)) {
                  throw new Error(`[NetworkError] Storage upload failed: ${storageError.message}`);
                }
              }
            } catch (err: any) {
              if (isNetworkOrTransientError(err)) throw err;
              console.warn('[Sync] INSERT_DOCUMENT Non-blocking storage warning:', err);
            }
          }

          let { error } = await supabase.from('crm_documents').upsert([{
            id,
            name,
            type,
            size_bytes: sizeBytes,
            file_path: filePath,
            uploader_id: isUuid(uploaderId) ? uploaderId : null,
            folder_id: isUuid(folderId) ? folderId : null,
            affaire_id: null,
            client_id: isUuid(clientId) ? clientId : null,
            category: category || 'Autre',
            is_shared: !!isShared
          }], { onConflict: 'id' });

          if (error && isForeignKeyError(error)) {
            console.warn('[Sync] INSERT_DOCUMENT violation FK détectée, auto-réparation avec relations nulles');
            const fallback = await supabase.from('crm_documents').upsert([{
              id,
              name,
              type,
              size_bytes: sizeBytes,
              file_path: filePath,
              uploader_id: null,
              folder_id: null,
              affaire_id: null,
              client_id: null,
              category: category || 'Autre',
              is_shared: !!isShared
            }], { onConflict: 'id' });
            error = fallback.error;
          }

          if (error) console.error('[Sync] INSERT_DOCUMENT DB Error:', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_DOCUMENT': {
          const { id, updates, hasNewFile } = action.payload;
          if (hasNewFile) {
            const fileData: Blob | null = await db.documentFiles.getItem(id);
            if (fileData && updates.filePath) {
              try {
                const { error: storageError } = await supabase.storage.from('crm_documents').upload(updates.filePath, fileData, { upsert: true });
                if (storageError && isNetworkOrTransientError(storageError)) {
                  throw new Error(`[NetworkError] Storage update failed: ${storageError.message}`);
                }
              } catch (err: any) {
                if (isNetworkOrTransientError(err)) throw err;
                console.warn('[Sync] UPDATE_DOCUMENT Non-blocking storage warning:', err);
              }
            }
          }
          const dbUpdates: any = { updated_at: new Date().toISOString() };
          if (updates.name !== undefined) dbUpdates.name = updates.name;
          if (updates.type !== undefined) dbUpdates.type = updates.type;
          if (updates.sizeBytes !== undefined) dbUpdates.size_bytes = updates.sizeBytes;
          if (updates.folderId !== undefined) dbUpdates.folder_id = isUuid(updates.folderId) ? updates.folderId : null;
          if (updates.clientId !== undefined) dbUpdates.client_id = isUuid(updates.clientId) ? updates.clientId : null;
          if (updates.category !== undefined) dbUpdates.category = updates.category || 'Autre';
          if (updates.isShared !== undefined) dbUpdates.is_shared = !!updates.isShared;

          let { error, data: docRows } = await supabase.from('crm_documents').update(dbUpdates).eq('id', id).select('id');
          if (error && isForeignKeyError(error)) {
            console.warn('[Sync] UPDATE_DOCUMENT violation FK détectée, repli sans les relations');
            const fallback = await supabase.from('crm_documents').update({
              name: updates.name,
              type: updates.type,
              size_bytes: updates.sizeBytes,
              folder_id: null,
              affaire_id: null,
              client_id: null,
              category: updates.category || 'Autre',
              is_shared: !!updates.isShared,
              updated_at: new Date().toISOString()
            }).eq('id', id).select('id');
            error = fallback.error;
            docRows = fallback.data;
          }
          if (error) console.error('[Sync] UPDATE_DOCUMENT DB Error:', error.message);
          success = checkResult(error) && await ensureRowsAffected('crm_documents', id, docRows, 'update');
          break;
        }
        case 'DELETE_DOCUMENT': {
          const { error, data: affectedRows } = await supabase.from('crm_documents').delete().eq('id', action.payload.id).select('id');
          const deleted = !error && await ensureRowsAffected('crm_documents', action.payload.id, affectedRows, 'delete');
          // Le fichier n'est retiré que si la fiche l'a bien été (sinon : refus de droits).
          if (deleted && action.payload.filePath) {
            try {
              await supabase.storage.from('crm_documents').remove([action.payload.filePath]);
            } catch (err) {
              console.warn('[Sync] DELETE_DOCUMENT Storage remove warning:', err);
            }
          }
          success = checkResult(error) && deleted;
          break;
        }
        case 'INSERT_NOTIFICATION': {
          const p = action.payload || {};
          // Notifications = non-critiques : un échec ne doit jamais produire
          // de toast "Échec de synchronisation" ni bloquer la file.
          // Causes vues en prod : user_id non-UUID, destinataire absent de
          // profiles (FK 23503), RLS 42501, rejeu (doublon 23505).
          // Dans tous ces cas permanents → on jette silencieusement (succès).
          if (!isUuid(p.id) || !isUuid(p.user_id)) {
            console.warn('[Sync] INSERT_NOTIFICATION ignorée : id/user_id non-UUID.', { id: p.id, user_id: p.user_id });
            success = true;
            break;
          }
          // NOTE : on utilise insert() et non upsert() : un upsert exige les droits
          // RLS INSERT + UPDATE. La politique UPDATE est limitée à ses propres
          // notifications (auth.uid() = user_id), donc notifier un autre utilisateur
          // (cas Direction) échouait en 42501. L'id est un uuidv4 frais, le doublon
          // ne peut venir que d'un rejeu → traité comme succès (idempotent).
          const { error } = await supabase.from('notifications').insert([{
            id: p.id,
            user_id: p.user_id,
            title: p.title || 'Notification',
            message: p.message || '',
            type: p.type || 'info',
            is_read: !!p.is_read,
            link: p.link || null,
            created_at: p.created_at || new Date().toISOString()
          }]);
          if (error && isUniqueViolationError(error)) {
            success = true;
            break;
          }
          if (error && (isForeignKeyError(error) || (error as any).code === '42501' ||
            /row.?level|policy|permission|not found|schema cache|PGRST/i.test(error.message || ''))) {
            console.warn('[Sync] INSERT_NOTIFICATION ignorée (destinataire inconnu ou droits insuffisants) :', error.message);
            success = true;
            break;
          }
          if (error) console.error('[Sync] INSERT_NOTIFICATION échoué :', error.message, error);
          success = checkResult(error);
          break;
        }
        case 'MARK_NOTIFICATION_READ': {
          const { error } = await supabase.from('notifications').update({ is_read: true }).eq('id', action.payload.id);
          if (error && ((error as any).code === '42501' || /row.?level|policy|permission|PGRST/i.test(error.message || ''))) {
            // Marquer comme lue la notif d'un autre utilisateur est refusé par RLS :
            // non-critique → on jette silencieusement.
            console.warn('[Sync] MARK_NOTIFICATION_READ ignorée (RLS) :', error.message);
            success = true;
            break;
          }
          if (error) console.error('[Sync] MARK_NOTIFICATION_READ échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'MARK_ALL_NOTIFICATIONS_READ': {
          const { error } = await supabase.from('notifications').update({ is_read: true }).eq('user_id', action.payload.user_id).eq('is_read', false);
          if (error && ((error as any).code === '42501' || /row.?level|policy|permission|PGRST/i.test(error.message || ''))) {
            console.warn('[Sync] MARK_ALL_NOTIFICATIONS_READ ignorée (RLS) :', error.message);
            success = true;
            break;
          }
          if (error) console.error('[Sync] MARK_ALL_NOTIFICATIONS_READ échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'INSERT_PRESTATION': {
          const { error } = await supabase.from('prestations').upsert([{
            id: action.payload.id, code: action.payload.code, name: action.payload.name, description: action.payload.description, price: action.payload.price, service_id: isUuid(action.payload.serviceId) ? action.payload.serviceId : null, unit: action.payload.unit, cost_price: action.payload.costPrice || 0
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_PRESTATION échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_PRESTATION': {
          const { error, data: affectedRows } = await supabase.from('prestations').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('prestations', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'UPDATE_PRESTATION': {
          const { id, ...updateData } = action.payload;
          const { error, data: affectedRows } = await supabase.from('prestations').update({
            code: updateData.code, name: updateData.name, description: updateData.description, price: updateData.price, service_id: isUuid(updateData.serviceId) ? updateData.serviceId : null, unit: updateData.unit, cost_price: updateData.costPrice || 0
          }).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_PRESTATION échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('prestations', id, affectedRows, 'update');
          break;
        }
        case 'INSERT_SERVICE': {
          const { error } = await supabase.from('services').upsert([{
            id: action.payload.id,
            name: action.payload.name,
            description: action.payload.description,
            members: action.payload.members,
            commission_rate: action.payload.commissionRate !== undefined ? action.payload.commissionRate : null
          }], { onConflict: 'id' });
          if (error) console.error('[Sync] INSERT_SERVICE échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_SERVICE': {
          const { id, ...updateData } = action.payload;
          const mapped: any = {};
          if (updateData.name !== undefined) mapped.name = updateData.name;
          if (updateData.description !== undefined) mapped.description = updateData.description;
          if (updateData.members !== undefined) mapped.members = updateData.members;
          if (updateData.commissionRate !== undefined) mapped.commission_rate = updateData.commissionRate;
          const { error, data: affectedRows } = await supabase.from('services').update(mapped).eq('id', id).select('id');
          if (error) console.error('[Sync] UPDATE_SERVICE échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('services', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_SERVICE': {
          const { error, data: affectedRows } = await supabase.from('services').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('services', action.payload.id, affectedRows, 'delete');
          break;
        }
        // === POS SYNC ===
        case 'INSERT_POS_CATEGORY': {
          const { error } = await supabase.from('pos_categories').upsert([{ id: action.payload.id, name: action.payload.name, family: action.payload.family }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'UPDATE_POS_CATEGORY': {
          const { id, ...data } = action.payload;
          const { error } = await supabase.from('pos_categories').upsert([{ id, ...data }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'DELETE_POS_CATEGORY': {
          const { error } = await supabase.from('pos_categories').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_BRAND': {
          const { error } = await supabase.from('pos_brands').upsert([{ id: action.payload.id, name: action.payload.name }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'UPDATE_POS_BRAND': {
          const { id, ...data } = action.payload;
          const { error } = await supabase.from('pos_brands').upsert([{ id, ...data }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'DELETE_POS_BRAND': {
          const { error } = await supabase.from('pos_brands').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_SUPPLIER': {
          const { error } = await supabase.from('pos_suppliers').upsert([{ id: action.payload.id, name: action.payload.name, contact: action.payload.contact, phone: action.payload.phone, email: action.payload.email, address: action.payload.address }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'UPDATE_POS_SUPPLIER': {
          const { id, ...data } = action.payload;
          const { error } = await supabase.from('pos_suppliers').upsert([{ id, ...data }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'DELETE_POS_SUPPLIER': {
          const { error } = await supabase.from('pos_suppliers').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_PRODUCT': {
          const rawId = action.payload.id;
          const ref = action.payload.reference;
          const fam = action.payload.family;
          if (fam === 'Service' || ref?.startsWith('SRV-') || rawId === '00000000-0000-0000-0000-000000000000') {
            success = true; // Auto-clear retired service products
            break;
          }
          const resolvedId = resolveProductUuid(rawId, ref);
          if (!isUuid(resolvedId)) {
            console.warn('[Sync] INSERT_POS_PRODUCT ignoré pour ID non-UUID :', rawId);
            success = true;
            break;
          }

          // Stock : la quantité n'est envoyée qu'à la CRÉATION. Si le produit existe
          // déjà (rejeu, réconciliation), on n'écrase jamais le stock serveur
          // (les ventes des autres postes seraient perdues).
          let productExists = false;
          try {
            const { data: existingProd, error: existErr } = await supabase.from('pos_products').select('id').eq('id', resolvedId).maybeSingle();
            if (existErr && isNetworkOrTransientError(existErr)) throw new Error(`[NetworkError] ${existErr.message}`);
            productExists = !!existingProd;
          } catch (e: any) {
            if (String(e?.message || '').startsWith('[NetworkError]')) throw e;
          }

          const validFamily = (fam === 'Livre' || fam === 'Fourniture' || fam === 'Service') ? fam : 'Fourniture';
          const safeRef = ref || `REF-${resolvedId.slice(0, 8).toUpperCase()}`;
          const safeName = action.payload.name || 'Produit';

          const buildProductPayload = (opts: { stripFk?: boolean; stripBarcode?: boolean; stripImage?: boolean } = {}) => ({
            id: resolvedId,
            reference: safeRef,
            barcode: (!opts.stripBarcode && action.payload.barcode) ? String(action.payload.barcode).trim() : null,
            isbn: action.payload.isbn ? String(action.payload.isbn).trim() : null,
            name: safeName,
            family: validFamily,
            category_id: (!opts.stripFk && isUuid(action.payload.categoryId)) ? action.payload.categoryId : null,
            brand_id: (!opts.stripFk && isUuid(action.payload.brandId)) ? action.payload.brandId : null,
            supplier_id: (!opts.stripFk && isUuid(action.payload.supplierId)) ? action.payload.supplierId : null,
            purchase_price: Number(action.payload.purchasePrice) || 0,
            selling_price: Number(action.payload.sellingPrice) || 0,
            ...(productExists ? {} : { quantity: Math.max(0, Number(action.payload.quantity) || 0) }),
            min_stock: Number(action.payload.minStock) || 0,
            image_url: (!opts.stripImage && action.payload.imageUrl) ? action.payload.imageUrl : null,
            description: action.payload.description || null,
            unit: action.payload.unit || null,
            status: action.payload.isActive !== false ? 'Active' : 'Inactive',
            is_active: action.payload.isActive !== false,
            updated_at: action.payload.updatedAt || new Date().toISOString()
          });

          let payloadToInsert = buildProductPayload();
          let { error } = await supabase.from('pos_products').upsert([payloadToInsert], { onConflict: 'id' });

          // 1. Auto-réparation FK si category_id, brand_id ou supplier_id inexistant dans Supabase
          if (error && isForeignKeyError(error)) {
            console.warn('[Sync] INSERT_POS_PRODUCT violation FK détectée, auto-réparation sans relations');
            payloadToInsert = buildProductPayload({ stripFk: true });
            const retryFk = await supabase.from('pos_products').upsert([payloadToInsert], { onConflict: 'id' });
            error = retryFk.error;
          }

          // 2. Auto-réparation Barcode / Code-barres en doublon
          if (error && (error.code === '23505' || String(error.message).toLowerCase().includes('barcode') || String(error.message).toLowerCase().includes('code-barre'))) {
            console.warn('[Sync] INSERT_POS_PRODUCT code-barres doublon détecté, auto-réparation sans barcode');
            payloadToInsert = buildProductPayload({ stripFk: true, stripBarcode: true });
            const retryBarcode = await supabase.from('pos_products').upsert([payloadToInsert], { onConflict: 'id' });
            error = retryBarcode.error;
            // F18 : conflit remonté en erreur visible au lieu d'un succès silencieux
            // (le local garde un barcode que le serveur n'a pas).
            if (!error) {
              try {
                const errors = (await db.syncErrors.getItem<any[]>('errors')) || [];
                errors.push({
                  action: { id: `barcode-conflict-${resolvedId}`, type: 'INSERT_POS_PRODUCT' as SyncActionType, payload: { id: resolvedId, barcode: action.payload.barcode, reference: safeRef }, timestamp: Date.now() },
                  failedAt: new Date().toISOString(),
                  message: `Code-barres « ${action.payload.barcode} » déjà utilisé par un autre produit : produit synchronisé SANS code-barres. Corrigez le doublon dans le catalogue.`
                });
                await db.syncErrors.setItem('errors', errors);
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: { count: errors.length } }));
                }
              } catch {}
            }
          }

          // 3. Auto-réparation Image volumineuse ou payload
          if (error && (error.code === '413' || String(error.message).toLowerCase().includes('payload') || String(error.message).toLowerCase().includes('image'))) {
            console.warn('[Sync] INSERT_POS_PRODUCT image volumineuse détectée, auto-réparation sans image');
            payloadToInsert = buildProductPayload({ stripFk: true, stripBarcode: true, stripImage: true });
            const retryImg = await supabase.from('pos_products').upsert([payloadToInsert], { onConflict: 'id' });
            error = retryImg.error;
          }

          if (error) {
            console.error('[Sync] INSERT_POS_PRODUCT échoué :', error);
          }
          success = checkResult(error);
          break;
        }
        case 'UPDATE_POS_PRODUCT': {
          const { id, ...payload } = action.payload;
          // Anti-23502 : un upsert PARTIEL est rejeté (NOT NULL) même si la ligne
          // existe — on repart toujours de la fiche locale complète fusionnée.
          // (Remplace aussi le rebasage quantité : la valeur fraîche est incluse.)
          let base: any = {};
          try {
            const local = (await db.posProducts.getItem<any[]>('data').catch(() => null)) || [];
            const found = local.find((p: any) => p.id === id);
            if (found) base = { ...found };
          } catch { /* repli : payload seul */ }
          const data: any = { ...base };
          for (const [k, v] of Object.entries(payload)) {
            if (v !== undefined) data[k] = v;
          }
          // Stock : JAMAIS de quantité absolue sur une mise à jour (elle écrasait
          // les ventes des autres postes et, réordonnée avant la vente, faisait
          // décrémenter deux fois). Le stock évolue par ADJUST_POS_STOCK / RPC.
          // Exception : produit absent du serveur (création différée) → quantité locale.
          let updProductExists = true;
          try {
            const { data: existingUpd, error: existUpdErr } = await supabase.from('pos_products').select('id').eq('id', resolveProductUuid(id, data.reference)).maybeSingle();
            if (existUpdErr && isNetworkOrTransientError(existUpdErr)) throw new Error(`[NetworkError] ${existUpdErr.message}`);
            if (!existUpdErr) updProductExists = !!existingUpd;
          } catch (e: any) {
            if (String(e?.message || '').startsWith('[NetworkError]')) throw e;
          }
          if (updProductExists) delete data.quantity;
          const ref = data.reference;
          const fam = data.family;
          if (fam === 'Service' || ref?.startsWith('SRV-') || id === '00000000-0000-0000-0000-000000000000' || id?.startsWith('srv-')) {
            success = true; // Auto-clear retired service products
            break;
          }
          const resolvedId = resolveProductUuid(id, ref);
          if (!isUuid(resolvedId)) {
            console.warn('[Sync] UPDATE_POS_PRODUCT ignoré pour ID non-UUID :', id);
            success = true;
            break;
          }

          const buildUpdateMapped = (opts: { stripFk?: boolean; stripBarcode?: boolean; stripImage?: boolean } = {}) => {
            const mapped: any = { id: resolvedId };
            if (data.reference !== undefined) mapped.reference = data.reference;
            if (data.barcode !== undefined) {
              mapped.barcode = (!opts.stripBarcode && data.barcode) ? String(data.barcode).trim() : null;
            }
            if (data.isbn !== undefined) mapped.isbn = data.isbn ? String(data.isbn).trim() : null;
            if (data.name !== undefined) mapped.name = data.name;
            if (data.family !== undefined) {
              mapped.family = (data.family === 'Livre' || data.family === 'Fourniture' || data.family === 'Service') ? data.family : 'Fourniture';
            }
            if (data.categoryId !== undefined) {
              mapped.category_id = (!opts.stripFk && isUuid(data.categoryId)) ? data.categoryId : null;
            }
            if (data.brandId !== undefined) {
              mapped.brand_id = (!opts.stripFk && isUuid(data.brandId)) ? data.brandId : null;
            }
            if (data.supplierId !== undefined) {
              mapped.supplier_id = (!opts.stripFk && isUuid(data.supplierId)) ? data.supplierId : null;
            }
            if (data.purchasePrice !== undefined) mapped.purchase_price = Number(data.purchasePrice) || 0;
            if (data.sellingPrice !== undefined) mapped.selling_price = Number(data.sellingPrice) || 0;
            if (data.quantity !== undefined) mapped.quantity = Math.max(0, Number(data.quantity) || 0);
            if (data.minStock !== undefined) mapped.min_stock = Number(data.minStock) || 0;
            if (data.imageUrl !== undefined) {
              mapped.image_url = (!opts.stripImage && data.imageUrl) ? data.imageUrl : null;
            }
            if (data.description !== undefined) mapped.description = data.description || null;
            if (data.unit !== undefined) mapped.unit = data.unit || null;
            if (data.isActive !== undefined) {
              mapped.is_active = data.isActive;
              mapped.status = data.isActive ? 'Active' : 'Inactive';
            }
            mapped.updated_at = new Date().toISOString();
            return mapped;
          };

          let updatePayload = buildUpdateMapped();
          let { error } = await supabase.from('pos_products').upsert([updatePayload], { onConflict: 'id' });

          if (error && isForeignKeyError(error)) {
            console.warn('[Sync] UPDATE_POS_PRODUCT violation FK détectée, auto-réparation sans relations');
            updatePayload = buildUpdateMapped({ stripFk: true });
            const retryFk = await supabase.from('pos_products').upsert([updatePayload], { onConflict: 'id' });
            error = retryFk.error;
          }

          if (error && (error.code === '23505' || String(error.message).toLowerCase().includes('barcode') || String(error.message).toLowerCase().includes('code-barre'))) {
            console.warn('[Sync] UPDATE_POS_PRODUCT barcode doublon détecté, auto-réparation sans barcode');
            updatePayload = buildUpdateMapped({ stripFk: true, stripBarcode: true });
            const retryBarcode = await supabase.from('pos_products').upsert([updatePayload], { onConflict: 'id' });
            error = retryBarcode.error;
          }

          if (error && (error.code === '413' || String(error.message).toLowerCase().includes('payload') || String(error.message).toLowerCase().includes('image'))) {
            console.warn('[Sync] UPDATE_POS_PRODUCT image volumineuse détectée, auto-réparation sans image');
            updatePayload = buildUpdateMapped({ stripFk: true, stripBarcode: true, stripImage: true });
            const retryImg = await supabase.from('pos_products').upsert([updatePayload], { onConflict: 'id' });
            error = retryImg.error;
          }

          if (error) {
            console.error('[Sync] UPDATE_POS_PRODUCT échoué :', error);
          }
          success = checkResult(error);
          break;
        }
        case 'DELETE_POS_PRODUCT': {
          const resolvedId = resolveProductUuid(action.payload.id);
          if (!isUuid(resolvedId)) {
            success = true;
            break;
          }
          const { error } = await supabase.from('pos_products').delete().eq('id', resolvedId);
          if (error) {
            if (isNetworkOrTransientError(error)) {
              throw new Error(`[NetworkError] ${error.message}`);
            }
            console.warn('[Sync] DELETE_POS_PRODUCT impossible (contrainte FK), passage en is_active=false :', error.message);
            const { error: updateError } = await supabase.from('pos_products').update({ is_active: false }).eq('id', resolvedId);
            success = checkResult(updateError);
          } else {
            success = true;
          }
          break;
        }
        case 'ADJUST_POS_STOCK': {
          // Delta de stock idempotent (op_id = id de l'action métier, stable aux rejeux).
          const opId = action.payload?.id ? `adj:${action.payload.id}` : '';
          const pid = resolveProductUuid(remapProductId(action.payload?.productId) || undefined, action.payload?.reference);
          if (!opId || !isUuid(pid) || !Number(action.payload?.delta)) {
            success = true;
            break;
          }
          const { error } = await applyServerStockDelta(opId, pid, Number(action.payload.delta), action.payload.magasinId);
          if (error) console.error('[Sync] ADJUST_POS_STOCK échoué :', error.message || error);
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_STOCK_MOVEMENT': {
          const rawPid = action.payload.productId;
          const ref = action.payload.reference;
          if (ref?.startsWith('SRV-') || rawPid?.startsWith('srv-') || rawPid === '00000000-0000-0000-0000-000000000000') {
            success = true; // Auto-clear retired service movements
            break;
          }
          const resolvedProductId = resolveProductUuid(rawPid, ref);
          if (!isUuid(resolvedProductId)) {
            console.warn('[Sync] INSERT_POS_STOCK_MOVEMENT ignoré pour ID produit non-UUID :', rawPid);
            success = true;
            break;
          }
          const movementRow: any = {
            id: action.payload.id || uuidv4(),
            product_id: resolvedProductId,
            type: action.payload.type,
            quantity: action.payload.quantity,
            reference: action.payload.reference || null,
            date: action.payload.date || new Date().toISOString(),
            created_by: action.payload.createdBy ? String(action.payload.createdBy) : null,
            notes: action.payload.notes || null,
            ...(isUuid(action.payload.magasinId) ? { magasin_id: action.payload.magasinId } : {})
          };
          let { error } = await supabase.from('pos_stock_movements').upsert([movementRow], { onConflict: 'id' });
          if (error && isForeignKeyError(error) && movementRow.magasin_id) {
            // Magasin inconnu du serveur : le mouvement est conservé sans magasin.
            const { magasin_id: _m, ...withoutMag } = movementRow;
            ({ error } = await supabase.from('pos_stock_movements').upsert([withoutMag], { onConflict: 'id' }));
          }
          if (error) {
            if (isForeignKeyError(error)) {
              // C2 : FK avalée → erreur visible avec rejeu au lieu d'un succès silencieux.
              console.warn('[Sync] INSERT_POS_STOCK_MOVEMENT produit inexistant :', error.message);
              success = false;
              break;
            }
            console.error('[Sync] INSERT_POS_STOCK_MOVEMENT échoué :', error);
          }
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_STOCK_ENTRY': {
          const { lines, ...entryData } = action.payload;
          // Anti-double-comptage au rejeu : si l'entrée est déjà Validée côté
          // serveur AVANT notre upsert, l'incrément a déjà été appliqué.
          let entryPreValidated = false;
          try {
            const { data: preEntry } = await supabase.from('pos_stock_entries').select('status').eq('id', entryData.id).maybeSingle();
            entryPreValidated = (preEntry as any)?.status === 'Validé';
          } catch {}
          const { error } = await supabase.from('pos_stock_entries').upsert([{
            id: entryData.id,
            reference: entryData.reference,
            supplier_id: isUuid(entryData.supplierId) ? entryData.supplierId : null,
            date: entryData.date,
            total_amount: entryData.totalAmount ?? 0,
            status: entryData.status,
            notes: entryData.notes || null,
            created_by: isUuid(entryData.createdBy) ? entryData.createdBy : null
          }], { onConflict: 'id' });
          let entryOk = !error;
          if (!error && lines && lines.length > 0) {
            // Ligne par ligne : une ligne au produit inconnu est détachée, les
            // autres passent (plus d'entrée Validée à 0 ligne).
            const linesData = lines.map((l: any) => ({
              id: l.id || uuidv4(), entry_id: entryData.id, product_id: isUuid(l.productId) ? l.productId : null,
              quantity: l.quantity, purchase_price: l.purchasePrice, total: l.total
            }));
            for (const line of linesData) {
              const { error: oneErr } = await supabase.from('pos_stock_entry_lines').upsert([line], { onConflict: 'id' });
              if (!oneErr) continue;
              if (isNetworkOrTransientError(oneErr)) throw new Error(`[NetworkError] ${oneErr.message}`);
              if (/foreign key|clé étrangère|violates foreign|product_id/i.test(oneErr.message || '')) {
                const { error: retryErr } = await supabase.from('pos_stock_entry_lines').upsert([{ ...line, product_id: null }], { onConflict: 'id' });
                if (!retryErr) {
                  console.warn('[Sync] Ligne entrée détachée du produit inconnu :', line.id);
                  continue;
                }
                if (isNetworkOrTransientError(retryErr)) throw new Error(`[NetworkError] ${retryErr.message}`);
              }
              console.error('[Sync] Erreur insertion pos_stock_entry_lines :', oneErr.message);
              entryOk = false;
            }
          }
          // Remontée stock serveur (M11) : une entrée Validée augmente le stock,
          // sauf si déjà Validée avant notre upsert (rejeu : incrément déjà appliqué).
          if (!error && entryData.status === 'Validé' && !entryPreValidated) {
            for (const l of (lines || [])) {
              if (!isUuid(l.productId) || !(Number(l.quantity) > 0) || !l.id) continue;
              const { error: stErr } = await applyServerStockDelta(`entry:${l.id}`, l.productId, Number(l.quantity), entryData.magasinId);
              if (stErr) { console.error('[Sync] Stock entrée non remonté :', stErr.message); entryOk = false; }
            }
          } else if (!error && entryData.status === 'Validé' && entryPreValidated) {
            console.warn('[Sync] Entrée déjà Validée côté serveur, incrément ignoré (anti-doublon) :', entryData.id);
          }
          success = !error && entryOk ? checkResult(error) : false;
          if (!success && error) console.error('[Sync] INSERT_POS_STOCK_ENTRY échoué :', error.message);
          break;
        }
        case 'UPDATE_POS_STOCK_ENTRY': {
          const { id, lines, ...data } = action.payload;
          const mapped: any = {};
          if (data.reference !== undefined) mapped.reference = data.reference;
          if (data.supplierId !== undefined) mapped.supplier_id = isUuid(data.supplierId) ? data.supplierId : null;
          if (data.date !== undefined) mapped.date = data.date;
          if (data.status !== undefined) mapped.status = data.status;
          if (data.totalAmount !== undefined) mapped.total_amount = data.totalAmount;
          if (data.notes !== undefined) mapped.notes = data.notes;
          // Transition de statut pour la remontée stock (local déjà ajusté en miroir)
          let prevStatus: string | null = null;
          let prevLines: any[] = [];
          if (data.status !== undefined) {
            try {
              const { data: prev } = await supabase.from('pos_stock_entries').select('status').eq('id', id).maybeSingle();
              prevStatus = (prev as any)?.status || null;
              if (prevStatus && prevStatus !== data.status) {
                const { data: pl } = await supabase.from('pos_stock_entry_lines').select('id,product_id,quantity').eq('entry_id', id);
                prevLines = (pl as any[]) || [];
              }
            } catch {}
          }
          const { error } = await supabase.from('pos_stock_entries').update(mapped).eq('id', id);
          let updOk = !error;
          if (!error) {
            // Diff plutôt que delete-then-insert : un échec de réinsertion ne laisse
            // plus l'entrée à 0 ligne (A3). Seules les lignes retirées sont supprimées,
            // après upsert réussi des lignes conservées/ajoutées.
            const linesData = (lines && lines.length > 0) ? lines.map((l: any) => ({
              id: l.id || uuidv4(), entry_id: id, product_id: isUuid(l.productId) ? l.productId : null,
              quantity: l.quantity, purchase_price: l.purchasePrice, total: l.total
            })) : [];
            if (linesData.length > 0) {
              const { error: insLinesErr } = await supabase.from('pos_stock_entry_lines').upsert(linesData, { onConflict: 'id' });
              if (insLinesErr) {
                if (isNetworkOrTransientError(insLinesErr)) throw new Error(`[NetworkError] ${insLinesErr.message}`);
                console.error('[Sync] Réinsertion lignes entrée échouée :', insLinesErr.message);
                updOk = false;
              }
            }
            if (updOk && data.status !== undefined && linesData.length > 0) {
              // Ne retirer les lignes obsolètes qu'après upsert réussi.
              try {
                const { data: existing } = await supabase.from('pos_stock_entry_lines').select('id').eq('entry_id', id);
                const keep = new Set(linesData.map((l: any) => l.id));
                const doomed = ((existing as any[]) || []).map(r => r.id).filter((lid: string) => !keep.has(lid));
                if (doomed.length > 0) {
                  const { error: delErr } = await supabase.from('pos_stock_entry_lines').delete().in('id', doomed);
                  if (delErr) {
                    if (isNetworkOrTransientError(delErr)) throw new Error(`[NetworkError] ${delErr.message}`);
                    console.error('[Sync] Suppression lignes entrée obsolètes échouée :', delErr.message);
                    updOk = false;
                  }
                }
              } catch (e: any) {
                if (String(e?.message || '').startsWith('[NetworkError]')) throw e;
                console.error('[Sync] Réconciliation lignes entrée échouée :', e?.message || e);
                updOk = false;
              }
            }
            // Sinon : les lignes serveur existantes sont conservées (une mise à jour
            // de statut seul ne doit jamais vider les lignes).
            // Miroir des transitions locales : →Validé incrémente, Validé→Annulé décrémente
            if (prevStatus && prevStatus !== data.status) {
              // op_id : stockOpId (unique par transition, posé à l'enfilage) sinon
              // identifiant déterministe → une transition rejouée n'est appliquée qu'une fois.
              const transitionOp = action.payload.stockOpId ? String(action.payload.stockOpId) : null;
              const validateLines = (lines && lines.length > 0) ? lines : prevLines.map((pl: any) => ({ id: pl.id, productId: pl.product_id, quantity: pl.quantity }));
              if (data.status === 'Validé') {
                for (const l of validateLines) {
                  if (!isUuid(l.productId) || !(Number(l.quantity) > 0) || !l.id) continue;
                  const { error: stErr } = await applyServerStockDelta(transitionOp ? `${transitionOp}:${l.id}` : `entry:${l.id}`, l.productId, Number(l.quantity), data.magasinId);
                  if (stErr) { console.error('[Sync] Stock entrée non remonté :', stErr.message); updOk = false; }
                }
              } else if (data.status === 'Annulé' && prevStatus === 'Validé') {
                for (const l of prevLines) {
                  if (!isUuid(l.product_id) || !(Number(l.quantity) > 0) || !l.id) continue;
                  const { error: stErr } = await applyServerStockDelta(transitionOp ? `${transitionOp}:${l.id}` : `entrycancel:${l.id}`, l.product_id, -Number(l.quantity), data.magasinId);
                  if (stErr) { console.error('[Sync] Stock annulation non remonté :', stErr.message); updOk = false; }
                }
              }
            }
          }
          success = !error && updOk ? checkResult(error) : false;
          if (!success && error) console.error('[Sync] UPDATE_POS_STOCK_ENTRY échoué :', error.message);
          break;
        }
        case 'DELETE_POS_STOCK_ENTRY': {
          const { error } = await supabase.from('pos_stock_entries').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_INVENTORY': {
          const { lines, ...invData } = action.payload;
          // Anti-double-comptage au rejeu : si l'inventaire est déjà Terminé côté
          // serveur AVANT notre upsert, l'ajustement a déjà été appliqué.
          let invPreDone = false;
          try {
            const { data: preInv } = await supabase.from('pos_inventories').select('status').eq('id', invData.id).maybeSingle();
            invPreDone = (preInv as any)?.status === 'Terminé';
          } catch {}
          const { error } = await supabase.from('pos_inventories').upsert([{
            id: invData.id, reference: invData.reference, date: invData.date,
            status: invData.status, notes: invData.notes,
            created_by: isUuid(invData.createdBy) ? invData.createdBy : null
          }], { onConflict: 'id' });
          let invOk = !error;
          if (!error && lines && lines.length > 0) {
            // Ligne par ligne avec détachement (plus d'inventaire Terminé à 0 ligne).
            const linesData = lines.map((l: any) => ({
              id: l.id || uuidv4(), inventory_id: invData.id, product_id: isUuid(l.productId) ? l.productId : null,
              expected_qty: l.expectedQty, counted_qty: l.countedQty, difference: l.difference
            }));
            for (const line of linesData) {
              const { error: oneErr } = await supabase.from('pos_inventory_lines').upsert([line], { onConflict: 'id' });
              if (!oneErr) continue;
              if (isNetworkOrTransientError(oneErr)) throw new Error(`[NetworkError] ${oneErr.message}`);
              if (/foreign key|clé étrangère|violates foreign|product_id/i.test(oneErr.message || '')) {
                const { error: retryErr } = await supabase.from('pos_inventory_lines').upsert([{ ...line, product_id: null }], { onConflict: 'id' });
                if (!retryErr) {
                  console.warn('[Sync] Ligne inventaire détachée du produit inconnu :', line.id);
                  continue;
                }
                if (isNetworkOrTransientError(retryErr)) throw new Error(`[NetworkError] ${retryErr.message}`);
              }
              console.error('[Sync] Erreur insertion pos_inventory_lines :', oneErr.message);
              invOk = false;
            }
          }
          // Remontée stock serveur : un inventaire Terminé applique le delta
          // (compté - attendu), sauf rejeu déjà Terminé (incrément déjà appliqué).
          if (!error && invOk && invData.status === 'Terminé' && !invPreDone) {
            for (const l of (lines || [])) {
              const delta = Number(l.difference ?? ((Number(l.countedQty) || 0) - (Number(l.expectedQty) || 0)));
              if (!isUuid(l.productId) || !(delta !== 0) || !l.id) continue;
              const { error: stErr } = await applyServerStockDelta(`inv:${l.id}`, l.productId, delta, invData.magasinId);
              if (stErr) { console.error('[Sync] Stock inventaire non remonté :', stErr.message); invOk = false; }
            }
          } else if (!error && invData.status === 'Terminé' && invPreDone) {
            console.warn('[Sync] Inventaire déjà Terminé côté serveur, ajustement ignoré (anti-doublon) :', invData.id);
          }
          success = !error && invOk ? checkResult(error) : false;
          if (!success) console.error('[Sync] INSERT_POS_INVENTORY incomplet (lignes/stock).');
          break;
        }
        case 'UPDATE_POS_INVENTORY': {
          const { id, lines, ...data } = action.payload;
          const mapped: any = {};
          if (data.status !== undefined) mapped.status = data.status;
          const { error } = await supabase.from('pos_inventories').update(mapped).eq('id', id);
          let updOk = !error;
          // Rejeu des lignes si fournies (édition jamais perdue silencieusement).
          if (!error && lines && lines.length > 0) {
            const linesData = lines.map((l: any) => ({
              id: l.id || uuidv4(), inventory_id: id, product_id: isUuid(l.productId) ? l.productId : null,
              expected_qty: l.expectedQty, counted_qty: l.countedQty, difference: l.difference
            }));
            let linesOk = true;
            for (const line of linesData) {
              const { error: oneErr } = await supabase.from('pos_inventory_lines').upsert([line], { onConflict: 'id' });
              if (!oneErr) continue;
              if (isNetworkOrTransientError(oneErr)) throw new Error(`[NetworkError] ${oneErr.message}`);
              if (/foreign key|clé étrangère|violates foreign|product_id/i.test(oneErr.message || '')) {
                const { error: retryErr } = await supabase.from('pos_inventory_lines').upsert([{ ...line, product_id: null }], { onConflict: 'id' });
                if (!retryErr) continue;
                if (isNetworkOrTransientError(retryErr)) throw new Error(`[NetworkError] ${retryErr.message}`);
              }
              console.error('[Sync] UPDATE_POS_INVENTORY ligne échouée :', oneErr.message);
              linesOk = false;
            }
            if (!linesOk) updOk = false;
          }
          success = !error && updOk ? checkResult(error) : false;
          if (!success) console.error('[Sync] UPDATE_POS_INVENTORY incomplet.');
          break;
        }
        case 'DELETE_POS_INVENTORY': {
          const { error } = await supabase.from('pos_inventories').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_CASH_SESSION':
        case 'UPDATE_POS_CASH_SESSION': {
          // Ouverture et clôture partagent un upsert de la ligne COMPLÈTE issue de
          // l'état local le plus frais : une clôture ne dépend plus de la réussite
          // préalable de l'ouverture (avant : update sur 0 ligne = « succès »
          // silencieux, clôture perdue), et une ouverture rejouée ne rouvre plus
          // une session clôturée (garde également posée côté serveur).
          const { id, ...data } = action.payload || {};
          if (!isUuid(id)) { success = true; break; }
          let localSession: any = null;
          try {
            const list = (await db.posCashSessions.getItem<any[]>('data')) || [];
            localSession = list.find((x: any) => x?.id === id) || null;
          } catch {}
          const sess: any = { ...(localSession || {}), ...data };
          if (localSession?.status === 'Fermée' && sess.status !== 'Fermée') {
            Object.assign(sess, {
              status: 'Fermée', closedAt: localSession.closedAt, finalAmount: localSession.finalAmount,
              expectedAmount: localSession.expectedAmount, difference: localSession.difference,
            });
          }
          if (!sess.openedAt) {
            // Ni ouverture connue ni session locale (cache purgé) : mise à jour
            // partielle VÉRIFIÉE (0 ligne modifiée = échec visible, pas un succès).
            const mapped: any = {};
            if (data.closedAt !== undefined) mapped.closed_at = data.closedAt;
            if (data.finalAmount !== undefined) mapped.final_amount = data.finalAmount;
            if (data.expectedAmount !== undefined) mapped.expected_amount = data.expectedAmount;
            if (data.difference !== undefined) mapped.difference = data.difference;
            if (data.status !== undefined) mapped.status = data.status;
            const { data: updRows, error } = await supabase.from('pos_cash_sessions').update(mapped).eq('id', id).select('id');
            success = checkResult(error) && Array.isArray(updRows) && updRows.length > 0;
            if (!success && !error) console.error('[Sync] Session de caisse introuvable côté serveur pour la clôture :', id);
            break;
          }
          let sessionRow: any = {
            id,
            cashier_id: isUuid(sess.cashierId) ? sess.cashierId : null,
            magasin_id: isUuid(sess.magasinId) ? sess.magasinId : null,
            opened_at: sess.openedAt,
            closed_at: sess.closedAt ?? null,
            initial_fund: Number(sess.initialFund) || 0,
            final_amount: sess.finalAmount ?? null,
            expected_amount: sess.expectedAmount ?? null,
            difference: sess.difference ?? null,
            status: sess.status || 'Ouverte'
          };
          let { error } = await supabase.from('pos_cash_sessions').upsert([sessionRow], { onConflict: 'id' });
          if (error && isForeignKeyError(error) && sessionRow.magasin_id) {
            sessionRow = { ...sessionRow, magasin_id: null };
            ({ error } = await supabase.from('pos_cash_sessions').upsert([sessionRow], { onConflict: 'id' }));
          }
          success = checkResult(error);
          if (error) console.error(`[Sync] ${action.type} échoué :`, error.message);
          // Unicité « une session ouverte par caissier et par jour » : non bloquante
          // (une session hors-ligne porte déjà des ventes), mais signalée.
          if (success && sessionRow.status === 'Ouverte' && sessionRow.cashier_id) {
            try {
              const dayStart = new Date(sessionRow.opened_at);
              dayStart.setHours(0, 0, 0, 0);
              const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
              const { data: dups } = await supabase.from('pos_cash_sessions').select('id')
                .eq('cashier_id', sessionRow.cashier_id).eq('status', 'Ouverte').neq('id', id)
                .gte('opened_at', dayStart.toISOString()).lt('opened_at', dayEnd.toISOString());
              if (Array.isArray(dups) && dups.length > 0) {
                await upsertSyncWarning(
                  `warn-dup-session-${id}`, action.type,
                  { id, cashierId: sessionRow.cashier_id, duplicates: dups.map((d: any) => d.id) },
                  'Plusieurs sessions de caisse ouvertes le même jour pour ce caissier (postes différents hors-ligne). Clôturez la session en trop depuis la page Caisse.'
                );
              }
            } catch { /* contrôle best-effort */ }
          }
          break;
        }
        case 'INSERT_POS_TRANSACTION': {
          const res = await syncPosTransactionToServer(action.payload);
          success = res.ok;
          break;
        }
        case 'UPDATE_POS_TRANSACTION': {
          const { id: payloadId, lines: payloadLines, payments: payloadPayments, ...data } = action.payload;
          // Vente écartée comme copie : le statut va à la vente conservée, qui
          // garde ses propres lignes et paiements.
          const keptId = (await fetchPosIdAliases()).sale.get(String(payloadId));
          const id = keptId || payloadId;
          const lines = keptId ? null : payloadLines;
          const payments = keptId ? null : payloadPayments;
          const mapped: any = {};
          if (data.status !== undefined) mapped.status = data.status;
          const { error } = await supabase.from('pos_transactions').update(mapped).eq('id', id);
          let updOk = !error;
          // Rejeu des enfants si fournis (édition jamais perdue silencieusement).
          if (!error && lines && lines.length > 0) {
            const txLines = lines.map((l: any) => ({
              id: l.id || uuidv4(), transaction_id: id,
              product_id: isUuid(l.productId || l.product_id) ? (l.productId || l.product_id) : null,
              description: l.description || l.name || 'Article',
              quantity: Number(l.quantity) || 1,
              unit_price: Number(l.unitPrice ?? l.unit_price ?? 0),
              discount_percent: Number(l.discountPercent ?? l.discount_percent ?? 0),
              discount_amount: Number(l.discountAmount ?? l.discount_amount ?? 0),
              total: Number(l.total ?? 0),
              cost_price: Number(l.costPrice ?? l.cost_price ?? 0)
            }));
            try {
              const res = await upsertSaleLinesResilient(txLines);
              if (!res.ok) updOk = false;
            } catch (e: any) {
              if (String(e?.message || '').startsWith('[NetworkError]')) throw e;
              updOk = false;
            }
          }
          if (!error && payments && payments.length > 0) {
            const pays = payments.map((p: any) => ({
              id: p.id || uuidv4(), transaction_id: id,
              method: p.method || 'Espèces', amount: Number(p.amount ?? 0),
              reference: p.reference || null
            }));
            const { error: payErr } = await supabase.from('pos_payments').upsert(pays, { onConflict: 'id' });
            if (payErr) {
              if (isNetworkOrTransientError(payErr)) throw new Error(`[NetworkError] ${payErr.message}`);
              console.error('[Sync] UPDATE_POS_TRANSACTION paiements échoués :', payErr.message);
              updOk = false;
            }
          }
          success = !error && updOk ? checkResult(error) : false;
          if (!success) console.error('[Sync] UPDATE_POS_TRANSACTION incomplet.');
          break;
        }
        case 'CLEAR_POS_SALES_HISTORY':
        case 'DELETE_POS_MOVEMENTS_BY_RANGE': {
          // Purge ATOMIQUE côté serveur (RPC purge_pos_sales) : plus de
          // suppressions table par table qui laissaient des ventes sans lignes
          // quand la dernière étape échouait (vente liée à un versement).
          // La purge est enregistrée (pos_purges) : les autres postes ne
          // ressuscitent plus les ventes purgées.
          if (action.payload?.confirmed !== true) {
            console.error(`[Sync] ${action.type} sans confirmation : refusé.`);
            success = false;
            break;
          }
          const isRange = action.type === 'DELETE_POS_MOVEMENTS_BY_RANGE';
          const purgeId = isUuid(action.payload?.purgeId) ? action.payload.purgeId : null;
          if (!purgeId) {
            // Ancienne action (avant identifiant de purge) : impossible de la
            // rendre idempotente → refus visible, à relancer depuis l'écran.
            console.error(`[Sync] ${action.type} sans purgeId : à relancer depuis l'application.`);
            success = false;
            break;
          }
          const magasinScope = isUuid(action.payload?.magasinId) ? action.payload.magasinId : null;
          const { data: purgeRes, error: purgeErr } = await supabase.rpc('purge_pos_sales', {
            p_purge_id: purgeId,
            p_start: isRange ? action.payload.startDate : null,
            p_end: isRange ? action.payload.endDate : null,
            p_magasin_id: magasinScope,
            p_tz: action.payload?.tz || 'UTC',
          });
          if (purgeErr) {
            if (isNetworkOrTransientError(purgeErr)) throw new Error(`[NetworkError] ${purgeErr.message}`);
            console.error(`[Sync] ${action.type} refusé par le serveur :`, purgeErr.message);
            success = false;
            break;
          }
          const skipped = Number((purgeRes as any)?.skipped_transactions || 0);
          if (skipped > 0) {
            await upsertSyncWarning(
              `warn-purge-${purgeId}`, action.type, { id: purgeId, skipped },
              `${skipped} vente(s) rattachée(s) à un versement n'ont pas été supprimées (traçabilité des encaissements).`
            );
          }
          purgesCache = null; // la nouvelle pierre tombale sera relue
          // Les actions de données antérieures et couvertes encore en file ne
          // sont plus repoussées (sinon : ventes ressuscitées).
          try {
            const q: SyncAction[] = (await db.syncQueue.getItem('queue')) || [];
            const wipeable = new Set(['INSERT_POS_TRANSACTION', 'UPDATE_POS_TRANSACTION', 'INSERT_POS_PAYMENT', 'INSERT_POS_RETURN', 'UPDATE_POS_RETURN', 'INSERT_POS_CASH_SESSION', 'UPDATE_POS_CASH_SESSION']);
            const syntheticPurge: PosPurge = {
              id: purgeId,
              startDate: isRange ? action.payload.startDate : null,
              endDate: isRange ? action.payload.endDate : null,
              magasinId: magasinScope,
              tz: action.payload?.tz || 'UTC',
              // Couvre tout ce qui a été enfilé avant la demande de purge.
              createdAt: new Date((action.timestamp || Date.now()) + 10 * 60 * 1000).toISOString(),
            };
            for (const a of q) {
              if (a.id === action.id || !wipeable.has(a.type) || (a.timestamp || 0) > (action.timestamp || 0)) continue;
              const when = a.type.includes('CASH_SESSION') ? a.payload?.openedAt : a.payload?.date;
              if (!when) {
                // UPDATE sans date : retiré seulement pour un vidage complet.
                if (!isRange && !magasinScope) processedIds.add(a.id);
                continue;
              }
              if (isCoveredByPurge(when, a.payload?.magasinId, [syntheticPurge])) processedIds.add(a.id);
            }
          } catch {}
          success = true;
          break;
        }
        case 'INSERT_POS_PAYMENT': {
          const { error } = await supabase.from('pos_payments').upsert([{
            id: action.payload.id,
            transaction_id: isUuid(action.payload.transactionId) ? action.payload.transactionId : null,
            method: action.payload.method,
            amount: action.payload.amount,
            reference: action.payload.reference || null
          }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_DISCOUNT': {
          const { error } = await supabase.from('pos_discounts').upsert([{
            id: action.payload.id, name: action.payload.name, type: action.payload.type,
            value: action.payload.value, max_percent: action.payload.maxPercent,
            max_amount: action.payload.maxAmount, active: action.payload.active
          }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'UPDATE_POS_DISCOUNT': {
          const { id, ...data } = action.payload;
          const mapped: any = {};
          if (data.name !== undefined) mapped.name = data.name;
          if (data.type !== undefined) mapped.type = data.type;
          if (data.value !== undefined) mapped.value = data.value;
          if (data.maxPercent !== undefined) mapped.max_percent = data.maxPercent;
          if (data.maxAmount !== undefined) mapped.max_amount = data.maxAmount;
          if (data.active !== undefined) mapped.active = data.active;
          const { error } = await supabase.from('pos_discounts').update(mapped).eq('id', id);
          success = checkResult(error);
          break;
        }
        case 'DELETE_POS_DISCOUNT': {
          const { error } = await supabase.from('pos_discounts').delete().eq('id', action.payload.id);
          success = checkResult(error);
          break;
        }
        case 'UPDATE_POS_SETTINGS': {
          const { error } = await supabase.from('pos_settings').upsert([{
            id: 1,
            library_name: action.payload.libraryName || 'Ma Librairie',
            address: action.payload.address || null,
            phone: action.payload.phone || null,
            email: action.payload.email || null,
            currency: action.payload.currency || 'FCFA',
            ticket_message: action.payload.ticketMessage || null,
            printer_type: action.payload.printerType || 'Thermique 80mm',
            whatsapp_order_phone: action.payload.whatsappOrderPhone || null,
            catalog_banner_text: action.payload.catalogBannerText || null,
            theme_color: action.payload.themeColor || null,
            updated_at: new Date().toISOString()
          }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'INSERT_POS_RETURN': {
          const res = await syncPosReturnToServer(action.payload);
          success = res.ok;
          break;
        }
        case 'UPDATE_POS_RETURN': {
          const { id, lines, exchangeLines, ...data } = action.payload;
          const mapped: any = {};
          if (data.status !== undefined) mapped.status = data.status;
          if (data.totalRefund !== undefined) mapped.total_refund = data.totalRefund;
          if (data.totalExchange !== undefined) mapped.total_exchange = data.totalExchange;
          if (data.amountToPay !== undefined) mapped.amount_to_pay = data.amountToPay;
          if (data.refundMethod !== undefined) mapped.refund_method = data.refundMethod;
          if (data.complementTransactionId !== undefined) mapped.complement_transaction_id = isUuid(data.complementTransactionId) ? data.complementTransactionId : null;
          if (data.sessionId !== undefined) mapped.session_id = isUuid(data.sessionId) ? data.sessionId : null;
          if (data.notes !== undefined) mapped.notes = data.notes;
          // Transition de statut pour la remontée stock (miroir du local).
          let prevStatus: string | null = null;
          if (data.status !== undefined) {
            try {
              const { data: prev } = await supabase.from('pos_returns').select('status').eq('id', id).maybeSingle();
              prevStatus = (prev as any)?.status || null;
            } catch {}
          }
          const { error } = await supabase.from('pos_returns').update(mapped).eq('id', id);
          let updOk = !error;
          if (!error) {
            // Rejeu des lignes si fournies (une édition locale ne doit plus être perdue).
            const allLinesData: any[] = [];
            if (lines && lines.length > 0) {
              lines.forEach((l: any) => {
                allLinesData.push({
                  id: l.id || uuidv4(), return_id: id,
                  product_id: isUuid(l.productId) ? l.productId : null,
                  description: l.description, quantity: l.quantity,
                  unit_price: l.unitPrice, total: l.total, reason: l.reason || 'Retour'
                });
              });
            }
            if (exchangeLines && exchangeLines.length > 0) {
              exchangeLines.forEach((l: any) => {
                allLinesData.push({
                  id: l.id || uuidv4(), return_id: id,
                  product_id: isUuid(l.productId) ? l.productId : null,
                  description: l.description, quantity: l.quantity,
                  unit_price: l.unitPrice, total: l.total, reason: 'Échange'
                });
              });
            }
            if (allLinesData.length > 0) {
              const res = await upsertReturnLinesResilient(allLinesData);
              if (!res.ok) updOk = false;
            }
            // Miroir stock : passage à Traité → retours réintègrent, échanges décrémentent.
            if (data.status === 'Traité' && prevStatus !== 'Traité') {
              const stockLines = allLinesData.length > 0 ? allLinesData.map((l: any) => ({ id: l.id, productId: l.product_id, quantity: l.quantity, exchange: l.reason === 'Échange' }))
                : [...(lines || []).map((l: any) => ({ ...l, exchange: false })), ...(exchangeLines || []).map((l: any) => ({ ...l, exchange: true }))];
              if (stockLines.length === 0) {
                // Mise à jour de statut seul : lignes relues côté serveur.
                const { data: srvLines, error: srvErr } = await supabase.from('pos_return_lines').select('id,product_id,quantity,reason').eq('return_id', id);
                if (srvErr) throwIfTransient(srvErr);
                for (const sl of (srvLines as any[]) || []) {
                  stockLines.push({ id: sl.id, productId: sl.product_id, quantity: sl.quantity, exchange: sl.reason === 'Échange' });
                }
              }
              for (const l of stockLines) {
                const pid = l.productId || l.product_id;
                if (!isUuid(pid) || !(Number(l.quantity) > 0) || !l.id) continue;
                // Même op_id que l'insertion : jamais deux remontées pour une ligne.
                const { error: stErr } = await applyServerStockDelta(`${l.exchange ? 'exch' : 'ret'}:${l.id}`, pid, l.exchange ? -Number(l.quantity) : Number(l.quantity), data.magasinId);
                if (stErr) { console.error('[Sync] Stock retour (update) non remonté :', stErr.message); updOk = false; }
              }
            }
          }
          success = !error && updOk ? checkResult(error) : false;
          if (!success) console.error('[Sync] UPDATE_POS_RETURN incomplet (lignes/stock).');
          break;
        }
        case 'INSERT_PRODUCT_COMPLETION': {
          const { error } = await supabase.from('product_completions').upsert([{
            id: action.payload.id,
            product_id: isUuid(action.payload.productId) ? action.payload.productId : null,
            missing_field: action.payload.missingField,
            current_value: action.payload.currentValue,
            suggested_value: action.payload.suggestedValue,
            created_at: action.payload.createdAt
          }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'UPDATE_PRODUCT_COMPLETION': {
          const { id, ...data } = action.payload;
          const { error, data: affectedRows } = await supabase.from('product_completions').update(data).eq('id', id).select('id');
          success = checkResult(error) && await ensureRowsAffected('product_completions', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_PRODUCT_COMPLETION': {
          const { error, data: affectedRows } = await supabase.from('product_completions').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('product_completions', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_IMPORT_SESSION': {
          const { errors, ...sessionData } = action.payload;
          const { error } = await supabase.from('import_sessions').upsert([{
            id: sessionData.id,
            filename: sessionData.filename,
            status: sessionData.status,
            total_rows: sessionData.totalRows,
            processed_rows: sessionData.processedRows,
            successful_creations: sessionData.successfulCreations,
            successful_updates: sessionData.successfulUpdates,
            ignored_rows: sessionData.ignoredRows,
            created_at: sessionData.createdAt,
            completed_at: sessionData.completedAt || null
          }], { onConflict: 'id' });
          if (!error && errors && errors.length > 0) {
            const errorData = errors.map((e: any) => ({
              id: isUuid(e.id) ? e.id : uuidv4(),
              row_number: e.row, session_id: sessionData.id, field_name: e.field,
              field_value: e.value, error_message: e.error, severity: e.severity
            }));
            await supabase.from('import_errors').upsert(errorData, { onConflict: 'id' });
          }
          success = checkResult(error);
          break;
        }
        case 'UPDATE_IMPORT_SESSION': {
          const { id, ...data } = action.payload;
          const mapped: any = {};
          if (data.status !== undefined) mapped.status = data.status;
          if (data.processedRows !== undefined) mapped.processed_rows = data.processedRows;
          if (data.successfulCreations !== undefined) mapped.successful_creations = data.successfulCreations;
          if (data.successfulUpdates !== undefined) mapped.successful_updates = data.successfulUpdates;
          if (data.ignoredRows !== undefined) mapped.ignored_rows = data.ignoredRows;
          if (data.completedAt !== undefined) mapped.completed_at = data.completedAt;
          const { error, data: affectedRows } = await supabase.from('import_sessions').update(mapped).eq('id', id).select('id');
          success = checkResult(error) && await ensureRowsAffected('import_sessions', id, affectedRows, 'update');
          break;
        }
        case 'DELETE_IMPORT_SESSION': {
          const { error, data: affectedRows } = await supabase.from('import_sessions').delete().eq('id', action.payload.id).select('id');
          success = checkResult(error) && await ensureRowsAffected('import_sessions', action.payload.id, affectedRows, 'delete');
          break;
        }
        case 'INSERT_IMPORT_ERROR': {
          const { error } = await supabase.from('import_errors').upsert([{
            id: uuidv4(),
            row_number: action.payload.row,
            session_id: action.payload.sessionId || null,
            field_name: action.payload.field,
            field_value: action.payload.value,
            error_message: action.payload.error,
            severity: action.payload.severity
          }], { onConflict: 'id' });
          success = checkResult(error);
          break;
        }
        case 'UPSERT_INVOICE': {
          const { invoice, items, replaceItems } = action.payload || {};
          let { error } = await supabase.from('invoices').upsert(invoice, { onConflict: 'id' });
          if (error && isUniqueViolationError(error) && invoice?.invoice_number) {
            // Collision de N° facture multi-poste : regenere une fois + backfill local.
            const candidate = { ...invoice, invoice_number: `${String(invoice.invoice_number).split('-bis')[0]}-bis${Math.floor(1000 + Math.random() * 9000)}` };
            const retry = await supabase.from('invoices').upsert(candidate, { onConflict: 'id' });
            error = retry.error;
            if (!error) {
              try {
                const rows: any[] = (await db.invoices.getItem('data')) || [];
                await db.invoices.setItem('data', rows.map(x => x.id === invoice.id ? { ...x, invoiceNumber: candidate.invoice_number } : x));
              } catch {}
            }
          }
          let itemsOk = !error;
          if (!error && replaceItems) {
            // Upsert d'abord, purge des obsolètes après succès (jamais de delete-first).
            if (items && items.length > 0) {
              const { error: itErr } = await supabase.from('invoice_items').upsert(items, { onConflict: 'id' });
              if (itErr) {
                if (isNetworkOrTransientError(itErr)) throw new Error(`[NetworkError] ${itErr.message}`);
                console.error('[Sync] UPSERT_INVOICE lignes échouées :', itErr.message);
                itemsOk = false;
              } else {
                try {
                  const { data: existing } = await supabase.from('invoice_items').select('id').eq('invoice_id', invoice.id);
                  const keep = new Set(items.map((l: any) => l.id).filter(Boolean));
                  const doomed = ((existing as any[]) || []).map(r => r.id).filter((lid: string) => !keep.has(lid));
                  if (doomed.length > 0) {
                    const { error: delErr } = await supabase.from('invoice_items').delete().in('id', doomed);
                    if (delErr) {
                      if (isNetworkOrTransientError(delErr)) throw new Error(`[NetworkError] ${delErr.message}`);
                      console.error('[Sync] UPSERT_INVOICE purge obsolètes échouée :', delErr.message);
                    }
                  }
                } catch (e: any) {
                  if (String(e?.message || '').startsWith('[NetworkError]')) throw e;
                }
              }
            }
          }
          if (error) console.error('[Sync] UPSERT_INVOICE échoué :', error.message);
          success = !error && itemsOk ? checkResult(error) : false;
          break;
        }
        case 'DELETE_INVOICE': {
          // Lignes et règlements partent en cascade (FK ON DELETE CASCADE) : on supprime
          // la facture seule. Avant, les règlements étaient supprimés d'abord, même
          // quand la suppression de la facture était ensuite refusée (droits).
          const id = action.payload.id;
          const { error: err, data: affectedRows } = await supabase.from('invoices').delete().eq('id', id).select('id');
          if (err) {
            if (isNetworkOrTransientError(err)) throw new Error(`[NetworkError] ${err.message}`);
            console.error('[Sync] DELETE_INVOICE échoué :', err.message);
          }
          success = checkResult(err) && await ensureRowsAffected('invoices', id, affectedRows, 'delete');
          break;
        }
        case 'UPSERT_INVOICE_PAYMENT': {
          // Montant payé / reste / statut de la facture : recalculés côté serveur
          // (trigger trg_invoice_payments_sync_invoice, incrément atomique).
          // On n'envoie plus l'instantané local de la facture : deux encaissements
          // simultanés sur deux postes s'écrasaient (dernier écrivain gagnant).
          const { payment } = action.payload || {};
          const { error } = await supabase.from('invoice_payments').upsert(payment, { onConflict: 'id' });
          if (error) console.error('[Sync] UPSERT_INVOICE_PAYMENT échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_INVOICE_PAYMENT': {
          // Totaux de la facture recalculés côté serveur (trigger), cf. UPSERT_INVOICE_PAYMENT.
          const { id } = action.payload || {};
          const { error, data: affectedRows } = await supabase.from('invoice_payments').delete().eq('id', id).select('id');
          if (error) console.error('[Sync] DELETE_INVOICE_PAYMENT échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('invoice_payments', id, affectedRows, 'delete');
          break;
        }
        case 'UPDATE_PROFILE': {
          const { id, ...data } = action.payload;
          const mapped: any = { updated_at: new Date().toISOString() };
          if (data.photo !== undefined) mapped.photo = data.photo || null;
          if (data.name !== undefined) mapped.name = data.name;
          // PIN : jamais synchronisé (mot de passe Supabase Auth, cf. update-user-pin).
          if (data.role !== undefined) mapped.role = data.role;
          if (data.active !== undefined) mapped.active = data.active;
          if (data.serviceId !== undefined) mapped.service_id = data.serviceId || null;
          if (data.service_id !== undefined) mapped.service_id = data.service_id || null;
          if (data.posRole !== undefined) mapped.pos_role = data.posRole || null;
          if (data.pos_role !== undefined) mapped.pos_role = data.pos_role || null;
          if (data.posReturnsEnabled !== undefined) mapped.pos_returns_enabled = data.posReturnsEnabled;
          if (data.pos_returns_enabled !== undefined) mapped.pos_returns_enabled = data.pos_returns_enabled;
          if (data.posCatalogueEnabled !== undefined) mapped.pos_catalogue_enabled = data.posCatalogueEnabled;
          if (data.pos_catalogue_enabled !== undefined) mapped.pos_catalogue_enabled = data.pos_catalogue_enabled;
          if (data.posSupplyEnabled !== undefined) mapped.pos_supply_enabled = data.posSupplyEnabled;
          if (data.pos_supply_enabled !== undefined) mapped.pos_supply_enabled = data.pos_supply_enabled;
          if (data.posInventoryEnabled !== undefined) mapped.pos_inventory_enabled = data.posInventoryEnabled;
          if (data.pos_inventory_enabled !== undefined) mapped.pos_inventory_enabled = data.pos_inventory_enabled;
          if (data.posStockEnabled !== undefined) mapped.pos_stock_enabled = data.posStockEnabled;
          if (data.pos_stock_enabled !== undefined) mapped.pos_stock_enabled = data.pos_stock_enabled;

          // Permissions CRM
          if (data.crmPrestationsEnabled !== undefined) mapped.crm_prestations_enabled = data.crmPrestationsEnabled;
          if (data.crm_prestations_enabled !== undefined) mapped.crm_prestations_enabled = data.crm_prestations_enabled;
          if (data.crmCaisseEnabled !== undefined) mapped.crm_caisse_enabled = data.crmCaisseEnabled;
          if (data.crm_caisse_enabled !== undefined) mapped.crm_caisse_enabled = data.crm_caisse_enabled;
          if (data.crmMaintenanceEnabled !== undefined) mapped.crm_maintenance_enabled = data.crmMaintenanceEnabled;
          if (data.crm_maintenance_enabled !== undefined) mapped.crm_maintenance_enabled = data.crm_maintenance_enabled;
          if (data.crmStocksEnabled !== undefined) mapped.crm_stocks_enabled = data.crmStocksEnabled;
          if (data.crm_stocks_enabled !== undefined) mapped.crm_stocks_enabled = data.crm_stocks_enabled;
          if (data.crmTiersEnabled !== undefined) mapped.crm_tiers_enabled = data.crmTiersEnabled;
          if (data.crm_tiers_enabled !== undefined) mapped.crm_tiers_enabled = data.crm_tiers_enabled;
          if (data.crmCommerciauxEnabled !== undefined) mapped.crm_commerciaux_enabled = data.crmCommerciauxEnabled;
          if (data.crm_commerciaux_enabled !== undefined) mapped.crm_commerciaux_enabled = data.crm_commerciaux_enabled;
          if (data.crmCommissionsEnabled !== undefined) mapped.crm_commissions_enabled = data.crmCommissionsEnabled;
          if (data.crm_commissions_enabled !== undefined) mapped.crm_commissions_enabled = data.crm_commissions_enabled;
          if (data.crmFacturationEnabled !== undefined) mapped.crm_facturation_enabled = data.crmFacturationEnabled;
          if (data.crm_facturation_enabled !== undefined) mapped.crm_facturation_enabled = data.crm_facturation_enabled;
          if (data.crmSupFacturesEnabled !== undefined) mapped.crm_sup_factures_enabled = data.crmSupFacturesEnabled;
          if (data.crm_sup_factures_enabled !== undefined) mapped.crm_sup_factures_enabled = data.crm_sup_factures_enabled;
          if (data.crmReportsEnabled !== undefined) mapped.crm_reports_enabled = data.crmReportsEnabled;
          if (data.crm_reports_enabled !== undefined) mapped.crm_reports_enabled = data.crm_reports_enabled;
          if (data.crmTeamReportsEnabled !== undefined) mapped.crm_team_reports_enabled = data.crmTeamReportsEnabled;
          if (data.crm_team_reports_enabled !== undefined) mapped.crm_team_reports_enabled = data.crm_team_reports_enabled;
          if (data.crmProspectsEnabled !== undefined) mapped.crm_prospects_enabled = data.crmProspectsEnabled;
          if (data.crm_prospects_enabled !== undefined) mapped.crm_prospects_enabled = data.crm_prospects_enabled;
          if (data.crmCallCenterEnabled !== undefined) mapped.crm_call_center_enabled = data.crmCallCenterEnabled;
          if (data.crm_call_center_enabled !== undefined) mapped.crm_call_center_enabled = data.crm_call_center_enabled;
          if (data.crmAppointmentsEnabled !== undefined) mapped.crm_appointments_enabled = data.crmAppointmentsEnabled;
          if (data.crm_appointments_enabled !== undefined) mapped.crm_appointments_enabled = data.crm_appointments_enabled;

          let { error } = await supabase.from('profiles').update(mapped).eq('id', id);
          if (error && (error.message?.includes('column') || error.message?.includes('schema cache') || (error as any).code === 'PGRST204')) {
            console.warn('[Sync] Retrying UPDATE_PROFILE without optional newly added columns:', error.message);
            const fallbackMapped = { ...mapped };
            delete fallbackMapped.crm_team_reports_enabled;
            delete fallbackMapped.crm_reports_enabled;
            const retryRes = await supabase.from('profiles').update(fallbackMapped).eq('id', id);
            if (!retryRes.error) {
              error = null;
              // B7 : ne jamais perdre silencieusement des flags — tracer un
              // avertissement visible (id stable : pas d'empilement en boucle).
              await upsertSyncWarning(`warn-UPDATE_PROFILE-${id}-reports`, 'UPDATE_PROFILE', { id, droppedFlags: ['crm_team_reports_enabled', 'crm_reports_enabled'] }, 'Permissions rapports non persistées (colonnes absentes côté serveur)');
            } else {
              // Ultime fallback: uniquement les colonnes de base standard de profiles
              console.warn('[Sync] Retrying UPDATE_PROFILE with base profile columns only:', retryRes.error.message);
              const coreMapped: any = { updated_at: mapped.updated_at };
              if (mapped.name !== undefined) coreMapped.name = mapped.name;
              if (mapped.role !== undefined) coreMapped.role = mapped.role;
              if (mapped.active !== undefined) coreMapped.active = mapped.active;
              if (mapped.photo !== undefined) coreMapped.photo = mapped.photo;
              const coreRes = await supabase.from('profiles').update(coreMapped).eq('id', id);
              if (!coreRes.error) {
                error = null;
                // Ne jamais perdre silencieusement des flags (cf. B7 ci-dessus) :
                // avertissement à id stable (pas d'empilement en boucle).
                const droppedCore = Object.keys(mapped).filter(k => !(k in coreMapped));
                await upsertSyncWarning(`warn-UPDATE_PROFILE-${id}-fallback`, 'UPDATE_PROFILE', { id, droppedFlags: droppedCore }, 'Permissions non persistées (fallback colonnes de base) : ' + droppedCore.join(', '));
              } else {
                error = coreRes.error;
              }
            }
          }
          if (error) console.error('[Sync] UPDATE_PROFILE échoué :', error.message);
          success = checkResult(error);
          break;
        }
        case 'DELETE_PROFILE': {
          const { error, data: affectedRows } = await supabase.from('profiles').delete().eq('id', action.payload.id).select('id');
          if (error) console.error('[Sync] DELETE_PROFILE échoué :', error.message);
          success = checkResult(error) && await ensureRowsAffected('profiles', action.payload.id, affectedRows, 'delete');
          break;
        }
        default:
          success = true; // Ignore unknown actions
        }
        return success;
      };

      try {
        const actionTimeout = (action.type === 'INSERT_DOCUMENT' || action.type === 'UPDATE_DOCUMENT') ? 90000 : 25000;
        success = await withSyncTimeout(executeAction(), actionTimeout);
        consecutiveNetworkErrors = 0;
      } catch (e: any) {
        // CORRIGÉ : JWT expiré mid-run → refresh session puis conservation en file
        // (pas de classement réseau, pas de bascule en erreur définitive).
        if (isAuthError(e) || String(e?.message || '').includes('[AuthError]')) {
          console.warn(`[Sync] Session expirée sur ${action.type}, rafraîchissement…`);
          try { await ensureSupabaseAuth(); } catch {}
          consecutiveNetworkErrors++;
          if (consecutiveNetworkErrors >= 5) break;
          continue;
        }
        if (isNetworkOrTransientError(e) || e?.message?.includes('[NetworkError]')) {
          // Head-of-line : on saute l'action fautive (conservée en file) au lieu de
          // bloquer les centaines suivantes. Après 5 échecs réseau d'affilée, on
          // considère la liaison comme coupée et on arrête le run.
          consecutiveNetworkErrors++;
          console.warn(`[Sync] Réseau instable sur ${action.type} (${consecutiveNetworkErrors}/5). Action conservée, suite de la file.`);
          if (consecutiveNetworkErrors >= 5) break;
          continue;
        }
        console.error('Erreur inattendue pour l\'action', action, e);
        noteSyncFailure(e);
        success = false;
      }

      if (success) {
        processedIds.add(action.id);
      } else {
        // Action caisse refusée parce que le compte connecté n'a pas les droits
        // caisse : elle reste en file (rejouée dès qu'un compte caisse se connecte
        // sur cet appareil) au lieu d'être classée en erreur.
        if (isPosActionType(action.type) && (await currentUserCanOperatePos()) === false) {
          console.warn(`[Sync] ${action.type} conservée en file : le compte connecté n'a pas les droits caisse.`);
          continue;
        }
        processedIds.add(action.id);

        // Ne jamais enregistrer en erreur ni notifier les actions des services retirés
        // ni les notifications (non-critiques : pas de toast "Échec de synchronisation").
        if (isRetiredServicePayload(action.type, action.payload)) {
          continue;
        }
        if (action.type === 'INSERT_NOTIFICATION' || action.type === 'MARK_NOTIFICATION_READ' || action.type === 'MARK_ALL_NOTIFICATIONS_READ') {
          console.warn(`[Sync] Notification ${action.type} rejetée par le serveur, jetée sans erreur visible.`);
          continue;
        }

        // En cas de rejet définitif du serveur (ex: violation de schéma PostgreSQL avec données corrompues)
        console.warn(`[Sync] Action ${action.type} rejetée définitivement par la base de données. Sauvegardée dans syncErrors.`);
        const labels: Partial<Record<SyncActionType, string>> = {
          'INSERT_POS_TRANSACTION': '⚠️ Une transaction de caisse n\'a pas pu être synchronisée avec le serveur.',
          'INSERT_POS_CASH_SESSION': '⚠️ L\'ouverture de session caisse n\'a pas pu être synchronisée.',
          'UPDATE_POS_CASH_SESSION': '⚠️ La fermeture de session caisse n\'a pas pu être synchronisée.',
          'INSERT_CRM_FOLDER': '⚠️ Échec de synchronisation d\'un dossier CRM.',
          'DELETE_CRM_FOLDER': '⚠️ Échec de suppression d\'un dossier CRM.',
          'INSERT_DOCUMENT': '⚠️ Échec de synchronisation d\'un document.',
          'UPDATE_DOCUMENT': '⚠️ Échec de mise à jour d\'un document.',
          'INSERT_QUOTE': '⚠️ Échec de synchronisation d\'un devis.',
          'INSERT_SALE': '⚠️ Échec de synchronisation d\'une vente.',
          'INSERT_CLIENT': '⚠️ Échec de synchronisation d\'un client.',
          'CONVERT_PROSPECT': '⚠️ Échec de conversion du prospect en client.',
          'INSERT_CRM_APPOINTMENT': '⚠️ Échec de synchronisation du rendez-vous.',
          'UPDATE_CRM_APPOINTMENT': '⚠️ Échec de mise à jour du rendez-vous.',
        };
        const message = labels[action.type] || `⚠️ Échec de synchronisation : ${action.type}`;
        let currentErrorsCount = 1;
        let carriedAttemptsForToast = 0;
        try {
          const errors = await db.syncErrors.getItem<any[]>('errors') || [];
          // Dédupliquer par entité : un rejeu ("Tout ré-essayer", réconciliation)
          // remplace l'entrée existante au lieu d'empiler un doublon identique.
          // L'entrée garde le message + tentatives (backoff réconciliation + page erreurs).
          const entityId = (action.payload && (action.payload.id ?? action.payload.reference)) ?? '';
          const dedupKey = (e: any) => `${e?.action?.type}::${(e?.action?.payload && (e.action.payload.id ?? e.action.payload.reference)) ?? ''}`;
          const incomingKey = `${action.type}::${entityId}`;
          const existingIdx = entityId === '' ? -1 : errors.findIndex(e => dedupKey(e) === incomingKey);
          // Le compteur transporté depuis la réconciliation (le vide du store à
          // chaque rejeu remettait attempts à zéro) : le backoff s'enclenche vraiment.
          const carried = carriedAttempts.get(incomingKey) ?? 0;
          if (carried > 0) carriedAttempts.delete(incomingKey);
          const prevAttempts = Math.max((existingIdx >= 0 ? (errors[existingIdx] as any)?.attempts : 0) || 0, carried);
          carriedAttemptsForToast = prevAttempts;
          const ownerId = resolveActionOwnerId(action);
          const entry = {
            action,
            failedAt: new Date().toISOString(),
            message,
            attempts: prevAttempts + 1,
            lastTried: Date.now(),
            ownerId,
            ownerName: action.ownerName || (ownerId && ownerId === syncActor?.id ? syncActor?.name : undefined),
            // Détail serveur exact (code, message) : base du diagnostic sur la page des erreurs.
            serverError: lastSyncFailure || (existingIdx >= 0 ? (errors[existingIdx] as any)?.serverError : undefined) || undefined,
          };
          if (existingIdx >= 0) {
            errors[existingIdx] = entry;
          } else {
            errors.push(entry);
          }
          await db.syncErrors.setItem('errors', errors);
          currentErrorsCount = errors.length;
        } catch(err) {
          console.error('Impossible de sauvegarder dans syncErrors', err);
        }
        if (typeof window !== 'undefined') {
          // Anti-boucle : au-delà de 3 échecs en 30 min pour la même entité, plus
          // de toast — le badge d'erreurs reste la seule surface (silencieux).
          const toastKey = `${action.type}::${(action.payload && (action.payload.id ?? action.payload.reference)) ?? ''}`;
          // Toast uniquement au premier échec d'une entité : les rejeux (réconciliation,
          // redémarrage, "Tout ré-essayer") d'une erreur déjà signalée restent silencieux.
          const isReplay = carriedAttemptsForToast > 0 || wasSyncErrorNotified(toastKey);
          // Jamais d'alerte pour l'erreur d'un autre compte.
          const actionOwner = resolveActionOwnerId(action);
          const isOwnError = actionOwner ? actionOwner === syncActor?.id : isSyncDirectionActor();
          const toastAllowed = isOwnError && !isReplay && shouldToastError(toastKey);
          markErrorSeen(toastKey);
          if (toastAllowed) {
            rememberSyncErrorNotified(toastKey);
            window.dispatchEvent(new CustomEvent('sync-critical-error', { detail: { message, action } }));
          }
          window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: { total: currentErrorsCount } }));
        }
      }
    } catch (e) {
      console.error('Erreur boucle de synchronisation pour l\'action', action, e);
      break;
    }
  }

  if (heldForOtherAccounts > 0) {
    console.info(`[Sync] ${heldForOtherAccounts} action(s) d'un autre compte conservée(s) en file (envoi à la reconnexion de leur auteur).`);
  }

  // Sauvegarder la file d'attente restante via la chaîne sérialisée (D1) : un
  // queueSyncAction concurrent intercalé n'est plus écrasé (vente perdue).
  const drainTask = async () => {
    const latestQueue: SyncAction[] = (await db.syncQueue.getItem('queue')) || [];
    const nextQueue = latestQueue.filter(a => !processedIds.has(a.id));
    await db.syncQueue.setItem('queue', nextQueue);
  };
  queueChain = queueChain.then(drainTask, drainTask);
  try {
    await queueChain;
  } catch (e) {
    console.error('[Sync] Écriture finale de file échouée :', e);
  }
  } finally {
    // Verrou relâché par runExclusive.
  }
}

// Démon de surveillance automatique et résilience en tâche de fond (Watchdog)
if (typeof window !== 'undefined') {
  // 1. Déclencheur au retour réseau
  window.addEventListener('online', () => {
    console.log('[SyncWatchdog] Connexion rétablie. Lancement immédiat de la synchronisation...');
    processSyncQueue();
  });

  // 2. Déclencheur au focus de la fenêtre (reprise d'activité de l'utilisateur)
  window.addEventListener('focus', () => {
    if (navigator.onLine) {
      processSyncQueue();
    }
  });

  // 3. Déclencheur au changement de visibilité de l'onglet
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine) {
      processSyncQueue();
    }
  });

  // 4. Heartbeat récurrent toutes les 20 secondes pour vider la file et auto-réparer
  setInterval(async () => {
    if (navigator.onLine && !syncLock) {
      try {
        const queue = (await db.syncQueue.getItem<SyncAction[]>('queue')) || [];
        if (queue.length > 0) {
          processSyncQueue();
        }
      } catch (err) {
        console.warn('[SyncWatchdog] Erreur vérification périodique :', err);
      }
    }
  }, 20000);
}

export interface ReconciliationResult {
  success: boolean;
  sessionsSynced: number;
  transactionsSynced: number;
  movementsSynced: number;
  returnsSynced: number;
  errorsReplayed: number;
  deferredCount: number;
  message: string;
}

/**
 * Fonction de réconciliation et de synchronisation d'urgence
 * Compare toutes les sessions, ventes et mouvements enregistrés localement dans IndexedDB
 * avec la base Supabase et pousse tout ce qui est manquant.
 * En mode auto (force=false), les erreurs ayant déjà échoué ≥3 fois il y a moins de
 * 30 min sont différées (anti-boucle) ; le mode manuel force le rejeu.
 */
export const reconcileLocalPosDataWithCloud = async (opts?: { force?: boolean }): Promise<ReconciliationResult> => {
  // Même verrou que la file (onglet + inter-onglets) : la réconciliation et la
  // file ne poussent plus la même vente en parallèle.
  const r = await runExclusive(() => reconcileLocalPosDataWithCloudInner(opts));
  if (!r.ran || !r.result) {
    return {
      success: false, sessionsSynced: 0, transactionsSynced: 0, movementsSynced: 0, returnsSynced: 0,
      errorsReplayed: 0, deferredCount: 0,
      message: 'Une synchronisation est déjà en cours (cet onglet ou un autre). Réessayez dans quelques secondes.'
    };
  }
  return r.result;
};

const reconcileLocalPosDataWithCloudInner = async (opts?: { force?: boolean }): Promise<ReconciliationResult> => {
  let sessionsSynced = 0;
  let transactionsSynced = 0;
  let movementsSynced = 0;
  let returnsSynced = 0;
  let errorsReplayed = 0;
  let deferredCount = 0;
  // A6 : les partiels ne sont plus silencieux — ils font échouer le résultat
  // avec le détail, au lieu d'un success:true trompeur.
  const partials: string[] = [];

  try {
    if (navigator.onLine) {
      await ensureSupabaseAuth().catch(() => {});
    }

    // 1. Rejouer d'abord les erreurs présentes dans syncErrors avec auto-réparation UUID.
    // Backoff : en mode auto, on diffère les entrées en échec répété récent
    // (≥3 tentatives il y a < 30 min) au lieu de les rejouer en boucle.
    const force = opts?.force === true;
    const BACKOFF_ATTEMPTS = 3;
    const BACKOFF_MS = 30 * 60 * 1000;
    const syncErrors = (await db.syncErrors.getItem<any[]>('errors')) || [];
    const deferred: any[] = [];
    if (syncErrors.length > 0) {
      for (const errItem of syncErrors) {
        if (errItem?.action) {
          // Les avertissements (flags écartés, jamais bloquants) ne sont jamais
          // remis en file : ils restent visibles, sans rejeu ni toast en boucle.
          if (isSyncWarning(errItem)) {
            deferred.push(errItem);
            continue;
          }
          // L'erreur d'un autre compte n'est rejouée qu'avec ce compte.
          const errOwner = (errItem as any)?.ownerId || resolveActionOwnerId(errItem.action);
          if (errOwner && syncActor?.id && errOwner !== syncActor.id) {
            deferred.push(errItem);
            continue;
          }
          const attempts = Number((errItem as any)?.attempts || 0);
          const lastTried = Number((errItem as any)?.lastTried || 0);
          if (!force && attempts >= BACKOFF_ATTEMPTS && Date.now() - lastTried < BACKOFF_MS) {
            deferred.push(errItem);
            deferredCount++;
            continue;
          }
          const action = errItem.action;
          if (action.type === 'UPDATE_POS_PRODUCT' || action.type === 'INSERT_POS_PRODUCT' || action.type === 'DELETE_POS_PRODUCT') {
            const resolvedId = resolveProductUuid(action.payload.id, action.payload.reference);
            if (!isUuid(resolvedId)) {
              console.warn('[SyncReconcile] Action produit obsolète nettoyée :', action.payload.id);
              continue;
            }
            action.payload.id = resolvedId;
          }
          if (action.type === 'INSERT_POS_STOCK_MOVEMENT') {
            if (isRetiredServicePayload(action.type, action.payload)) {
              console.warn('[SyncReconcile] Mouvement stock lié à un service retiré nettoyé :', action.payload.productId);
              continue;
            }
            const resolvedPid = resolveProductUuid(action.payload.productId, action.payload.reference);
            if (!isUuid(resolvedPid)) {
              console.warn('[SyncReconcile] Mouvement stock avec ID produit non-UUID nettoyé :', action.payload.productId);
              continue;
            }
            action.payload.productId = resolvedPid;
          }
          // Transporte le compteur vers la file : sans cela, le vide du store
          // (ci-dessous) remet attempts à zéro et le backoff ne s'enclenche jamais.
          const carryKey = `${action.type}::${action.payload?.id ?? action.payload?.reference ?? ''}`;
          if (attempts > 0) {
            if (carriedAttempts.size > 1000) carriedAttempts.clear();
            carriedAttempts.set(carryKey, attempts);
          }
          await queueSyncAction(action.type, action.payload, {
            processImmediately: false,
            ownerId: errOwner,
            ownerName: (errItem as any)?.ownerName || action.ownerName,
          });
          errorsReplayed++;
        }
      }
      // D2 : ne purger le store d'erreurs qu'après remise en file effective —
      // hors-ligne, la trace (failedAt) est conservée pour le prochain passage.
      // Les entrées différées (backoff) sont toujours conservées.
      if (typeof navigator === 'undefined' || navigator.onLine) {
        await db.syncErrors.setItem('errors', deferred);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: { count: deferred.length } }));
        }
      } else {
        console.warn('[SyncReconcile] Hors-ligne : erreurs conservées pour rejeu ultérieur.');
      }
    }

    // 2. Pousser les produits locaux absents du serveur (sinon leurs updates de
    // stock et leurs lignes de vente échouent). Plafonné à 100 par passage.
    let productsQueued = 0;
    try {
      const localProducts = (await db.posProducts.getItem<any[]>('data')) || [];
      if (localProducts.length > 0) {
        const remoteIds = await fetchAllRemoteIds('pos_products').catch(() => null);
        if (remoteIds) {
          const missing = localProducts.filter(
            p => p?.id && !remoteIds.has(p.id) && isUuid(resolveProductUuid(p.id, p.reference))
          );
        for (const p of missing.slice(0, 100)) {
          await queueSyncAction('INSERT_POS_PRODUCT', p, { processImmediately: false });
          productsQueued++;
        }
        if (missing.length > 100) {
          partials.push(`${missing.length - 100} produit(s) encore à pousser (prochain passage)`);
        }
        }
      }
    } catch (e: any) {
      console.warn('[SyncReconcile] Produits manquants :', e?.message || e);
    }

    // Pierres tombales et file courante : jamais de re-push d'un élément purgé
    // ni d'un élément déjà en file (la file s'en charge, sans doublon d'envoi).
    const purges = await fetchPosPurges(true).catch(() => [] as PosPurge[]);
    const queueNow: SyncAction[] = (await db.syncQueue.getItem<SyncAction[]>('queue')) || [];
    const queuedIds = new Set(queueNow.map(a => a?.payload?.id).filter(Boolean));
    // Copies écartées par le serveur : ni ventes ni sessions à renvoyer.
    const aliases = await fetchPosIdAliases(true);
    // Un échec de lecture serveur n'est plus interprété comme « tout manque »
    // (avant : catch → Set vide → re-push massif + double décrément).
    const section = async (label: string, fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e: any) {
        partials.push(`${label} : ${String(e?.message || e).replace('[NetworkError] ', '')}`);
      }
    };

    // 3. Sessions : absentes du serveur, clôturées localement mais encore
    // ouvertes côté serveur, ou sans magasin côté serveur.
    await section('sessions', async () => {
      const localSessions = (await db.posCashSessions.getItem<any[]>('data')) || [];
      if (localSessions.length === 0) return;
      const remoteSessions = await fetchAllRemoteRows('pos_cash_sessions', 'id,status,magasin_id');
      const remoteById = new Map(remoteSessions.map((r: any) => [String(r.id), r]));
      for (const sess of localSessions) {
        if (!sess?.id || !isUuid(sess.id) || queuedIds.has(sess.id) || aliases.session.has(sess.id)) continue;
        const remote: any = remoteById.get(sess.id);
        if (!remote && isCoveredByPurge(sess.openedAt, sess.magasinId, purges)) continue;
        const needsPush = !remote
          || (sess.status === 'Fermée' && remote.status !== 'Fermée')
          || (!remote.magasin_id && isUuid(sess.magasinId));
        if (!needsPush) continue;
        // Le handler pousse la ligne complète depuis l'état local.
        await queueSyncAction('UPDATE_POS_CASH_SESSION', { id: sess.id }, { processImmediately: false });
        sessionsSynced++;
      }
    });

    // 4. Ventes locales absentes du serveur (même chemin que la file).
    await section('ventes', async () => {
      const localTxs = (await db.posTransactions.getItem<any[]>('data')) || [];
      if (localTxs.length === 0) return;
      const remoteTxIds = await fetchAllRemoteIds('pos_transactions');
      for (const tx of localTxs) {
        if (!tx?.id || remoteTxIds.has(tx.id) || queuedIds.has(tx.id) || aliases.sale.has(tx.id)) continue;
        if (isCoveredByPurge(tx.date, tx.magasinId, purges)) continue;
        const remappedTx = applyProductRemapToAction('INSERT_POS_TRANSACTION', tx);
        if (remappedTx.drop) continue;
        try {
          const res = await syncPosTransactionToServer(remappedTx.payload);
          if (res.ok) transactionsSynced++;
          else partials.push(`vente ${tx.transactionNumber || tx.id} : incomplète`);
        } catch (e: any) {
          partials.push(`vente ${tx.transactionNumber || tx.id} : ${String(e?.message || e)}`);
          if (String(e?.message || '').startsWith('[NetworkError]')) return;
        }
      }
    });

    // 5. Mouvements de stock manquants (historique uniquement : le stock
    // lui-même évolue par le journal idempotent).
    await section('mouvements', async () => {
      const localMovements = (await db.posStockMovements.getItem<any[]>('data')) || [];
      if (localMovements.length === 0) return;
      const remoteMovIds = await fetchAllRemoteIds('pos_stock_movements');
      const missingMovements = localMovements.filter(m => {
        if (!m?.id || remoteMovIds.has(m.id) || queuedIds.has(m.id)) return false;
        if (isRetiredServicePayload('INSERT_POS_STOCK_MOVEMENT', m)) return false;
        return isUuid(resolveReconciledProductId(m.productId, m.reference) ?? '');
      });
      if (missingMovements.length === 0) return;
      const payload = missingMovements.map(m => ({
        id: m.id,
        product_id: resolveReconciledProductId(m.productId, m.reference),
        type: m.type,
        quantity: m.quantity,
        reference: m.reference || null,
        date: m.date || new Date().toISOString(),
        created_by: m.createdBy ? String(m.createdBy) : null,
        notes: m.notes || null
      }));
      const { error: movErr } = await supabase.from('pos_stock_movements').upsert(payload, { onConflict: 'id' });
      if (movErr) throwIfTransient(movErr);
      if (!movErr) movementsSynced = missingMovements.length;
      else partials.push(`mouvements : ${movErr.message}`);
    });

    // 6. Retours manquants (tous les champs : session, remboursement, complément).
    await section('retours', async () => {
      const localReturns = (await db.posReturns.getItem<any[]>('data')) || [];
      if (localReturns.length === 0) return;
      const remoteRetIds = await fetchAllRemoteIds('pos_returns');
      for (const ret of localReturns) {
        if (!ret?.id || remoteRetIds.has(ret.id) || queuedIds.has(ret.id)) continue;
        if (isCoveredByPurge(ret.date, ret.magasinId, purges)) continue;
        const remappedRet = applyProductRemapToAction('INSERT_POS_RETURN', ret);
        if (remappedRet.drop) continue;
        try {
          const res = await syncPosReturnToServer(remappedRet.payload);
          if (res.ok) returnsSynced++;
          else partials.push(`retour ${ret.returnNumber || ret.id} : incomplet`);
        } catch (e: any) {
          partials.push(`retour ${ret.returnNumber || ret.id} : ${String(e?.message || e)}`);
          if (String(e?.message || '').startsWith('[NetworkError]')) return;
        }
      }
    });

    // 7. Entrées de stock manquantes (stock : même op_id que la file).
    await section('entrées', async () => {
      const localEntries = (await db.posStockEntries.getItem<any[]>('data')) || [];
      if (localEntries.length === 0) return;
      const remoteEntryIds = await fetchAllRemoteIds('pos_stock_entries');
      for (const entry of localEntries) {
        if (!entry?.id || remoteEntryIds.has(entry.id) || queuedIds.has(entry.id)) continue;
        const { error: entErr } = await supabase.from('pos_stock_entries').upsert([{
          id: entry.id,
          reference: entry.reference,
          supplier_id: isUuid(entry.supplierId) ? entry.supplierId : null,
          date: entry.date,
          total_amount: entry.totalAmount ?? 0,
          status: entry.status,
          notes: entry.notes || null,
          created_by: isUuid(entry.createdBy) ? entry.createdBy : null
        }], { onConflict: 'id' });
        if (entErr) {
          throwIfTransient(entErr);
          partials.push(`entrée ${entry.reference || entry.id} : ${entErr.message}`);
          continue;
        }
        if (!entry.lines || entry.lines.length === 0) continue;
        const linesData = entry.lines.map((l: any) => ({
          id: l.id || uuidv4(),
          entry_id: entry.id,
          product_id: resolveReconciledProductId(l.productId, l.reference),
          quantity: l.quantity,
          purchase_price: l.purchasePrice,
          total: l.total
        }));
        let entryLinesOk = true;
        for (const line of linesData) {
          const { error: oneErr } = await supabase.from('pos_stock_entry_lines').upsert([line], { onConflict: 'id' });
          if (!oneErr) continue;
          throwIfTransient(oneErr);
          if (isForeignKeyError(oneErr)) {
            const { error: retryErr } = await supabase.from('pos_stock_entry_lines').upsert([{ ...line, product_id: null }], { onConflict: 'id' });
            if (!retryErr) continue;
          }
          entryLinesOk = false;
        }
        if (!entryLinesOk) {
          partials.push(`entrée ${entry.reference || entry.id} : lignes en échec`);
        } else if (entry.status === 'Validé') {
          for (const line of linesData) {
            if (!line.product_id || !(Number(line.quantity) > 0)) continue;
            const { error: stErr } = await applyServerStockDelta(`entry:${line.id}`, line.product_id, Number(line.quantity), entry.magasinId);
            if (stErr) { throwIfTransient(stErr); partials.push(`entrée ${entry.reference || entry.id} : stock en échec`); break; }
          }
        }
      }
    });

    // 8. Inventaires manquants (ajustement : même op_id que la file).
    await section('inventaires', async () => {
      const localInventories = (await db.posInventories.getItem<any[]>('data')) || [];
      if (localInventories.length === 0) return;
      const remoteInvIds = await fetchAllRemoteIds('pos_inventories');
      for (const inv of localInventories) {
        if (!inv?.id || remoteInvIds.has(inv.id) || queuedIds.has(inv.id)) continue;
        const { error: invErr } = await supabase.from('pos_inventories').upsert([{
          id: inv.id,
          reference: inv.reference,
          date: inv.date,
          status: inv.status,
          notes: inv.notes || null,
          created_by: isUuid(inv.createdBy) ? inv.createdBy : null
        }], { onConflict: 'id' });
        if (invErr) {
          throwIfTransient(invErr);
          partials.push(`inventaire ${inv.reference || inv.id} : ${invErr.message}`);
          continue;
        }
        if (!inv.lines || inv.lines.length === 0) continue;
        const linesData = inv.lines.map((l: any) => ({
          id: l.id || uuidv4(),
          inventory_id: inv.id,
          product_id: resolveReconciledProductId(l.productId, l.reference),
          expected_qty: l.expectedQty,
          counted_qty: l.countedQty,
          difference: l.difference
        }));
        let invLinesOk = true;
        for (const line of linesData) {
          const { error: oneErr } = await supabase.from('pos_inventory_lines').upsert([line], { onConflict: 'id' });
          if (!oneErr) continue;
          throwIfTransient(oneErr);
          if (isForeignKeyError(oneErr)) {
            const { error: retryErr } = await supabase.from('pos_inventory_lines').upsert([{ ...line, product_id: null }], { onConflict: 'id' });
            if (!retryErr) continue;
          }
          invLinesOk = false;
        }
        if (!invLinesOk) {
          partials.push(`inventaire ${inv.reference || inv.id} : lignes en échec`);
        } else if (inv.status === 'Terminé') {
          for (const line of linesData) {
            const delta = Number(line.difference ?? ((Number(line.counted_qty) || 0) - (Number(line.expected_qty) || 0)));
            if (!line.product_id || !delta) continue;
            const { error: stErr } = await applyServerStockDelta(`inv:${line.id}`, line.product_id, delta, inv.magasinId);
            if (stErr) { throwIfTransient(stErr); partials.push(`inventaire ${inv.reference || inv.id} : stock en échec`); break; }
          }
        }
      }
    });

    // 9. Traiter toute file d'attente restante (dans le même verrou).
    await processSyncQueueInner();

    if (partials.length > 0) {
      return {
        success: false,
        sessionsSynced,
        transactionsSynced,
        movementsSynced,
        returnsSynced,
        errorsReplayed,
        deferredCount,
        message: `Rapprochement partiel : ${sessionsSynced} session(s), ${transactionsSynced} transaction(s), ${movementsSynced} mouvement(s), ${returnsSynced} retour(s). Restes en échec — voir page Erreurs de synchronisation : ${partials.slice(0, 5).join(' ; ')}${partials.length > 5 ? ` (+${partials.length - 5} autres)` : ''}`
      };
    }
    return {
      success: true,
      sessionsSynced,
      transactionsSynced,
      movementsSynced,
      returnsSynced,
      errorsReplayed,
      deferredCount,
      message: `Rapprochement réussi : ${sessionsSynced} session(s), ${transactionsSynced} transaction(s), ${movementsSynced} mouvement(s), ${returnsSynced} retour(s) et ${errorsReplayed} action(s) rejouée(s) vers le serveur.${productsQueued > 0 ? ` ${productsQueued} produit(s) manquant(s) remis en file.` : ''}${deferredCount > 0 ? ` ${deferredCount} erreur(s) différée(s) (backoff).` : ''}`
    };
  } catch (err: any) {
    console.error('Erreur réconciliation :', err);
    return {
      success: false,
      sessionsSynced,
      transactionsSynced,
      movementsSynced,
      returnsSynced,
      errorsReplayed,
      deferredCount,
      message: `Erreur lors de la réconciliation : ${err.message || err}`
    };
  }
};

/**
 * Rapprochement complet de TOUT le système (POS + CRM + Factures + Devis + Rapports)
 */
export const reconcileAllOfflineDataWithCloud = async () => {
  const posResult = await reconcileLocalPosDataWithCloud();
  
  // CRM Sales / Couts / FacturePaiements auto-reconciliation
  try {
    if (navigator.onLine) {
      await processSyncQueue();
    }
  } catch (e) {
    console.warn('[SyncAll] Erreur vidage file CRM :', e);
  }

  return posResult;
};
