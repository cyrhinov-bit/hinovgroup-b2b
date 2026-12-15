import { useMemo, useState } from 'react';
import { CalendarCheck2, CalendarClock, CalendarX2, MapPin, Phone } from 'lucide-react';
import toast from 'react-hot-toast';
import { useAppContext, type ProspectAppointment } from '../../context/AppContext';

type DateFilter = 'TOUS' | 'A_VENIR' | 'AUJOURDHUI' | 'PASSES';
const appointmentStatuses: ProspectAppointment['status'][] = ['Planifié', 'Effectué', 'Annulé', 'Non honoré'];

export function CrmAppointments() {
  const { crmAppointments, prospects, users, updateCrmAppointment } = useAppContext();
  const [statusFilter, setStatusFilter] = useState('Planifié');
  const [dateFilter, setDateFilter] = useState<DateFilter>('TOUS');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);

  const filteredAppointments = useMemo(() => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    return crmAppointments
      .filter(appointment => statusFilter === 'TOUS' || appointment.status === statusFilter)
      .filter(appointment => {
        const appointmentDay = appointment.scheduledAt.slice(0, 10);
        if (dateFilter === 'AUJOURDHUI') return appointmentDay === today;
        if (dateFilter === 'A_VENIR') return appointment.scheduledAt >= now.toISOString();
        if (dateFilter === 'PASSES') return appointment.scheduledAt < now.toISOString();
        return true;
      })
      .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  }, [crmAppointments, statusFilter, dateFilter]);

  const setStatus = async (appointment: ProspectAppointment, status: ProspectAppointment['status']) => {
    setSavingId(appointment.id);
    try {
      await updateCrmAppointment(appointment.id, {
        status,
        resultNotes: notes[appointment.id]?.trim() || appointment.resultNotes,
      });
      toast.success(status === 'Effectué' ? 'Rendez-vous marqué comme effectué.' : `Rendez-vous marqué « ${status.toLowerCase()} ».`);
    } catch (error) {
      console.error('Erreur mise à jour rendez-vous:', error);
      toast.error('Impossible de mettre à jour le rendez-vous.');
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="dashboard">
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ margin: 0 }}>Rendez-vous</h1>
        <p style={{ margin: '6px 0 0', color: 'var(--color-text-muted)' }}>
          Consultez l’agenda des prospects et consignez le résultat de chaque rencontre.
        </p>
      </div>

      <div className="card" style={{ padding: 14, display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <label style={{ flex: '1 1 200px' }}>Statut
          <select className="table-input" value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
            <option value="TOUS">Tous les statuts</option>
            {appointmentStatuses.map(status => <option key={status} value={status}>{status}</option>)}
          </select>
        </label>
        <label style={{ flex: '1 1 200px' }}>Période
          <select className="table-input" value={dateFilter} onChange={event => setDateFilter(event.target.value as DateFilter)}>
            <option value="TOUS">Toutes les dates</option>
            <option value="A_VENIR">À venir</option>
            <option value="AUJOURDHUI">Aujourd’hui</option>
            <option value="PASSES">Passés</option>
          </select>
        </label>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 14 }}>
        {filteredAppointments.map(appointment => {
          const prospect = prospects.find(item => item.id === appointment.prospectId);
          if (!prospect) return null;
          const plannerName = users.find(user => user.id === appointment.createdBy)?.name || 'Call Center';
          const isSaving = savingId === appointment.id;
          return (
            <article key={appointment.id} className="card" style={{ padding: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
                <div style={{ minWidth: 240 }}>
                  <strong style={{ fontSize: 17 }}>{prospect.name}</strong>
                  {prospect.company && <div style={{ color: 'var(--color-text-muted)' }}>{prospect.company}</div>}
                  <div style={{ display: 'flex', gap: 7, alignItems: 'center', marginTop: 10 }}>
                    <CalendarClock size={16} color="var(--color-primary)" />
                    <strong>{new Date(appointment.scheduledAt).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })}</strong>
                    <span style={{ color: 'var(--color-text-muted)' }}>· {appointment.durationMinutes} min</span>
                  </div>
                  {(appointment.location || prospect.city) && (
                    <div style={{ display: 'flex', gap: 7, alignItems: 'center', marginTop: 5, fontWeight: appointment.location ? 600 : 400, color: appointment.location ? 'inherit' : 'var(--color-text-muted)' }}>
                      <MapPin size={14} />{appointment.location || prospect.city}
                    </div>
                  )}
                  {prospect.phone && <a href={`tel:${prospect.phone.replace(/[^\d+*#,;]/g, '')}`} style={{ display: 'inline-flex', gap: 7, alignItems: 'center', marginTop: 6 }}><Phone size={14} />{prospect.phone}</a>}
                </div>
                <span style={{ alignSelf: 'flex-start', borderRadius: 18, padding: '5px 11px', background: appointment.status === 'Effectué' ? '#ECFDF5' : appointment.status === 'Planifié' ? '#EFF6FF' : '#F1F5F9', color: appointment.status === 'Effectué' ? '#047857' : '#334155', fontWeight: 600, fontSize: 13 }}>
                  {appointment.status}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                <span style={{ borderRadius: 20, padding: '3px 9px', background: '#EDE9FE', color: '#6D28D9', fontSize: 12, fontWeight: 600 }}>Planifié par {plannerName}</span>
                <span style={{ borderRadius: 20, padding: '3px 9px', background: '#F1F5F9', color: '#334155', fontSize: 12 }}>Intérêt : {prospect.interestLevel}</span>
              </div>
              <label style={{ display: 'block', marginTop: 12 }}>Compte rendu
                <textarea
                  className="table-input"
                  rows={2}
                  disabled={appointment.status !== 'Planifié'}
                  value={notes[appointment.id] ?? appointment.resultNotes ?? ''}
                  onChange={event => setNotes({ ...notes, [appointment.id]: event.target.value })}
                  placeholder="Résultat, suites à donner…"
                />
              </label>
              {appointment.status === 'Planifié' && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                  <button type="button" className="btn btn-primary" disabled={isSaving} onClick={() => void setStatus(appointment, 'Effectué')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <CalendarCheck2 size={15} /> Rendez-vous effectué
                  </button>
                  <button type="button" className="btn btn-secondary" disabled={isSaving} onClick={() => void setStatus(appointment, 'Non honoré')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <CalendarX2 size={15} /> Non honoré
                  </button>
                  <button type="button" className="btn btn-secondary" disabled={isSaving} onClick={() => void setStatus(appointment, 'Annulé')}>Annuler</button>
                </div>
              )}
              {appointment.status !== 'Planifié' && appointment.resultNotes && (
                <div style={{ marginTop: 8, color: 'var(--color-text-muted)', fontSize: 13 }}>Compte rendu enregistré : {appointment.resultNotes}</div>
              )}
            </article>
          );
        })}
        {filteredAppointments.length === 0 && (
          <div className="card" style={{ padding: 32, textAlign: 'center', color: 'var(--color-text-muted)', gridColumn: '1 / -1' }}>
            Aucun rendez-vous ne correspond aux filtres.
          </div>
        )}
      </div>
    </div>
  );
}
