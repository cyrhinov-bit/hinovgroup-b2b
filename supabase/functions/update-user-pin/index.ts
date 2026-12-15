// @ts-ignore
import { serve } from "https://deno.land/std@0.177.0/http/server.ts"
// @ts-ignore
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

declare var Deno: any;

/**
 * Changement / réinitialisation du PIN.
 *
 * Le PIN est le mot de passe Supabase Auth (haché par Supabase) : il n'est plus
 * stocké en clair dans `profiles` (colonne lisible par tout utilisateur
 * connecté, donc usurpation possible de n'importe quel compte).
 *
 * - Soi-même : { currentPin, newPin } — le PIN actuel est vérifié.
 * - Pour un autre utilisateur : { userId, newPin } — Directeur / Directeur
 *   adjoint / SuperAdmin (un Gérant : ses Caissiers uniquement). Un SuperAdmin
 *   ne peut être réinitialisé que par lui-même ou un autre SuperAdmin.
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée' }, 405)

  try {
    const url = Deno.env.get('SUPABASE_URL') ?? ''
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

    const callerClient = createClient(url, anonKey, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: { user: caller }, error: authError } = await callerClient.auth.getUser()
    if (authError || !caller) return json({ error: 'Non autorisé' }, 401)

    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })

    const body = await req.json().catch(() => ({}))
    const newPin = String(body?.newPin ?? '').trim()
    const targetId = String(body?.userId || caller.id)
    if (!/^\d{6}$/.test(newPin)) return json({ error: 'Le nouveau PIN doit contenir exactement 6 chiffres.' }, 400)

    const { data: callerProfile } = await admin.from('profiles').select('role, active').eq('id', caller.id).single()
    if (!callerProfile || callerProfile.active === false) return json({ error: 'Compte inactif.' }, 403)

    if (targetId === caller.id) {
      // Changement par l'utilisateur lui-même : le PIN actuel est exigé.
      const currentPin = String(body?.currentPin ?? '').trim()
      if (!currentPin) return json({ error: 'PIN actuel requis.' }, 400)
      const verifier = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
      const { error: verifyErr } = await verifier.auth.signInWithPassword({ email: caller.email ?? '', password: currentPin })
      if (verifyErr) return json({ error: 'Code PIN actuel incorrect.' }, 403)
      await verifier.auth.signOut().catch(() => {})
    } else {
      // Réinitialisation par la direction (ou un Gérant pour ses Caissiers).
      const { data: target } = await admin.from('profiles').select('role').eq('id', targetId).single()
      if (!target) return json({ error: 'Utilisateur introuvable.' }, 404)
      const callerRole = callerProfile.role as string
      const isDirection = ['SuperAdmin', 'Directeur', 'Directeur adjoint'].includes(callerRole)
      const allowed =
        (isDirection && (target.role !== 'SuperAdmin' || callerRole === 'SuperAdmin')) ||
        (callerRole === 'Gerant' && target.role === 'Caissier')
      if (!allowed) return json({ error: "Vous n'avez pas les droits pour réinitialiser ce PIN." }, 403)
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(targetId, { password: newPin })
    if (updErr) return json({ error: updErr.message }, 400)

    return json({ ok: true, userId: targetId })
  } catch (error: any) {
    return json({ error: error?.message || 'Erreur inattendue' }, 400)
  }
})
