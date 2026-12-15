import { db } from './db';

/**
 * Vérificateurs de PIN pour la connexion HORS-LIGNE, propres à chaque poste.
 *
 * Avant : le PIN de TOUS les utilisateurs était stocké en clair (table
 * `profiles` lisible par tout utilisateur connecté, cache IndexedDB, localStorage)
 * alors qu'il sert aussi de mot de passe Supabase → usurpation de compte.
 *
 * Désormais : le PIN n'existe plus que côté Supabase Auth (haché). Chaque poste
 * garde seulement un dérivé PBKDF2-SHA256 salé des utilisateurs qui s'y sont
 * déjà connectés EN LIGNE, pour permettre la reconnexion hors-ligne.
 */

const STORE_KEY = 'offlinePinVerifiers_v1';
const ITERATIONS = 150_000;

interface Verifier {
  salt: string;
  hash: string;
  iterations: number;
  updatedAt: string;
}
type VerifierMap = Record<string, Verifier>;

const toHex = (buf: ArrayBuffer | Uint8Array): string =>
  Array.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');

const fromHex = (hex: string): Uint8Array => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const subtle = (): SubtleCrypto | null =>
  typeof crypto !== 'undefined' && crypto.subtle ? crypto.subtle : null;

async function derive(pin: string, salt: Uint8Array, iterations: number): Promise<string | null> {
  const s = subtle();
  if (!s) return null;
  const key = await s.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await s.deriveBits({ name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' }, key, 256);
  return toHex(bits);
}

async function readAll(): Promise<VerifierMap> {
  try {
    return ((await db.syncMetadata.getItem<VerifierMap>(STORE_KEY)) || {}) as VerifierMap;
  } catch {
    return {};
  }
}

async function writeAll(map: VerifierMap): Promise<void> {
  try {
    await db.syncMetadata.setItem(STORE_KEY, map);
  } catch { /* stockage indisponible : la connexion hors-ligne ne sera pas possible */ }
}

/** Mémorise (ou remplace) le vérificateur hors-ligne d'un utilisateur. */
export async function rememberOfflinePin(userId: string, pin: string): Promise<void> {
  if (!userId || !pin) return;
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await derive(pin, salt, ITERATIONS).catch(() => null);
  if (!hash) return;
  const map = await readAll();
  map[userId] = { salt: toHex(salt), hash, iterations: ITERATIONS, updatedAt: new Date().toISOString() };
  await writeAll(map);
}

/**
 * Vérifie un PIN hors-ligne.
 * @returns true/false, ou null si aucun vérificateur n'existe pour cet utilisateur sur ce poste.
 */
export async function verifyOfflinePin(userId: string, pin: string): Promise<boolean | null> {
  const map = await readAll();
  const v = map[userId];
  if (!v) return null;
  const hash = await derive(pin, fromHex(v.salt), v.iterations || ITERATIONS).catch(() => null);
  if (!hash) return null;
  // Comparaison à temps constant.
  if (hash.length !== v.hash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ v.hash.charCodeAt(i);
  return diff === 0;
}

export async function forgetOfflinePin(userId: string): Promise<void> {
  const map = await readAll();
  if (map[userId]) {
    delete map[userId];
    await writeAll(map);
  }
}

/**
 * Migration unique : convertit les PIN en clair encore présents dans le cache
 * local des profils en vérificateurs hachés (les caissiers qui se connectaient
 * hors-ligne sur ce poste le peuvent toujours), puis efface les PIN du cache.
 */
export async function migrateLegacyCachedPins(): Promise<void> {
  try {
    const cached = (await db.profiles.getItem<any[]>('data')) || [];
    if (!cached.some(u => u && u.pin)) return;
    const map = await readAll();
    for (const u of cached) {
      if (u?.id && u.pin && !map[u.id]) {
        const salt = new Uint8Array(16);
        crypto.getRandomValues(salt);
        const hash = await derive(String(u.pin), salt, ITERATIONS).catch(() => null);
        if (hash) map[u.id] = { salt: toHex(salt), hash, iterations: ITERATIONS, updatedAt: new Date().toISOString() };
      }
    }
    await writeAll(map);
    await db.profiles.setItem('data', cached.map(u => {
      if (!u || u.pin === undefined) return u;
      const { pin: _pin, ...rest } = u;
      return rest;
    }));
  } catch (e) {
    console.warn('[OfflinePin] Migration des PIN en cache impossible :', e);
  }
}
