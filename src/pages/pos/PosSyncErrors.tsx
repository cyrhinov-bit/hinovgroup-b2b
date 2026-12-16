import { useState, useEffect, useMemo, useCallback, type CSSProperties } from 'react';
import { db } from '../../lib/db';
import { ShieldAlert, Trash2, RefreshCw, CloudUpload, CheckCircle, AlertTriangle, Wrench, Copy, UserCheck, Archive, Lightbulb } from 'lucide-react';
import { Button } from '../../components/ui/Button';
import {
  queueSyncAction,
  processSyncQueue,
  reconcileLocalPosDataWithCloud,
  isRetiredServicePayload,
  isSyncEntryVisibleTo,
  isSyncDirectionActor,
  getSyncActor,
  resolveActionOwnerId,
  explainSyncFailure,
  requeueSyncErrors,
  archiveSyncErrors,
  restoreArchivedSyncErrors,
  takeOverQueuedActions,
  type SyncAction,
  type SyncFailureDetail,
} from '../../lib/sync';
import { useAppContext } from '../../context/AppContext';
import type { Quote } from '../../context/AppContext';
import { useAuth } from '../../context/AuthContext';
import { supabase } from '../../lib/supabase';
import { toast } from 'react-hot-toast';
import { useLocation } from 'react-router-dom';

interface SyncError {
  action: SyncAction;
  failedAt: string;
  message?: string;
  attempts?: number;
  ownerId?: string;
  ownerName?: string;
  serverError?: SyncFailureDetail;
  warning?: string;
}

const ACTION_LABELS: Record<string, string> = {
  INSERT_POS_TRANSACTION: 'Vente caisse',
  UPDATE_POS_TRANSACTION: 'Modification de vente',
  INSERT_POS_CASH_SESSION: 'Ouverture de session caisse',
  UPDATE_POS_CASH_SESSION: 'Clôture de session caisse',
  INSERT_POS_RETURN: 'Retour / échange',
  INSERT_POS_STOCK_MOVEMENT: 'Mouvement de stock',
  INSERT_POS_PRODUCT: 'Création de produit',
  UPDATE_POS_PRODUCT: 'Modification de produit',
  INSERT_QUOTE: 'Devis',
  UPDATE_QUOTE: 'Modification de devis',
  UPSERT_INVOICE: 'Facture',
  INSERT_CLIENT: 'Client',
  UPDATE_CLIENT: 'Modification de client',
  INSERT_PROSPECT: 'Prospect',
  UPDATE_PROSPECT: 'Modification de prospect',
  CONVERT_PROSPECT: 'Conversion de prospect',
  INSERT_CRM_APPOINTMENT: 'Rendez-vous',
  UPDATE_CRM_APPOINTMENT: 'Modification de rendez-vous',
  INSERT_DOCUMENT: 'Document',
  UPDATE_DOCUMENT: 'Modification de document',
  UPDATE_PROFILE: 'Profil utilisateur',
};
const actionLabel = (type: string) => ACTION_LABELS[type] || type;

/** Clé d'entité (type + id) : évite de remettre en file un doublon déjà en attente. */
const entityKey = (a: Pick<SyncAction, 'type' | 'payload'>) =>
  `${a.type}::${a.payload?.id ?? a.payload?.reference ?? JSON.stringify(a.payload)}`;

/** Résumé lisible de la donnée concernée (numéro, nom, montant). */
const describePayload = (p: any): string => {
  if (!p || typeof p !== 'object') return '';
  const parts = [
    p.transactionNumber || p.transaction_number || p.invoiceNumber || p.invoice?.invoice_number || p.quoteNumber || p.number || p.reference,
    p.clientName || p.client_name || p.nom || p.name || p.title,
    p.total !== undefined ? `${Number(p.total).toLocaleString('fr-FR')} F` : undefined,
    p.date || p.createdAt || p.created_at,
  ].filter(Boolean).map(String);
  return parts.slice(0, 3).join(' · ');
};

export default function PosSyncErrors() {
  const [allErrors, setAllErrors] = useState<SyncError[]>([]);
  const [queue, setQueue] = useState<SyncAction[]>([]);
  const [loading, setLoading] = useState(true);
  const [isReconciling, setIsReconciling] = useState(false);
  const [isRepairing, setIsRepairing] = useState(false);
  const [isPushing, setIsPushing] = useState(false);
  const [isRecoveringQuotes, setIsRecoveringQuotes] = useState(false);
  const [reconcileResult, setReconcileResult] = useState<{ success: boolean; message: string } | null>(null);
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [ownerFilter, setOwnerFilter] = useState('ALL');
  const { repairLocalCatalog, users } = useAppContext();
  const { currentUser } = useAuth();
  const location = useLocation();
  const isCrmSyncPage = location.pathname === '/crm/sync-errors';
  const isDirection = isSyncDirectionActor(getSyncActor());
  const myId = currentUser?.id;

  const ownerOf = useCallback((e: SyncError) => e.ownerId || resolveActionOwnerId(e.action), []);
  const ownerLabel = useCallback((id?: string, fallback?: string) => {
    if (!id) return 'Auteur inconnu (ancienne donnée)';
    if (id === myId) return 'Moi';
    return users.find(u => u.id === id)?.name || fallback || 'Compte supprimé ou inconnu';
  }, [users, myId]);

  const loadErrors = useCallback(async () => {
    setLoading(true);
    try {
      const stored = (await db.syncErrors.getItem<SyncError[]>('errors')) || [];
      const validErrors = stored.filter(e => !isRetiredServicePayload(e.action?.type, e.action?.payload));
      if (validErrors.length !== stored.length) {
        await db.syncErrors.setItem('errors', validErrors);
        window.dispatchEvent(new CustomEvent('sync-errors-updated', { detail: {} }));
      }
      setAllErrors(validErrors);
      const q = (await db.syncQueue.getItem<SyncAction[]>('queue')) || [];
      setQueue(q.filter(a => !isRetiredServicePayload(a.type, a.payload)));
    } catch (e) {
      console.error('Erreur de lecture des syncErrors', e);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadErrors();
    const onUpdate = () => { void loadErrors(); };
    window.addEventListener('sync-errors-updated', onUpdate);
    return () => window.removeEventListener('sync-errors-updated', onUpdate);
  }, [loadErrors, myId]);

  // Erreurs du compte connecté (toutes pour la Direction).
  const errors = useMemo(() => allErrors.filter(e => isSyncEntryVisibleTo(e)), [allErrors, myId]); // eslint-disable-line react-hooks/exhaustive-deps
  const filteredErrors = useMemo(() => errors.filter(e =>
    (typeFilter === 'ALL' || e.action.type === typeFilter)
    && (ownerFilter === 'ALL' || (ownerOf(e) || 'NONE') === ownerFilter)
  ), [errors, typeFilter, ownerFilter, ownerOf]);

  // File : mes actions / actions retenues pour un autre compte.
  const myQueue = useMemo(() => queue.filter(a => !a.ownerId || a.ownerId === myId), [queue, myId]);
  const otherQueue = useMemo(() => queue.filter(a => a.ownerId && a.ownerId !== myId), [queue, myId]);
  const otherQueueByOwner = useMemo(() => {
    const m = new Map<string, { name?: string; count: number }>();
    for (const a of otherQueue) {
      const cur = m.get(a.ownerId!) || { name: a.ownerName, count: 0 };
      cur.count++;
      m.set(a.ownerId!, cur);
    }
    return Array.from(m.entries());
  }, [otherQueue]);

  const errorTypes = useMemo(() => Array.from(new Set(errors.map(e => e.action.type))), [errors]);
  const errorOwners = useMemo(() => Array.from(new Set(errors.map(e => ownerOf(e) || 'NONE'))), [errors, ownerOf]);

  const isSame = (a: SyncError) => (b: any) => b?.action?.id === a.action.id && b?.failedAt === a.failedAt;

  const retryOne = async (err: SyncError, takeOver = false) => {
    const n = await requeueSyncErrors(isSame(err), { takeOver });
    if (n === 0) { toast.error('Erreur introuvable (déjà traitée ?).'); await loadErrors(); return; }
    toast.success(takeOver ? 'Remise en file sous votre compte.' : 'Remise en file, envoi en cours…');
    await processSyncQueue();
    await loadErrors();
  };

  const archiveOne = async (err: SyncError) => {
    await archiveSyncErrors(isSame(err));
    toast.success('Erreur archivée (restaurable).');
    await loadErrors();
  };

  const copyDetail = async (err: SyncError) => {
    const text = JSON.stringify({
      type: err.action.type,
      echec: err.failedAt,
      tentatives: err.attempts,
      compte: ownerLabel(ownerOf(err), err.ownerName),
      serveur: err.serverError,
      donnees: err.action.payload,
    }, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Détail copié.');
    } catch {
      toast.error('Copie impossible sur cet appareil.');
    }
  };

  const retryAll = async () => {
    const visible = new Set(filteredErrors);
    const pending = new Set(queue.map(entityKey));
    const n = await requeueSyncErrors(e => [...visible].some(v => isSame(v)(e)) && !pending.has(entityKey(e.action)));
    toast.success(`${n} action(s) remise(s) en file.`);
    await processSyncQueue();
    await loadErrors();
  };

  const clearAll = async () => {
    if (!window.confirm(`Archiver ${filteredErrors.length} erreur(s) ? Elles resteront restaurables.`)) return;
    const visible = [...filteredErrors];
    const n = await archiveSyncErrors(e => visible.some(v => isSame(v)(e)));
    toast.success(`${n} erreur(s) archivée(s).`);
    await loadErrors();
  };

  const restoreArchived = async () => {
    const n = await restoreArchivedSyncErrors();
    if (n === 0) toast.error('Aucune archive pour ce compte.');
    else toast.success(`${n} erreur(s) restaurée(s).`);
    await loadErrors();
  };

  const takeOverOwnerQueue = async (ownerId: string, name: string) => {
    if (!window.confirm(`Envoyer avec votre compte les ${otherQueue.filter(a => a.ownerId === ownerId).length} action(s) en attente de ${name} ? À utiliser si ce compte ne se reconnectera plus sur cet appareil.`)) return;
    const n = await takeOverQueuedActions(a => a.ownerId === ownerId);
    toast.success(`${n} action(s) reprise(s) sous votre compte.`);
    await processSyncQueue();
    await loadErrors();
  };

  const handleRepairCatalog = async () => {
    if (!window.confirm("Remapper les doublons locaux du catalogue vers les produits du serveur (ventes, stocks, file d'attente) ? L'historique est conservé, les doublons retirés. Continuer ?")) return;
    setIsRepairing(true);
    try {
      const res = await repairLocalCatalog();
      await loadErrors();
      toast.success(res.message, { duration: 6000 });
    } catch (e: any) {
      toast.error('Réparation impossible : ' + (e?.message || e), { duration: 6000 });
    } finally {
      setIsRepairing(false);
    }
  };

  const handleGlobalReconciliation = async () => {
    setIsReconciling(true);
    setReconcileResult(null);
    const toastId = toast.loading('Réconciliation globale en cours...');
    try {
      const result = await reconcileLocalPosDataWithCloud({ force: true });
      setReconcileResult(result);
      await loadErrors();
      if (result.success) toast.success(result.message, { id: toastId, duration: 6000 });
      else toast.error(result.message, { id: toastId, duration: 6000 });
    } catch (e: any) {
      const msg = e?.message || 'Erreur lors du rapprochement.';
      setReconcileResult({ success: false, message: msg });
      toast.error(msg, { id: toastId });
    } finally {
      setIsReconciling(false);
    }
  };

  const pushPendingData = async () => {
    if (myQueue.length === 0 && errors.length === 0) {
      toast('Aucune donnée en attente d’envoi.');
      return;
    }
    if (!navigator.onLine) {
      toast.error('Connexion Internet requise pour envoyer les données.');
      return;
    }
    setIsPushing(true);
    const toastId = toast.loading('Envoi des données en attente...');
    try {
      const pending = new Set(queue.map(entityKey));
      // Uniquement mes erreurs (celles d'un autre compte partent avec lui).
      await requeueSyncErrors(e => {
        const owner = e.ownerId || resolveActionOwnerId(e.action);
        return (!owner || owner === myId) && isSyncEntryVisibleTo(e) && !pending.has(entityKey(e.action))
          && !isRetiredServicePayload(e.action.type, e.action.payload);
      });
      await processSyncQueue();
      await loadErrors();
      const q = ((await db.syncQueue.getItem<SyncAction[]>('queue')) || []).filter(a => !a.ownerId || a.ownerId === myId);
      const e = ((await db.syncErrors.getItem<SyncError[]>('errors')) || []).filter(x => isSyncEntryVisibleTo(x));
      if (q.length === 0 && e.length === 0) toast.success('Toutes vos données en attente ont été envoyées.', { id: toastId });
      else toast.error(`${q.length} action(s) en attente et ${e.length} erreur(s) restantes : voir le détail ci-dessous.`, { id: toastId });
    } catch (err: any) {
      toast.error(`Envoi impossible : ${err?.message || err}`, { id: toastId });
    } finally {
      setIsPushing(false);
    }
  };

  const recoverMissingQuotes = async () => {
    if (!currentUser) {
      toast.error('Connectez-vous au compte concerné avant de récupérer ses devis.');
      return;
    }
    if (!navigator.onLine) {
      toast.error('Connexion Internet requise pour comparer les devis avec le serveur.');
      return;
    }
    setIsRecoveringQuotes(true);
    const toastId = toast.loading('Comparaison des devis locaux avec le serveur...');
    try {
      const localQuotes = (await db.quotes.getItem<Quote[]>('data')) || [];
      const ownedQuotes = localQuotes.filter(quote => quote.commercialId === currentUser.id);
      if (ownedQuotes.length === 0) {
        toast('Aucun devis local associé au compte connecté.', { id: toastId });
        return;
      }
      const { data: remoteQuotes, error: remoteError } = await supabase.from('quotes').select('id').eq('commercial_id', currentUser.id);
      if (remoteError) throw new Error(`Lecture des devis impossible : ${remoteError.message}`);
      const remoteIds = new Set((remoteQuotes || []).map(quote => quote.id));
      const missingQuotes = ownedQuotes.filter(quote => !remoteIds.has(quote.id));
      if (missingQuotes.length === 0) {
        toast.success(`${ownedQuotes.length} devis locaux de ${currentUser.name} sont déjà sur le serveur.`, { id: toastId });
        return;
      }
      if (!window.confirm(`${missingQuotes.length} devis locaux absents du serveur ont été trouvés pour ${currentUser.name}. Les envoyer maintenant ?`)) {
        toast.dismiss(toastId);
        return;
      }
      const queuedQuoteIds = new Set(queue.filter(a => a.type === 'INSERT_QUOTE' || a.type === 'UPDATE_QUOTE').map(a => a.payload?.id));
      const missingIds = new Set(missingQuotes.map(q => q.id));
      await archiveSyncErrors(e => (e?.action?.type === 'INSERT_QUOTE' || e?.action?.type === 'UPDATE_QUOTE')
        && missingIds.has(e.action.payload?.id) && !queuedQuoteIds.has(e.action.payload?.id));
      for (const quote of missingQuotes) {
        if (!queuedQuoteIds.has(quote.id)) await queueSyncAction('INSERT_QUOTE', quote, { processImmediately: false });
      }
      await processSyncQueue();
      const { data: verifiedQuotes, error: verifyError } = await supabase.from('quotes').select('id').eq('commercial_id', currentUser.id);
      if (verifyError) throw new Error(`Vérification après envoi impossible : ${verifyError.message}`);
      const verifiedIds = new Set((verifiedQuotes || []).map(quote => quote.id));
      const remainingMissing = missingQuotes.filter(quote => !verifiedIds.has(quote.id));
      await loadErrors();
      if (remainingMissing.length === 0) toast.success(`${missingQuotes.length} devis récupéré(s) et vérifié(s).`, { id: toastId, duration: 7000 });
      else toast.error(`${remainingMissing.length} devis restent absents du serveur : voir leurs erreurs ci-dessous.`, { id: toastId, duration: 8000 });
    } catch (e: any) {
      toast.error(e?.message || 'Récupération des devis impossible.', { id: toastId, duration: 8000 });
    } finally {
      setIsRecoveringQuotes(false);
    }
  };

  if (loading && allErrors.length === 0 && queue.length === 0) return <div style={{ padding: 24 }}>Chargement...</div>;

  const myQueueByType = myQueue.reduce<Record<string, number>>((acc, a) => {
    acc[a.type] = (acc[a.type] || 0) + 1;
    return acc;
  }, {});

  const card: CSSProperties = { background: 'var(--color-surface, white)', borderRadius: 'var(--radius-lg)', border: '1px solid var(--color-border)', padding: '16px 20px' };

  return (
    <div className="pos-page" style={{ maxWidth: '1200px', margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', flexWrap: 'wrap', gap: '12px' }}>
        <div>
          <h1 style={{ fontSize: '24px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px' }}>
            <ShieldAlert size={24} color="var(--color-error)" />
            {isCrmSyncPage ? 'Erreurs de synchronisation' : 'Erreurs & réconciliation de synchronisation'}
          </h1>
          <p style={{ color: 'var(--color-text-muted)', marginTop: '4px', fontSize: '14px' }}>
            {isDirection
              ? 'Vue Direction : erreurs de tous les comptes ayant utilisé cet appareil.'
              : `Erreurs du compte ${currentUser?.name || 'connecté'} sur cet appareil.`}
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {isCrmSyncPage ? (
            <Button variant="secondary" icon={<CloudUpload size={16} />} onClick={recoverMissingQuotes} disabled={isRecoveringQuotes || isPushing}>
              {isRecoveringQuotes ? 'Comparaison des devis...' : 'Récupérer mes devis absents'}
            </Button>
          ) : (
            <Button icon={<CloudUpload size={16} />} variant="secondary" onClick={handleGlobalReconciliation} disabled={isReconciling}>
              {isReconciling ? 'Rapprochement en cours...' : 'Forcer la réconciliation POS'}
            </Button>
          )}
          {!isCrmSyncPage && (
            <Button variant="secondary" icon={<Wrench size={16} />} onClick={handleRepairCatalog} disabled={isRepairing} title="Remappe les doublons locaux du catalogue vers les produits du serveur (ventes, stocks, file).">
              {isRepairing ? 'Réparation...' : 'Réparer le catalogue local'}
            </Button>
          )}
          <Button variant="primary" icon={<CloudUpload size={16} />} onClick={pushPendingData} disabled={isPushing || (myQueue.length === 0 && errors.length === 0)}>
            {isPushing ? 'Envoi en cours...' : 'Pousser mes données en attente'}
          </Button>
          <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={restoreArchived}>
            Restaurer archives
          </Button>
        </div>
      </div>

      {reconcileResult && (
        <div style={{ padding: '16px', marginBottom: '20px', borderRadius: 'var(--radius-md)', background: reconcileResult.success ? '#f0fdf4' : '#fef2f2', border: `1px solid ${reconcileResult.success ? '#bbf7d0' : '#fecaca'}`, display: 'flex', alignItems: 'center', gap: '12px' }}>
          {reconcileResult.success ? <CheckCircle size={24} color="#15803d" /> : <AlertTriangle size={24} color="#b91c1c" />}
          <div>
            <div style={{ fontWeight: 700, color: reconcileResult.success ? '#15803d' : '#b91c1c' }}>
              {reconcileResult.success ? 'Rapprochement réussi' : 'Attention lors du rapprochement'}
            </div>
            <div style={{ fontSize: '13px' }}>{reconcileResult.message}</div>
          </div>
        </div>
      )}

      {/* File d'attente du compte connecté */}
      <div style={{ ...card, marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <CloudUpload size={20} color="var(--color-primary)" />
        <div style={{ flex: 1, minWidth: '200px' }}>
          <div style={{ fontWeight: 700, fontSize: '14px' }}>Mes données en attente d'envoi : {myQueue.length}</div>
          <div style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
            {myQueue.length === 0 ? 'Rien en attente — tout a été envoyé au serveur.' : Object.entries(myQueueByType).map(([t, n]) => `${actionLabel(t)} ×${n}`).join(' • ')}
          </div>
        </div>
        <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => void loadErrors()}>Actualiser</Button>
      </div>

      {/* Actions d'autres comptes retenues sur cet appareil */}
      {otherQueueByOwner.length > 0 && (
        <div style={{ ...card, marginBottom: '16px' }}>
          <div style={{ fontWeight: 700, fontSize: '14px', marginBottom: 6 }}>
            Données d'autres comptes en attente sur cet appareil : {otherQueue.length}
          </div>
          <div style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginBottom: 8 }}>
            Elles partiront automatiquement quand leur auteur se reconnectera ici.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {otherQueueByOwner.map(([ownerId, info]) => {
              const name = ownerLabel(ownerId, info.name);
              return (
                <div key={ownerId} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13 }}>
                  <span style={{ fontWeight: 600 }}>{isDirection ? name : 'Autre compte'}</span>
                  <span style={{ color: 'var(--color-text-muted)' }}>{info.count} action(s)</span>
                  {isDirection && (
                    <Button variant="ghost" size="sm" icon={<UserCheck size={14} />} onClick={() => void takeOverOwnerQueue(ownerId, name)}>
                      Envoyer avec mon compte
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {errors.length === 0 ? (
        <div style={{ ...card, textAlign: 'center', padding: '50px' }}>
          <ShieldAlert size={48} color="var(--color-success)" style={{ margin: '0 auto 16px' }} />
          <h3 style={{ fontSize: '18px', fontWeight: 600, marginBottom: '8px' }}>Aucune erreur de synchronisation</h3>
          <p style={{ color: 'var(--color-text-muted)', maxWidth: '500px', margin: '0 auto' }}>
            Toutes vos données ont été envoyées au serveur.
          </p>
        </div>
      ) : (
        <>
          <div style={{ ...card, marginBottom: 12, padding: '10px 14px', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <strong style={{ fontSize: 14 }}>{filteredErrors.length} erreur(s)</strong>
            <select className="table-input" value={typeFilter} onChange={e => setTypeFilter(e.target.value)} style={{ width: 'auto', padding: '4px 8px', fontSize: 13 }}>
              <option value="ALL">Tous les types</option>
              {errorTypes.map(t => <option key={t} value={t}>{actionLabel(t)}</option>)}
            </select>
            {isDirection && (
              <select className="table-input" value={ownerFilter} onChange={e => setOwnerFilter(e.target.value)} style={{ width: 'auto', padding: '4px 8px', fontSize: 13 }}>
                <option value="ALL">Tous les comptes</option>
                {errorOwners.map(o => <option key={o} value={o}>{ownerLabel(o === 'NONE' ? undefined : o)}</option>)}
              </select>
            )}
            <div style={{ flex: 1 }} />
            <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void retryAll()} disabled={filteredErrors.length === 0}>
              Tout réessayer
            </Button>
            <Button variant="danger" size="sm" icon={<Trash2 size={14} />} onClick={() => void clearAll()} disabled={filteredErrors.length === 0}>
              Tout archiver
            </Button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {filteredErrors.map((err, idx) => {
              const owner = ownerOf(err);
              const ownedByOther = !!owner && owner !== myId;
              const { cause, fix } = err.warning
                ? { cause: err.warning, fix: 'Avertissement non bloquant : vérifiez puis archivez.' }
                : explainSyncFailure(err.serverError);
              const summary = describePayload(err.action.payload);
              return (
                <div key={`${err.action.id}-${idx}`} style={{ ...card, borderLeft: '4px solid var(--color-error)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 700, fontSize: 15 }}>
                        {actionLabel(err.action.type)}
                        {summary && <span style={{ fontWeight: 400, color: 'var(--color-text-muted)', fontSize: 13 }}> — {summary}</span>}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 2 }}>
                        Échec le {new Date(err.failedAt).toLocaleString('fr-FR')}
                        {(err.attempts || 0) > 1 && ` · ${err.attempts} tentatives`}
                        {isDirection && ` · Compte : ${ownerLabel(owner, err.ownerName)}`}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'flex-start' }}>
                      {ownedByOther ? (
                        isDirection && (
                          <Button variant="secondary" size="sm" icon={<UserCheck size={14} />} onClick={() => void retryOne(err, true)} title="Renvoyer cette donnée avec votre compte (auteur absent ou supprimé)">
                            Envoyer avec mon compte
                          </Button>
                        )
                      ) : (
                        <Button variant="secondary" size="sm" icon={<RefreshCw size={14} />} onClick={() => void retryOne(err)}>
                          Réessayer
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" icon={<Copy size={14} />} onClick={() => void copyDetail(err)} title="Copier le détail technique (support)">
                        Copier
                      </Button>
                      <Button variant="ghost" size="sm" icon={<Archive size={14} />} onClick={() => void archiveOne(err)}>
                        Archiver
                      </Button>
                    </div>
                  </div>

                  <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 8, background: 'rgba(220,38,38,0.06)', fontSize: 13 }}>
                    <div><strong>Cause probable :</strong> {cause}</div>
                    <div style={{ marginTop: 4, display: 'flex', gap: 6 }}>
                      <Lightbulb size={14} color="#CA8A04" style={{ flexShrink: 0, marginTop: 2 }} />
                      <span><strong>Pour corriger :</strong> {fix}</span>
                    </div>
                    {err.serverError?.message && (
                      <div style={{ marginTop: 6, fontFamily: 'monospace', fontSize: 12, color: 'var(--color-text-muted)', wordBreak: 'break-word' }}>
                        Serveur{err.serverError.code ? ` [${err.serverError.code}]` : ''} : {err.serverError.message}
                        {err.serverError.details ? ` — ${err.serverError.details}` : ''}
                      </div>
                    )}
                  </div>

                  <details style={{ marginTop: 8 }}>
                    <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--color-text-muted)' }}>Voir les données</summary>
                    <pre style={{ fontSize: 11, maxHeight: 240, overflow: 'auto', background: 'var(--color-surface-alt)', padding: 8, borderRadius: 6, marginTop: 6 }}>
                      {JSON.stringify(err.action.payload, null, 2)}
                    </pre>
                  </details>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
