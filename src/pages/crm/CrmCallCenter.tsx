import { useMemo, useState } from 'react';
import { CalendarPlus, Clock3, Phone, PhoneCall, PhoneOff, Plus, Search } from 'lucide-react';
import toast from 'react-hot-toast';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '../../context/AuthContext';
import { useAppContext, type Prospect, type ProspectActivity, type ProspectFollowUp } from '../../context/AppContext';

type ModalMode = 'CALL' | 'FOLLOW_UP' | 'APPOINTMENT' | null;
type CallOutcome = 'Répondu' | 'Sans réponse' | 'Occupé' | 'Numéro invalide' | 'Refus';

const localDateTimeValue = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export function CrmCallCenter() {
  const { currentUser } = useAuth();
  const {
    prospects, prospectActivities, prospectFollowUps, crmAppointments, users,
    addProspectActivity, addProspectFollowUp, updateProspectFollowUp, updateProspect, addCrmAppointment, updateCrmAppointment,
  } = useAppContext();
  const [query, setQuery] = useState('');
  const [selectedProspectId, setSelectedProspectId] = useState<string | null>(null);
  const [mode, setMode] = useState<ModalMode>(null);
  const [outcome, setOutcome] = useState<CallOutcome>('Répondu');
  const [callDuration, setCallDuration] = useState(0);
  const [note, setNote] = useState('');
  const [followUpDate, setFollowUpDate] = useState(new Date().toISOString().slice(0, 10));
  const [followUpTime, setFollowUpTime] = useState('09:00');
  const [priority, setPriority] = useState<ProspectFollowUp['priority']>('Moyenne');
  const [appointmentDate, setAppointmentDate] = useState(() => localDateTimeValue(new Date(Date.now() + 60 * 60 * 1000)));
  const [appointmentDuration, setAppointmentDuration] = useState(30);
  const [saving, setSaving] = useState(false);

  const selectedProspect = prospects.find(prospect => prospect.id === selectedProspectId);
  const activeAppointments = useMemo(
    () => crmAppointments.filter(appointment => appointment.status === 'Planifié'),
    [crmAppointments],
  );
  const filteredProspects = useMemo(() => {
    const text = query.trim().toLowerCase();
    return prospects.filter(prospect => prospect.status !== 'Converti' && prospect.status !== 'Perdu')
      .filter(prospect => !text || [prospect.name, prospect.company, prospect.phone, prospect.prospectNumber]
        .some(value => value?.toLowerCase().includes(text)))
      .sort((a, b) => {
        const nextA = prospectFollowUps.find(item => item.prospectId === a.id && item.status === 'En attente')?.date || '9999-12-31';
        const nextB = prospectFollowUps.find(item => item.prospectId === b.id && item.status === 'En attente')?.date || '9999-12-31';
        return nextA.localeCompare(nextB) || a.name.localeCompare(b.name);
      });
  }, [prospects, prospectFollowUps, query]);

  const openModal = (prospect: Prospect, nextMode: Exclude<ModalMode, null>) => {
    setSelectedProspectId(prospect.id);
    setMode(nextMode);
    setNote('');
    setOutcome('Répondu');
    setCallDuration(0);
    setFollowUpDate(new Date().toISOString().slice(0, 10));
    setFollowUpTime('09:00');
    setAppointmentDate(localDateTimeValue(new Date(Date.now() + 60 * 60 * 1000)));
    setAppointmentDuration(30);
  };

  const closeModal = () => {
    setMode(null);
    setSelectedProspectId(null);
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedProspect || !currentUser || saving) return;
    setSaving(true);
    try {
      if (mode === 'CALL') {
        const activity: ProspectActivity = {
          id: uuidv4(),
          prospectId: selectedProspect.id,
          type: 'Appel',
          description: note.trim() || undefined,
          date: new Date().toISOString(),
          createdBy: currentUser.id,
          outcome,
          durationSeconds: Math.max(0, Math.round(callDuration * 60)),
        };
        await addProspectActivity(activity);
        toast.success('Appel ajouté à l’historique.');
      } else if (mode === 'FOLLOW_UP') {
        const scheduledFollowUp = new Date(`${followUpDate}T${followUpTime}`);
        if (Number.isNaN(scheduledFollowUp.getTime()) || scheduledFollowUp.getTime() <= Date.now()) {
          toast.error('Choisissez une date et une heure futures pour le rappel.');
          return;
        }
        const followUp: ProspectFollowUp = {
          id: uuidv4(),
          prospectId: selectedProspect.id,
          date: followUpDate,
          time: followUpTime,
          priority,
          observation: note.trim() || undefined,
          status: 'En attente',
          type: 'Appel',
          assignedTo: currentUser.id,
        };
        await addProspectFollowUp(followUp);
        toast.success('Rappel programmé.');
      } else if (mode === 'APPOINTMENT') {
        const scheduledAt = new Date(appointmentDate);
        if (Number.isNaN(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now()) {
          toast.error('Choisissez une date et une heure futures.');
          return;
        }
        if (!Number.isInteger(appointmentDuration) || appointmentDuration < 5 || appointmentDuration > 480) {
          toast.error('La durée doit être comprise entre 5 et 480 minutes.');
          return;
        }
        await addCrmAppointment({
          id: uuidv4(),
          prospectId: selectedProspect.id,
          scheduledAt: scheduledAt.toISOString(),
          durationMinutes: appointmentDuration,
          // Aucun utilisateur choisi : le RDV est transmis au module Rendez-vous,
          // visible par tous ceux qui y ont accès.
          assignedTo: undefined,
          createdBy: currentUser.id,
          status: 'Planifié',
          resultNotes: note.trim() || undefined,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await updateProspect(selectedProspect.id, { status: 'Rendez-vous' });
        toast.success('Rendez-vous programmé.');
      }
      closeModal();
    } catch (error) {
      console.error('Erreur enregistrement Call Center:', error);
      toast.error('Impossible d’enregistrer cette action.');
    } finally {
      setSaving(false);
    }
  };

  const cancelAppointment = async (prospect: Prospect) => {
    const appointment = activeAppointments
      .filter(item => item.prospectId === prospect.id)
      .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))[0];
    if (!appointment) {
      openModal(prospect, 'APPOINTMENT');
      return;
    }
    if (!window.confirm(`Annuler le rendez-vous de ${prospect.name} ?`)) return;
    try {
      await updateCrmAppointment(appointment.id, { status: 'Annulé' });
      toast.success('Rendez-vous annulé.');
    } catch (error) {
      console.error('Erreur annulation rendez-vous:', error);
      toast.error('Impossible d’annuler le rendez-vous.');
    }
  };

  const closeFollowUp = async (followUp: ProspectFollowUp, status: ProspectFollowUp['status']) => {
    try {
      await updateProspectFollowUp(followUp.id, { status });
      toast.success(status === 'Terminée' ? 'Rappel marqué comme effectué.' : 'Rappel annulé.');
    } catch (error) {
      console.error('Erreur mise à jour rappel:', error);
      toast.error('Impossible de mettre à jour ce rappel.');
    }
  };

  const pendingFollowUps = prospectFollowUps.filter(item => item.status === 'En attente');
  const assignedCallCenterName = (id?: string) => users.find(user => user.id === id)?.name || 'Call Center';

  return (
    <div className="dashboard">
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ margin: 0 }}>Call Center</h1>
        <p style={{ margin: '6px 0 0', color: 'var(--color-text-muted)' }}>
          Appelez les prospects de l’entreprise, consignez les résultats et organisez les rappels.
        </p>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 18 }}>
        <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Prospects à traiter</div><strong style={{ fontSize: 24 }}>{filteredProspects.length}</strong></div>
        <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Relances en attente</div><strong style={{ fontSize: 24 }}>{pendingFollowUps.length}</strong></div>
        <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Rendez-vous programmés</div><strong style={{ fontSize: 24 }}>{activeAppointments.length}</strong></div>
      </div>

      <div className="card" style={{ padding: 14, marginBottom: 16, position: 'relative' }}>
        <Search size={16} style={{ position: 'absolute', left: 25, top: 26, color: 'var(--color-text-muted)' }} />
        <input className="table-input" value={query} onChange={event => setQuery(event.target.value)} placeholder="Rechercher un prospect…" style={{ paddingLeft: 36 }} />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14 }}>
        {filteredProspects.map(prospect => {
          const history = prospectActivities
            .filter(activity => activity.prospectId === prospect.id)
            .sort((a, b) => b.date.localeCompare(a.date));
          const nextFollowUp = pendingFollowUps
            .filter(item => item.prospectId === prospect.id)
            .sort((a, b) => `${a.date} ${a.time || ''}`.localeCompare(`${b.date} ${b.time || ''}`))[0];
          const appointment = activeAppointments
            .filter(item => item.prospectId === prospect.id)
            .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))[0];
          const isFavorableForAppointment = ['Élevé', 'Très élevé'].includes(prospect.interestLevel);
          return (
            <article key={prospect.id} className="card" style={{ padding: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
                <div>
                  <strong style={{ fontSize: 17 }}>{prospect.name}</strong>
                  <div style={{ color: 'var(--color-text-muted)', fontSize: 13 }}>{prospect.company || prospect.prospectNumber}</div>
                </div>
                <span style={{ borderRadius: 20, padding: '4px 9px', background: '#EFF6FF', color: '#1D4ED8', fontSize: 12 }}>{prospect.interestLevel}</span>
              </div>

              <div style={{ margin: '14px 0', display: 'flex', flexDirection: 'column', gap: 6, fontSize: 14 }}>
                <div>
                  {prospect.phone
                    ? <a href={`tel:${prospect.phone.replace(/[^\d+*#,;]/g, '')}`} style={{ color: 'var(--color-primary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}><Phone size={15} />{prospect.phone}</a>
                    : <span style={{ color: 'var(--color-error)' }}>Aucun numéro enregistré</span>}
                </div>
                {prospect.email && <div>{prospect.email}</div>}
                <div>Statut : <strong>{prospect.status}</strong></div>
                {nextFollowUp && (
                  <div style={{ color: '#B45309', display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                    <Clock3 size={14} />Rappel : {nextFollowUp.date} {nextFollowUp.time || ''}
                    <button type="button" className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => void closeFollowUp(nextFollowUp, 'Terminée')}>Fait</button>
                    <button type="button" className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => void closeFollowUp(nextFollowUp, 'Annulée')}>Annuler</button>
                  </div>
                )}
                {appointment && <div style={{ color: '#6D28D9', display: 'flex', alignItems: 'center', gap: 5 }}><CalendarPlus size={14} />RDV : {new Date(appointment.scheduledAt).toLocaleString('fr-FR')}</div>}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', borderTop: '1px solid var(--color-border)', paddingTop: 12 }}>
                <button type="button" className="btn btn-primary" disabled={!prospect.phone} onClick={() => prospect.phone && window.location.assign(`tel:${prospect.phone.replace(/[^\d+*#,;]/g, '')}`)} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <PhoneCall size={15} /> Appeler
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => openModal(prospect, 'CALL')}>Consigner l’appel</button>
                <button type="button" className="btn btn-secondary" onClick={() => openModal(prospect, 'FOLLOW_UP')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <Plus size={15} /> Relance
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(appointment)}
                  disabled={!isFavorableForAppointment && !appointment}
                  onClick={() => void cancelAppointment(prospect)}
                  className={appointment ? 'btn btn-primary' : 'btn btn-secondary'}
                  style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}
                  title={!isFavorableForAppointment && !appointment ? 'Le niveau d’intérêt doit être Élevé ou Très élevé.' : undefined}
                >
                  {appointment ? <PhoneOff size={15} /> : <CalendarPlus size={15} />}
                  {appointment ? 'Annuler le RDV' : isFavorableForAppointment ? 'Programmer un RDV' : 'Prospect à qualifier'}
                </button>
              </div>

              {history.length > 0 && (
                <details style={{ marginTop: 12 }}>
                  <summary style={{ cursor: 'pointer', color: 'var(--color-primary)', fontSize: 13 }}>Historique des appels ({history.filter(item => item.type === 'Appel').length})</summary>
                  <div style={{ marginTop: 8, display: 'grid', gap: 7 }}>
                    {history.filter(item => item.type === 'Appel').slice(0, 4).map(activity => (
                      <div key={activity.id} style={{ borderLeft: '2px solid var(--color-border)', paddingLeft: 9, fontSize: 12 }}>
                        <strong>{new Date(activity.date).toLocaleString('fr-FR')} · {activity.outcome || 'Appel'}</strong>
                        <div style={{ color: 'var(--color-text-muted)' }}>{activity.description || 'Aucune note'}</div>
                        {activity.createdBy && <small>{assignedCallCenterName(activity.createdBy)}</small>}
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </article>
          );
        })}
        {filteredProspects.length === 0 && <div className="card" style={{ padding: 32, textAlign: 'center', color: 'var(--color-text-muted)' }}>Aucun prospect à traiter.</div>}
      </div>

      {mode && selectedProspect && (
        <div role="presentation" onClick={closeModal} style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,.45)', display: 'grid', placeItems: 'center', padding: 16 }}>
          <form className="card" onSubmit={handleSave} onClick={event => event.stopPropagation()} style={{ width: 'min(560px, 100%)', maxHeight: '90vh', overflowY: 'auto', padding: 22 }}>
            <h2 style={{ marginTop: 0 }}>
              {mode === 'CALL' ? 'Consigner un appel' : mode === 'FOLLOW_UP' ? 'Programmer une relance' : 'Programmer un rendez-vous'}
            </h2>
            <p style={{ color: 'var(--color-text-muted)' }}>{selectedProspect.name} · {selectedProspect.phone || 'sans numéro'}</p>

            {mode === 'CALL' && (
              <>
                <label>Résultat de l’appel
                  <select className="table-input" value={outcome} onChange={event => setOutcome(event.target.value as CallOutcome)}>
                    {['Répondu', 'Sans réponse', 'Occupé', 'Numéro invalide', 'Refus'].map(value => <option key={value}>{value}</option>)}
                  </select>
                </label>
                <label style={{ display: 'block', marginTop: 12 }}>Durée (minutes)
                  <input className="table-input" type="number" min="0" value={callDuration} onChange={event => setCallDuration(Number(event.target.value) || 0)} />
                </label>
              </>
            )}

            {mode === 'FOLLOW_UP' && (
              <div className="responsive-form-grid crm-callcenter-fields">
                <label>Date
                  <input className="table-input" type="date" required value={followUpDate} onChange={event => setFollowUpDate(event.target.value)} />
                </label>
                <label>Heure
                  <input className="table-input" type="time" required value={followUpTime} onChange={event => setFollowUpTime(event.target.value)} />
                </label>
                <label>Priorité
                  <select className="table-input" value={priority} onChange={event => setPriority(event.target.value as ProspectFollowUp['priority'])}>
                    {['Basse', 'Moyenne', 'Haute', 'Urgente'].map(value => <option key={value}>{value}</option>)}
                  </select>
                </label>
              </div>
            )}

            {mode === 'APPOINTMENT' && (
              <div className="responsive-form-grid crm-callcenter-fields">
                <label>Date et heure
                  <input className="table-input" type="datetime-local" required value={appointmentDate} onChange={event => setAppointmentDate(event.target.value)} />
                </label>
                <label>Durée (minutes)
                  <input className="table-input" type="number" min="5" max="480" step="5" required value={appointmentDuration} onChange={event => setAppointmentDuration(Number(event.target.value))} />
                </label>
              </div>
            )}

            <label style={{ display: 'block', marginTop: 12 }}>Note
              <textarea className="table-input" rows={3} value={note} onChange={event => setNote(event.target.value)} placeholder={mode === 'CALL' ? 'Compte rendu de la conversation…' : 'Informations utiles…'} />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button type="button" className="btn btn-secondary" onClick={closeModal}>Annuler</button>
              <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Enregistrement…' : 'Enregistrer'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
