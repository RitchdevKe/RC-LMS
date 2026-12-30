import { useKeptState } from '../../hooks/useKeptState';
import { PASSWORD_HINT, PASSWORD_INPUT } from '../../utils/password';
import React, { useEffect, useRef, useState } from 'react';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';
import { apiFetch } from '../../api/client';
import { AuthUser } from '../../types';
import { Modal } from '../../components/common/Modal';
import { RegistryModule } from './RegistryModule';
import { KycModule } from './KycModule';
import { CreditModule } from './CreditModule';
import { CrmModule } from './CrmModule';
import { ProductsSubmodule } from './ProductsSubmodule';
import { FacilitiesModule } from './FacilitiesModule';
import { PayrollOpsModule } from './PayrollOpsModule';

export const AdminModulesPart1: React.FC<{creditStart?:{id:string;family:string};setCreditStart?:(value?:{id:string;family:string})=>void; activeNav: string; user?: AuthUser; onNavigate?: (nav: string) => void }> = ({
  activeNav,
  user,
  onNavigate,creditStart,setCreditStart,
}) => {
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Module payloads
  const [leadsData, setLeadsData] = useKeptState<{
    leads: any[];
    campaigns: any[];
    opportunities: any[];
    activities: any[];
    smes?: any[];
    individuals?: any[];
    affiliates?: any[];
  }>('main1:leadsData', {
    leads: [],
    campaigns: [],
    opportunities: [],
    activities: [],
    smes: [],
    individuals: [],
    affiliates: [],
  });
  const [custData, setCustData] = useKeptState<{ individuals: any[]; smes: any[]; branches: any[]; directors: any[]; affiliates?: any[] }>('main1:custData', {
    individuals: [],
    smes: [],
    branches: [],
    directors: [],
    affiliates: [],
  });
  const [kycData, setKycData] = useKeptState<{ documents: any[]; checks: any[]; smes?: any[]; individuals?: any[] }>('main1:kycData', {
    documents: [],
    checks: [],
    smes: [],
    individuals: [],
  });
  const [creditData, setCreditData] = useKeptState<{ applications: any[]; smes: any[]; individuals: any[] }>('main1:creditData', {
    applications: [],
    smes: [],
    individuals: [],
  });
  const [productsData, setProductsData] = useKeptState<{
    products: any[];
    pricingHistory: any[];
    pricingRequests?: any[];
    smes: any[];
    individuals: any[];
  }>('main1:productsData', { products: [], pricingHistory: [], smes: [], individuals: [] });
  const [facData, setFacData] = useKeptState<{ facilities: any[]; drawdowns: any[]; salaryAdvances: any[]; assets?: any[] }>('main1:facData', {
    facilities: [],
    drawdowns: [],
    salaryAdvances: [],
    assets: [],
  });
  const [payrollData, setPayrollData] = useKeptState<{
    batches: any[];
    drawdowns: any[];
    employerProfiles: any[];
    rosterPeriods: any[];
    statusHistory: any[];
  } | null>('main1:payrollData', null);
  const [newIndOpen, setNewIndOpen] = useState(false);
  const [indForm, setIndForm] = useState({
    fullName: '',
    nationalId: '',
    phone: '',
    email: '',
    kraPin: '',
    county: '',
    businessActivity: '',
    referredByAffiliateId: '',
    createPortalUser: false,
    portalPassword: '',
  });

  const mod = activeNav.split(':')[0];
  // Each area is loaded once with a notice. After that it stays on screen while fresh records arrive.
  const area = activeNav === 'credit:products' ? 'products' : mod === 'marketing' ? 'crm' : mod;
  const [ready, setReady] = useKeptState<Record<string, boolean>>('main1:ready', {});

  // A refresh nobody asked for leaves messages alone: it clears only a failure of its own.
  const refreshError = useRef<string | null>(null);
  const readData = async (background = false) => {
    if (!background) setErr(null);
    try {
      if (mod === 'marketing' || mod === 'crm') {
        setLeadsData(await apiFetch('/crm/leads'));
      } else if (mod === 'registration') {
        const d = await apiFetch<any>('/crm/customers');
        setCustData(d);
      } else if (mod === 'kyc') {
        setKycData(await apiFetch('/crm/kyc'));
      } else if (activeNav === 'credit:products' || mod === 'products') {
        const d = await apiFetch<{ products: any[]; pricingHistory?: any[]; pricingRequests?: any[]; smes?: any[]; individuals?: any[] }>('/credit/products');
        setProductsData({
          products: d.products || [],
          pricingHistory: d.pricingHistory || [],
          pricingRequests: d.pricingRequests || [],
          smes: d.smes || [],
          individuals: d.individuals || [],
        });
      } else if (mod === 'credit') {
        const d = await apiFetch<{ applications: any[]; smes?: any[]; individuals?: any[] }>('/credit/applications');
        setCreditData({
          applications: d.applications || [],
          smes: d.smes || [],
          individuals: d.individuals || [],
        });
      } else if (mod === 'loans') {
        setFacData(await apiFetch('/credit/facilities'));
      } else if (mod === 'payroll') {
        const d = await apiFetch<{
          batches: any[];
          drawdowns?: any[];
          employerProfiles?: any[];
          rosterPeriods?: any[];
          statusHistory?: any[];
        }>('/sme/payroll-batches');
        setPayrollData({
          batches: d.batches || [],
          drawdowns: d.drawdowns || [],
          employerProfiles: d.employerProfiles || [],
          rosterPeriods: d.rosterPeriods || [],
          statusHistory: d.statusHistory || [],
        });
      }
      const own = refreshError.current;
      refreshError.current = null;
      if (own) setErr((shown) => (shown === own ? null : shown));
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'Failed to load data';
      refreshError.current = message;
      setErr(message);
    } finally {
      setReady((r) => (r[area] ? r : { ...r, [area]: true }));
    }
  };

  const loadData = () => readData();
  useVisibleRefresh(() => readData(true), mod === 'payroll' || mod === 'loans');
  useEffect(() => {
    setMsg(null); // a confirmation belongs to the screen it came from
    loadData();
  }, [activeNav]);
  // Confirmations fade on their own; errors stay until dismissed.
  useEffect(() => {
    if (!msg) return;
    const t = window.setTimeout(() => setMsg(null), 6000);
    return () => window.clearTimeout(t);
  }, [msg]);

  if (!ready[area]) {
    return <div role="status" className="rc-late rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center text-xs text-[#4A5878]">Loading module...</div>;
  }

  return (
    <div className="space-y-5">
      {/* Fixed above any open dialog so results are seen wherever the form sits on the page. */}
      {msg && (
        <div role="status" className="fixed right-4 top-20 z-[1000] flex max-w-md items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-800 shadow-lg">
          <span>{msg}</span>
          <button type="button" onClick={() => setMsg(null)} className="font-bold">×</button>
        </div>
      )}
      {err && (
        <div role="alert" className="fixed right-4 top-36 z-[1000] flex max-w-md items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800 shadow-lg">
          <span>{err}</span>
          <button type="button" onClick={() => setErr(null)} className="font-bold">×</button>
        </div>
      )}

      {/* CRM (COMBINED MARKETING + RELATIONSHIP MANAGEMENT) */}
      {(mod === 'marketing' || mod === 'crm') && (
        <CrmModule
          key={activeNav}
          activeNav={activeNav}
          user={user}
          leadsData={leadsData}
          onReload={loadData}
          onNavigate={onNavigate}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 4. REGISTRATION & CUSTOMER 360 */}
      {mod === 'registration' && (
        <RegistryModule
          key={activeNav}
          apply={(id,family)=>{setCreditStart?.({id,family});onNavigate?.('credit:applications')}}
          activeNav={activeNav}
          user={user}
          custData={custData}
          onReload={() => readData()}
          onNavigate={onNavigate}
          onOpenRegisterInd={() => setNewIndOpen(true)}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 5. KYC & DOCUMENT MANAGEMENT */}
      {mod === 'kyc' && (
        <KycModule
          key={activeNav}
          activeNav={activeNav}
          user={user}
          kycData={kycData}
          onReload={loadData}
          onNavigate={onNavigate}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 6. CREDIT & UNDERWRITING */}
      {mod === 'credit' && activeNav !== 'credit:products' && (
        <CreditModule key={activeNav} openApprovals={()=>onNavigate?.('operations:approvals')} creditStart={creditStart} clearStart={()=>setCreditStart?.(undefined)}
          activeNav={activeNav}
          user={user}
          creditData={creditData}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 7. PRODUCTS & PRICING (SUBMODULE UNDER CREDIT) */}
      {(mod === 'products' || activeNav === 'credit:products') && (
        <ProductsSubmodule
          user={user}
          productsData={productsData}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 8. LOANS & FACILITIES */}
      {mod === 'loans' && (
        <FacilitiesModule
          key={activeNav}
          openBatches={onNavigate && user?.access?.allowedSubmodules.includes('payroll:batches') ? ()=>onNavigate('payroll:batches') : undefined}
          activeNav={activeNav}
          user={user}
          facData={facData}
          onReload={() => readData()}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 9. PAYROLL PROCESSING & EMPLOYER OPERATIONS */}
      {mod === 'payroll' && payrollData && (
        <PayrollOpsModule
          key={activeNav}
          activeNav={activeNav}
          user={user}
          payrollData={payrollData}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* Register Individual Modal */}
      <Modal open={newIndOpen} onClose={() => setNewIndOpen(false)} title="Register Individual / Sole-Proprietor Borrower">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/crm/individuals', {
                method: 'POST',
                body: JSON.stringify({
                  ...indForm,
                  referredByAffiliateId: indForm.referredByAffiliateId || undefined,
                }),
              });
              setNewIndOpen(false);
              setMsg(
                indForm.createPortalUser
                  ? `Individual ${indForm.fullName} registered & Client Portal login provisioned.`
                  : `Individual ${indForm.fullName} registered.`
              );
              setIndForm({
                fullName: '',
                nationalId: '',
                phone: '',
                email: '',
                kraPin: '',
                county: '',
                businessActivity: '',
                referredByAffiliateId: '',
                createPortalUser: false,
                portalPassword: '',
              });
              loadData();
            } catch (ex: unknown) {
              setErr(ex instanceof Error ? ex.message : 'Failed to register individual');
            }
          }}
          className="space-y-3 text-xs"
        >
          <input required placeholder="Full Name" value={indForm.fullName} onChange={(e) => setIndForm({ ...indForm, fullName: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2" />
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="National ID" value={indForm.nationalId} onChange={(e) => setIndForm({ ...indForm, nationalId: e.target.value })} className="rounded-xl border border-[#DCE4F2] px-3 py-2" />
            <input placeholder="KRA PIN (e.g. A00...)" value={indForm.kraPin} onChange={(e) => setIndForm({ ...indForm, kraPin: e.target.value })} className="rounded-xl border border-[#DCE4F2] px-3 py-2" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Phone (+254...)" value={indForm.phone} onChange={(e) => setIndForm({ ...indForm, phone: e.target.value })} className="rounded-xl border border-[#DCE4F2] px-3 py-2" />
            <input type="email" placeholder="Email Address" value={indForm.email} onChange={(e) => setIndForm({ ...indForm, email: e.target.value })} className="rounded-xl border border-[#DCE4F2] px-3 py-2" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input placeholder="County (e.g. Nairobi)" value={indForm.county} onChange={(e) => setIndForm({ ...indForm, county: e.target.value })} className="rounded-xl border border-[#DCE4F2] px-3 py-2" />
            <input placeholder="Business Activity" value={indForm.businessActivity} onChange={(e) => setIndForm({ ...indForm, businessActivity: e.target.value })} className="rounded-xl border border-[#DCE4F2] px-3 py-2" />
          </div>
          <select value={indForm.referredByAffiliateId} onChange={(e) => setIndForm({ ...indForm, referredByAffiliateId: e.target.value })} className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2 bg-white">
            <option value="">No Affiliate Attribution</option>
            {(custData.affiliates || []).map((a) => (
              <option key={a.id} value={a.id}>{a.full_name} ({a.affiliate_code})</option>
            ))}
          </select>
          <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3 space-y-2">
            <label className="flex items-center gap-2 font-semibold text-[#162E6E] cursor-pointer">
              <input type="checkbox" checked={indForm.createPortalUser} onChange={(e) => setIndForm({ ...indForm, createPortalUser: e.target.checked })} className="accent-[#1F9D45]" />
              Provision SME/Client Portal Login (sme.mkash.co.ke)
            </label>
            {indForm.createPortalUser && (
              <input
                required
                {...PASSWORD_INPUT}
                type="password"
                aria-label="First SME portal password"
                placeholder="First password (min 8 characters)"
                value={indForm.portalPassword}
                onChange={(e) => setIndForm({ ...indForm, portalPassword: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2"
              />
            )}
            {indForm.createPortalUser && <p className="text-xs text-[#4A5878]">{PASSWORD_HINT}</p>}
          </div>
          <button type="submit" className="rc-btn-orange w-full rounded-xl py-2.5 font-semibold">Register Individual</button>
        </form>
      </Modal>
    </div>
  );
};
