import { supabase } from './supabase';

export const GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-4-hydrogen'] as const;

export async function fetchGeminiGenerateContent(
  apiKey: string,
  requestBody: Record<string, unknown>,
): Promise<Response> {
  const models = [GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS];

  for (let index = 0; index < models.length; index += 1) {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${models[index]}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      },
    );

    if (response.ok || ![429, 500, 502, 503, 504].includes(response.status) || index === models.length - 1) {
      return response;
    }
  }

  throw new Error('Impossible de contacter les modèles Gemini configurés.');
}

function getCachedUserGeminiKey(userId: string): string {
  const key = localStorage.getItem(`gemini_key_${userId}`) || localStorage.getItem(`gemini_api_key_${userId}`);
  return key?.trim() || '';
}

function cacheUserGeminiKey(userId: string, key: string): void {
  const cleanKey = key.trim();
  if (cleanKey) {
    localStorage.setItem(`gemini_key_${userId}`, cleanKey);
  } else {
    localStorage.removeItem(`gemini_key_${userId}`);
  }
  localStorage.removeItem(`gemini_api_key_${userId}`);
  localStorage.removeItem('gemini_api_key');
}

export function getUserGeminiKey(userId?: string): string {
  if (userId) {
    const key = getCachedUserGeminiKey(userId);
    if (key) return key;
  }

  // Fallback sur la clé d'entreprise configurée sur OnRender (VITE_GEMINI_API_KEY)
  const envKey = (import.meta.env.VITE_GEMINI_API_KEY as string || '').trim();
  return envKey;
}

export async function loadUserGeminiKey(userId: string): Promise<string> {
  const { data, error } = await supabase
    .from('user_gemini_settings')
    .select('api_key')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw new Error(`Impossible de récupérer la clé Gemini depuis Supabase : ${error.message}`);

  const remoteKey = typeof data?.api_key === 'string' ? data.api_key.trim() : '';
  if (remoteKey) {
    cacheUserGeminiKey(userId, remoteKey);
    return remoteKey;
  }

  const cachedKey = getCachedUserGeminiKey(userId);
  if (cachedKey) {
    await setUserGeminiKey(userId, cachedKey);
    return cachedKey;
  }

  cacheUserGeminiKey(userId, '');
  return (import.meta.env.VITE_GEMINI_API_KEY as string || '').trim();
}

export async function setUserGeminiKey(userId: string, key: string): Promise<void> {
  if (!userId) throw new Error('Utilisateur non identifié : la clé Gemini ne peut pas être enregistrée.');

  const cleanKey = key.trim();
  if (cleanKey) {
    const { error } = await supabase
      .from('user_gemini_settings')
      .upsert(
        { user_id: userId, api_key: cleanKey, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' }
      );
    if (error) throw new Error(`Impossible d'enregistrer la clé Gemini dans Supabase : ${error.message}`);
  } else {
    const { error } = await supabase
      .from('user_gemini_settings')
      .delete()
      .eq('user_id', userId);
    if (error) throw new Error(`Impossible de supprimer la clé Gemini de Supabase : ${error.message}`);
  }

  cacheUserGeminiKey(userId, cleanKey);
}

export async function testGeminiApiKey(apiKey: string): Promise<{ success: boolean; message: string }> {
  const key = apiKey.trim();
  if (!key) {
    return { success: false, message: 'Veuillez saisir une clé API avant de tester.' };
  }

  try {
    const res = await fetchGeminiGenerateContent(key, {
      contents: [{ parts: [{ text: "Ping test. Reponds simplement par 'OK'." }] }],
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const errorMsg = errData?.error?.message || `Erreur HTTP ${res.status}`;
      if (res.status === 503) {
        return { success: false, message: `Les modèles Gemini sont temporairement saturés. Réessayez dans quelques minutes. ${errorMsg}` };
      }
      if (res.status === 401 || res.status === 403) {
        return { success: false, message: `Clé invalide : ${errorMsg}` };
      }
      return { success: false, message: `Erreur Gemini (HTTP ${res.status}) : ${errorMsg}` };
    }

    const data = await res.json();
    const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (candidateText) {
      return { success: true, message: 'Connexion à Google Gemini réussie avec succès ! Votre clé est valide.' };
    }

    return { success: true, message: 'Clé API validée par Google Gemini.' };
  } catch (error: any) {
    return { success: false, message: `Impossible de joindre les serveurs Google : ${error.message || 'Vérifiez votre connexion internet.'}` };
  }
}

