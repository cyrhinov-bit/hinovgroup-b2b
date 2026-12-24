import { useMemo, useState } from 'react';
import { CalendarCheck2, CalendarClock, CalendarX2, History, MapPin, Phone, Search } from 'lucide-react';
import toast from 'react-hot-toast';
import { useAppContext, type ProspectAppointment } from '../../context/AppContext';

type Tab = 'AGENDA' | 'HISTORIQUE';
type DateFilter = 'TOUS' | 'A_VENIR' | 'AUJOURDHUI' | 'PASSES';
const closedStatuses: ProspectAppointment['status'][] = ['Effectué', 'Non honoré', 'Annulé'];
const statusColors: Record<ProspectAppointment['status'], { background: string; color: string }> = {
  'Planifié': { background: '#EFF6FF', color: '#1D4ED8' },
  'Effectué': { background: '#ECFDF5', color: '#047857' },
  'Non honoré': { background: '#FEF2F2', color: '#B91C1C' },
  'Annulé': { background: '#F1F5F9', color: '#334155' },
};
const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const monthLabel = (iso: string) => {
  const label = new Date(iso).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
};

export function CrmAppointments() {
  const { crmAppointments, prospects, users, updateCrmAppointment } = useAppContext();
  const [tab, setTab] = useState<Tab>('AGENDA');
  const [statusFilter, setStatusFilter] = useState('TOUS');
  const [query, setQuery] = useState('');
  const [dateFilter, setDateFilter] = useState<DateFilter>('TOUS');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);

  const planned = useMemo(() => crmAppointments.filter(appointment => appointment.status === 'Planifié'), [crmAppointments]);
  const closed = useMemo(() => crmAppointments.filter(appointment => appointment.status !== 'Planifié'), [crmAppointments]);

  const agenda = useMemo(() => {
    const now = new Date();
    return planned
      .filter(appointment => {
        const date = new Date(appointment.scheduledAt);
        if (dateFilter === 'AUJOURDHUI') return date.toDateString() === now.toDateString();
        if (dateFilter === 'A_VENIR') return date >= now;
        if (dateFilter === 'PASSES') return date < now;
        return true;
      })
      .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  }, [planned, dateFilter]);

  // Historique : du plus récent au plus ancien, regroupé par mois du rendez-vous.
  const historyByMonth = useMemo(() => {
    const search = normalize(query.trim());
    const months = new Map<string, ProspectAppointment[]>();
    closed
      .filter(appointment => statusFilter === 'TOUS' || appointment.status === statusFilter)
      .filter(appointment => {
        if (!search) return true;
        const prospect = prospects.find(item => item.id === appointment.prospectId);
        return normalize([prospect?.name, prospect?.company, prospect?.phone, appointment.location, appointment.resultNotes].filter(Boolean).join(' ')).includes(search);
      })
      .sort((a, b) => b.scheduledAt.localeCompare(a.scheduledAt))
      .forEach(appointment => {
        const label = monthLabel(appointment.scheduledAt);
        months.set(label, [...(months.get(label) || []), appointment]);
      });
    return Array.from(months.entries());
  }, [closed, prospects, statusFilter, query]);

  const setStatus = async (appointment: ProspectAppointment, status: ProspectAppointment['status']) => {
    setSavingId(appointment.id);
    try {
      await updateCrmAppointment(appointment.id, {
        status,
        resultNotes: notes[appointment.id]?.trim() || appointment.resultNotes,
      });
      toast.success(`Rendez-vous « ${status.toLowerCase()} » : il est classé dans l’historique.`);
    } catch (error) {
      console.error('Erreur mise à jour rendez-vous:', error);
      toast.error('Impossible de mettre à jour le rendez-vous.');
    } finally {
      setSavingId(null);
    }
  };

  const renderCard = (appointment: ProspectAppointment) => {
    const prospect = prospects.find(item => item.id === appointment.prospectId);
    const plannerName = users.find(user => user.id === appointment.createdBy)?.name || 'Call Center';
    const isSaving = savingId === appointment.id;
    return (
      <article key={appointment.id} className="card" style={{ padding: 18 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
          <div style={{ minWidth: 240 }}>
            <strong style={{ fontSize: 17 }}>{prospect?.name || 'Prospect non disponible'}</strong>
            {prospect?.company && <div style={{ color: 'var(--color-text-muted)' }}>{prospect.company}</div>}
            <div style={{ display: 'flex', gap: 7, alignItems: 'center', marginTop: 10 }}>
              <CalendarClock size={16} color="var(--color-primary)" />
              <strong>{new Date(appointment.scheduledAt).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })}</strong>
            </div>
            {(appointment.location || prospect?.city) && (
              <div style={{ display: 'flex', gap: 7, alignItems: 'center', marginTop: 5, fontWeight: appointment.location ? 600 : 400, color: appointment.location ? 'inherit' : 'var(--color-text-muted)' }}>
                <MapPin size={14} />{appointment.location || prospect?.city}
              </div>
            )}
            {prospect?.phone && <a href={`tel:${prospect.phone.replace(/[^\d+*#,;]/g, '')}`} style={{ display: 'inline-flex', gap: 7, alignItems: 'center', marginTop: 6 }}><Phone size={14} />{prospect.phone}</a>}
          </div>
          <span style={{ alignSelf: 'flex-start', borderRadius: 18, padding: '5px 11px', ...statusColors[appointment.status], fontWeight: 600, fontSize: 13 }}>
            {appointment.status}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
          <span style={{ borderRadius: 20, padding: '3px 9px', background: '#EDE9FE', color: '#6D28D9', fontSize: 12, fontWeight: 600 }}>Planifié par {plannerName}</span>
          {prospect && <span style={{ borderRadius: 20, padding: '3px 9px', background: '#F1F5F9', color: '#334155', fontSize: 12 }}>Intérêt : {prospect.interestLevel}</span>}
        </div>
        {appointment.status === 'Planifié' && (
          <>
            <label style={{ display: 'block', marginTop: 12 }}>Compte rendu
              <textarea
                className="table-input"
                rows={2}
                value={notes[appointment.id] ?? appointment.resultNotes ?? ''}
                onChange={event => setNotes({ ...notes, [appointment.id]: event.target.value })}
                placeholder="Résultat, suites à donner…"
              />
            </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <button type="button" className="btn btn-primary" disabled={isSaving} onClick={() => void setStatus(appointment, 'Effectué')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <CalendarCheck2 size={15} /> Rendez-vous effectué
            </button>
            <button type="button" className="btn btn-secondary" disabled={isSaving} onClick={() => void setStatus(appointment, 'Non honoré')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <CalendarX2 size={15} /> Non honoré
            </button>
            <button type="button" className="btn btn-secondary" disabled={isSaving} onClick={() => void setStatus(appointment, 'Annulé')}>Annuler</button>
          </div>
          </>
        )}
        {appointment.status !== 'Planifié' && (
          <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--color-border)', fontSize: 13 }}>
            <div style={{ whiteSpace: 'pre-wrap' }}><strong>Compte rendu :</strong> {appointment.resultNotes || 'aucun'}</div>
            <div style={{ marginTop: 4, color: 'var(--color-text-muted)' }}>
              Classé le {new Date(appointment.updatedAt).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })}
            </div>
          </div>
        )}
      </article>
    );
  };

  const gridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 14 };
  const emptyState = (message: string) => (
    <div className="card" style={{ padding: 32, textAlign: 'center', color: 'var(--color-text-muted)' }}>{message}</div>
  );

  return (
    <div className="dashboard">
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ margin: 0 }}>Rendez-vous</h1>
        <p style={{ margin: '6px 0 0', color: 'var(--color-text-muted)' }}>
          Consultez l’agenda des prospects et consignez le résultat de chaque rencontre.
        </p>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        <button type="button" className={`btn ${tab === 'AGENDA' ? 'btn-primary' : 'btn-secondary'}`} aria-pressed={tab === 'AGENDA'} onClick={() => setTab('AGENDA')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <CalendarClock size={15} /> À faire ({planned.length})
        </button>
        <button type="button" className={`btn ${tab === 'HISTORIQUE' ? 'btn-primary' : 'btn-secondary'}`} aria-pressed={tab === 'HISTORIQUE'} onClick={() => setTab('HISTORIQUE')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <History size={15} /> Historique ({closed.length})
        </button>
      </div>

      {tab === 'AGENDA' ? (
        <>
          <div className="card" style={{ padding: 14, marginBottom: 16 }}>
            <label style={{ display: 'block', maxWidth: 280 }}>Période
              <select className="table-input" value={dateFilter} onChange={event => setDateFilter(event.target.value as DateFilter)}>
                <option value="TOUS">Toutes les dates</option>
                <option value="A_VENIR">À venir</option>
                <option value="AUJOURDHUI">Aujourd’hui</option>
                <option value="PASSES">Date dépassée</option>
              </select>
            </label>
          </div>
          {agenda.length > 0
            ? <div style={gridStyle}>{agenda.map(renderCard)}</div>
            : emptyState(planned.length === 0 ? 'Aucun rendez-vous à faire.' : 'Aucun rendez-vous pour cette période.')}
        </>
      ) : (
        <>
          <div className="card" style={{ padding: 14, display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
            <label style={{ flex: '2 1 240px' }}>Recherche
              <span style={{ position: 'relative', display: 'block' }}>
                <Search size={15} style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)' }} />
                <input className="table-input" value={query} onChange={event => setQuery(event.target.value)} placeholder="Prospect, téléphone, lieu, compte rendu…" style={{ paddingLeft: 34 }} />
              </span>
            </label>
            <label style={{ flex: '1 1 200px' }}>Résultat
              <select className="table-input" value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
                <option value="TOUS">Tous ({closed.length})</option>
                {closedStatuses.map(status => <option key={status} value={status}>{status} ({closed.filter(item => item.status === status).length})</option>)}
              </select>
            </label>
          </div>
          {historyByMonth.map(([month, appointments]) => (
            <section key={month} style={{ marginBottom: 22 }}>
              <h2 style={{ margin: '0 0 10px', fontSize: 16 }}>{month} ({appointments.length})</h2>
              <div style={gridStyle}>{appointments.map(renderCard)}</div>
            </section>
          ))}
          {historyByMonth.length === 0 && emptyState(closed.length === 0 ? 'Aucun rendez-vous terminé pour le moment.' : 'Aucun rendez-vous ne correspond à la recherche.')}
        </>
      )}
    </div>
  );
}
