import { useEffect, useMemo, useState } from 'react';
import { CalendarPlus, Clock3, History, Phone, PhoneCall, PhoneOff, Plus, Search } from 'lucide-react';
import toast from 'react-hot-toast';
import { v4 as uuidv4 } from 'uuid';
import { useAuth } from '../../context/AuthContext';
import { useAppContext, type Prospect, type ProspectActivity, type ProspectFollowUp } from '../../context/AppContext';

type ModalMode = 'CALL' | 'FOLLOW_UP' | 'APPOINTMENT' | null;
type CallOutcome = 'Répondu' | 'Sans réponse' | 'Occupé' | 'Numéro invalide' | 'Refus';

type View = 'PROSPECTS' | 'HISTORY';
type HistoryPeriod = 'AUJOURDHUI' | '7J' | '30J' | 'TOUT';

const callOutcomes: CallOutcome[] = ['Répondu', 'Sans réponse', 'Occupé', 'Numéro invalide', 'Refus'];
const outcomeColors: Record<string, { background: string; color: string }> = {
  'Répondu': { background: '#ECFDF5', color: '#047857' },
  'Sans réponse': { background: '#FEF3C7', color: '#B45309' },
  'Occupé': { background: '#FFF7ED', color: '#C2410C' },
  'Numéro invalide': { background: '#FEF2F2', color: '#B91C1C' },
  'Refus': { background: '#F1F5F9', color: '#475569' },
};
const badge: React.CSSProperties = { borderRadius: 20, padding: '3px 9px', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' };
const dialableNumber = (phone?: string) => (phone || '').replace(/[^\d+*#,;]/g, '');
const formatDuration = (seconds?: number) => {
  const total = Math.max(0, Math.round(seconds || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
};

// Lance l'appel via l'application téléphone du système (mobile : composeur ;
// Windows : Lien avec Windows / Teams / Skype selon l'application associée à tel:).
const dial = (phone: string) => {
  const electronApi = (window as unknown as { electron?: { openExternal?: (url: string) => Promise<void> } }).electron;
  if (electronApi?.openExternal) {
    void electronApi.openExternal(`tel:${phone}`).catch(() => toast.error('Aucune application téléphone n’est associée aux appels sur ce poste.'));
    return;
  }
  const link = document.createElement('a');
  link.href = `tel:${phone}`;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
};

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
  const [appointmentLocation, setAppointmentLocation] = useState('');
  const [saving, setSaving] = useState(false);
  const [view, setView] = useState<View>('PROSPECTS');
  const [callStartedAt, setCallStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const [historyQuery, setHistoryQuery] = useState('');
  const [historyPeriod, setHistoryPeriod] = useState<HistoryPeriod>('7J');
  const [historyOutcome, setHistoryOutcome] = useState('TOUS');
  const [historyProspectId, setHistoryProspectId] = useState<string | null>(null);
  const [historyMine, setHistoryMine] = useState(false);

  // Chronomètre de l'appel en cours.
  useEffect(() => {
    if (!callStartedAt) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [callStartedAt]);
  const elapsedSeconds = callStartedAt ? Math.max(0, Math.round((now - callStartedAt) / 1000)) : 0;

  const selectedProspect = prospects.find(prospect => prospect.id === selectedProspectId);
  const activeAppointments = useMemo(
    () => crmAppointments.filter(appointment => appointment.status === 'Planifié'),
    [crmAppointments],
  );
  const filteredProspects = useMemo(() => {
    const text = query.trim().toLowerCase();
    // Seuls les prospects transmis par leur propriétaire (« Affecter au Call Center »).
    return prospects.filter(prospect => Boolean(prospect.sentToCallCenterAt))
      .filter(prospect => prospect.status !== 'Converti' && prospect.status !== 'Perdu')
      .filter(prospect => !text || [prospect.name, prospect.company, prospect.phone, prospect.prospectNumber]
        .some(value => value?.toLowerCase().includes(text)))
      .sort((a, b) => {
        const nextDate = (prospect: Prospect) => [
          prospect.callbackDate,
          ...prospectFollowUps.filter(item => item.prospectId === prospect.id && item.status === 'En attente').map(item => item.date),
        ].filter(Boolean).sort()[0] || '9999-12-31';
        const nextA = nextDate(a);
        const nextB = nextDate(b);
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
    // Lieu proposé par défaut : l'adresse connue du prospect.
    setAppointmentLocation([prospect.address, prospect.city].filter(Boolean).join(', '));
  };

  const closeModal = () => {
    setMode(null);
    setSelectedProspectId(null);
    setCallStartedAt(null);
  };

  // Bouton téléphone : compose le numéro et ouvre la fiche d'appel avec un chronomètre.
  const startCall = (prospect: Prospect) => {
    const number = dialableNumber(prospect.phone);
    if (!number) {
      toast.error('Aucun numéro enregistré pour ce prospect.');
      return;
    }
    openModal(prospect, 'CALL');
    const startedAt = Date.now();
    setNow(startedAt);
    setCallStartedAt(startedAt);
    dial(number);
  };

  const hangUp = () => {
    if (!callStartedAt) return;
    setCallDuration(Math.round((elapsedSeconds / 60) * 10) / 10);
    setCallStartedAt(null);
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
          // Appel lancé depuis le bouton téléphone : durée mesurée par le chronomètre.
          durationSeconds: callStartedAt ? elapsedSeconds : Math.max(0, Math.round(callDuration * 60)),
        };
        await addProspectActivity(activity);
        toast.success('Appel ajouté à l’historique.');
        // « Enregistrer et programmer un RDV » : enchaîne sur la fiche rendez-vous.
        if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('data-next') === 'APPOINTMENT') {
          openModal(selectedProspect, 'APPOINTMENT');
          setCallStartedAt(null);
          return;
        }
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
        if (!appointmentLocation.trim()) {
          toast.error('Indiquez le lieu du rendez-vous.');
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
          location: appointmentLocation.trim(),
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

  const callHistory = useMemo(() => {
    const text = historyQuery.trim().toLowerCase();
    const since = (() => {
      const date = new Date();
      if (historyPeriod === 'AUJOURDHUI') { date.setHours(0, 0, 0, 0); return date.getTime(); }
      if (historyPeriod === '7J') return date.getTime() - 7 * 86400000;
      if (historyPeriod === '30J') return date.getTime() - 30 * 86400000;
      return 0;
    })();
    return prospectActivities
      .filter(activity => activity.type === 'Appel')
      .filter(activity => new Date(activity.date).getTime() >= since)
      .filter(activity => !historyProspectId || activity.prospectId === historyProspectId)
      .filter(activity => historyOutcome === 'TOUS' || activity.outcome === historyOutcome)
      .filter(activity => !historyMine || activity.createdBy === currentUser?.id)
      .filter(activity => {
        if (!text) return true;
        const prospect = prospects.find(item => item.id === activity.prospectId);
        return [prospect?.name, prospect?.company, prospect?.phone, activity.description]
          .some(value => value?.toLowerCase().includes(text));
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [prospectActivities, prospects, historyQuery, historyPeriod, historyOutcome, historyProspectId, historyMine, currentUser]);
  const answeredCalls = callHistory.filter(activity => activity.outcome === 'Répondu').length;
  const totalCallSeconds = callHistory.reduce((sum, activity) => sum + (activity.durationSeconds || 0), 0);

  const showProspectHistory = (prospect: Prospect) => {
    setHistoryProspectId(prospect.id);
    setHistoryPeriod('TOUT');
    setHistoryOutcome('TOUS');
    setHistoryQuery('');
    setView('HISTORY');
  };

  return (
    <div className="dashboard">
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ margin: 0 }}>Call Center</h1>
        <p style={{ margin: '6px 0 0', color: 'var(--color-text-muted)' }}>
          Appelez les prospects transmis par les commerciaux et responsables, consignez les résultats et organisez les rappels.
        </p>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 18 }}>
        <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Prospects à traiter</div><strong style={{ fontSize: 24 }}>{filteredProspects.length}</strong></div>
        <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Relances en attente</div><strong style={{ fontSize: 24 }}>{pendingFollowUps.length}</strong></div>
        <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Rendez-vous programmés</div><strong style={{ fontSize: 24 }}>{activeAppointments.length}</strong></div>
      </div>

      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        <button type="button" className={view === 'PROSPECTS' ? 'btn btn-primary' : 'btn btn-secondary'} onClick={() => setView('PROSPECTS')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <PhoneCall size={15} /> Prospects à appeler
        </button>
        <button type="button" className={view === 'HISTORY' ? 'btn btn-primary' : 'btn btn-secondary'} onClick={() => { setHistoryProspectId(null); setView('HISTORY'); }} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <History size={15} /> Historique des appels
        </button>
      </div>

      {view === 'HISTORY' && (
        <>
          <div className="card" style={{ padding: 14, marginBottom: 16, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div style={{ position: 'relative', flex: '1 1 240px' }}>
              <Search size={16} style={{ position: 'absolute', left: 10, top: 12, color: 'var(--color-text-muted)' }} />
              <input className="table-input" value={historyQuery} onChange={event => setHistoryQuery(event.target.value)} placeholder="Prospect, téléphone, note…" style={{ paddingLeft: 34 }} />
            </div>
            <select className="table-input" value={historyPeriod} onChange={event => setHistoryPeriod(event.target.value as HistoryPeriod)} style={{ flex: '0 1 180px' }}>
              <option value="AUJOURDHUI">Aujourd’hui</option>
              <option value="7J">7 derniers jours</option>
              <option value="30J">30 derniers jours</option>
              <option value="TOUT">Tout l’historique</option>
            </select>
            <select className="table-input" value={historyOutcome} onChange={event => setHistoryOutcome(event.target.value)} style={{ flex: '0 1 180px' }}>
              <option value="TOUS">Tous les résultats</option>
              {callOutcomes.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={historyMine} onChange={event => setHistoryMine(event.target.checked)} /> Mes appels
            </label>
          </div>

          {historyProspectId && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
              <span style={{ ...badge, background: '#EFF6FF', color: '#1D4ED8' }}>
                Prospect : {prospects.find(item => item.id === historyProspectId)?.name || '—'}
              </span>
              <button type="button" className="btn btn-secondary" style={{ padding: '2px 10px', fontSize: 12 }} onClick={() => setHistoryProspectId(null)}>Tous les prospects</button>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 16 }}>
            <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Appels</div><strong style={{ fontSize: 24 }}>{callHistory.length}</strong></div>
            <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Répondus</div><strong style={{ fontSize: 24 }}>{answeredCalls}</strong></div>
            <div className="card" style={{ padding: 16 }}><div style={{ color: 'var(--color-text-muted)' }}>Temps d’appel</div><strong style={{ fontSize: 24 }}>{formatDuration(totalCallSeconds)}</strong></div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 14 }}>
            {callHistory.map(activity => {
              const prospect = prospects.find(item => item.id === activity.prospectId);
              const colors = outcomeColors[activity.outcome || ''] || { background: '#F1F5F9', color: '#334155' };
              return (
                <article key={activity.id} className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start' }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{prospect?.name || 'Prospect indisponible'}</strong>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: 12 }}>{prospect?.company || prospect?.prospectNumber || ''}</div>
                    </div>
                    <span style={{ ...badge, ...colors }}>{activity.outcome || 'Appel'}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <span style={{ ...badge, background: '#F8FAFC', color: '#475569', display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                      <Clock3 size={12} />{new Date(activity.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}
                    </span>
                    <span style={{ ...badge, background: '#EFF6FF', color: '#1D4ED8' }}>Durée {formatDuration(activity.durationSeconds)}</span>
                    <span style={{ ...badge, background: '#EDE9FE', color: '#6D28D9' }}>{assignedCallCenterName(activity.createdBy)}</span>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>{activity.description || 'Aucune note'}</div>
                  {prospect?.phone && (
                    <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 8, marginTop: 'auto' }}>
                      <button type="button" className="btn btn-secondary" onClick={() => startCall(prospect)} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                        <Phone size={14} /> Rappeler {prospect.phone}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
            {callHistory.length === 0 && (
              <div className="card" style={{ padding: 32, textAlign: 'center', color: 'var(--color-text-muted)', gridColumn: '1 / -1' }}>Aucun appel sur cette période.</div>
            )}
          </div>
        </>
      )}

      {view === 'PROSPECTS' && (
      <>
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
          return (
            <article key={prospect.id} className="card" style={{ padding: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
                <div>
                  <strong style={{ fontSize: 17 }}>{prospect.name}</strong>
                  <div style={{ color: 'var(--color-text-muted)', fontSize: 13 }}>{prospect.company || prospect.prospectNumber}</div>
                </div>
                <span style={{ borderRadius: 20, padding: '4px 9px', background: '#EFF6FF', color: '#1D4ED8', fontSize: 12, whiteSpace: 'nowrap' }}>{prospect.interestLevel}</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                <span style={{ borderRadius: 20, padding: '3px 9px', background: '#F1F5F9', color: '#334155', fontSize: 12, fontWeight: 600 }}>{prospect.status}</span>
                {prospect.callbackDate && (
                  <span style={{ borderRadius: 20, padding: '3px 9px', background: '#FEF3C7', color: '#B45309', fontSize: 12, fontWeight: 600 }}>
                    À rappeler le {new Date(`${prospect.callbackDate}T00:00:00`).toLocaleDateString('fr-FR')}
                  </span>
                )}
                <span style={{ borderRadius: 20, padding: '3px 9px', background: '#F8FAFC', color: '#475569', fontSize: 12 }}>
                  Transmis par {assignedCallCenterName(prospect.responsibleId || prospect.commercialId)}
                </span>
              </div>

              <div style={{ margin: '14px 0', display: 'flex', flexDirection: 'column', gap: 6, fontSize: 14 }}>
                <div>
                  {prospect.phone
                    ? <button type="button" onClick={() => startCall(prospect)} style={{ border: 0, background: 'none', padding: 0, cursor: 'pointer', color: 'var(--color-primary)', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 14 }}><Phone size={15} />{prospect.phone}</button>
                    : <span style={{ color: 'var(--color-error)' }}>Aucun numéro enregistré</span>}
                </div>
                {prospect.email && <div>{prospect.email}</div>}
                {nextFollowUp && (
                  <div style={{ color: '#B45309', display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                    <Clock3 size={14} />Rappel : {nextFollowUp.date} {nextFollowUp.time || ''}
                    <button type="button" className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => void closeFollowUp(nextFollowUp, 'Terminée')}>Fait</button>
                    <button type="button" className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: 12 }} onClick={() => void closeFollowUp(nextFollowUp, 'Annulée')}>Annuler</button>
                  </div>
                )}
                {appointment && <div style={{ color: '#6D28D9', display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}><CalendarPlus size={14} />RDV : {new Date(appointment.scheduledAt).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })}{appointment.location ? ` · ${appointment.location}` : ''}</div>}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', borderTop: '1px solid var(--color-border)', paddingTop: 12 }}>
                <button type="button" className="btn btn-primary" disabled={!prospect.phone} onClick={() => startCall(prospect)} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <PhoneCall size={15} /> Appeler
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => openModal(prospect, 'CALL')}>Consigner l’appel</button>
                <button type="button" className="btn btn-secondary" onClick={() => openModal(prospect, 'FOLLOW_UP')} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <Plus size={15} /> Relance
                </button>
                {/* Programmer un RDV : toujours disponible, quel que soit le niveau d'intérêt. */}
                <button
                  type="button"
                  className="btn"
                  onClick={() => openModal(prospect, 'APPOINTMENT')}
                  style={{ display: 'inline-flex', gap: 6, alignItems: 'center', background: '#6D28D9', color: 'white', border: 0 }}
                >
                  <CalendarPlus size={15} /> {appointment ? 'Nouveau RDV' : 'Programmer un RDV'}
                </button>
                {appointment && (
                  <button type="button" className="btn btn-secondary" onClick={() => void cancelAppointment(prospect)} style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <PhoneOff size={15} /> Annuler le RDV
                  </button>
                )}
              </div>

              {history.length > 0 && (
                <details style={{ marginTop: 12 }}>
                  <summary style={{ cursor: 'pointer', color: 'var(--color-primary)', fontSize: 13 }}>Derniers appels ({history.filter(item => item.type === 'Appel').length})</summary>
                  <div style={{ marginTop: 8, display: 'grid', gap: 7 }}>
                    {history.filter(item => item.type === 'Appel').slice(0, 4).map(activity => (
                      <div key={activity.id} style={{ borderLeft: '2px solid var(--color-border)', paddingLeft: 9, fontSize: 12 }}>
                        <strong>{new Date(activity.date).toLocaleString('fr-FR')} · {activity.outcome || 'Appel'}</strong>
                        <div style={{ color: 'var(--color-text-muted)' }}>{activity.description || 'Aucune note'}</div>
                        {activity.createdBy && <small>{assignedCallCenterName(activity.createdBy)}</small>}
                      </div>
                    ))}
                    <button type="button" className="btn btn-secondary" style={{ padding: '2px 10px', fontSize: 12, justifySelf: 'start' }} onClick={() => showProspectHistory(prospect)}>
                      Voir tout l’historique
                    </button>
                  </div>
                </details>
              )}
            </article>
          );
        })}
        {filteredProspects.length === 0 && <div className="card" style={{ padding: 32, textAlign: 'center', color: 'var(--color-text-muted)', gridColumn: '1 / -1' }}>Aucun prospect transmis au Call Center.</div>}
      </div>
      </>
      )}

      {mode && selectedProspect && (
        <div role="presentation" onClick={closeModal} style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,.45)', display: 'grid', placeItems: 'center', padding: 16 }}>
          <form className="card" onSubmit={handleSave} onClick={event => event.stopPropagation()} style={{ width: 'min(560px, 100%)', maxHeight: '90vh', overflowY: 'auto', padding: 22 }}>
            <h2 style={{ marginTop: 0 }}>
              {mode === 'CALL' ? (callStartedAt ? 'Appel en cours' : 'Consigner un appel') : mode === 'FOLLOW_UP' ? 'Programmer une relance' : 'Programmer un rendez-vous'}
            </h2>
            <p style={{ color: 'var(--color-text-muted)' }}>{selectedProspect.name} · {selectedProspect.phone || 'sans numéro'}</p>

            {mode === 'CALL' && (
              <>
                {callStartedAt && (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 14px', borderRadius: 10, background: '#ECFDF5', color: '#047857', marginBottom: 12 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
                      <PhoneCall size={16} /> Appel en cours · {formatDuration(elapsedSeconds)}
                    </span>
                    <button type="button" className="btn" onClick={hangUp} style={{ background: '#DC2626', color: 'white', border: 0, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <PhoneOff size={15} /> Fin d’appel
                    </button>
                  </div>
                )}
                {!callStartedAt && selectedProspect.phone && (
                  <button type="button" className="btn btn-secondary" onClick={() => startCall(selectedProspect)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginBottom: 12 }}>
                    <Phone size={15} /> Composer {selectedProspect.phone}
                  </button>
                )}
                <label>Résultat de l’appel
                  <select className="table-input" value={outcome} onChange={event => setOutcome(event.target.value as CallOutcome)}>
                    {callOutcomes.map(value => <option key={value}>{value}</option>)}
                  </select>
                </label>
                <label style={{ display: 'block', marginTop: 12 }}>Durée (minutes)
                  <input className="table-input" type="number" min="0" step="0.1" disabled={Boolean(callStartedAt)} value={callStartedAt ? Math.round((elapsedSeconds / 60) * 10) / 10 : callDuration} onChange={event => setCallDuration(Number(event.target.value) || 0)} />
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
                <label>Jour
                  <input className="table-input" type="date" required value={appointmentDate.slice(0, 10)} onChange={event => setAppointmentDate(`${event.target.value}T${appointmentDate.slice(11, 16) || '09:00'}`)} />
                </label>
                <label>Heure
                  <input className="table-input" type="time" required value={appointmentDate.slice(11, 16)} onChange={event => setAppointmentDate(`${appointmentDate.slice(0, 10)}T${event.target.value}`)} />
                </label>
                <label style={{ gridColumn: '1 / -1' }}>Lieu du rendez-vous *
                  <input className="table-input" required value={appointmentLocation} onChange={event => setAppointmentLocation(event.target.value)} placeholder="Adresse, bureau, visioconférence…" />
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
              {mode === 'CALL' && (
                <button type="submit" data-next="APPOINTMENT" className="btn" disabled={saving} style={{ background: '#6D28D9', color: 'white', border: 0, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <CalendarPlus size={15} /> Enregistrer et programmer un RDV
                </button>
              )}
              <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Enregistrement…' : 'Enregistrer'}</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
