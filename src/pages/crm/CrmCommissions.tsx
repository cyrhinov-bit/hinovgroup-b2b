import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Banknote, CheckCircle, Clock, Hourglass, RefreshCw, Search, Undo2, User, Wallet } from 'lucide-react';
import toast from 'react-hot-toast';
import { useAppContext } from '../../context/AppContext';
import { useAuth } from '../../context/AuthContext';
import { useConfirm } from '../../components/ConfirmModal';
import { Modal } from '../../components/ui/Modal';
import { supabase } from '../../lib/supabase';
import { isCommissionManagerRole } from '../../config/crmModuleAccess';
import { YearMonthNavigator } from '../../components/YearMonthNavigator';
import { MONTH_NAMES } from '../../lib/period';

/**
 * Commissions calculées sur les factures (Suivi factures).
 *  - montant fixé par la Direction sur chaque facture ;
 *  - acquise au prorata de l'encaissé (commission × payé / total) ;
 *  - payée par la Direction (paiements partiels, répartis sur les factures les plus anciennes) ;
 *  - facture annulée après paiement : le trop-perçu est retenu sur les commissions suivantes.
 */

type CommissionStatus = 'A_VENIR' | 'ACQUISE' | 'PARTIELLE' | 'PAYEE' | 'ANNULEE' | 'A_RETENIR';

interface InvoiceCommission {
  invoice_id: string;
  invoice_number: string;
  client_nom: string | null;
  beneficiary_id: string;
  issue_date: string | null;
  invoice_status: string;
  total_amount: number;
  invoice_paid: number;
  gross_margin: number;
  commission_rate: number;
  commission_amount: number;
  due_amount: number;
  earned_amount: number;
  paid_amount: number;
  balance: number;
  commission_status: CommissionStatus;
}

interface PayoutLine { invoice_id: string; amount: number }
interface Payout {
  id: string;
  beneficiary_id: string;
  amount: number;
  method: string;
  payment_date: string;
  reference: string | null;
  notes: string | null;
  paid_by: string | null;
  mouvement_caisse_id: string | null;
  created_at: string;
  commission_payout_lines: PayoutLine[];
}

interface Summary {
  beneficiaryId: string;
  due: number;
  earned: number;
  paid: number;
  upcoming: number;
  withheld: number;
  payable: number;
  invoices: number;
}

const METHODS: Record<string, string> = {
  ESPECES: 'Espèces',
  VIREMENT: 'Virement',
  MOBILE_MONEY: 'Mobile Money',
  CHEQUE: 'Chèque',
};

const STATUS_STYLE: Record<CommissionStatus, { label: string; color: string; bg: string }> = {
  A_VENIR: { label: 'À venir (facture non encaissée)', color: '#64748B', bg: 'rgba(100,116,139,0.12)' },
  ACQUISE: { label: 'Acquise — à payer', color: '#2563EB', bg: 'rgba(37,99,235,0.12)' },
  PARTIELLE: { label: 'Payée partiellement', color: '#CA8A04', bg: 'rgba(234,179,8,0.15)' },
  PAYEE: { label: 'Payée', color: '#10B981', bg: 'rgba(16,185,129,0.15)' },
  ANNULEE: { label: 'Facture annulée', color: '#DC2626', bg: 'rgba(220,38,38,0.1)' },
  A_RETENIR: { label: 'Trop-perçu à retenir', color: '#DC2626', bg: 'rgba(220,38,38,0.1)' },
};

const fmt = (n: number) => `${Math.round(Number(n) || 0).toLocaleString('fr-FR')} F`;
const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleDateString('fr-FR') : '-');
const today = () => new Date().toISOString().slice(0, 10);

function summarize(beneficiaryId: string, rows: InvoiceCommission[]): Summary {
  const s: Summary = { beneficiaryId, due: 0, earned: 0, paid: 0, upcoming: 0, withheld: 0, payable: 0, invoices: rows.length };
  let net = 0;
  for (const r of rows) {
    const due = Number(r.due_amount) || 0;
    const earned = Number(r.earned_amount) || 0;
    const balance = Number(r.balance) || 0;
    s.due += due;
    s.earned += earned;
    s.paid += Number(r.paid_amount) || 0;
    s.upcoming += Math.max(0, due - earned);
    if (balance < 0) s.withheld += -balance;
    net += balance;
  }
  s.payable = Math.max(0, net);
  return s;
}

function Kpi({ label, value, color, icon }: { label: string; value: number; color: string; icon: React.ReactNode }) {
  return (
    <div className="card" style={{ padding: '14px 16px', borderLeft: `4px solid ${color}` }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--color-text-muted)', fontSize: '0.8rem', marginBottom: 4 }}>
        {icon} {label}
      </div>
      <div style={{ fontSize: '1.3rem', fontWeight: 700, color }}>{fmt(value)}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: CommissionStatus }) {
  const st = STATUS_STYLE[status] || STATUS_STYLE.A_VENIR;
  return <span className="badge-status" style={{ background: st.bg, color: st.color, fontWeight: 600 }}>{st.label}</span>;
}

export function CrmCommissions() {
  const { users, crmCaisse } = useAppContext();
  const { currentUser: authUser } = useAuth();
  const currentUser = users.find(u => u.id === authUser?.id) || authUser;
  const isManager = isCommissionManagerRole(currentUser?.role);
  const { confirm } = useConfirm();

  const [rows, setRows] = useState<InvoiceCommission[]>([]);
  const [payouts, setPayouts] = useState<Payout[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [tab, setTab] = useState<'COMMISSIONS' | 'HISTORIQUE'>('COMMISSIONS');
  // Historique des paiements : navigation par exercice et par mois (comme Suivi factures).
  const nowDate = new Date();
  const [histYear, setHistYear] = useState(nowDate.getFullYear());
  const [histMonth, setHistMonth] = useState(nowDate.getMonth() + 1);
  const [histBeneficiary, setHistBeneficiary] = useState('ALL');
  const [selectedBeneficiary, setSelectedBeneficiary] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | CommissionStatus>('ALL');
  const [search, setSearch] = useState('');

  // Paiement
  const [payFor, setPayFor] = useState<Summary | null>(null);
  const [payAmount, setPayAmount] = useState(0);
  const [payMethod, setPayMethod] = useState('ESPECES');
  const [payDate, setPayDate] = useState(today());
  const [payReference, setPayReference] = useState('');
  const [payNotes, setPayNotes] = useState('');
  // Sortie de caisse : à cocher seulement si l'argent sort réellement de VOTRE caisse.
  const [payRecordCash, setPayRecordCash] = useState(false);
  const [paying, setPaying] = useState(false);

  // Solde de la caisse CRM de la personne qui paie (même calcul que l'écran Caisse et le serveur).
  const myCashBalance = useMemo(() => (crmCaisse || [])
    .filter(m => m.cree_par === authUser?.id)
    .reduce((sum, m) => sum + (m.type === 'ENTREE' ? Number(m.montant) || 0 : m.type === 'SORTIE' ? -(Number(m.montant) || 0) : 0), 0),
  [crmCaisse, authUser?.id]);

  const userName = useCallback((id?: string | null) => users.find(u => u.id === id)?.name || 'Utilisateur inconnu', [users]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const [c, p] = await Promise.all([
      supabase.from('invoice_commissions').select('*').order('issue_date', { ascending: false }),
      supabase
        .from('commission_payouts')
        .select('*, commission_payout_lines(invoice_id, amount)')
        .order('payment_date', { ascending: false })
        .order('created_at', { ascending: false }),
    ]);
    if (c.error || p.error) {
      setLoadError((c.error || p.error)?.message || 'Erreur de chargement');
    } else {
      setRows((c.data || []) as InvoiceCommission[]);
      setPayouts((p.data || []) as Payout[]);
    }
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  // Un commercial / responsable ne voit que lui-même (RLS côté serveur en plus).
  const effectiveBeneficiary = isManager ? selectedBeneficiary : (currentUser?.id || null);

  const summaries = useMemo(() => {
    const byBenef = new Map<string, InvoiceCommission[]>();
    for (const r of rows) {
      const list = byBenef.get(r.beneficiary_id) || [];
      list.push(r);
      byBenef.set(r.beneficiary_id, list);
    }
    return Array.from(byBenef.entries())
      .map(([id, list]) => summarize(id, list))
      .sort((a, b) => b.payable - a.payable || b.due - a.due);
  }, [rows]);

  const globalSummary = useMemo(() => summarize('ALL', rows), [rows]);

  const beneficiaryRows = useMemo(() => {
    if (!effectiveBeneficiary) return [];
    const term = search.trim().toLowerCase();
    return rows
      .filter(r => r.beneficiary_id === effectiveBeneficiary)
      .filter(r => statusFilter === 'ALL' || r.commission_status === statusFilter)
      .filter(r => !term || r.invoice_number.toLowerCase().includes(term) || (r.client_nom || '').toLowerCase().includes(term));
  }, [rows, effectiveBeneficiary, statusFilter, search]);

  const beneficiarySummary = useMemo(
    () => (effectiveBeneficiary ? summarize(effectiveBeneficiary, rows.filter(r => r.beneficiary_id === effectiveBeneficiary)) : null),
    [rows, effectiveBeneficiary]
  );

  const beneficiaryPayouts = useMemo(
    () => payouts.filter(p => !effectiveBeneficiary || p.beneficiary_id === effectiveBeneficiary),
    [payouts, effectiveBeneficiary]
  );

  const invoiceNumber = useCallback((invoiceId: string) => rows.find(r => r.invoice_id === invoiceId)?.invoice_number || 'Facture', [rows]);

  const payoutYearMonth = (p: Payout): [number, number] => {
    const [y, m] = String(p.payment_date || p.created_at || '').slice(0, 10).split('-').map(Number);
    return [y || nowDate.getFullYear(), m || 1];
  };
  const historyPayouts = useMemo(
    () => payouts.filter(p => (isManager ? histBeneficiary === 'ALL' || p.beneficiary_id === histBeneficiary : p.beneficiary_id === currentUser?.id)),
    [payouts, isManager, histBeneficiary, currentUser?.id]
  );
  const historyYears = useMemo(() => {
    const ys = new Set<number>([nowDate.getFullYear()]);
    historyPayouts.forEach(p => ys.add(payoutYearMonth(p)[0]));
    return Array.from(ys).sort((a, b) => a - b);
  }, [historyPayouts]); // eslint-disable-line react-hooks/exhaustive-deps
  const historyMonthCounts = useMemo(() => {
    const counts = Array(12).fill(0);
    historyPayouts.forEach(p => {
      const [y, m] = payoutYearMonth(p);
      if (y === histYear) counts[m - 1]++;
    });
    return counts;
  }, [historyPayouts, histYear]); // eslint-disable-line react-hooks/exhaustive-deps
  const yearPayouts = useMemo(() => historyPayouts.filter(p => payoutYearMonth(p)[0] === histYear), [historyPayouts, histYear]); // eslint-disable-line react-hooks/exhaustive-deps
  const monthPayouts = useMemo(() => yearPayouts.filter(p => payoutYearMonth(p)[1] === histMonth), [yearPayouts, histMonth]); // eslint-disable-line react-hooks/exhaustive-deps
  const sumAmounts = (list: Payout[]) => list.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const monthByBeneficiary = useMemo(() => {
    const m = new Map<string, { total: number; count: number }>();
    for (const p of monthPayouts) {
      const cur = m.get(p.beneficiary_id) || { total: 0, count: 0 };
      cur.total += Number(p.amount) || 0;
      cur.count++;
      m.set(p.beneficiary_id, cur);
    }
    return Array.from(m.entries()).sort((a, b) => b[1].total - a[1].total);
  }, [monthPayouts]);
  const monthByMethod = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of monthPayouts) m.set(p.method, (m.get(p.method) || 0) + (Number(p.amount) || 0));
    return Array.from(m.entries());
  }, [monthPayouts]);
  const payoutBeneficiaries = useMemo(() => Array.from(new Set(payouts.map(p => p.beneficiary_id))), [payouts]);

  const openPay = (s: Summary) => {
    setPayFor(s);
    setPayAmount(s.payable);
    setPayMethod('ESPECES');
    setPayDate(today());
    setPayReference('');
    setPayNotes('');
    setPayRecordCash(false);
  };

  const submitPay = async () => {
    if (!payFor) return;
    const amount = Math.round(Number(payAmount) || 0);
    if (amount <= 0) { toast.error('Saisissez un montant supérieur à zéro.'); return; }
    if (amount > payFor.payable) { toast.error(`Le montant dépasse le reste à payer (${fmt(payFor.payable)}).`); return; }
    if (payRecordCash && amount > myCashBalance) {
      toast.error(`Provision insuffisante : le solde de votre caisse est de ${fmt(myCashBalance)}. Enregistrez d’abord l’entrée de fonds, ou décochez la sortie de caisse.`);
      return;
    }
    setPaying(true);
    const { error } = await supabase.rpc('pay_invoice_commissions', {
      p_beneficiary: payFor.beneficiaryId,
      p_amount: amount,
      p_method: payMethod,
      p_payment_date: payDate,
      p_reference: payReference.trim() || null,
      p_notes: payNotes.trim() || null,
      p_invoice_ids: null,
      p_record_cash: payRecordCash,
    });
    setPaying(false);
    if (error) { toast.error(`Paiement refusé : ${error.message}`); return; }
    toast.success(`Paiement de ${fmt(amount)} enregistré pour ${userName(payFor.beneficiaryId)}.`);
    setPayFor(null);
    await load();
  };

  const cancelPayout = (p: Payout) => {
    confirm({
      title: 'Annuler le paiement',
      message: `Annuler le paiement de ${fmt(p.amount)} du ${fmtDate(p.payment_date)} à ${userName(p.beneficiary_id)} ?${p.mouvement_caisse_id ? ' La sortie de caisse associée sera aussi supprimée.' : ''}`,
      confirmLabel: 'Annuler le paiement',
      onConfirm: async () => {
        const { error } = await supabase.rpc('cancel_commission_payout', { p_payout: p.id });
        if (error) { toast.error(`Annulation refusée : ${error.message}`); return; }
        toast.success('Paiement annulé.');
        await load();
      },
    });
  };

  const kpis = (s: Summary | null) => s && (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14, marginBottom: 20 }}>
      <Kpi label="À venir (non encaissé)" value={s.upcoming} color="#64748B" icon={<Hourglass size={14} />} />
      <Kpi label="Acquises (encaissé)" value={s.earned} color="#2563EB" icon={<Clock size={14} />} />
      <Kpi label="Déjà payées" value={s.paid} color="#10B981" icon={<CheckCircle size={14} />} />
      <Kpi label="Reste à payer" value={s.payable} color="#7C3AED" icon={<Wallet size={14} />} />
      {s.withheld > 0 && <Kpi label="Trop-perçu à retenir" value={s.withheld} color="#DC2626" icon={<Undo2 size={14} />} />}
    </div>
  );

  const invoiceCards = (
    <>
      <div className="card" style={{ marginBottom: 16, padding: '10px 14px', display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 200 }}>
          <Search size={16} color="var(--color-text-muted)" />
          <input
            type="text"
            placeholder="Rechercher une facture ou un client..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            style={{ flex: 1, border: 'none', outline: 'none', background: 'transparent', fontSize: '0.9rem', color: 'var(--color-text)' }}
          />
        </div>
        <select className="table-input" value={statusFilter} onChange={e => setStatusFilter(e.target.value as typeof statusFilter)} style={{ width: 'auto', padding: '4px 8px', fontSize: '0.85rem' }}>
          <option value="ALL">Tous les statuts</option>
          {(Object.keys(STATUS_STYLE) as CommissionStatus[]).map(k => <option key={k} value={k}>{STATUS_STYLE[k].label}</option>)}
        </select>
      </div>

      {beneficiaryRows.length === 0 ? (
        <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--color-text-muted)' }}>Aucune commission.</div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))', gap: 14 }}>
          {beneficiaryRows.map(r => {
            const total = Number(r.total_amount) || 0;
            const collected = Number(r.invoice_paid) || 0;
            const collectedPct = total > 0 ? Math.min(100, Math.round((collected / total) * 100)) : 0;
            return (
              <div key={r.invoice_id} className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 700 }}>{r.invoice_number}</div>
                    <div style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)' }}>{r.client_nom || 'Client'} · {fmtDate(r.issue_date)}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div style={{ fontWeight: 800, color: '#7C3AED' }}>{fmt(r.due_amount)}</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>{Number(r.commission_rate).toLocaleString('fr-FR')} % de la marge</div>
                  </div>
                </div>
                <div><StatusBadge status={r.commission_status} /></div>
                <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                  Facture encaissée : {fmt(collected)} / {fmt(total)} ({collectedPct} %)
                </div>
                <div style={{ height: 6, borderRadius: 3, background: 'var(--color-border)', overflow: 'hidden' }}>
                  <div style={{ width: `${collectedPct}%`, height: '100%', background: '#2563EB' }} />
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6, fontSize: '0.78rem' }}>
                  <div><div style={{ color: 'var(--color-text-muted)' }}>Acquise</div><strong>{fmt(r.earned_amount)}</strong></div>
                  <div><div style={{ color: 'var(--color-text-muted)' }}>Payée</div><strong style={{ color: '#10B981' }}>{fmt(r.paid_amount)}</strong></div>
                  <div><div style={{ color: 'var(--color-text-muted)' }}>Solde</div><strong style={{ color: Number(r.balance) < 0 ? '#DC2626' : '#7C3AED' }}>{fmt(r.balance)}</strong></div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </>
  );

  const payoutList = (list: Payout[], showBeneficiary: boolean) => (
    list.length === 0 ? (
      <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--color-text-muted)' }}>Aucun paiement enregistré.</div>
    ) : (
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))', gap: 14 }}>
        {list.map(p => (
          <div key={p.id} className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <div style={{ fontWeight: 800, color: '#10B981', fontSize: '1.1rem' }}>{fmt(p.amount)}</div>
                <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>{fmtDate(p.payment_date)} · {METHODS[p.method] || p.method}</div>
              </div>
              {isManager && (
                <button className="btn btn-secondary" style={{ padding: '4px 8px', fontSize: '0.75rem' }} onClick={() => cancelPayout(p)} title="Annuler ce paiement">
                  <Undo2 size={13} /> Annuler
                </button>
              )}
            </div>
            {showBeneficiary && <div style={{ fontSize: '0.85rem' }}><User size={13} style={{ verticalAlign: -2 }} /> {userName(p.beneficiary_id)}</div>}
            {p.reference && <div style={{ fontSize: '0.78rem' }}>Réf. : {p.reference}</div>}
            {p.notes && <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>{p.notes}</div>}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {(p.commission_payout_lines || []).map((l, i) => (
                <span key={i} className="badge-status" style={{ background: 'rgba(124,58,237,0.1)', color: '#7C3AED' }}>
                  {invoiceNumber(l.invoice_id)} : {fmt(l.amount)}
                </span>
              ))}
            </div>
            <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>
              Payé par {userName(p.paid_by)}{p.mouvement_caisse_id ? ' · sortie de caisse enregistrée' : ''}
            </div>
          </div>
        ))}
      </div>
    )
  );

  const monthName = MONTH_NAMES[histMonth - 1] || '';
  const historyView = (
    <>
      {isManager && (
        <div className="card" style={{ marginBottom: 12, padding: '10px 14px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <User size={16} color="var(--color-text-muted)" />
          <select className="table-input" value={histBeneficiary} onChange={e => setHistBeneficiary(e.target.value)} style={{ width: 'auto', padding: '4px 8px', fontSize: '0.85rem' }}>
            <option value="ALL">Tous les bénéficiaires</option>
            {payoutBeneficiaries.map(id => <option key={id} value={id}>{userName(id)}</option>)}
          </select>
        </div>
      )}
      <YearMonthNavigator
        years={historyYears}
        selectedYear={histYear}
        selectedMonth={histMonth}
        monthCounts={historyMonthCounts}
        onYearChange={setHistYear}
        onMonthChange={setHistMonth}
      />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14, marginBottom: 16 }}>
        <Kpi label={`Payé en ${monthName} ${histYear}`} value={sumAmounts(monthPayouts)} color="#10B981" icon={<CheckCircle size={14} />} />
        <Kpi label={`Total payé en ${histYear}`} value={sumAmounts(yearPayouts)} color="#2563EB" icon={<Wallet size={14} />} />
        <div className="card" style={{ padding: '14px 16px', borderLeft: '4px solid #7C3AED' }}>
          <div style={{ color: 'var(--color-text-muted)', fontSize: '0.8rem', marginBottom: 4 }}>Paiements du mois</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700, color: '#7C3AED' }}>
            {monthPayouts.length}{isManager ? ` · ${monthByBeneficiary.length} bénéficiaire${monthByBeneficiary.length > 1 ? 's' : ''}` : ''}
          </div>
        </div>
      </div>

      {monthPayouts.length > 0 && (
        <div className="card" style={{ padding: '12px 16px', marginBottom: 16, display: 'flex', gap: 24, flexWrap: 'wrap' }}>
          {isManager && (
            <div style={{ flex: 1, minWidth: 240 }}>
              <div style={{ fontWeight: 700, fontSize: '0.85rem', marginBottom: 6 }}>Par bénéficiaire</div>
              {monthByBeneficiary.map(([id, v]) => (
                <div key={id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', padding: '3px 0', borderBottom: '1px dashed var(--color-border)' }}>
                  <span>{userName(id)} <span style={{ color: 'var(--color-text-muted)' }}>({v.count})</span></span>
                  <strong>{fmt(v.total)}</strong>
                </div>
              ))}
            </div>
          )}
          <div style={{ flex: 1, minWidth: 200 }}>
            <div style={{ fontWeight: 700, fontSize: '0.85rem', marginBottom: 6 }}>Par mode de paiement</div>
            {monthByMethod.map(([method, total]) => (
              <div key={method} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', padding: '3px 0', borderBottom: '1px dashed var(--color-border)' }}>
                <span>{METHODS[method] || method}</span>
                <strong>{fmt(total)}</strong>
              </div>
            ))}
          </div>
        </div>
      )}

      {monthPayouts.length === 0 ? (
        <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--color-text-muted)' }}>
          Aucun paiement de commission en {monthName} {histYear}.
        </div>
      ) : payoutList(monthPayouts, isManager)}
    </>
  );

  return (
    <div className="dashboard">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h2>{isManager ? 'Commissions des commerciaux' : 'Mes commissions'}</h2>
          {!isManager && (
            <span className="badge-status" style={{ background: 'rgba(100,116,139,0.12)', color: '#64748B', marginTop: 4, display: 'inline-block' }}>
              Consultation seule — les paiements sont saisis par la Direction
            </span>
          )}
          <p style={{ color: 'var(--color-text-muted)', fontSize: '0.9rem', marginTop: 4 }}>
            Commissions fixées sur les factures, acquises au fur et à mesure de l'encaissement client.
          </p>
        </div>
        <button className="btn btn-secondary" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} /> Actualiser
        </button>
      </div>

      {loadError && (
        <div className="card" style={{ padding: 14, marginBottom: 16, color: 'var(--color-error)' }}>
          Impossible de charger les commissions (connexion requise) : {loadError}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        <button className={`btn ${tab === 'COMMISSIONS' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setTab('COMMISSIONS')}>
          {isManager ? 'Commissions par bénéficiaire' : 'Mes commissions'}
        </button>
        <button className={`btn ${tab === 'HISTORIQUE' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setTab('HISTORIQUE')}>
          Historique des paiements
        </button>
      </div>

      {loading && rows.length === 0 && payouts.length === 0 ? (
        <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--color-text-muted)' }}>Chargement…</div>
      ) : tab === 'HISTORIQUE' ? historyView : loading && rows.length === 0 ? (
        <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--color-text-muted)' }}>Chargement…</div>
      ) : !isManager ? (
        <>
          {kpis(beneficiarySummary)}
          <h3 style={{ margin: '8px 0 12px' }}>Commissions par facture</h3>
          {invoiceCards}
        </>
      ) : selectedBeneficiary ? (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
            <button className="btn btn-secondary" onClick={() => setSelectedBeneficiary(null)}>← Tous les bénéficiaires</button>
            <h3 style={{ margin: 0 }}>{userName(selectedBeneficiary)}</h3>
            {beneficiarySummary && beneficiarySummary.payable > 0 && (
              <button className="btn btn-primary" onClick={() => openPay(beneficiarySummary)}>
                <Banknote size={15} /> Payer
              </button>
            )}
          </div>
          {kpis(beneficiarySummary)}
          {invoiceCards}
          <h3 style={{ margin: '24px 0 12px' }}>Historique des paiements</h3>
          {payoutList(beneficiaryPayouts, false)}
        </>
      ) : (
        <>
          {kpis(globalSummary)}
          {summaries.length === 0 ? (
            <div className="card" style={{ padding: 30, textAlign: 'center', color: 'var(--color-text-muted)' }}>
              Aucune commission. Les commissions se fixent dans Suivi factures (champ « Prime Commercial »).
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 14 }}>
              {summaries.map(s => {
                const u = users.find(x => x.id === s.beneficiaryId);
                return (
                  <div key={s.beneficiaryId} className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                      <div>
                        <div style={{ fontWeight: 700 }}>{u?.name || 'Utilisateur inconnu'}</div>
                        <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>{u?.role || ''} · {s.invoices} facture{s.invoices > 1 ? 's' : ''}</div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: '0.72rem', color: 'var(--color-text-muted)' }}>Reste à payer</div>
                        <div style={{ fontWeight: 800, color: '#7C3AED', fontSize: '1.1rem' }}>{fmt(s.payable)}</div>
                      </div>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6, fontSize: '0.78rem' }}>
                      <div><div style={{ color: 'var(--color-text-muted)' }}>À venir</div><strong>{fmt(s.upcoming)}</strong></div>
                      <div><div style={{ color: 'var(--color-text-muted)' }}>Acquises</div><strong style={{ color: '#2563EB' }}>{fmt(s.earned)}</strong></div>
                      <div><div style={{ color: 'var(--color-text-muted)' }}>Payées</div><strong style={{ color: '#10B981' }}>{fmt(s.paid)}</strong></div>
                    </div>
                    {s.withheld > 0 && (
                      <span className="badge-status" style={{ background: 'rgba(220,38,38,0.1)', color: '#DC2626', alignSelf: 'flex-start' }}>
                        Trop-perçu à retenir : {fmt(s.withheld)}
                      </span>
                    )}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button className="btn btn-secondary" style={{ flex: 1 }} onClick={() => { setSelectedBeneficiary(s.beneficiaryId); setStatusFilter('ALL'); setSearch(''); }}>
                        Détail
                      </button>
                      <button className="btn btn-primary" style={{ flex: 1 }} disabled={s.payable <= 0} onClick={() => openPay(s)}>
                        <Banknote size={15} /> Payer
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      <Modal
        open={!!payFor}
        title={payFor ? `Payer les commissions — ${userName(payFor.beneficiaryId)}` : ''}
        onClose={() => { if (!paying) setPayFor(null); }}
        width={480}
        footer={
          <>
            <button className="btn btn-secondary" onClick={() => setPayFor(null)} disabled={paying}>Annuler</button>
            <button className="btn btn-primary" onClick={() => void submitPay()} disabled={paying}>
              {paying ? 'Enregistrement…' : 'Valider le paiement'}
            </button>
          </>
        }
      >
        {payFor && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="card" style={{ padding: 10, fontSize: '0.85rem' }}>
              Reste à payer : <strong style={{ color: '#7C3AED' }}>{fmt(payFor.payable)}</strong>
              {payFor.withheld > 0 && <div style={{ color: '#DC2626', marginTop: 4 }}>Trop-perçu déjà déduit : {fmt(payFor.withheld)}</div>}
              <div style={{ color: 'var(--color-text-muted)', marginTop: 4 }}>Le montant est réparti sur les commissions acquises les plus anciennes.</div>
            </div>
            <label>
              <div style={{ fontSize: '0.78rem', fontWeight: 700, marginBottom: 4 }}>Montant payé (F)</div>
              <input
                type="text"
                inputMode="numeric"
                className="table-input"
                style={{ width: '100%', padding: '8px 10px', fontWeight: 700 }}
                value={payAmount ? payAmount.toLocaleString('fr-FR') : ''}
                onChange={e => setPayAmount(Number(e.target.value.replace(/\D/g, '')) || 0)}
              />
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <label>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, marginBottom: 4 }}>Mode de paiement</div>
                <select className="table-input" style={{ width: '100%', padding: '8px 10px' }} value={payMethod} onChange={e => setPayMethod(e.target.value)}>
                  {Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
              <label>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, marginBottom: 4 }}>Date</div>
                <input type="date" className="table-input" style={{ width: '100%', padding: '8px 10px' }} value={payDate} onChange={e => setPayDate(e.target.value)} />
              </label>
            </div>
            <label>
              <div style={{ fontSize: '0.78rem', fontWeight: 700, marginBottom: 4 }}>Référence (optionnel)</div>
              <input type="text" className="table-input" style={{ width: '100%', padding: '8px 10px' }} value={payReference} onChange={e => setPayReference(e.target.value)} placeholder="N° de virement, reçu…" />
            </label>
            <label>
              <div style={{ fontSize: '0.78rem', fontWeight: 700, marginBottom: 4 }}>Note (optionnel)</div>
              <input type="text" className="table-input" style={{ width: '100%', padding: '8px 10px' }} value={payNotes} onChange={e => setPayNotes(e.target.value)} />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.85rem' }}>
              <input type="checkbox" checked={payRecordCash} onChange={e => setPayRecordCash(e.target.checked)} />
              Enregistrer une sortie dans le journal de caisse
            </label>
            <div style={{ fontSize: '0.78rem', color: myCashBalance < 0 ? '#DC2626' : 'var(--color-text-muted)', marginTop: -4 }}>
              Solde de votre caisse : <strong>{fmt(myCashBalance)}</strong>
              {payRecordCash && Math.round(Number(payAmount) || 0) > myCashBalance && ' — insuffisant pour ce paiement.'}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
