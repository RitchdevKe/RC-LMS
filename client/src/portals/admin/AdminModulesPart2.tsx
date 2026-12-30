import { useKeptState } from '../../hooks/useKeptState';
import React, { useEffect, useRef, useState } from 'react';
import { Smartphone } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, PersonaItem } from '../../types';
import { Badge } from '../../components/common/Badge';
import { InternalPayrollModule, InternalPayrollPayload } from './InternalPayrollModule';
import { PaymentsModule, PaymentsPayload } from './PaymentsModule';
import { CollectionsModule, CollectionsPayload } from './CollectionsModule';
import { OperationsModule, OperationsCommandPayload } from './OperationsModule';
import { CollateralModule, CollateralPayload } from './CollateralModule';
import { AccountingModule, AccountingPayload } from './AccountingModule';
import { AffiliatesModule, AffiliatesPayload } from './AffiliatesModule';
import { SupportModule, SupportHubPayload } from './SupportModule';
import { SettingsModule, SettingsHubPayload } from './SettingsModule';
import { ReportsModule, ReportsHubPayload } from './ReportsModule';

export const AdminModulesPart2: React.FC<{
  activeNav: string;
  currentUser?: AuthUser;
  personas: PersonaItem[];
  personaStatus: string;
  onSwitchPersona: (userId: string) => Promise<void>;
  onRefreshAccess?: () => Promise<void> | void;
  onNavigate?: (navId: string) => void;
}> = ({ activeNav, currentUser, personas, personaStatus, onSwitchPersona, onRefreshAccess, onNavigate }) => {
  const mod = activeNav.split(':')[0];
  const [launching, setLaunching] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const [payData, setPayData] = useKeptState<PaymentsPayload | null>('main2:payData', null);
  const [colData, setColData] = useKeptState<CollectionsPayload | null>('main2:colData', null);
  const [opsData, setOpsData] = useKeptState<OperationsCommandPayload | null>('main2:opsData', null);
  const [collateralData, setCollateralData] = useKeptState<CollateralPayload | null>('main2:collateralData', null);
  const [accData, setAccData] = useState<AccountingPayload | null>(null);
  const [hrData, setHrData] = useKeptState<InternalPayrollPayload>('main2:hrData', {
    staff: [],
    advances: [],
    payrollRuns: [],
    remittances: [],
  });
  const [affData, setAffData] = useKeptState<AffiliatesPayload>('main2:affData', {
    affiliates: [],
    referrals: [],
    commissions: [],
  });
  const [supportData, setSupportData] = useKeptState<SupportHubPayload | null>('main2:supportData', null);
  const [reportData, setReportData] = useState<ReportsHubPayload | null>(null);
  const [settingsData, setSettingsData] = useState<SettingsHubPayload>({
    config: [],
    auditEvents: [],
  });

  const latestRequest = useRef(0);
  const reportFilters = useRef<{ asOf?: string; productFamily?: string }>({});
  const accountingCutoff = useRef<string | undefined>(undefined);
  const loadData = async (asOf?: string, productFamily?: string) => {
    const requestId = ++latestRequest.current;
    setLoading(true);
    setErr(null);
    try {
      if (mod === 'payments') setPayData(await apiFetch('/finance/payments'));
      else if (mod === 'collections') setColData(await apiFetch('/finance/collections'));
      else if (mod === 'operations') setOpsData(await apiFetch<OperationsCommandPayload>('/operations/command-center'));
      else if (mod === 'assets') setCollateralData(await apiFetch<CollateralPayload>('/credit/assets'));
      else if (mod === 'accounting') {
        accountingCutoff.current = asOf;
        const qs = asOf ? `?asOf=${encodeURIComponent(asOf)}` : '';
        const result = await apiFetch<AccountingPayload>(`/finance/accounting${qs}`);
        if (requestId === latestRequest.current) setAccData(result);
      }
      else if (mod === 'hr') {
        const d = await apiFetch<InternalPayrollPayload>('/operations/internal-hr');
        setHrData({
          staff: d.staff || [],
          advances: d.advances || [],
          payrollRuns: d.payrollRuns || [],
          remittances: d.remittances || [],
          staffChangeRequests: d.staffChangeRequests || [],
          summary: d.summary,
        });
      }
      else if (mod === 'affiliates') {
        const result = await apiFetch<AffiliatesPayload>('/affiliate/overview');
        if (requestId === latestRequest.current) setAffData(result);
      }
      else if (mod === 'support') {
        const result = await apiFetch<SupportHubPayload>('/operations/support-hub');
        if (requestId === latestRequest.current) setSupportData(result);
      }
      else if (mod === 'reports') {
        reportFilters.current = { asOf, productFamily };
        const params = new URLSearchParams();
        if (asOf) params.set('asOf', asOf);
        if (productFamily) params.set('productFamily', productFamily);
        const qs = params.toString() ? `?${params.toString()}` : '';
        const result = await apiFetch<ReportsHubPayload>(`/operations/reports-hub${qs}`);
        if (requestId === latestRequest.current) setReportData(result);
      }
      else if (mod === 'settings') setSettingsData(await apiFetch('/operations/settings'));
    } catch (e: unknown) {
      if (requestId === latestRequest.current) setErr(e instanceof Error ? e.message : 'Failed to load');
    } finally {
      if (requestId === latestRequest.current) setLoading(false);
    }
  };

  // Confirmations belong to the screen they came from and fade on their own; errors stay until dismissed.
  useEffect(() => setMsg(null), [activeNav]);
  useEffect(() => {
    if (!msg) return;
    const t = window.setTimeout(() => setMsg(null), 6000);
    return () => window.clearTimeout(t);
  }, [msg]);

  useEffect(() => {
    if (mod === 'reports') loadData(reportFilters.current.asOf, reportFilters.current.productFamily);
    else loadData(mod === 'accounting' ? accountingCutoff.current : undefined);
  }, [activeNav]);

  const hasLoadedActiveMod =
    mod === 'testing-dashboard' ||
    (mod === 'payments' && Boolean(payData)) ||
    (mod === 'collections' && Boolean(colData)) ||
    (mod === 'accounting' && Boolean(accData)) ||
    (mod === 'affiliates' && Boolean(affData.summary)) ||
    (mod === 'hr' && Boolean(hrData.summary)) ||
    (mod === 'operations' && Boolean(opsData)) ||
    (mod === 'assets' && Boolean(collateralData)) ||
    (mod === 'support' && Boolean(supportData)) ||
    (mod === 'reports' && Boolean(reportData)) ||
    (mod === 'settings' && Boolean(settingsData.roles));

  if (!hasLoadedActiveMod && (loading || !err)) {
    return <div role="status" className="rc-late rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center text-xs text-[#4A5878]">Loading module...</div>;
  }

  return (
    <div className="space-y-5">
      {/* Fixed above any open dialog so results are seen wherever the form sits on the page. */}
      {msg && (
        <div role="status" className="fixed right-4 top-20 z-[1000] flex max-w-md items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-800 shadow-lg">
          <span>{msg}</span>
          <button type="button" aria-label="Dismiss notification" onClick={() => setMsg(null)} className="font-bold">×</button>
        </div>
      )}
      {err && (
        <div role="alert" className="fixed right-4 top-36 z-[1000] flex max-w-md items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800 shadow-lg">
          <span>{err}</span>
          <button type="button" aria-label="Dismiss error" onClick={() => setErr(null)} className="font-bold">×</button>
        </div>
      )}

      {/* 10. PAYMENTS MODULE (Inbound, Outbound, Invoices, Reconciliations, Commissions) */}
      {mod === 'payments' && payData && (
        <PaymentsModule
          key={activeNav}
          activeNav={activeNav}
          payData={payData}
          user={currentUser}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 11. COLLECTIONS & RECOVERY */}
      {mod === 'collections' && colData && (
        <CollectionsModule
          key={activeNav}
          activeNav={activeNav}
          colData={colData}
          user={currentUser}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 12. OPERATIONS & WORKFLOW CONTROL TOWER */}
      {mod === 'operations' && opsData && (
        <OperationsModule
          activeNav={activeNav}
          opsData={opsData}
          user={currentUser}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 13. ASSETS & COLLATERAL */}
      {mod === 'assets' && collateralData && (
        <CollateralModule
          key={activeNav}
          activeNav={activeNav}
          user={currentUser}
          colData={collateralData}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 14. ACCOUNTING & TREASURY */}
      {mod === 'accounting' && accData && (
        <AccountingModule
          activeNav={activeNav}
          accData={accData}
          user={currentUser}
          onReload={(asOf) => loadData(asOf)}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 15. INTERNAL HR & PAYROLL */}
      {mod === 'hr' && (
        <InternalPayrollModule
          activeNav={activeNav}
          hrData={hrData}
          user={currentUser}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 16. AFFILIATE PARTNERS & REFERRAL ATTRIBUTION */}
      {mod === 'affiliates' && (
        <AffiliatesModule
          activeNav={activeNav}
          currentUser={currentUser}
          affData={affData}
          onReload={loadData}
          onNavigate={onNavigate}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 17. SUPPORT, COMMUNICATIONS & TASKS */}
      {mod === 'support' && supportData && (
        <SupportModule
          activeNav={activeNav}
          supportData={supportData}
          user={currentUser}
          onReload={loadData}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 18. REPORTS & REGULATORY ANALYTICS */}
      {mod === 'reports' && reportData && (
        <ReportsModule
          activeNav={activeNav}
          reportData={reportData}
          user={currentUser}
          onReload={(asOf, productFamily) => loadData(asOf, productFamily)}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* 19. SETTINGS & ROLE-BASED GOVERNANCE */}
      {mod === 'settings' && (
        <SettingsModule
          activeNav={activeNav}
          currentUser={currentUser}
          settingsData={settingsData}
          onReload={() => {
            loadData();
            onRefreshAccess?.();
          }}
          onNotify={(m) => setMsg(m)}
          onError={(e) => setErr(e)}
        />
      )}

      {/* Portal preview */}
      {activeNav === 'testing-dashboard:preview' && !currentUser?.isPreview && (
        <div className="space-y-5">
          <div className="rounded-2xl border border-[#0149C5]/30 bg-white p-6 shadow-xs">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl rc-spectrum-bar text-white">
                <Smartphone className="h-5 w-5" />
              </div>
              <div>
                <h1 className="font-display text-xl font-extrabold text-[#162E6E]">
                  Portal Preview
                </h1>
                <p className="text-xs text-[#4A5878]">
                  Choose an account to open its dashboard in read-only mode. You can return to your admin session from any preview page.
                </p>
              </div>
            </div>

            <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {personas.length === 0 ? (
                <div className="sm:col-span-2 lg:col-span-3 rounded-xl border border-dashed border-[#DCE4F2] bg-[#F7F9FE] p-6 text-center text-xs text-[#4A5878]">
                  {personaStatus || 'No active accounts are available to preview for this role.'}
                </div>
              ) : (
                personas.map((p) => {
                  const isActivePersona = p.id === currentUser?.userId;
                  return (
                    <div key={p.id} className="flex flex-col justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-4">
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <Badge tone={p.portal === 'ADMIN' ? 'purple' : p.portal === 'SME' ? 'magenta' : 'orange'}>
                            {p.portal}
                          </Badge>
                          <span className="text-[10px] font-semibold text-[#4A5878]">{p.role}</span>
                        </div>
                        <div className="mt-2 font-bold text-[#162E6E]">{p.full_name}</div>
                        <div className="text-xs text-[#4A5878]">{p.email}</div>
                        {p.sme_name && <div className="mt-1 text-[11px] font-medium text-[#B42318]">Tenant: {p.sme_name}</div>}
                      </div>
                      <button
                        type="button"
                        disabled={isActivePersona || Boolean(launching)}
                        onClick={async () => {
                          setLaunching(p.id);
                          setErr(null);
                          try { await onSwitchPersona(p.id); }
                          catch (error) { setErr(error instanceof Error ? error.message : 'Could not open this preview.'); }
                          finally { setLaunching(null); }
                        }}
                        className="mt-4 rc-btn-primary w-full rounded-xl py-2 text-xs font-semibold disabled:cursor-default disabled:opacity-55"
                      >
                        {launching === p.id ? 'Opening…' : isActivePersona ? `Active Session (${p.full_name})` : `Launch ${p.portal} (${p.full_name})`}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
