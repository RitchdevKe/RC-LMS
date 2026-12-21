import React, { useEffect, useState } from 'react';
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
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  // Module payloads
  const [leadsData, setLeadsData] = useState<{
    leads: any[];
    campaigns: any[];
    opportunities: any[];
    activities: any[];
    smes?: any[];
    individuals?: any[];
    affiliates?: any[];
  }>({
    leads: [],
    campaigns: [],
    opportunities: [],
    activities: [],
    smes: [],
    individuals: [],
    affiliates: [],
  });
  const [custData, setCustData] = useState<{ individuals: any[]; smes: any[]; branches: any[]; directors: any[]; affiliates?: any[] }>({
    individuals: [],
    smes: [],
    branches: [],
    directors: [],
    affiliates: [],
  });
  const [kycData, setKycData] = useState<{ documents: any[]; checks: any[]; smes?: any[]; individuals?: any[] }>({
    documents: [],
    checks: [],
    smes: [],
    individuals: [],
  });
  const [creditData, setCreditData] = useState<{ applications: any[]; smes: any[]; individuals: any[] }>({
    applications: [],
    smes: [],
    individuals: [],
  });
  const [productsData, setProductsData] = useState<{
    products: any[];
    pricingHistory: any[];
    pricingRequests?: any[];
    smes: any[];
    individuals: any[];
  }>({ products: [], pricingHistory: [], smes: [], individuals: [] });
  const [facData, setFacData] = useState<{ facilities: any[]; drawdowns: any[]; salaryAdvances: any[]; assets?: any[] }>({
    facilities: [],
    drawdowns: [],
    salaryAdvances: [],
    assets: [],
  });
  const [payrollData, setPayrollData] = useState<{
    batches: any[];
    drawdowns: any[];
    employerProfiles: any[];
    rosterPeriods: any[];
    statusHistory: any[];
  } | null>(null);
  const [newSmeOpen, setNewSmeOpen] = useState(false);
  const [newIndOpen, setNewIndOpen] = useState(false);
  const [smeForm, setSmeForm] = useState({
    borrowerCategory:'BOTH',legalName: '',
    tradingName: '',
    registrationNumber: '',
    kraPin: '',
    sector: '',
    isIspTelecom: false,
    county: '',
    address: '',
    primaryContactName: '',
    primaryContactPhone: '',
    primaryContactEmail: '',
    nextPayrollDate: '',
    referredByAffiliateId: '',
    createPortalUser: true,
    portalPassword: '',
  });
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

  const readData = async (background = false) => {
    if (!background) setLoading(true);
    setErr(null);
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
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to load data');
    } finally {
      setLoading(false);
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

  if (loading && (mod !== 'payroll' || !payrollData)) {
    return <div className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-xs text-[#5B4D72]">Loading module...</div>;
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
          apply={(id,family)=>{setCreditStart?.({id,family});onNavigate?.('credit:applications')}}
          activeNav={activeNav}
          user={user}
          custData={custData}
          onReload={loadData}
          onNavigate={onNavigate}
          onOpenRegisterSme={() => setNewSmeOpen(true)}
          onOpenRegisterInd={() => setNewIndOpen(true)}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 5. KYC & DOCUMENT MANAGEMENT */}
      {mod === 'kyc' && (
        <KycModule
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
        <CreditModule openApprovals={()=>onNavigate?.('operations:approvals')} creditStart={creditStart} clearStart={()=>setCreditStart?.(undefined)}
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
          openBatches={onNavigate && user?.access?.allowedSubmodules.includes('payroll:batches') ? ()=>onNavigate('payroll:batches') : undefined}
          activeNav={activeNav}
          user={user}
          facData={facData}
          onReload={loadData}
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

      {/* Register SME Modal */}
      <Modal open={newSmeOpen} onClose={() => setNewSmeOpen(false)} title="Register SME / Employer">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await apiFetch('/crm/smes', {
                method: 'POST',
                body: JSON.stringify({
                  ...smeForm,
                  referredByAffiliateId: smeForm.referredByAffiliateId || undefined,
                }),
              });
              setNewSmeOpen(false);
              setMsg(
                smeForm.createPortalUser
                  ? `SME ${smeForm.legalName} registered & Employer Portal login provisioned.`
                  : `SME ${smeForm.legalName} registered.`
              );
              setSmeForm({
                borrowerCategory:'BOTH',legalName: '',
                tradingName: '',
                registrationNumber: '',
                kraPin: '',
                sector: '',
                isIspTelecom: false,
                county: '',
                address: '',
                primaryContactName: '',
                primaryContactPhone: '',
                primaryContactEmail: '',
                nextPayrollDate: '',
                referredByAffiliateId: '',
                createPortalUser: true,
                portalPassword: '',
              });
              loadData();
            } catch (ex: unknown) {
              setErr(ex instanceof Error ? ex.message : 'Failed to register SME');
            }
          }}
          className="space-y-3 text-xs"
        >
          <label className="block font-bold">Borrower Type<select className="mt-1 block w-full rounded-xl border p-3" value={smeForm.borrowerCategory} onChange={e=>setSmeForm({...smeForm,borrowerCategory:e.target.value})}><option value="SME">SME</option><option value="EMPLOYER">Employer</option><option value="BOTH">SME/Employer</option></select></label>
          <input required placeholder="Legal Name" value={smeForm.legalName} onChange={(e) => setSmeForm({ ...smeForm, legalName: e.target.value, tradingName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Reg No (PVT-...)" value={smeForm.registrationNumber} onChange={(e) => setSmeForm({ ...smeForm, registrationNumber: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input required placeholder="KRA PIN (P05...)" value={smeForm.kraPin} onChange={(e) => setSmeForm({ ...smeForm, kraPin: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Sector (e.g. ISP / Telecom)" value={smeForm.sector} onChange={(e) => setSmeForm({ ...smeForm, sector: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input required placeholder="County (e.g. Nairobi)" value={smeForm.county} onChange={(e) => setSmeForm({ ...smeForm, county: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
          </div>
          <input required placeholder="Physical address" value={smeForm.address} onChange={(e) => setSmeForm({ ...smeForm, address: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Primary Contact Name" value={smeForm.primaryContactName} onChange={(e) => setSmeForm({ ...smeForm, primaryContactName: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input required type="email" placeholder="Contact Email" value={smeForm.primaryContactEmail} onChange={(e) => setSmeForm({ ...smeForm, primaryContactEmail: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Primary Phone (+254...)" value={smeForm.primaryContactPhone} onChange={(e) => setSmeForm({ ...smeForm, primaryContactPhone: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <select value={smeForm.referredByAffiliateId} onChange={(e) => setSmeForm({ ...smeForm, referredByAffiliateId: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2 bg-white">
              <option value="">No Affiliate Attribution</option>
              {(custData.affiliates || []).map((a) => (
                <option key={a.id} value={a.id}>{a.full_name} ({a.affiliate_code})</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 items-center gap-2">
            <input required type="date" value={smeForm.nextPayrollDate} onChange={(e) => setSmeForm({ ...smeForm, nextPayrollDate: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" title="Next Payroll Date" />
            <label className="flex items-center gap-2 font-medium text-[#310264] cursor-pointer px-1">
              <input type="checkbox" checked={smeForm.isIspTelecom} onChange={(e) => setSmeForm({ ...smeForm, isIspTelecom: e.target.checked })} className="accent-[#310264]" />
              ISP / Telecom Sector
            </label>
          </div>
          <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 space-y-2">
            <label className="flex items-center gap-2 font-semibold text-[#310264] cursor-pointer">
              <input type="checkbox" checked={smeForm.createPortalUser} onChange={(e) => setSmeForm({ ...smeForm, createPortalUser: e.target.checked })} className="accent-[#310264]" />
              Provision Employer Portal Admin Login (payroll.mkash.co.ke)
            </label>
            {smeForm.createPortalUser && (
              <input
                required
                minLength={12}
                type="password"
                placeholder="Initial Employer Portal password (min 12 chars)"
                value={smeForm.portalPassword}
                onChange={(e) => setSmeForm({ ...smeForm, portalPassword: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] bg-white px-3 py-2"
              />
            )}
          </div>
          <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">Register SME</button>
        </form>
      </Modal>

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
          <input required placeholder="Full Name" value={indForm.fullName} onChange={(e) => setIndForm({ ...indForm, fullName: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="National ID" value={indForm.nationalId} onChange={(e) => setIndForm({ ...indForm, nationalId: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input placeholder="KRA PIN (e.g. A00...)" value={indForm.kraPin} onChange={(e) => setIndForm({ ...indForm, kraPin: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Phone (+254...)" value={indForm.phone} onChange={(e) => setIndForm({ ...indForm, phone: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input type="email" placeholder="Email Address" value={indForm.email} onChange={(e) => setIndForm({ ...indForm, email: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input placeholder="County (e.g. Nairobi)" value={indForm.county} onChange={(e) => setIndForm({ ...indForm, county: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
            <input placeholder="Business Activity" value={indForm.businessActivity} onChange={(e) => setIndForm({ ...indForm, businessActivity: e.target.value })} className="rounded-xl border border-[#E6E0F0] px-3 py-2" />
          </div>
          <select value={indForm.referredByAffiliateId} onChange={(e) => setIndForm({ ...indForm, referredByAffiliateId: e.target.value })} className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 bg-white">
            <option value="">No Affiliate Attribution</option>
            {(custData.affiliates || []).map((a) => (
              <option key={a.id} value={a.id}>{a.full_name} ({a.affiliate_code})</option>
            ))}
          </select>
          <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 space-y-2">
            <label className="flex items-center gap-2 font-semibold text-[#310264] cursor-pointer">
              <input type="checkbox" checked={indForm.createPortalUser} onChange={(e) => setIndForm({ ...indForm, createPortalUser: e.target.checked })} className="accent-[#F86805]" />
              Provision SME/Client Portal Login (sme.mkash.co.ke)
            </label>
            {indForm.createPortalUser && (
              <input
                required
                minLength={12}
                type="password"
                placeholder="Initial Client Portal password (min 12 chars)"
                value={indForm.portalPassword}
                onChange={(e) => setIndForm({ ...indForm, portalPassword: e.target.value })}
                className="w-full rounded-xl border border-[#E6E0F0] bg-white px-3 py-2"
              />
            )}
          </div>
          <button type="submit" className="rc-btn-orange w-full rounded-xl py-2.5 font-semibold">Register Individual</button>
        </form>
      </Modal>
    </div>
  );
};
