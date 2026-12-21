import './payroll.css';
import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
} from 'lucide-react';
import { useVisibleRefresh } from '../../api/useVisibleRefresh';
import { apiFetch } from '../../api/client';
import { AuthUser } from '../../types';
import { SmeDashboardModule } from './SmeDashboardModule';
import { SmeWorkforceModule } from './SmeWorkforceModule';
import { SmePayrollModule } from './SmePayrollModule';
import { SmeAdvancesModule } from './SmeAdvancesModule';
import { SmeFacilitiesModule } from './SmeFacilitiesModule';
import { SmeRepaymentsModule } from './SmeRepaymentsModule';
import { SmeCollateralModule } from './SmeCollateralModule';
import { SmeDocumentsModule } from './SmeDocumentsModule';
import { SmeCompanyModule } from './SmeCompanyModule';

export const SmePortal: React.FC<{
  user: AuthUser;
  activeNav: string;
  onNavigate?: (navId: string) => void;
}> = ({ user, activeNav, onNavigate }) => {
  const [data, setData] = useState<any | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [paymentFacilityId, setPaymentFacilityId] = useState<string>();
  useEffect(() => {
    if (activeNav !== 'sme:repayments' && activeNav !== 'sme:receipts') setPaymentFacilityId(undefined);
  }, [activeNav]);

  const latestRequest = useRef(0);
  const [refreshing, setRefreshing] = useState(false);

  const readOverview = async (background = false) => {
    const request = ++latestRequest.current;
    if (!background) setRefreshing(true);
    setErr(null);
    try {
      const res = await apiFetch<any>('/sme/overview');
      if (request === latestRequest.current) setData(res);
    } catch (e: unknown) {
      if (request === latestRequest.current) setErr(e instanceof Error ? e.message : 'Failed to load SME workspace');
    } finally {
      if (request === latestRequest.current) setRefreshing(false);
    }
  };

  const loadOverview = () => readOverview();
  useVisibleRefresh(() => readOverview(true));
  useEffect(() => {
    loadOverview();
    return () => { latestRequest.current++; };
  }, [user.userId]);

  if (!data) {
    return (
      <div role="status" className="rounded-2xl border border-[#E6E0F0] bg-white p-10 text-center text-sm text-[#5B4D72]">
        {err ? <div role="alert">{err}<button type="button" onClick={loadOverview}
          className="mx-auto mt-3 block rounded-lg bg-[#310264] px-4 py-2 text-white">Retry</button></div> : 'Loading payroll workspace…'}
      </div>
    );
  }

  return (
    <div className="pay-workspace space-y-5">
      {msg && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs font-medium text-emerald-800">
          <CheckCircle2 className="h-4 w-4 shrink-0" /> {msg}
        </div>
      )}
      {err && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-800">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      {/* 1. DASHBOARD > OVERVIEW & ANALYTICS */}
      {(activeNav === 'sme:dashboard' || activeNav === 'sme:analytics') && (
        <SmeDashboardModule
          user={user}
          activeNav={activeNav}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
        />
      )}

      {/* 2. WORKFORCE > ROSTER, BULK CSV UPLOAD & SNAPSHOT HISTORY */}
      {(activeNav === 'sme:roster' ||
        activeNav === 'sme:roster-upload' ||
        activeNav === 'sme:roster-history') && (
        <fieldset disabled={refreshing} aria-busy={refreshing} className="min-w-0 border-0 p-0">
        <SmeWorkforceModule
          user={user}
          activeNav={activeNav}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
        </fieldset>
      )}

      {/* 3. PAYROLL > NEW BATCH & BATCH APPROVALS */}
      {(activeNav === 'sme:payroll-prepare' || activeNav === 'sme:payroll') && (
        <fieldset disabled={refreshing} aria-busy={refreshing} className="min-w-0 border-0 p-0">
        <SmePayrollModule
          user={user}
          activeNav={activeNav}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
        </fieldset>
      )}

      {/* 4. ADVANCES > SA LEDGER & MONTH-END REMITTANCES */}
      {(activeNav === 'sme:sa-ledger' || activeNav === 'sme:sa-remit') && (
        <fieldset disabled={refreshing} aria-busy={refreshing} className="min-w-0 border-0 p-0">
        <SmeAdvancesModule
          user={user}
          activeNav={activeNav}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
          onNotify={(m) => {
            setErr(null);
            setMsg(m);
          }}
          onError={(e) => {
            setMsg(null);
            setErr(e);
          }}
        />
        </fieldset>
      )}

      {/* 5. FACILITIES > CREDIT LINES & APPLY CREDIT */}
      {(activeNav === 'sme:facilities' || activeNav === 'sme:apply') && (
        <SmeFacilitiesModule
          user={user}
          activeNav={activeNav}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate && ((nav, facilityId) => {
            setPaymentFacilityId(facilityId);
            onNavigate(nav);
          })}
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

      {/* 6. REPAYMENTS > PAY NOW & RECEIPTS */}
      {(activeNav === 'sme:repayments' || activeNav === 'sme:receipts') && (
        <SmeRepaymentsModule
          initialFacilityId={paymentFacilityId}
          user={user}
          activeNav={activeNav}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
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

      {/* 7. COLLATERAL > ASSETS & INFRASTRUCTURE RIGHTS */}
      {activeNav === 'sme:assets' && (
        <SmeCollateralModule
          user={user}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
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

      {/* 8. DOCUMENTS > KYB & CONTRACTS */}
      {activeNav === 'sme:kyb' && (
        <SmeDocumentsModule
          user={user}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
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

      {/* 9. COMPANY > TEAM, BRANCHES & SUPPORT */}
      {(activeNav === 'sme:team' ||
        activeNav === 'sme:branches' ||
        activeNav === 'sme:support') && (
        <SmeCompanyModule
          user={user}
          activeNav={activeNav}
          data={data}
          onReload={loadOverview}
          onNavigate={onNavigate}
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
    </div>
  );
};
