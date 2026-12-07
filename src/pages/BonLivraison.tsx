import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Download,
  Eye,
  Mail,
  Plus,
  Receipt,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { useAppContext, type Quote } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { canViewAll, visibleTo } from '../lib/scope';
import {
  generateBonLivraisonPdf,
  downloadBlob,
  ensureDevisPdfAssets,
} from '../lib/pdfUtils';
import {
  createDeliveryNote,
  deleteDeliveryNote,
  deliveryNoteToQuote,
  findDeliveryNoteForQuote,
  loadLocalDeliveryNotes,
  syncDeliveryNotesCache,
  updateDeliveryNote,
  type DeliveryNote,
} from '../lib/deliveryNotes';
import { sendDeliveryNoteByMail } from '../lib/mailUtils';
import { ReportPdfPreview, type ReportPdfPreviewData } from '../components/ReportPdfPreview';
import { useConfirm } from '../components/ConfirmModal';
import { CrmUserFilter, CRM_UNASSIGNED_USER } from '../components/crm/CrmUserFilter';
import { YearMonthNavigator } from '../components/YearMonthNavigator';
import { getYearMonth, MONTH_NAMES } from '../lib/period';

export function BonLivraison() {
  const navigate = useNavigate();
  const { quoteId: routeQuoteId } = useParams<{ quoteId?: string }>();
  const [searchParams] = useSearchParams();
  const { confirm } = useConfirm();

  const { currentUser: authUser } = useAuth();
  const {
    quotes,
    clients,
    settings,
    users,
    prestations,
    crmArticles,
    crmStockMouvements,
    updateCrmArticle,
    addCrmStockMouvement,
    loading: appLoading,
  } = useAppContext();

  const currentUser = users.find((u) => u.id === authUser?.id) || authUser;
  const isDirector = canViewAll(currentUser?.role);

  const [notes, setNotes] = useState<DeliveryNote[]>([]);
  const [notesLoading, setNotesLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [preview, setPreview] = useState<ReportPdfPreviewData | null>(null);
  const [search, setSearch] = useState('');
  const [standaloneOpen, setStandaloneOpen] = useState(false);
  const [standaloneClientId, setStandaloneClientId] = useState('');
  const [standaloneDate, setStandaloneDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [standaloneLines, setStandaloneLines] = useState<DeliveryNote['lines']>([
    { id: uuidv4(), description: '', quantity: 1, unit: '', unitPrice: 0, total: 0 },
  ]);
  const [creatingStandalone, setCreatingStandalone] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState('ALL');
  const isViewingOtherUser = isDirector && selectedUserId !== 'ALL' && selectedUserId !== currentUser?.id;
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const [selectedYear, setSelectedYear] = useState(currentYear);
  const [selectedMonth, setSelectedMonth] = useState(currentMonth);

  // Identifiants transmis par le devis : l'id est la clé principale, le numéro
  // sert de secours si les identifiants ont été resynchronisés entre-temps.
  const rawQuoteId = (routeQuoteId || searchParams.get('quoteId') || '').trim();
  const quoteId = rawQuoteId === 'undefined' || rawQuoteId === 'null' ? '' : rawQuoteId;
  const quoteNumberParam = (searchParams.get('quoteNumber') || '').trim();

  const getClientName = useCallback((id: string) => {
    const c = clients.find((cl) => cl.id === id);
    return c?.company || c?.name || 'Client inconnu';
  }, [clients]);
  const getNoteClientName = (note: DeliveryNote) => {
    const c = clients.find((cl) => cl.id === note.clientId);
    return c?.company || c?.name || note.clientName || '—';
  };
  const getUserName = (id?: string) => users.find((u) => u.id === id)?.name || 'Non assigné';

  // ---- Chargement du cache local + fusion serveur (relancé à chaque devis) ----
  useEffect(() => {
    let cancelled = false;
    setNotesLoading(true);
    setPreview(null);
    (async () => {
      const local = await loadLocalDeliveryNotes();
      if (!cancelled) {
        setNotes(local);
        setNotesLoading(false);
      }
      const merged = await syncDeliveryNotesCache().catch(() => local);
      if (!cancelled) setNotes(merged);
    })();
    return () => {
      cancelled = true;
    };
  }, [quoteId, quoteNumberParam]);

  // ---- Périmètre : mêmes règles que les devis (direction = tout, sinon propriétaire) ----
  const allowedQuotes = useMemo(
    () => visibleTo(quotes, currentUser?.role, currentUser?.id, (q) => [q.commercialId])
      .filter((quote) => {
        if (!isDirector || selectedUserId === 'ALL') return true;
        return selectedUserId === CRM_UNASSIGNED_USER ? !quote.commercialId : quote.commercialId === selectedUserId;
      }),
    [quotes, currentUser?.role, currentUser?.id, isDirector, selectedUserId],
  );

  const visibleNotes = useMemo(
    () => visibleTo(notes, currentUser?.role, currentUser?.id, (n) => [n.commercialId, n.createdBy])
      .filter((note) => {
        if (!isDirector || selectedUserId === 'ALL') return true;
        const owner = note.commercialId || note.createdBy;
        return selectedUserId === CRM_UNASSIGNED_USER ? !owner : owner === selectedUserId;
      }),
    [notes, currentUser?.role, currentUser?.id, isDirector, selectedUserId],
  );
  const notePeriod = (note: DeliveryNote) => getYearMonth(note.date || note.createdAt, currentYear, currentMonth);
  const quotePeriod = (quote: Quote) => getYearMonth(quote.date, currentYear, currentMonth);
  const availableYears = Array.from(new Set([
    currentYear,
    ...visibleNotes.map(note => notePeriod(note).year),
    ...allowedQuotes.map(quote => quotePeriod(quote).year)
  ])).sort((a, b) => b - a);
  const monthCounts = MONTH_NAMES.map((_, index) =>
    visibleNotes.filter(note => {
      const period = notePeriod(note);
      return period.year === selectedYear && period.month === index + 1;
    }).length +
    allowedQuotes.filter(quote => {
      const period = quotePeriod(quote);
      return quote.status === 'Accepté' && period.year === selectedYear && period.month === index + 1;
    }).length
  );
  const canManageNote = (note: DeliveryNote) =>
    !isDirector || (note.commercialId || note.createdBy) === currentUser?.id;
  const canManageQuote = (quote: Quote) => !isDirector || quote.commercialId === currentUser?.id;

  // Le devis ciblé est retrouvé par id, puis par numéro de devis en secours.
  const sourceQuote = useMemo(() => {
    if (!quoteId && !quoteNumberParam) return null;
    const byId = quoteId ? allowedQuotes.find((q) => q.id === quoteId) : undefined;
    if (byId) return byId;
    const byNumber = quoteNumberParam
      ? allowedQuotes.find((q) => q.quoteNumber === quoteNumberParam)
      : undefined;
    return byNumber || null;
  }, [allowedQuotes, quoteId, quoteNumberParam]);
  const periodNotes = sourceQuote
    ? visibleNotes
    : visibleNotes.filter(note => {
        const period = notePeriod(note);
        return period.year === selectedYear && period.month === selectedMonth;
      });

  const acceptedQuotes = useMemo(() => {
    const term = search.trim().toLowerCase();
    const accepted = allowedQuotes
      .filter((q) => {
        const period = getYearMonth(q.date, currentYear, currentMonth);
        return q.status === 'Accepté' && period.year === selectedYear && period.month === selectedMonth;
      })
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    if (!term) return accepted;
    return accepted.filter(
      (q) =>
        q.quoteNumber?.toLowerCase().includes(term) ||
        getClientName(q.clientId).toLowerCase().includes(term) ||
        (q.subject || '').toLowerCase().includes(term),
    );
  }, [allowedQuotes, getClientName, search, selectedYear, selectedMonth, currentYear, currentMonth]);

  /**
   * BL du devis ciblé : rapprochement par id puis par numéro de devis, et
   * toujours le plus récent (évite d'afficher un ancien BL en cas de doublon).
   */
  const existingNote = useMemo(
    () =>
      sourceQuote
        ? findDeliveryNoteForQuote(notes, sourceQuote.id, sourceQuote.quoteNumber)
        : null,
    [notes, sourceQuote],
  );

  const previewNote = async (note: DeliveryNote) => {
    try {
      await ensureDevisPdfAssets().catch(() => {});
      const client = clients.find((c) => c.id === note.clientId);
      const blob = generateBonLivraisonPdf(deliveryNoteToQuote(note), client, settings, note.deliveryNumber);
      const blobUrl = URL.createObjectURL(blob);
      const filename = `BonLivraison_${note.deliveryNumber}.pdf`;
      setPreview({
        blobUrl,
        filename,
        title: `Bon de Livraison N° ${note.deliveryNumber}`,
        onDownload: () => downloadBlob(blob, filename),
        onSendByMail: () => sendDeliveryNoteByMail(note, client, settings),
      });
    } catch (err: any) {
      toast.error(err?.message || 'Impossible de générer le PDF du bon de livraison.');
    }
  };

  /**
   * Met à jour le stock du module CRM « Stocks Métier » lorsque le code d'une
   * prestation correspond exactement au code d'un article du catalogue CRM.
   * Aucune écriture dans le stock POS : les deux modules restent séparés.
   * direction = -1 : sortie (création du BL) ; +1 : réintégration (suppression).
   */
  const applyCrmStockMovements = async (note: DeliveryNote, direction: 1 | -1 = -1): Promise<number> => {
    const totals = new Map<string, { article: (typeof crmArticles)[number]; qty: number }>();
    for (const line of note.lines) {
      const prestation = prestations.find((p) => p.id === line.prestationId);
      const code = (prestation?.code || '').trim().toLowerCase();
      if (!code) continue;
      const article = crmArticles.find((a) => (a.code_article || '').trim().toLowerCase() === code);
      if (!article) continue;
      if (isDirector && article.cree_par !== currentUser?.id) continue;
      const qty = Math.max(0, Math.round(Number(line.quantity) || 0));
      if (qty <= 0) continue;
      const current = totals.get(article.id) || { article, qty: 0 };
      current.qty += qty;
      totals.set(article.id, current);
    }

    let moved = 0;
    for (const { article, qty } of totals.values()) {
      const before = Math.max(0, Number(article.quantite_stock) || 0);
      const after = Math.max(0, before + direction * qty);
      try {
        await updateCrmArticle(article.id, { quantite_stock: after });
        await addCrmStockMouvement({
          article_id: article.id,
          article_code: article.code_article,
          type: direction < 0 ? 'SORTIE' : 'ENTREE',
          quantite: qty,
          stock_avant: before,
          stock_apres: after,
          motif: direction < 0
            ? `Bon de livraison ${note.deliveryNumber}`
            : `Annulation bon de livraison ${note.deliveryNumber}`,
        });
        moved += 1;
      } catch (err) {
        console.error('[BL] Mouvement de stock CRM échoué :', err);
      }
    }
    return moved;
  };

  const buildNoteLines = (quote: Quote): DeliveryNote['lines'] =>
    (quote.lines || []).map((l) => ({
      id: l.id,
      prestationId: l.prestationId,
      description: l.description,
      quantity: Number(l.quantity) || 0,
      unit: l.unit,
      unitPrice: Number(l.unitPrice) || 0,
      discountPercent: l.discountPercent,
      total: Number(l.total) || 0,
    }));

  const computeNoteTotal = (quote: Quote) =>
    (quote.lines || []).reduce((sum, l) => sum + (Number(l.total) || 0), 0);

  /** Relit les BL (cache + serveur) avec un délai max : évite doublons et BL obsolètes. */
  const refreshNotesSafely = async (): Promise<DeliveryNote[]> => {
    try {
      return await Promise.race([
        syncDeliveryNotesCache(),
        new Promise<DeliveryNote[]>((resolve) => setTimeout(() => resolve([]), 4000)),
      ]);
    } catch {
      return [];
    }
  };

  const handleGenerate = async () => {
    if (!sourceQuote || generating || notesLoading) return;
    if (sourceQuote.status !== 'Accepté') {
      toast.error('Le bon de livraison ne peut être généré que depuis un devis accepté.');
      return;
    }

    setGenerating(true);
    try {
      // Toujours relire cache + serveur avant de décider : on ouvre le BL de CE
      // devis (le plus récent) au lieu d'en créer un doublon ou d'en afficher un autre.
      const fresh = await refreshNotesSafely();
      if (fresh.length > 0) setNotes(fresh);

      let note =
        findDeliveryNoteForQuote(fresh, sourceQuote.id, sourceQuote.quoteNumber) ??
        findDeliveryNoteForQuote(notes, sourceQuote.id, sourceQuote.quoteNumber);

      if (!note) {
          if (!canManageQuote(sourceQuote)) {
            toast.error('Vous pouvez consulter ce devis, mais pas créer un bon de livraison pour un autre utilisateur.');
            return;
          }
          let created: DeliveryNote;
        try {
          created = await createDeliveryNote({
            quoteId: sourceQuote.id,
            quoteNumber: sourceQuote.quoteNumber,
            clientId: sourceQuote.clientId,
            clientName: getClientName(sourceQuote.clientId),
            commercialId: sourceQuote.commercialId,
            serviceId: sourceQuote.serviceId,
            date: new Date().toISOString().slice(0, 10),
            lines: buildNoteLines(sourceQuote),
            total: computeNoteTotal(sourceQuote),
            createdBy: currentUser?.id,
          });
        } catch (err: any) {
          toast.error(err?.message || "Impossible d'enregistrer le bon de livraison.");
          return;
        }
        note = created;
        setNotes((prev) => [created, ...prev.filter((n) => n.id !== created.id)]);
        const moved = await applyCrmStockMovements(created);
        if (moved > 0) {
          toast.success(`${moved} article(s) décrémenté(s) dans le stock métier CRM.`);
        }
      }

      if (note) await previewNote(note);
    } finally {
      setGenerating(false);
    }
  };

  /** Aligne un BL existant sur les lignes actuelles du devis (même numéro de BL). */
  const handleRegenerate = async () => {
    if (!sourceQuote || !existingNote || generating) return;
    if (!canManageQuote(sourceQuote) || !canManageNote(existingNote)) return;
    if (sourceQuote.status !== 'Accepté') {
      toast.error('Le devis doit être accepté pour mettre à jour son bon de livraison.');
      return;
    }

    setGenerating(true);
    try {
      const updated = await updateDeliveryNote(existingNote.id, {
        quoteNumber: sourceQuote.quoteNumber,
        clientId: sourceQuote.clientId,
        clientName: getClientName(sourceQuote.clientId),
        commercialId: sourceQuote.commercialId,
        serviceId: sourceQuote.serviceId,
        date: new Date().toISOString().slice(0, 10),
        lines: buildNoteLines(sourceQuote),
        total: computeNoteTotal(sourceQuote),
      });
      if (!updated) {
        toast.error('Bon de livraison introuvable : il a peut-être été supprimé.');
        return;
      }
      setNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
      toast.success(`BL ${updated.deliveryNumber} mis à jour depuis le devis ${sourceQuote.quoteNumber}.`);
      await previewNote(updated);
    } catch (err: any) {
      toast.error(err?.message || 'Impossible de mettre à jour le bon de livraison.');
    } finally {
      setGenerating(false);
    }
  };

  const handleDelete = (note: DeliveryNote) => {
    if (!canManageNote(note)) return;
    confirm({
      title: 'Supprimer le bon de livraison',
      message: `Supprimer définitivement le BL ${note.deliveryNumber} ? Cette action est irréversible.`,
      variant: 'danger',
      confirmLabel: 'Supprimer',
      onConfirm: async () => {
        const wasStockApplied = crmStockMouvements.some(
          (m) => m.motif === `Bon de livraison ${note.deliveryNumber}`,
        );
        const restored = wasStockApplied ? await applyCrmStockMovements(note, 1) : 0;
        await deleteDeliveryNote(note.id);
        setNotes((prev) => prev.filter((n) => n.id !== note.id));
        toast.success(
          restored > 0
            ? `Bon de livraison supprimé. Stock CRM réintégré (${restored} article(s)).`
            : 'Bon de livraison supprimé.',
        );
      },
    });
  };

  const resetStandaloneForm = () => {
    setStandaloneClientId('');
    setStandaloneDate(new Date().toISOString().slice(0, 10));
    setStandaloneLines([
      { id: uuidv4(), description: '', quantity: 1, unit: '', unitPrice: 0, total: 0 },
    ]);
  };

  const updateStandaloneLine = (
    lineId: string,
    patch: Partial<DeliveryNote['lines'][number]>,
  ) => {
    setStandaloneLines((lines) =>
      lines.map((line) => {
        if (line.id !== lineId) return line;
        const next = { ...line, ...patch };
        const quantity = Number(next.quantity) || 0;
        const unitPrice = Number(next.unitPrice) || 0;
        return { ...next, total: quantity * unitPrice };
      }),
    );
  };

  const selectStandalonePrestation = (lineId: string, prestationId: string) => {
    const prestation = prestations.find((item) => item.id === prestationId);
    updateStandaloneLine(lineId, {
      prestationId,
      description: prestation?.name || '',
      unit: prestation?.unit || '',
      unitPrice: 0,
      total: 0,
    });
  };

  const handleCreateStandalone = async () => {
    if (isViewingOtherUser) return;
    if (!standaloneClientId) {
      toast.error('Sélectionnez un client.');
      return;
    }
    const lines = standaloneLines.filter((line) => line.description.trim() && Number(line.quantity) > 0);
    if (lines.length === 0) {
      toast.error('Ajoutez au moins un article à livrer.');
      return;
    }

    const client = clients.find((item) => item.id === standaloneClientId);
    const total = 0;
    setCreatingStandalone(true);
    try {
      const created = await createDeliveryNote({
        quoteId: '',
        quoteNumber: '',
        clientId: standaloneClientId,
        clientName: client?.company || client?.name || getClientName(standaloneClientId),
        commercialId: currentUser?.id,
        serviceId: client?.serviceId,
        date: standaloneDate,
        lines: lines.map((line) => ({
          ...line,
          description: line.description.trim(),
          quantity: Number(line.quantity) || 0,
          unitPrice: Number(line.unitPrice) || 0,
          total: (Number(line.quantity) || 0) * (Number(line.unitPrice) || 0),
        })),
        total,
        createdBy: currentUser?.id,
      });
      setNotes((prev) => [created, ...prev.filter((note) => note.id !== created.id)]);
      const moved = await applyCrmStockMovements(created);
      toast.success(moved > 0
        ? `BL ${created.deliveryNumber} créé (${moved} article(s) décrémenté(s) dans le stock CRM).`
        : `BL ${created.deliveryNumber} créé.`);
      setStandaloneOpen(false);
      resetStandaloneForm();
      await previewNote(created);
    } catch (err: any) {
      toast.error(err?.message || 'Impossible de créer le bon de livraison.');
    } finally {
      setCreatingStandalone(false);
    }
  };

  const canGenerate = !!sourceQuote && sourceQuote.status === 'Accepté';

  return (
    <div className="dashboard">
      {/* En-tête */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '20px',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: '1.5rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Receipt size={22} /> Bons de Livraison
          </h2>
          <p style={{ color: 'var(--color-text-muted)', fontSize: '0.85rem', margin: '4px 0 0' }}>
            Documents générés depuis les devis acceptés (module CRM, séparé du POS).
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {isDirector && (
            <CrmUserFilter
              users={users}
              value={selectedUserId}
              onChange={setSelectedUserId}
              label="Consulter les bons de livraison d'un utilisateur"
            />
          )}
          {!sourceQuote && !isViewingOtherUser && (
            <button
              className="btn btn-primary"
              onClick={() => setStandaloneOpen((open) => !open)}
              style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
            >
              {standaloneOpen ? <X size={16} /> : <Plus size={16} />}
              {standaloneOpen ? 'Fermer' : 'Nouveau bon de livraison'}
            </button>
          )}
          <button
            className="btn btn-outline"
            onClick={() => navigate('/devis')}
            style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            <ArrowLeft size={16} /> Retour aux devis
          </button>
        </div>
      </div>
      {isViewingOtherUser && (
        <div className="card" role="status" style={{ marginBottom: '16px', padding: '12px 16px', color: 'var(--color-text-muted)' }}>
          Consultation en lecture seule : les données d’un autre utilisateur ne peuvent pas être modifiées.
        </div>
      )}

      {!sourceQuote && (
        <YearMonthNavigator
          years={availableYears}
          selectedYear={selectedYear}
          selectedMonth={selectedMonth}
          monthCounts={monthCounts}
          onYearChange={setSelectedYear}
          onMonthChange={setSelectedMonth}
        />
      )}

      {!sourceQuote && !isViewingOtherUser && (
        <>
          {standaloneOpen && (
            <div className="card" style={{ marginBottom: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
                <div>
                  <h3 style={{ margin: 0 }}>Nouveau bon de livraison</h3>
                  <p style={{ margin: '4px 0 0', color: 'var(--color-text-muted)', fontSize: '0.85rem' }}>
                    Création indépendante, sans devis associé.
                  </p>
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginBottom: '16px' }}>
                <div>
                  <label className="form-label">Client *</label>
                  <select className="input" value={standaloneClientId} onChange={(event) => setStandaloneClientId(event.target.value)}>
                    <option value="">Sélectionner un client...</option>
                    {clients.map((client) => (
                      <option key={client.id} value={client.id}>
                        {client.company || client.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="form-label">Date de livraison *</label>
                  <input className="input" type="date" value={standaloneDate} onChange={(event) => setStandaloneDate(event.target.value)} />
                </div>
              </div>

              <div className="table-responsive">
                <table className="data-table responsive-table">
                  <thead>
                    <tr>
                      <th>Prestation / article</th>
                      <th>Désignation *</th>
                      <th style={{ width: '100px', textAlign: 'center' }}>Qté *</th>
                      <th style={{ width: '110px' }}>Unité</th>
                      <th style={{ width: '40px' }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {standaloneLines.map((line) => (
                      <tr key={line.id}>
                        <td>
                          <select
                            className="table-input"
                            value={line.prestationId || ''}
                            onChange={(event) => selectStandalonePrestation(line.id, event.target.value)}
                          >
                            <option value="">Saisie libre...</option>
                            {prestations.map((prestation) => (
                              <option key={prestation.id} value={prestation.id}>
                                {prestation.code ? `[${prestation.code}] ` : ''}{prestation.name}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <input className="table-input" value={line.description} onChange={(event) => updateStandaloneLine(line.id, { description: event.target.value })} />
                        </td>
                        <td>
                          <input className="table-input" type="number" min="0" step="1" value={line.quantity} onChange={(event) => updateStandaloneLine(line.id, { quantity: Number(event.target.value) || 0 })} />
                        </td>
                        <td>
                          <input className="table-input" value={line.unit || ''} onChange={(event) => updateStandaloneLine(line.id, { unit: event.target.value })} />
                        </td>
                        <td>
                          <button
                            className="icon-button"
                            type="button"
                            title="Retirer la ligne"
                            disabled={standaloneLines.length === 1}
                            onClick={() => setStandaloneLines((lines) => lines.filter((item) => item.id !== line.id))}
                          >
                            <Trash2 size={15} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginTop: '12px', flexWrap: 'wrap' }}>
                <button
                  className="btn btn-outline"
                  onClick={() => setStandaloneLines((lines) => [
                    ...lines,
                    { id: uuidv4(), description: '', quantity: 1, unit: '', unitPrice: 0, total: 0 },
                  ])}
                >
                  <Plus size={16} /> Ajouter une ligne
                </button>
                <button className="btn btn-primary" onClick={() => void handleCreateStandalone()} disabled={creatingStandalone}>
                  <Save size={16} /> {creatingStandalone ? 'Création...' : 'Créer le bon de livraison'}
                </button>
              </div>
            </div>
          )}

          {quoteId && !sourceQuote && appLoading && (
            <div className="card" style={{ marginBottom: '16px' }}>
              <p style={{ margin: 0, color: 'var(--color-text-muted)' }}>Chargement du devis…</p>
            </div>
          )}
          {quoteId && !sourceQuote && !appLoading && (
            <div className="card" style={{ marginBottom: '16px', borderLeft: '4px solid #F59E0B' }}>
              <p style={{ margin: 0, color: 'var(--color-text-muted)' }}>
                Le devis demandé est introuvable ou ne fait pas partie de votre périmètre.
              </p>
            </div>
          )}

          <div className="card" style={{ marginBottom: '20px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px' }}>
              <Search size={16} />
              <input
                className="input"
                type="text"
                placeholder="Rechercher un devis accepté (numéro, client, objet)..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                style={{ flex: 1 }}
              />
            </div>

            <div className="table-responsive">
              <table className="data-table responsive-table">
                <thead>
                  <tr>
                    <th>N° Devis</th>
                    <th>Client</th>
                    <th>Objet</th>
                    <th>Date</th>
                    <th style={{ textAlign: 'right' }}>Total (FCFA)</th>
                    <th style={{ textAlign: 'center' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {acceptedQuotes.map((q) => (
                    <tr key={q.id}>
                      <td style={{ fontWeight: 600 }}>{q.quoteNumber}</td>
                      <td>{getClientName(q.clientId)}</td>
                      <td style={{ fontSize: '0.85rem' }}>{q.subject || '—'}</td>
                      <td style={{ fontSize: '0.85rem' }}>
                        {q.date ? new Date(q.date).toLocaleDateString('fr-FR') : '—'}
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 600 }}>
                        {(Number(q.total) || 0).toLocaleString('fr-FR')}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <button
                          className="icon-button"
                          title="Générer le Bon de Livraison"
                          style={{ color: '#F59E0B' }}
                          onClick={() => navigate(`/bon-livraison?quoteId=${encodeURIComponent(q.id)}&quoteNumber=${encodeURIComponent(q.quoteNumber)}`)}
                        >
                          <Receipt size={16} />
                        </button>
                      </td>
                    </tr>
                  ))}
                  {acceptedQuotes.length === 0 && (
                    <tr>
                      <td colSpan={6} style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>
                        Aucun devis accepté disponible. Acceptez d'abord un devis pour générer un bon de livraison.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {sourceQuote && (
        <>
          {sourceQuote.status !== 'Accepté' && (
            <div
              className="card"
              style={{ marginBottom: '16px', borderLeft: '4px solid #EF4444', display: 'flex', gap: '10px', alignItems: 'flex-start' }}
            >
              <AlertTriangle size={20} color="#EF4444" style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <strong>Devis non accepté</strong>
                <p style={{ margin: '4px 0 0', color: 'var(--color-text-muted)', fontSize: '0.9rem' }}>
                  Ce devis est au statut « {sourceQuote.status} ». Seuls les devis acceptés peuvent générer un bon de livraison.
                </p>
              </div>
            </div>
          )}

          {existingNote && (
            <div
              className="card"
              style={{ marginBottom: '16px', borderLeft: '4px solid #0D9488', display: 'flex', gap: '10px', alignItems: 'flex-start' }}
            >
              <Receipt size={20} color="#0D9488" style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <strong>Un bon de livraison existe déjà pour ce devis</strong>
                <p style={{ margin: '4px 0 0', color: 'var(--color-text-muted)', fontSize: '0.9rem' }}>
                  BL <strong>{existingNote.deliveryNumber}</strong>
                  {existingNote.date ? ` — émis le ${new Date(existingNote.date).toLocaleDateString('fr-FR')}` : ''}.
                  « Aperçu » ouvre ce BL ; « Régénérer depuis le devis » le réécrit avec les lignes actuelles du devis {sourceQuote.quoteNumber}.
                </p>
              </div>
            </div>
          )}

          {/* Barre d'actions */}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '20px' }}>
            <button
              className="btn btn-primary"
              onClick={handleGenerate}
              disabled={!canGenerate || (!existingNote && !canManageQuote(sourceQuote)) || notesLoading || generating}
              style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
            >
              {existingNote ? <Eye size={16} /> : <Save size={16} />}
              {existingNote ? `Aperçu du BL ${existingNote.deliveryNumber}` : 'Générer le bon de livraison'}
            </button>
            {existingNote && canManageQuote(sourceQuote) && canManageNote(existingNote) && (
              <button
                className="btn btn-secondary"
                onClick={handleRegenerate}
                disabled={!canGenerate || generating}
                title="Réécrire ce BL avec les lignes actuelles du devis (même numéro de BL)"
                style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
              >
                <RefreshCw size={16} /> Régénérer depuis le devis
              </button>
            )}
            <button
              className="btn btn-secondary"
              onClick={() => preview?.onDownload?.()}
              disabled={!preview}
              style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
            >
              <Download size={16} /> Télécharger
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => {
                if (preview?.onSendByMail) void preview.onSendByMail();
              }}
              disabled={!preview?.onSendByMail}
              style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
            >
              <Mail size={16} /> Envoyer par mail
            </button>
            <button
              className="btn btn-outline"
              onClick={() => navigate('/bon-livraison')}
              style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
            >
              <ArrowLeft size={16} /> Autres devis
            </button>
          </div>

          {/* Résumé */}
          <div className="card" style={{ marginBottom: '20px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
              <div className="card" style={{ padding: '14px 18px', borderLeft: '4px solid #3B82F6' }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', fontWeight: 600, textTransform: 'uppercase' }}>N° Devis</div>
                <div style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--color-text)' }}>{sourceQuote.quoteNumber}</div>
              </div>

              <div className="card" style={{ padding: '14px 18px', borderLeft: '4px solid #10B981' }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', fontWeight: 600, textTransform: 'uppercase' }}>Client</div>
                <div style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--color-text)' }}>{getClientName(sourceQuote.clientId)}</div>
              </div>

              {isDirector && (
                <div className="card" style={{ padding: '14px 18px', borderLeft: '4px solid #F59E0B' }}>
                  <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', fontWeight: 600, textTransform: 'uppercase' }}>Auteur</div>
                  <div style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--color-text)' }}>{getUserName(sourceQuote.commercialId)}</div>
                </div>
              )}

              <div className="card" style={{ padding: '14px 18px', borderLeft: '4px solid #D97706' }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)', fontWeight: 600, textTransform: 'uppercase' }}>Articles à livrer</div>
                <div style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--color-text)' }}>
                  {(sourceQuote.lines || []).length}
                </div>
              </div>
            </div>
          </div>

          {/* Articles à livrer */}
          <div className="card">
            <div className="table-responsive">
              <table className="data-table responsive-table">
                <thead>
                  <tr>
                    <th>Réf.</th>
                    <th>Désignation</th>
                    <th style={{ textAlign: 'center' }}>Qté</th>
                    <th style={{ width: '110px' }}>Unité</th>
                  </tr>
                </thead>
                <tbody>
                  {(sourceQuote.lines || []).map((line, idx) => (
                    <tr key={line.id || idx}>
                      <td>{idx + 1}</td>
                      <td style={{ fontSize: '0.85rem' }}>{line.description || 'Non spécifié'}</td>
                      <td style={{ textAlign: 'center', fontSize: '0.85rem' }}>{Number(line.quantity) || 1}</td>
                      <td style={{ fontSize: '0.85rem' }}>{line.unit || 'Forfait'}</td>
                    </tr>
                  ))}
                  {(sourceQuote.lines || []).length === 0 && (
                    <tr>
                      <td colSpan={4} style={{ textAlign: 'center', padding: '20px', color: 'var(--color-text-muted)' }}>
                        Aucune ligne de prestation dans ce devis.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Signatures */}
          <div style={{ marginTop: '30px', paddingTop: '20px', borderTop: '1px solid var(--color-border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '20px' }}>
              <div>
                <span style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)' }}>Livré le : </span>
                <span>________________________</span>
              </div>
              <div>
                <span style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)' }}>Reçu par : </span>
                <span>________________________</span>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <div>
                <span style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)' }}>Signature destinataire</span>
                <div style={{ marginTop: '8px' }}>________________________</div>
              </div>
              <div>
                <span style={{ fontSize: '0.85rem', color: 'var(--color-text-muted)' }}>Signature responsable</span>
                <div style={{ marginTop: '8px' }}>________________________</div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Bons de livraison émis */}
      <div className="card" style={{ marginTop: '30px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
          <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Bons de livraison émis</h3>
          <span style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
            {periodNotes.length} document(s)
          </span>
        </div>

        <div className="table-responsive">
          <table className="data-table responsive-table">
            <thead>
              <tr>
                <th>N° BL</th>
                <th>Devis</th>
                <th>Client</th>
                <th>Date</th>
                <th style={{ textAlign: 'center' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {periodNotes.map((note) => (
                <tr key={note.id}>
                  <td style={{ fontWeight: 700, color: '#B45309' }}>{note.deliveryNumber}</td>
                  <td>{note.quoteNumber || 'Sans devis'}</td>
                  <td>{getNoteClientName(note)}</td>
                  <td style={{ fontSize: '0.85rem' }}>
                    {note.date ? new Date(note.date).toLocaleDateString('fr-FR') : '—'}
                  </td>
                  <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                    <button
                      className="icon-button"
                      title="Aperçu / Télécharger"
                      style={{ color: '#2563EB', marginRight: '6px' }}
                      onClick={() => void previewNote(note)}
                    >
                      <Eye size={16} />
                    </button>
                    <button
                      className="icon-button"
                      title="Envoyer par mail"
                      style={{ color: '#0D9488', marginRight: '6px' }}
                      onClick={() => {
                        const client = clients.find((c) => c.id === note.clientId);
                        void sendDeliveryNoteByMail(note, client, settings);
                      }}
                    >
                      <Mail size={16} />
                    </button>
                    {canManageNote(note) ? (
                      <button
                        className="icon-button"
                        title="Supprimer"
                        style={{ color: '#EF4444' }}
                        onClick={() => handleDelete(note)}
                      >
                        <Trash2 size={16} />
                      </button>
                    ) : <span style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>Lecture seule</span>}
                  </td>
                </tr>
              ))}
              {!notesLoading && periodNotes.length === 0 && (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>
                    Aucun bon de livraison émis.
                  </td>
                </tr>
              )}
              {notesLoading && (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>
                    Chargement des bons de livraison...
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <ReportPdfPreview preview={preview} onClose={() => setPreview(null)} />
    </div>
  );
}
