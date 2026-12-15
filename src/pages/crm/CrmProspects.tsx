import { useMemo, useState } from 'react';
import { CalendarClock, Headset, Mail, MapPin, Pencil, Phone, Plus, Search, Trash2, UserRoundCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '../../context/AuthContext';
import { useAppContext, isProspectOwner, type Prospect } from '../../context/AppContext';

type ProspectDraft = Omit<Prospect, 'id' | 'prospectNumber' | 'createdAt' | 'updatedAt' | 'commercialId'>;

const emptyDraft = (): ProspectDraft => ({
  type: 'Entreprise',
  name: '',
  company: '',
  phone: '',
  email: '',
  address: '',
  city: '',
  interestLevel: 'Moyen',
  budget: 0,
  callbackDate: '',
  need: '',
  comments: '',
  status: 'Nouveau',
  responsibleId: '',
  callCenterAssigneeId: '',
});

const badgeStyle: React.CSSProperties = { borderRadius: 999, padding: '3px 9px', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' };
const interestColors: Record<string, React.CSSProperties> = {
  Faible: { background: '#F1F5F9', color: '#475569' },
  Moyen: { background: '#EFF6FF', color: '#1D4ED8' },
  'Élevé': { background: '#FFF7ED', color: '#C2410C' },
  'Très élevé': { background: '#FEF2F2', color: '#B91C1C' },
};
const formatDay = (value: string) => new Date(`${value}T00:00:00`).toLocaleDateString('fr-FR');

const prospectStatuses: Prospect['status'][] = [
  'Nouveau', 'Premier contact', 'Besoin identifié', 'Rendez-vous',
  'Offre en préparation', 'Négociation', 'À convertir', 'Converti', 'Perdu',
];

export function CrmProspects() {
  const { currentUser } = useAuth();
  const { prospects, addProspect, updateProspect, deleteProspect, convertProspect } = useAppContext();
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('TOUS');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ProspectDraft>(emptyDraft);
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [sendingId, setSendingId] = useState<string | null>(null);

  const filteredProspects = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    // Chaque Responsable ne gère que SES prospects. Ceux reçus via l'agenda
    // (module Rendez-vous) ou le Call Center n'apparaissent pas ici.
    return prospects
      .filter(prospect => isProspectOwner(currentUser, prospect))
      .filter(prospect => statusFilter === 'TOUS' || prospect.status === statusFilter)
      .filter(prospect => !normalizedQuery || [
        prospect.prospectNumber, prospect.name, prospect.company, prospect.phone, prospect.email,
      ].some(value => value?.toLowerCase().includes(normalizedQuery)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [prospects, query, statusFilter, currentUser]);

  const resetForm = () => {
    setDraft(emptyDraft());
    setEditingId(null);
    setShowForm(false);
  };

  const openNewForm = () => {
    setDraft({ ...emptyDraft(), responsibleId: currentUser?.id || '' });
    setEditingId(null);
    setShowForm(true);
  };

  const openEditForm = (prospect: Prospect) => {
    setDraft({
      type: prospect.type,
      name: prospect.name,
      company: prospect.company,
      phone: prospect.phone,
      email: prospect.email,
      address: prospect.address,
      city: prospect.city,
      source: prospect.source,
      interestLevel: prospect.interestLevel,
      budget: prospect.budget,
      need: prospect.need,
      comments: prospect.comments,
      status: prospect.status,
      responsibleId: prospect.responsibleId,
      callCenterAssigneeId: prospect.callCenterAssigneeId,
      sentToCallCenterAt: prospect.sentToCallCenterAt,
      callbackDate: prospect.callbackDate || '',
      convertedClientId: prospect.convertedClientId,
    });
    setEditingId(prospect.id);
    setShowForm(true);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft.name.trim()) {
      toast.error('Le nom du prospect est obligatoire.');
      return;
    }

    const now = new Date().toISOString();
    const existing = prospects.find(prospect => prospect.id === editingId);
    const id = existing?.id || uuidv4();
    const prospect: Prospect = {
      ...draft,
      id,
      // Suffixe tiré de l'UUID : l'ancien suffixe (6 derniers chiffres de l'horodatage)
      // pouvait produire des doublons de numéro.
      prospectNumber: existing?.prospectNumber || `P-${new Date().getFullYear()}-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`,
      commercialId: existing?.commercialId || currentUser?.id || '',
      // En modification, le responsable d'origine est conservé.
      responsibleId: existing
        ? (existing.responsibleId || undefined)
        : (draft.responsibleId || currentUser?.id || undefined),
      serviceId: existing ? existing.serviceId : (currentUser?.serviceId || undefined),
      callCenterAssigneeId: existing?.callCenterAssigneeId || undefined,
      // La transmission au Call Center se fait uniquement par le bouton dédié.
      sentToCallCenterAt: existing?.sentToCallCenterAt || undefined,
      callbackDate: draft.callbackDate || undefined,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    try {
      if (existing) await updateProspect(existing.id, prospect);
      else await addProspect(prospect);
      toast.success(existing ? 'Prospect mis à jour.' : 'Prospect enregistré.');
      resetForm();
    } catch (error) {
      console.error('Erreur enregistrement prospect:', error);
      toast.error('Impossible d’enregistrer le prospect.');
    }
  };

  const handleToggleCallCenter = async (prospect: Prospect) => {
    if (sendingId) return;
    const send = !prospect.sentToCallCenterAt;
    if (!send && !window.confirm(`Retirer ${prospect.name} du Call Center ?`)) return;
    setSendingId(prospect.id);
    try {
      await updateProspect(prospect.id, { sentToCallCenterAt: send ? new Date().toISOString() : undefined });
      toast.success(send ? 'Prospect transmis au Call Center.' : 'Prospect retiré du Call Center.');
    } catch (error) {
      console.error('Erreur transmission Call Center:', error);
      toast.error('Impossible de mettre à jour la transmission au Call Center.');
    } finally {
      setSendingId(null);
    }
  };

  const handleConvert = async (prospect: Prospect) => {
    if (prospect.status === 'Converti' || convertingId) return;
    if (!window.confirm(`Convertir ${prospect.name} en client ?`)) return;
    setConvertingId(prospect.id);
    try {
      await convertProspect(prospect.id);
      toast.success('Prospect converti en client.');
    } catch (error) {
      console.error('Erreur conversion prospect:', error);
      toast.error(error instanceof Error ? error.message : 'Impossible de convertir ce prospect.');
    } finally {
      setConvertingId(null);
    }
  };

  const handleDelete = async (prospect: Prospect) => {
    if (prospect.status === 'Converti') {
      toast.error('Un prospect converti ne peut pas être supprimé ici.');
      return;
    }
    if (!window.confirm(`Supprimer le prospect ${prospect.name} et son historique ?`)) return;
    try {
      await deleteProspect(prospect.id);
      toast.success('Prospect supprimé.');
    } catch (error) {
      console.error('Erreur suppression prospect:', error);
      toast.error('Impossible de supprimer ce prospect.');
    }
  };

  return (
    <div className="dashboard">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 20 }}>
        <div>
          <h1 style={{ margin: 0 }}>Gestion des prospects</h1>
          <p style={{ margin: '6px 0 0', color: 'var(--color-text-muted)' }}>
            Enregistrez, qualifiez et convertissez les prospects en clients.
          </p>
        </div>
        <button className="btn btn-primary" onClick={openNewForm} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Plus size={17} /> Nouveau prospect
        </button>
      </div>

      <div className="card" style={{ padding: 16, marginBottom: 18, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ position: 'relative', flex: '1 1 260px' }}>
          <Search size={16} style={{ position: 'absolute', left: 10, top: 12, color: 'var(--color-text-muted)' }} />
          <input className="table-input" value={query} onChange={event => setQuery(event.target.value)} placeholder="Rechercher un nom, numéro, téléphone…" style={{ paddingLeft: 34 }} />
        </div>
        <select className="table-input" value={statusFilter} onChange={event => setStatusFilter(event.target.value)} style={{ flex: '0 1 220px' }}>
          <option value="TOUS">Tous les statuts</option>
          {prospectStatuses.map(status => <option key={status} value={status}>{status}</option>)}
        </select>
      </div>

      {showForm && (
        <form className="card" onSubmit={handleSave} style={{ padding: 20, marginBottom: 18 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', marginBottom: 16 }}>
            <h2 style={{ margin: 0 }}>{editingId ? 'Modifier le prospect' : 'Nouveau prospect'}</h2>
            <button type="button" className="btn btn-secondary" onClick={resetForm}>Fermer</button>
          </div>
          <div className="responsive-form-grid crm-prospect-form-fields">
            <label>Type
              <select className="table-input" value={draft.type} onChange={event => setDraft({ ...draft, type: event.target.value as Prospect['type'] })}>
                <option value="Entreprise">Entreprise</option><option value="Particulier">Particulier</option>
              </select>
            </label>
            <label>Nom du contact *
              <input className="table-input" required value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <label>Entreprise
              <input className="table-input" value={draft.company || ''} onChange={event => setDraft({ ...draft, company: event.target.value })} />
            </label>
            <label>Téléphone
              <input className="table-input" type="tel" value={draft.phone || ''} onChange={event => setDraft({ ...draft, phone: event.target.value })} />
            </label>
            <label>E-mail
              <input className="table-input" type="email" value={draft.email || ''} onChange={event => setDraft({ ...draft, email: event.target.value })} />
            </label>
            <label>Ville
              <input className="table-input" value={draft.city || ''} onChange={event => setDraft({ ...draft, city: event.target.value })} />
            </label>
            <label>Niveau d’intérêt
              <select className="table-input" value={draft.interestLevel} onChange={event => setDraft({ ...draft, interestLevel: event.target.value as Prospect['interestLevel'] })}>
                {['Faible', 'Moyen', 'Élevé', 'Très élevé'].map(value => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
            <label>Statut
              <select className="table-input" value={draft.status} onChange={event => setDraft({ ...draft, status: event.target.value as Prospect['status'] })}>
                {prospectStatuses.filter(status => status !== 'Converti').map(status => <option key={status} value={status}>{status}</option>)}
              </select>
            </label>
            <label>Date de rappel
              <input className="table-input" type="date" value={draft.callbackDate || ''} onChange={event => setDraft({ ...draft, callbackDate: event.target.value })} />
            </label>
            <label>Besoin identifié
              <input className="table-input" value={draft.need || ''} onChange={event => setDraft({ ...draft, need: event.target.value })} />
            </label>
            <label style={{ gridColumn: '1 / -1' }}>Notes
              <textarea className="table-input" rows={3} value={draft.comments || ''} onChange={event => setDraft({ ...draft, comments: event.target.value })} />
            </label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
            <button type="button" className="btn btn-secondary" onClick={resetForm}>Annuler</button>
            <button type="submit" className="btn btn-primary">Enregistrer</button>
          </div>
        </form>
      )}

      <div style={{ fontWeight: 700, margin: '4px 2px 12px' }}>
        {filteredProspects.length} prospect{filteredProspects.length === 1 ? '' : 's'}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 14 }}>
        {filteredProspects.map(prospect => {
          const isConverted = prospect.status === 'Converti';
          const isSent = Boolean(prospect.sentToCallCenterAt);
          const interestStyle = interestColors[prospect.interestLevel] || interestColors.Moyen;
          return (
            <article key={prospect.id} className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start' }}>
                <div style={{ minWidth: 0 }}>
                  <strong style={{ fontSize: 16 }}>{prospect.name}</strong>
                  <div style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>
                    {prospect.prospectNumber}{prospect.company ? ` · ${prospect.company}` : ''}
                  </div>
                </div>
                <span style={{ ...badgeStyle, background: isConverted ? '#ECFDF5' : '#F1F5F9', color: isConverted ? '#047857' : '#334155' }}>
                  {prospect.status}
                </span>
              </div>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ ...badgeStyle, ...interestStyle }}>Intérêt : {prospect.interestLevel}</span>
                <span style={{ ...badgeStyle, background: '#F8FAFC', color: '#475569' }}>{prospect.type}</span>
                {isSent && !isConverted && (
                  <span style={{ ...badgeStyle, background: '#EDE9FE', color: '#6D28D9', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Headset size={12} /> Au Call Center
                  </span>
                )}
                {prospect.callbackDate && (
                  <span style={{ ...badgeStyle, background: '#FEF3C7', color: '#B45309', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <CalendarClock size={12} /> Rappel le {formatDay(prospect.callbackDate)}
                  </span>
                )}
              </div>

              <div style={{ fontSize: 14, display: 'grid', gap: 4 }}>
                {prospect.phone
                  ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Phone size={14} />{prospect.phone}</span>
                  : <span style={{ color: 'var(--color-text-muted)' }}>Aucun téléphone</span>}
                {prospect.email && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><Mail size={14} />{prospect.email}</span>}
                {prospect.city && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--color-text-muted)' }}><MapPin size={14} />{prospect.city}</span>}
                {prospect.need && <span style={{ color: 'var(--color-text-muted)' }}>Besoin : {prospect.need}</span>}
              </div>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', borderTop: '1px solid var(--color-border)', paddingTop: 10, marginTop: 'auto' }}>
                {!isConverted && (
                  <button
                    type="button"
                    className={isSent ? 'btn btn-secondary' : 'btn btn-primary'}
                    disabled={sendingId === prospect.id}
                    onClick={() => void handleToggleCallCenter(prospect)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <Headset size={15} />{isSent ? 'Retirer du Call Center' : 'Affecter au Call Center'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={isConverted || convertingId === prospect.id}
                  onClick={() => void handleConvert(prospect)}
                  title={isConverted ? 'Converti en client' : 'Convertir en client'}
                  className="btn"
                  style={{
                    color: 'white', background: isConverted ? '#059669' : '#64748B', border: 0,
                    display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap',
                  }}
                >
                  <UserRoundCheck size={15} />{isConverted ? 'Client créé' : 'Convertir'}
                </button>
                <span style={{ flex: 1 }} />
                <button type="button" className="btn btn-secondary" aria-label="Modifier" disabled={isConverted} onClick={() => openEditForm(prospect)}><Pencil size={15} /></button>
                <button type="button" className="btn btn-secondary" aria-label="Supprimer" disabled={isConverted} onClick={() => void handleDelete(prospect)}><Trash2 size={15} /></button>
              </div>
            </article>
          );
        })}
        {filteredProspects.length === 0 && (
          <div className="card" style={{ padding: 32, textAlign: 'center', color: 'var(--color-text-muted)', gridColumn: '1 / -1' }}>Aucun prospect trouvé.</div>
        )}
      </div>
    </div>
  );
}
