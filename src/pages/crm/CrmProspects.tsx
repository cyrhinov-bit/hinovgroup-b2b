import { useMemo, useState } from 'react';
import { Pencil, Plus, Search, Trash2, UserRoundCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '../../context/AuthContext';
import { useAppContext, type Prospect } from '../../context/AppContext';

type ProspectDraft = Omit<Prospect, 'id' | 'prospectNumber' | 'createdAt' | 'updatedAt' | 'commercialId'>;

const emptyDraft = (): ProspectDraft => ({
  type: 'Entreprise',
  name: '',
  company: '',
  phone: '',
  email: '',
  address: '',
  city: '',
  source: '',
  interestLevel: 'Moyen',
  budget: 0,
  need: '',
  comments: '',
  status: 'Nouveau',
  responsibleId: '',
  callCenterAssigneeId: '',
});

const prospectStatuses: Prospect['status'][] = [
  'Nouveau', 'Premier contact', 'Besoin identifié', 'Rendez-vous',
  'Offre en préparation', 'Négociation', 'À convertir', 'Converti', 'Perdu',
];

export function CrmProspects() {
  const { currentUser } = useAuth();
  const { prospects, users, addProspect, updateProspect, deleteProspect, convertProspect } = useAppContext();
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('TOUS');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ProspectDraft>(emptyDraft);
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const callCenterUsers = users.filter(
    user => ['Commercial', 'Responsable'].includes(user.role)
      && user.crmCallCenterEnabled === true
      && user.active !== false
  );

  const filteredProspects = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return prospects
      .filter(prospect => statusFilter === 'TOUS' || prospect.status === statusFilter)
      .filter(prospect => !normalizedQuery || [
        prospect.prospectNumber, prospect.name, prospect.company, prospect.phone, prospect.email,
      ].some(value => value?.toLowerCase().includes(normalizedQuery)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [prospects, query, statusFilter]);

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
    const prospect: Prospect = {
      ...draft,
      id: existing?.id || uuidv4(),
      prospectNumber: existing?.prospectNumber || `P-${new Date().getFullYear()}-${String(Date.now()).slice(-6)}`,
      commercialId: existing?.commercialId || currentUser?.id || '',
      responsibleId: draft.responsibleId || currentUser?.id || undefined,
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
            <label>Source
              <input className="table-input" placeholder="Recommandation, salon…" value={draft.source || ''} onChange={event => setDraft({ ...draft, source: event.target.value })} />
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
            <label>Budget estimé
              <input className="table-input" type="number" min="0" value={draft.budget || 0} onChange={event => setDraft({ ...draft, budget: Number(event.target.value) || 0 })} />
            </label>
            <label>Affecter au Call Center
              <select className="table-input" value={draft.callCenterAssigneeId || ''} onChange={event => setDraft({ ...draft, callCenterAssigneeId: event.target.value || undefined })}>
                <option value="">Non affecté</option>
                {callCenterUsers.map(user => <option key={user.id} value={user.id}>{user.name}</option>)}
              </select>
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

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--color-border)', fontWeight: 700 }}>
          {filteredProspects.length} prospect{filteredProspects.length === 1 ? '' : 's'}
        </div>
        <div className="table-responsive">
          <table className="data-table">
            <thead><tr><th>Prospect</th><th>Contact</th><th>Intérêt</th><th>Statut</th><th>Call Center</th><th>Conversion</th><th>Actions</th></tr></thead>
            <tbody>
              {filteredProspects.map(prospect => (
                <tr key={prospect.id}>
                  <td><strong>{prospect.name}</strong><div style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>{prospect.prospectNumber}{prospect.company ? ` · ${prospect.company}` : ''}</div></td>
                  <td>{prospect.phone || '—'}<div style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>{prospect.email || ''}</div></td>
                  <td>{prospect.interestLevel}</td>
                  <td>{prospect.status}</td>
                  <td>{callCenterUsers.find(user => user.id === prospect.callCenterAssigneeId)?.name || 'Non affecté'}</td>
                  <td>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={prospect.status === 'Converti'}
                      disabled={prospect.status === 'Converti' || convertingId === prospect.id}
                      onClick={() => void handleConvert(prospect)}
                      title={prospect.status === 'Converti' ? 'Converti en client' : 'Convertir en client'}
                      style={{
                        border: 0, borderRadius: 16, padding: '4px 10px', cursor: prospect.status === 'Converti' ? 'default' : 'pointer',
                        color: 'white', background: prospect.status === 'Converti' ? '#059669' : '#64748B',
                        display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap',
                      }}
                    >
                      <UserRoundCheck size={15} />{prospect.status === 'Converti' ? 'Client créé' : 'Convertir'}
                    </button>
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" className="btn btn-secondary" aria-label="Modifier" disabled={prospect.status === 'Converti'} onClick={() => openEditForm(prospect)}><Pencil size={15} /></button>
                      <button type="button" className="btn btn-secondary" aria-label="Supprimer" disabled={prospect.status === 'Converti'} onClick={() => void handleDelete(prospect)}><Trash2 size={15} /></button>
                    </div>
                  </td>
                </tr>
              ))}
              {filteredProspects.length === 0 && <tr><td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>Aucun prospect trouvé.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
