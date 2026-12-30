import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB, readUpload } from '../../utils/uploads';
import { ClientHelpDesk } from './ClientHelpDesk';
import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  CreditCard,
  FileCheck2,
  FileText,
  Printer,
  Receipt,
  Search,
  ShieldCheck,
  Upload,
  Wallet,
} from 'lucide-react';
import { apiFetch, downloadKycOriginal } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { mpesaKes } from '../../utils/mpesa';
import { MpesaStkPushModal, StkPushSession } from '../../components/common/MpesaStkPushModal';
import { ClientDashboardModule } from './ClientDashboardModule';
import { ClientCreditScoringModule } from './ClientCreditScoringModule';
import { ClientSplitPaymentsModule } from './ClientSplitPaymentsModule';
import { ClientApplyFormState, ClientProductsModule } from './ClientProductsModule';
import { ClientFacilitiesModule } from './ClientFacilitiesModule';
import { ClientTeamModule } from './ClientTeamModule';
import { FacilityRequest, PayTo, PayToDetails, RequestList } from './FacilityRequests';
import { COMPANY_DOCUMENTS, CompanyDocument, DOCUMENT_FILES, REQUIRED_DOCUMENTS, documentError, nairobiToday, uploadCompanyDocument } from '../admin/companyDocuments';

// The employer mandate belongs to the Payroll portal.
const SME_PAPERS = Object.entries(COMPANY_DOCUMENTS).filter(([kind]) => kind !== 'EMPLOYER_MANDATE');

export const ClientPortal: React.FC<{
  user: AuthUser;
  activeNav: string;
  onNavigate?: (navId: string) => void;
}> = ({
  user,
  activeNav,
}) => {
  const [facData, setFacData] = useState<{ facilities: any[]; receipts: any[]; drawdowns: any[]; stkAvailable?: boolean; payTo?: PayTo }>({
    facilities: [],
    drawdowns: [],
    receipts: [],
  });
  const [products, setProducts] = useState<any[]>([]);
  const [apps, setApps] = useState<any[]>([]);
  const [kyc, setKyc] = useState<{ profile: any; documents: any[]; checks: any[] }>({
    profile: null,
    documents: [],
    checks: [],
  });
  const [cases, setCases] = useState<any[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [applyForm, setApplyForm] = useState<ClientApplyFormState>({
    productFamily: 'WORKING_CAPITAL',
    structure: 'TERM',
    requestedAmountKes: 350000,
    tenorDays: 180,
    tenorMonths: 6,
    purpose: '',
    monthlyRevenueKes: 0,
    monthlyExpenseKes: 0,
    mrrKes: 0,
    collateralSummary: '',
    technicalNotes: '',
  });

  const [requests, setRequests] = useState<FacilityRequest[]>([]);
  const [paper, setPaper] = useState<CompanyDocument>({ kind: 'BUSINESS_CERTIFICATE' });
  const [payForm, setPayForm] = useState({
    facilityId: '',
    channel: 'MPESA',
    allocation: '',
    externalRef: '',
    valueDate: '',
    amountKes: '',
  });
  const [mpesaPhone, setMpesaPhone] = useState('');
  const [stkSession, setStkSession] = useState<StkPushSession | null>(null);
  const [submittingPayment, setSubmittingPayment] = useState(false);
  const [docForm, setDocForm] = useState({
    docType: 'MPESA_STATEMENT',
    title: '',
    expiryDate: '',
  });
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [receiptChannelFilter, setReceiptChannelFilter] = useState<'ALL' | 'MPESA' | 'BANK_TRANSFER' | 'CHEQUE'>('ALL');
  const [receiptSearch, setReceiptSearch] = useState('');

  const readOnly = user.isPreview || user.role === 'VIEWER';
  const canPay = !readOnly && user.role !== 'OPERATIONS_OFFICER';
  const [loaded, setLoaded] = useState(false);
  const [loadFailure, setLoadFailure] = useState('');
  const [agreementsReady, setAgreementsReady] = useState(false);
  const [agreementsFailed, setAgreementsFailed] = useState(false);
  const loadRequest = React.useRef(0);
  const loadAll = async () => {
    const request = ++loadRequest.current;
    setAgreementsReady(false);
    setAgreementsFailed(false);
    try {
      const [f, p, a, k, c, r] = await Promise.all([
        apiFetch<{ facilities: any[]; receipts: any[]; drawdowns: any[]; stkAvailable?: boolean; payTo?: PayTo }>('/credit/facilities'),
        apiFetch<{ products: any[] }>('/credit/products'),
        apiFetch<{ applications: any[] }>('/credit/applications'),
        apiFetch<{ profile: any; documents: any[]; checks: any[] }>('/crm/kyc'),
        apiFetch<{ cases: any[] }>('/operations/support-cases'),
        apiFetch<{ requests: FacilityRequest[] }>('/facility-requests'),
      ]);
      if (request !== loadRequest.current) return;
      setLoaded(true);
      setLoadFailure('');
      setFacData(f);
      if (!f.stkAvailable) setPayForm(prev => prev.channel === 'MPESA' ? {...prev, channel:'BANK_TRANSFER'} : prev);
      setProducts(p.products || []);
      setApps(a.applications || []);
      setAgreementsReady(true);
      setKyc(k);
      if (k?.profile?.phone) {
        setMpesaPhone((prev) => (!prev ? k.profile.phone : prev));
      }
      setCases(c.cases || []);
      setRequests(r.requests || []);

    } catch (e: unknown) {
      if (request === loadRequest.current) {
        setAgreementsFailed(true);
        setLoadFailure(e instanceof Error ? e.message : 'Unable to refresh your account.');
      }
    }
  };

  useEffect(() => {
    setErr(null);
    setMsg(null);
    loadAll();
  }, [user.userId, activeNav]);

  const payableFacilities = facData.facilities.filter(f => f.outstanding_principal_cents > 0 && !['SETTLED', 'WRITTEN_OFF'].includes(f.status));
  const facility = payForm.facilityId ? payableFacilities.find(f => f.id === payForm.facilityId) : payableFacilities[0];
  const allocationsFor = (f: typeof facility) => {
    if (!f) return [];
    const draws = facData.drawdowns.filter(d => d.facility_id === f.id && d.outstanding_cents > 0);
    const remainder = f.outstanding_principal_cents - draws.reduce((sum, d) => sum + d.outstanding_cents, 0);
    const options = draws.map(d => ({id: String(d.id), label: String(d.drawdown_no), cents: Number(d.outstanding_cents)}));
    if (remainder > 0) options.unshift({id: 'facility', label: 'Unallocated facility principal', cents: remainder});
    return options;
  };
  const allocations = allocationsFor(facility);
  const allocation = payForm.allocation ? allocations.find(a => a.id === payForm.allocation) : (allocations.length === 1 ? allocations[0] : undefined);
  // Payments that Finance confirms may include interest; the others are applied to principal straight away.
  const payable = allocation && allocation.cents + (facility?.instalment || ['BANK_TRANSFER', 'MPESA_CODE'].includes(payForm.channel) ? Number(facility?.accrued_interest_fees_cents || 0) : 0);
  // M-Pesa takes whole shillings; the other ways to pay keep the cents.
  const kesFor = (cents: number, owed?: number) => String(payForm.channel === 'MPESA' ? mpesaKes(cents, owed) : cents / 100);
  const chooseFacility = (id: string, pct?: number) => {
    const chosen = payableFacilities.find(f => f.id === id);
    const options = allocationsFor(chosen);
    const target = (facility?.id === id ? options.find(a => a.id === allocation?.id) : undefined) ?? (options.length === 1 ? options[0] : undefined);
    setPayForm(prev => ({...prev, facilityId: id, allocation: target?.id ?? '', externalRef: '',
      amountKes: pct && target ? kesFor(pct === 1 && chosen?.instalment ? chosen.instalment.payoffCents : Math.max(1, Math.round(target.cents * pct)), chosen?.instalment?.payoffCents ?? target.cents) : chosen?.instalment?.nextDueCents ? kesFor(chosen.instalment.nextDueCents, chosen.instalment.payoffCents) : ''}));
    setMsg(null);
    setErr(null);
  };

  // Start with this month's instalment. The borrower can clear it and type another amount.
  useEffect(() => {
    const next = Number(facility?.instalment?.nextDueCents || 0);
    if (next) setPayForm(prev => prev.amountKes === '' ? {...prev, amountKes: String(prev.channel === 'MPESA' ? mpesaKes(next, facility?.instalment?.payoffCents) : next / 100)} : prev);
  }, [facData]);

  const submitRepayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canPay || !agreementsReady || submittingPayment || !facility || !allocation) return;
    setErr(null);
    setMsg(null);
    setSubmittingPayment(true);
    const payment = {
      facilityId: facility.id,
      drawdownId: allocation.id === 'facility' ? undefined : allocation.id,
      amountKes: Number(payForm.amountKes),
    };
    try {
      if (payForm.channel === 'MPESA') {
        const res = await apiFetch<{ stkRequest: StkPushSession }>('/mpesa/stk/initiate', {
          method: 'POST',
          body: JSON.stringify({...payment, paymentPurpose: 'FACILITY_REPAYMENT', phone: mpesaPhone}),
        });
        setStkSession(res.stkRequest);
        setMsg(`M-Pesa STK Push sent to ${mpesaPhone}. Enter your M-Pesa PIN on your handset.`);
      } else {
        const {receipt, message} = await apiFetch<{receipt?: {receipt_no: string; clearing_status: string}; message?: string}>('/sme/repayments/manual', {
          method: 'POST',
          body: JSON.stringify({...payment, channel: payForm.channel === 'MPESA_CODE' ? 'MPESA' : payForm.channel, externalRef: payForm.externalRef.trim(), valueDate: payForm.valueDate || undefined}),
        });
        setMsg(receipt ? `Receipt ${receipt.receipt_no} · ${receipt.clearing_status.replace(/_/g, ' ')}` : message || 'Payment sent to Finance to confirm.');
        setPayForm(prev => ({...prev, allocation: '', amountKes: '', externalRef: '', valueDate: ''}));
        await loadAll();
      }
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Payment failed');
    } finally {
      setSubmittingPayment(false);
    }
  };

  const repayment = (
          <div id="repayment-desk" tabIndex={-1} className="min-w-0 scroll-mt-24 lg:col-span-5 rounded-2xl border border-[#DCE4F2] bg-white p-5">
            <h2 className="mb-3 flex items-center gap-2 text-sm font-bold text-[#162E6E]">
              <CreditCard className="h-4 w-4 text-[#0149C5]" /> Make Facility Repayment
            </h2>
            {!canPay ? <p className="text-sm">Your access is read-only for payments.</p> : !facility && !payableFacilities.length ?
              <p className="text-sm">No outstanding balances to pay.</p> :
            <form onSubmit={submitRepayment} className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-semibold text-[#4A5878]">Facility</label>
                <select
                  required
                  aria-label="Facility"
                  value={facility?.id ?? ''}
                  onChange={(e) => chooseFacility(e.target.value)}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  {!facility && <option value="" disabled>Select a payable facility</option>}
                  {payableFacilities.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.facility_no} ({formatKes(f.outstanding_principal_cents)})
                    </option>
                  ))}
                </select>
              </div>
              {allocations.some(a => a.id !== 'facility') && (
                <label className="block font-semibold">Apply payment to
                  <select required className="block w-full rounded-xl border p-2" value={allocation?.id ?? ''} onChange={e=>setPayForm({...payForm, allocation:e.target.value, amountKes:''})}>
                    <option value="" disabled>Select balance</option>
                    {allocations.map(a=><option key={a.id} value={a.id}>{a.label} · {formatKes(a.cents)}</option>)}
                  </select>
                </label>
              )}
              <div>
                <label className="mb-1 block font-semibold text-[#4A5878]">Channel</label>
                <select
                  aria-label="Payment channel"
                  value={payForm.channel}
                  onChange={(e) => setPayForm({ ...payForm, channel: e.target.value, externalRef:'', valueDate:'', amountKes: e.target.value === 'MPESA' && payForm.amountKes ? String(mpesaKes(Math.round(Number(payForm.amountKes) * 100), payable)) : payForm.amountKes })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  {facData.stkAvailable && <option value="MPESA">M-Pesa STK Push</option>}
                  <option value="BANK_TRANSFER">I have paid by bank transfer</option>
                  <option value="MPESA_CODE">I have paid by M-PESA</option>
                  <option value="CHEQUE">Cheque</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block font-semibold text-[#4A5878]">Amount (KES)</label>
                <input
                  type="number"
                  required
                  min={payForm.channel === 'MPESA' ? 1 : 0.01}
                  step={payForm.channel === 'MPESA' ? 1 : 0.01}
                  max={payable ? (payForm.channel === 'MPESA' ? Math.floor(payable / 100) : payable / 100) : undefined}
                  aria-label="Amount in KES"
                  value={payForm.amountKes}
                  onChange={(e) => setPayForm({ ...payForm, amountKes: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono font-bold"
                />
              </div>
              {facility?.instalment && <div className="space-y-1 rounded-xl bg-[#F1F6FF] p-3">
                <p>Monthly instalment <b>{formatKes(facility.instalment.monthlyInstalmentCents)}</b>{facility.instalment.nextDueDate && !facility.instalment.arrearsCents ? ' · next due ' + facility.instalment.nextDueDate : ''}</p>
                {facility.instalment.arrearsCents > 0 && <p className="text-red-800">Overdue <b>{formatKes(facility.instalment.arrearsCents)}</b> · {facility.instalment.daysLate} days late</p>}
                {Number(payForm.amountKes) > 0 && Math.round(Number(payForm.amountKes) * 100) < facility.instalment.expectedNowCents && <p className="font-semibold text-amber-900">{formatKes(facility.instalment.expectedNowCents - Math.round(Number(payForm.amountKes) * 100))} will still be due after this payment.</p>}
                {Math.round(Number(payForm.amountKes) * 100) > facility.instalment.expectedNowCents && Math.round(Number(payForm.amountKes) * 100) < facility.instalment.payoffCents && <p className="font-semibold text-[#126430]">{formatKes(Math.round(Number(payForm.amountKes) * 100) - facility.instalment.expectedNowCents)} extra is carried forward to your next instalment.</p>}
                <div className="flex flex-wrap gap-2 pt-1">{([['Instalment', facility.instalment.nextDueCents], ...(facility.instalment.arrearsCents > facility.instalment.nextDueCents ? [['All overdue', facility.instalment.arrearsCents]] : []), ['Full balance', facility.instalment.payoffCents]] as Array<[string, number]>)
                  .map(([name, cents]) => <button key={name} type="button" className="rounded-xl border bg-white px-3 py-2 font-semibold" onClick={() => setPayForm({...payForm, amountKes: kesFor(cents, facility.instalment.payoffCents)})}>{name}</button>)}</div>
              </div>}
              {activeNav === 'client:dashboard' && allocation && !facility?.instalment && <div className="flex flex-wrap gap-2">
                {[25,50,100].map(pct=><button type="button" key={pct} className="rounded-xl border px-3 py-3" onClick={()=>chooseFacility(facility.id,pct/100)}>{pct===100?'Full Balance':pct+'%'}</button>)}
                {allocation.cents>=5000000 && <button type="button" className="rounded-xl border px-3 py-3" onClick={()=>setPayForm({...payForm,amountKes:'50000'})}>KES 50k</button>}
              </div>}
              <PayToDetails payTo={facData.payTo} account={facility?.account_no} />
              {!facData.stkAvailable && <p>M-PESA prompts are not available right now. Pay first, then enter the M-PESA code or bank reference here.</p>}
              {payForm.channel === 'MPESA' ? (
                <div>
                  <label className="mb-1 block font-semibold text-[#4A5878]">M-Pesa Phone Number</label>
                  <input
                    required
                    aria-label="M-PESA phone" value={mpesaPhone}
                    onChange={(e) => setMpesaPhone(e.target.value)}
                    placeholder="0712345678 or +254712345678"
                    className="w-full rounded-xl border border-emerald-300 bg-emerald-50/40 px-3 py-2 font-mono font-semibold text-[#1F5F30]"
                  />
                  <p className="mt-1 text-[11px] text-[#047857]">
                    An STK Push prompt will be sent to this phone.
                  </p>
                </div>
              ) : (
                <div>
                  <label className="mb-1 block font-semibold text-[#4A5878]">{payForm.channel === 'MPESA_CODE' ? 'M-PESA code' : payForm.channel === 'CHEQUE' ? 'Cheque number' : 'Bank reference'}</label>
                  <input
                    required
                    aria-label="Payment reference" value={payForm.externalRef}
                    onChange={(e) => setPayForm({ ...payForm, externalRef: e.target.value })}
                    className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-mono"
                  />
                </div>
              )}
              {payForm.channel !== 'MPESA' && <label className="block font-semibold">{payForm.channel === 'CHEQUE' ? 'Cheque date' : 'Date paid'} (any past date, or leave empty for today)
                <input type="date" max={nairobiToday()} className="block w-full rounded-xl border p-2" value={payForm.valueDate}
                  onChange={e=>setPayForm({...payForm,valueDate:e.target.value})} />
              </label>}
              {allocation && Number(payForm.amountKes)>0 && payForm.channel === 'CHEQUE' && Number(payForm.amountKes)*100 <= allocation.cents && !facility?.instalment && <p className="rounded-xl bg-[#F1F6FF] p-3">
                Balance after clearing · <strong>{formatKes(allocation.cents - Math.round(Number(payForm.amountKes)*100))}</strong>
              </p>}
              {payForm.channel !== 'MPESA' && <p>{payForm.channel === 'CHEQUE' ? 'Your balance changes once the cheque clears.' : 'Finance checks the payment against the bank statement, then your balance updates. You can follow it under Payments.'}</p>}
              <button
                type="submit"
                disabled={submittingPayment || !allocation || !agreementsReady || (payForm.channel==='MPESA' && !facData.stkAvailable)}
                className={`w-full rounded-xl py-2.5 font-semibold text-white disabled:opacity-50 ${
                  payForm.channel === 'MPESA'
                    ? 'bg-[#047857] hover:bg-[#1F5F30]'
                    : 'rc-btn-primary'
                }`}
              >
                {payForm.channel === 'MPESA'
                  ? submittingPayment
                    ? 'Sending STK Push...'
                    : 'Push M-Pesa STK Prompt'
                  : 'Submit Payment'}
              </button>
            </form>}
          </div>
  );

  const needsAccount = !['client:team','client:support','client:ai-scoring','client:scoring-history','client:split-setup','client:split-ledger'].includes(activeNav);
  if (!loaded && !loadFailure && needsAccount) return <p role="status" className="p-4">Loading account…</p>;
  return (
    <div className="space-y-5">
      {loadFailure && <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm">
        {loadFailure} {loaded && 'Showing the last successful update.'}
        <button type="button" onClick={loadAll} className="ml-2 rounded-xl border px-3 py-3">Retry account</button>
      </div>}
      {!loaded && needsAccount && activeNav !== 'client:contracts' ? null : <>
      {![
        'client:dashboard',
        'client:analytics',
        'client:ai-scoring',
        'client:scoring-history',
        'client:split-setup',
        'client:split-ledger',
        'client:products',
        'client:apply',
        'client:applications',
        'client:facilities',
        'client:schedules',
        'client:team',
      ].includes(activeNav) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
              {user.smeId ? (kyc.profile?.full_name || 'SME Portal') : user.fullName}
            </h1>
            <p className="text-xs text-[#4A5878]">
              {user.smeId ? 'Company workspace' : 'Individual & Sole-Proprietor Workspace'} • Activity:{' '}
              <strong>{kyc.profile?.business_activity || (user.smeId ? 'Company' : 'Individual Borrower')}</strong> • KRA:{' '}
              <strong>{kyc.profile?.kra_pin || '—'}</strong>
            </p>
          </div>
          <Badge tone="teal">KYC {kyc.profile?.kyc_status || 'Unavailable'}</Badge>
        </div>
      )}

      {readOnly && <p role="status" className="rounded-xl bg-amber-50 p-3 text-sm">Read-only access. You can view records and download reports.</p>}
      {msg && (
        <div role="status" className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0" /> {msg}
        </div>
      )}
      {err && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      {/* 1. DASHBOARD > OVERVIEW & ANALYTICS */}
      {(activeNav === 'client:dashboard' || activeNav === 'client:analytics') && (
        <ClientDashboardModule
          user={user}
          activeNav={activeNav}
          facilities={facData.facilities}
          receipts={facData.receipts}
          apps={apps}
          kyc={kyc}
          cases={cases}
          onReload={loadAll}
          repayment={repayment}
          onPay={canPay ? id => {
            chooseFacility(id);
            const desk = document.getElementById('repayment-desk');
            desk?.focus({preventScroll:true});
            desk?.scrollIntoView({block:'start'});
          } : undefined}
        />
      )}

      {/* 2. PRODUCTS, APPLY & APPLICATIONS */}
      {(activeNav === 'client:products' ||
        activeNav === 'client:apply' ||
        activeNav === 'client:applications') && (
        <ClientProductsModule
          user={user}
          activeNav={activeNav}
          products={products}
          apps={apps}
          kyc={kyc}
          applyForm={applyForm}
          setApplyForm={setApplyForm}
          onReload={loadAll}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
      )}

      {/* 3. FACILITIES & SCHEDULES */}
      {(activeNav === 'client:facilities' || activeNav === 'client:schedules') && (
        <ClientFacilitiesModule
          user={user}
          activeNav={activeNav}
          facilities={facData.facilities}
          receipts={facData.receipts}
          canPay={Boolean(canPay)}
          stkAvailable={Boolean(facData.stkAvailable)}
          payTo={facData.payTo}
          requests={requests}
          canRequest={!readOnly && user.role !== 'OPERATIONS_OFFICER'}
          defaultPhone={kyc.profile?.phone}
          drawdowns={facData.drawdowns}
          onReload={loadAll}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
      )}

      {(activeNav === 'client:pay' || activeNav === 'client:receipts') && <RequestList kind="PAYMENT" requests={requests} canChange={canPay} onReload={loadAll} onError={setErr} />}

      {/* 4A. PAYMENTS > MAKE PAYMENT (DEDICATED REPAYMENT DESK) */}
      {activeNav === 'client:pay' && (
        <div className="grid gap-5 lg:grid-cols-12">
          <div className="lg:col-span-7 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3 text-xs">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-bold text-[#162E6E]">
                <Wallet className="h-4 w-4 text-[#17803A]" /> Select Active Facility to Pay
              </h2>
              <p className="text-[#4A5878] mt-0.5">
                Choose a facility. For multiple balances, select the drawdown before using an amount preset.
              </p>
            </div>
            {payableFacilities.length === 0 ? (
              <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-[#4A5878]">
                No facilities available for payment yet.
              </div>
            ) : (
              payableFacilities.map((f) => {
                const isSelected = facility?.id === f.id;
                return (
                  <div
                    key={f.id}
                    className={`rounded-xl border p-4 transition ${
                      isSelected
                        ? 'border-[#162E6E] bg-[#EEF3FD] ring-1 ring-[#162E6E]/20'
                        : 'border-[#DCE4F2] bg-[#F7F9FE]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 font-bold text-[#162E6E]">
                      <span>
                        {f.facility_no} — {f.product_family.replace(/_/g, ' ')}
                      </span>
                      <Badge>{f.status}</Badge>
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-2">
                      <div>
                        Principal: <strong>{formatKes(f.disbursed_principal_cents)}</strong>
                      </div>
                      <div>
                        Outstanding:{' '}
                        <strong className="text-[#0149C5]">{formatKes(f.outstanding_principal_cents)}</strong>
                      </div>
                      <div>
                        Maturity: <strong>{f.maturity_date || '—'}</strong>
                      </div>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {[
                        { label: '25%', pct: 0.25 },
                        { label: '50%', pct: 0.5 },
                        { label: 'Full Balance', pct: 1 },
                      ].map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          disabled={!canPay} onClick={() => chooseFacility(f.id, preset.pct)}
                          className="rounded-lg border border-[#DCE4F2] bg-white px-2.5 py-1 font-semibold text-[#162E6E] hover:bg-blue-50"
                        >
                          Pay {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {repayment}
        </div>
      )}

      {/* 4B. PAYMENTS > RECEIPTS (DEDICATED RECEIPTS & CLEARING LEDGER) */}
      {activeNav === 'client:receipts' && (
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-bold text-[#162E6E]">
                <Receipt className="h-4 w-4 text-[#17803A]" /> Payment Receipts &amp; Clearing Ledger
              </h2>
              <p className="text-[#4A5878] mt-0.5">
                Audit settled and pending-clearing payment receipts across all channels.
              </p>
            </div>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-semibold text-[#162E6E] hover:bg-blue-50"
            >
              <Printer className="h-3.5 w-3.5" /> Print Receipts
            </button>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={receiptSearch}
                onChange={(e) => setReceiptSearch(e.target.value)}
                placeholder="Search receipt no. or reference..."
                className="w-full rounded-xl border border-[#DCE4F2] pl-8 pr-3 py-2"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(['ALL', 'MPESA', 'BANK_TRANSFER', 'CHEQUE'] as const).map((ch) => (
                <button
                  key={ch}
                  type="button"
                  onClick={() => setReceiptChannelFilter(ch)}
                  className={`rounded-xl px-3 py-1.5 font-semibold ${
                    receiptChannelFilter === ch
                      ? 'bg-[#162E6E] text-white'
                      : 'bg-[#F7F9FE] text-[#4A5878] hover:bg-blue-50'
                  }`}
                >
                  {ch.replace(/_/g, ' ')}
                </button>
              ))}
            </div>
          </div>

          {(() => {
            const q = receiptSearch.trim().toLowerCase();
            const list = facData.receipts.filter((r) => {
              if (receiptChannelFilter !== 'ALL' && r.channel !== receiptChannelFilter) return false;
              if (!q) return true;
              return (
                String(r.receipt_no || '').toLowerCase().includes(q) ||
                String(r.external_ref || '').toLowerCase().includes(q)
              );
            });
            if (list.length === 0) {
              return (
                <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-8 text-center text-[#4A5878]">
                  No payment receipts match your filter.
                </div>
              );
            }
            return (
              <div className="space-y-2">
                {list.map((r) => (
                  <div
                    key={r.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] p-3.5"
                  >
                    <div>
                      <div className="font-mono font-bold text-[#162E6E]">
                        {r.receipt_no} &bull; {r.channel.replace(/_/g, ' ')}
                      </div>
                      <div className="text-[11px] text-[#4A5878]">
                        Facility: {facData.facilities.find(f => f.id === r.facility_id)?.facility_no ?? r.facility_id}
                        {r.drawdown_id && <> · {facData.drawdowns.find(d => d.id === r.drawdown_id)?.drawdown_no ?? r.drawdown_id}</>}<br />
                        Ref: {r.external_ref} &bull; Value Date: {r.value_date || r.created_at?.slice(0, 10) || '—'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono-num font-bold text-emerald-700">
                        {formatKes(r.amount_cents)}
                      </span>
                      <Badge tone={r.clearing_status === 'CLEARED' ? 'green' : 'gold'}>
                        {r.clearing_status}
                      </Badge>
                    </div>
                  </div>
                ))}
              </div>
            );
          })()}
        </div>
      )}

      {/* 5A. COMPLIANCE > KYC PROFILE (DEDICATED IDENTITY & REGISTRY PROFILE) */}
      {activeNav === 'client:kyc' && (
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-4 text-xs">
          <h2 className="flex items-center gap-2 text-sm font-bold text-[#162E6E]">
            <ShieldCheck className="h-4 w-4 text-[#17803A]" /> KYC &amp; Compliance Profile
          </h2>
          <p>KYC status · {kyc.profile?.kyc_status ?? 'Unavailable'}</p>
          {kyc.profile && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 rounded-xl bg-[#F7F9FE] p-4 border border-[#DCE4F2]">
              <div>
                <div className="text-[#4A5878]">{user.smeId ? 'Legal name' : 'Full Name'}</div>
                <div className="mt-0.5 font-bold text-[#162E6E]">{kyc.profile.full_name}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">{user.smeId ? 'Registration number' : 'National ID'}</div>
                <div className="mt-0.5 font-mono font-bold text-[#162E6E]">{user.smeId ? kyc.profile.registration_number : kyc.profile.national_id}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">KRA PIN</div>
                <div className="mt-0.5 font-mono font-bold text-[#162E6E]">{kyc.profile.kra_pin}</div>
              </div>
              <div>
                <div className="text-[#4A5878]">Business Activity</div>
                <div className="mt-0.5 font-bold text-[#162E6E]">{kyc.profile.business_activity}</div>
              </div>
            </div>
          )}
          <div className="space-y-2">
            <h3 className="font-bold uppercase text-[#4A5878]">External Registry Verification Checks</h3>
            {kyc.checks.length === 0 ? (
              <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-5 text-center text-[#4A5878]">
                No registry checks recorded yet.
              </div>
            ) : (
              kyc.checks.map((chk) => (
                <div
                  key={chk.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DCE4F2] p-3.5"
                >
                  <div>
                    <div className="font-bold text-[#162E6E]">
                      {String(chk.provider || '').replace(/_/g, ' ')} &bull; Ref:{' '}
                      <span className="font-mono">{chk.reference_no}</span>
                    </div>
                    <div className="text-[11px] text-[#4A5878]">{chk.summary}</div>
                  </div>
                  <Badge tone={chk.result_status === 'MATCHED' ? 'green' : 'gold'}>{chk.result_status}</Badge>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 5B. COMPLIANCE > DOCUMENTS (DEDICATED DOCUMENT VAULT & UPLOAD MANAGER) */}
      {activeNav === 'client:documents' && (
        <div className="grid gap-5 lg:grid-cols-12 text-xs">
          <div className="lg:col-span-7 rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
            <h2 className="flex items-center gap-2 text-sm font-bold text-[#162E6E]">
              <FileText className="h-4 w-4 text-[#0149C5]" /> Compliance Document Vault ({kyc.documents.length})
            </h2>
            {user.smeId && (() => {
              const today = nairobiToday();
              const held = new Set(kyc.documents.filter((d) => !['REJECTED', 'EXPIRED'].includes(d.status) && !(d.expiry_date && d.expiry_date < today)).map((d) => d.doc_type === 'KRA_TCC' ? 'KRA_TAX_COMPLIANCE' : d.doc_type));
              const missing = SME_PAPERS.filter(([kind]) => (REQUIRED_DOCUMENTS.includes(kind) || ['KRA_PIN', 'KRA_TAX_COMPLIANCE'].includes(kind)) && !held.has(kind));
              return missing.length ? <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-950">
                <p className="font-bold">Still needed</p>
                <div className="mt-2 flex flex-wrap gap-2">{missing.map(([kind, name]) => <button key={kind} type="button" disabled={Boolean(readOnly)} onClick={() => setPaper({ kind, file: paper.file })} className="rounded-xl border border-amber-300 bg-white px-3 py-1.5 font-semibold">{name}</button>)}</div>
              </div> : <p className="rounded-xl bg-emerald-50 p-3 font-semibold text-emerald-900">All the main company documents are on file.</p>;
            })()}
            {kyc.documents.length === 0 ? (
              <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-[#4A5878]">
                No KYC or statement documents uploaded yet.
              </div>
            ) : (
              kyc.documents.map((d) => (
                <div
                  key={d.id}
                  className="flex items-center justify-between rounded-xl border border-[#DCE4F2] p-3"
                >
                  <div>
                    <div className="font-bold text-[#162E6E]">{d.title}</div>
                    <div className="text-[11px] text-[#4A5878]">
                      {COMPANY_DOCUMENTS[d.doc_type] || String(d.doc_type).replace(/_/g, ' ')} &bull; {d.file_name} · v{d.version}{d.expiry_date && <> · expires {d.expiry_date}</>}
                      {d.notes && <p>Review notes · {d.notes}</p>}
                      {d.sha256 ? <button type="button" className="block underline" onClick={() =>
                        downloadKycOriginal(d.id,d.file_name).catch(error => setErr(error.message))
                      }>Download original</button> : <p>Filename on record; original unavailable.</p>}
                    </div>
                  </div>
                  <Badge tone={d.status === 'VERIFIED' ? 'green' : 'gold'}>{d.status}</Badge>
                </div>
              ))
            )}
          </div>

          <div className="lg:col-span-5 rounded-2xl border border-[#DCE4F2] bg-white p-5">
            <h2 className="mb-3 flex items-center gap-2 text-sm font-bold text-[#162E6E]">
              <Upload className="h-4 w-4 text-[#17803A]" /> Upload KYC / Statement
            </h2>
            {user.smeId ? (
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                const form = e.currentTarget;
                setMsg(null);
                setErr(null);
                const problem = documentError(paper);
                if (problem) return setErr(problem);
                setUploadingDoc(true);
                try {
                  await uploadCompanyDocument(user.smeId!, paper);
                  form.reset();
                  setMsg(`${paper.title?.trim() || COMPANY_DOCUMENTS[paper.kind]} uploaded for review.`);
                  setPaper({ kind: paper.kind });
                  await loadAll();
                } catch (error) {
                  setErr(error instanceof Error ? error.message : 'Document upload failed.');
                } finally {
                  setUploadingDoc(false);
                }
              }}
            >
              <label className="block font-semibold text-[#4A5878]">Document
                <select value={paper.kind} onChange={(e) => setPaper({ kind: e.target.value, file: paper.file })} className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal">
                  {SME_PAPERS.map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}
                </select>
              </label>
              {paper.kind === 'OTHER' && <label className="block font-semibold text-[#4A5878]">Document name
                <input required maxLength={120} value={paper.title || ''} onChange={(e) => setPaper({ ...paper, title: e.target.value })} className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal" />
              </label>}
              {paper.kind === 'CR12_OWNERSHIP' ? <label className="block font-semibold text-[#4A5878]">Date issued
                <input required type="date" max={nairobiToday()} value={paper.issued || ''} onChange={(e) => setPaper({ ...paper, issued: e.target.value })} className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal" />
              </label> : <label className="block font-semibold text-[#4A5878]">Expiry date (optional)
                <input type="date" min={nairobiToday()} value={paper.expiry || ''} onChange={(e) => setPaper({ ...paper, expiry: e.target.value })} className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal" />
              </label>}
              <input required type="file" aria-label="Document file" accept={DOCUMENT_FILES} onChange={(e) => setPaper({ ...paper, file: e.target.files?.[0] })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
              <p className="text-[#4A5878]">PDF, Word, JPG or PNG, up to {MAX_UPLOAD_MB} MB.</p>
              <button type="submit" disabled={uploadingDoc || Boolean(readOnly)} className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold disabled:opacity-50">{uploadingDoc ? 'Uploading…' : 'Upload document'}</button>
            </form>
            ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const file = new FormData(form).get('original');
                setMsg(null);
                setErr(null);
                if (!(file instanceof File) || !file.size || file.size > MAX_UPLOAD_BYTES) {
                  setErr(`Select a non-empty original file of up to ${MAX_UPLOAD_MB} MB.`);
                  return;
                }
                setUploadingDoc(true);
                try {
                  const sent = await readUpload(file);
                  await apiFetch('/crm/kyc/documents', {
                    method: 'POST',
                    body: JSON.stringify({...docForm, fileName: sent.fileName, contentBase64: sent.contentBase64}),
                  });
                  form.reset();
                  setDocForm({docType:'MPESA_STATEMENT', title:'', expiryDate:''});
                  setMsg(`Document "${docForm.title}" uploaded for review.`);
                  await loadAll();
                } catch (error) {
                  setErr(error instanceof Error ? error.message : 'Document upload failed.');
                } finally {
                  setUploadingDoc(false);
                }
              }}
              className="space-y-3"
            >
              <div>
                <label className="mb-1 block font-semibold text-[#4A5878]">Document Category</label>
                <select
                  value={docForm.docType}
                  onChange={(e) => setDocForm({ ...docForm, docType: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                >
                  <option value="MPESA_STATEMENT">M-Pesa Statement</option>
                  <option value="KRA_PIN">KRA PIN certificate</option>
                  <option value="BANK_STATEMENT">Bank Statement</option>
                  <option value="KRA_TAX_COMPLIANCE">KRA Tax Compliance (TCC)</option>
                  <option value="NATIONAL_ID">National ID</option>
                  <option value="BUSINESS_PERMIT">Business Permit</option>
                </select>
              </div>
              <input
                required
                placeholder="Document Title"
                value={docForm.title}
                onChange={(e) => setDocForm({ ...docForm, title: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
              <label className="block font-semibold text-[#4A5878]">
                Expiry date (optional)
                <input
                  type="date"
                  min={nairobiToday()}
                  value={docForm.expiryDate}
                  onChange={(e) => setDocForm({ ...docForm, expiryDate: e.target.value })}
                  className="mt-1 w-full rounded-xl border border-[#DCE4F2] px-3 py-2 font-normal"
                />
              </label>
              <input
                required
                type="file" name="original" accept={DOCUMENT_FILES + ',.csv,.xls,.xlsx'} aria-label="Original file "
                className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
              />
              <button
                type="submit"
                disabled={uploadingDoc || Boolean(readOnly)}
                className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold"
              >
                {uploadingDoc ? 'Uploading…' : 'Upload Document'}
              </button>
            </form>
            )}
          </div>
        </div>
      )}

      {activeNav === 'client:contracts' && (
        <section className="print-document space-y-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-bold text-[#162E6E]">
              <FileCheck2 className="h-4 w-4 text-[#17803A]" /> Facility Agreements
            </h2>
            <button type="button" disabled={!agreementsReady || !facData.facilities.length}
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE4F2] px-3 py-2 font-semibold text-[#162E6E] disabled:opacity-50">
              <Printer className="h-3.5 w-3.5" /> Print Summary
            </button>
          </div>
          {!agreementsReady ? (
            <p>{agreementsFailed ? 'Unable to load agreements.' : 'Loading agreements…'}</p>
          ) : !facData.facilities.length ? (
            <p>No facilities on file for this borrower.</p>
          ) : facData.facilities.map(f => {
            const application = apps.find(a => a.id === f.application_id && a.borrower_id === f.obligor_id);
            return (
              <article key={f.id} className="break-inside-avoid space-y-1 rounded-xl border border-[#DCE4F2] p-4">
                <h3 className="font-bold text-[#162E6E]">{f.agreement_ref?.trim() || 'Agreement reference unavailable'}</h3>
                <p>Borrower · {f.obligor_name} ({f.obligor_id})</p>
                <p>Facility · {f.facility_no} · {f.status}</p>
                <p>Application · {application?.application_no || 'Source unavailable'}</p>
                <p>Product · {String(f.product_family).replace(/_/g, ' ')} · Approved limit · {formatKes(f.approved_limit_cents)}</p>
                <p>Maturity · {f.maturity_date || 'Unavailable'}</p>
                <p>Signature evidence · Unavailable in this register</p>
              </article>
            );
          })}
        </section>
      )}

      {activeNav === 'client:support' && <ClientHelpDesk readOnly={Boolean(readOnly)} key={user.userId} onCreated={loadAll} />}

      {/* 7. AUTONOMOUS AI CREDIT SCORING */}
      {(activeNav === 'client:ai-scoring' || activeNav === 'client:scoring-history') && (
        <ClientCreditScoringModule
          user={user}
          activeNav={activeNav}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
      )}

      {/* 8. AUTOMATED PAYBILL SPLIT PAYMENTS */}
      {(activeNav === 'client:split-setup' || activeNav === 'client:split-ledger') && (
        <ClientSplitPaymentsModule
          user={user}
          activeNav={activeNav}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
      )}

      {/* 9. TEAM & USERS (SELF-CONTAINED PORTAL USER & ROLE MANAGEMENT) */}
      {activeNav === 'client:team' && (
        <ClientTeamModule
          user={user}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
      )}

      <MpesaStkPushModal
        session={stkSession}
        onClose={() => setStkSession(null)}
        onCompleted={(completed) => {
          setMsg(
            `M-Pesa payment confirmed (${completed.mpesa_receipt_no}) — facility balance updated.`
          );
          loadAll();
        }}
      />
      </>}
    </div>
  );
};
