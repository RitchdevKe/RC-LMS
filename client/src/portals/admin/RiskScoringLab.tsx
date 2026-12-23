import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Cpu,
  Edit3,
  FileSpreadsheet,
  History,
  Lock,
  Save,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';
import { Modal } from '../../components/common/Modal';
import { RiskEvidencePanel } from './RiskEvidencePanel';

interface RiskScoringLabProps {
  user?: AuthUser;
  applications: any[];
  selectedAppId: string;
  onSelectAppId: (id: string) => void;
  onOpenDecisionModal: (app: any) => void;
  onReloadApps: () => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

type LabTab = 'documents' | 'scorecard' | 'timing' | 'financials' | 'governance';

function bandTone(band: string): 'teal' | 'orange' | 'magenta' | 'purple' {
  if (['Strong', 'High', 'APPROVE_RECOMMENDATION'].includes(band)) return 'teal';
  if (['Acceptable', 'Moderate', 'CONDITIONAL_REVIEW', 'PROVISIONAL'].includes(band)) return 'orange';
  if (['Caution', 'High risk', 'Low', 'Very low', 'DECLINE_RECOMMENDATION', 'MANUAL_REVIEW'].includes(band))
    return 'magenta';
  return 'purple';
}

const SCORECARD_ELIGIBLE_FAMILIES = new Set(['WORKING_CAPITAL', 'DIGITAL_INFRASTRUCTURE']);

export const RiskScoringLab: React.FC<RiskScoringLabProps> = ({
  user,
  applications,
  selectedAppId,
  onSelectAppId,
  onOpenDecisionModal,
  onReloadApps,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canEdit = caps ? caps.canEdit : true;
  const canDelete = caps ? caps.canDelete : true;
  const canApprove = caps ? caps.canApprove : true;
  const [tab, setTab] = useState<LabTab>('scorecard');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [payload, setPayload] = useState<any | null>(null);
  const [inputs, setInputs] = useState<any | null>(null);

  // Human Override Modal
  const [overrideFactor, setOverrideFactor] = useState<any | null>(null);
  const [overrideForm, setOverrideForm] = useState({
    correctedValue: '',
    reasonCode: 'VERIFIED_OFFLINE_EVIDENCE',
    rationale: '',
  });

  // Policy v1.0 Risk Scoring applies strictly to Working Capital & Digital Infrastructure Financing
  const eligibleApps = applications.filter((a) => SCORECARD_ELIGIBLE_FAMILIES.has(a.product_family));
  const exemptCount = applications.length - eligibleApps.length;
  const selectedApp = eligibleApps.find((a) => a.id === selectedAppId) || eligibleApps[0] || null;

  useEffect(() => {
    if (selectedApp && selectedApp.id !== selectedAppId) {
      onSelectAppId(selectedApp.id);
    }
  }, [selectedApp?.id, selectedAppId, onSelectAppId]);

  const loadScorecard = async (appId: string) => {
    setLoading(true);
    try {
      const res = await apiFetch<any>(`/credit/applications/${appId}/scorecard`);
      setPayload(res);
      setInputs(res.inputs);
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to load Policy v1.0 scorecard');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (selectedApp?.id) {
      loadScorecard(selectedApp.id);
    }
  }, [selectedApp?.id]);

  const handleSaveSnapshot = async () => {
    if (!selectedApp || !inputs) return;
    setSaving(true);
    try {
      const res = await apiFetch<any>(`/credit/applications/${selectedApp.id}/scorecard`, {
        method: 'POST',
        body: JSON.stringify({ inputs }),
      });
      onNotify(
        `Saved immutable Policy v1.0 Assessment v${res.version} (${
          res.scorecard.is_provisional
            ? `PROVISIONAL ${res.scorecard.assessed_points}/${res.scorecard.assessed_max}`
            : `${res.scorecard.policy_score}/100 ${res.scorecard.score_band}`
        }).`
      );
      await loadScorecard(selectedApp.id);
      onReloadApps();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to save scorecard snapshot');
    } finally {
      setSaving(false);
    }
  };

  const handleRecordOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedApp || !overrideFactor) return;
    try {
      await apiFetch(`/credit/applications/${selectedApp.id}/scorecard/override`, {
        method: 'POST',
        body: JSON.stringify({
          factorCode: overrideFactor.code,
          originalValue: `${overrideFactor.observedValue} (${overrideFactor.points ?? 'N/A'}/${overrideFactor.maxPoints})`,
          correctedValue: overrideForm.correctedValue,
          reasonCode: overrideForm.reasonCode,
          rationale: overrideForm.rationale,
          assessmentVersion: payload?.currentVersion || 1,
        }),
      });
      setOverrideFactor(null);
      setOverrideForm({ correctedValue: '', reasonCode: 'VERIFIED_OFFLINE_EVIDENCE', rationale: '' });
      onNotify(`Human override logged for Factor ${overrideFactor.code} (raw value preserved).`);
      loadScorecard(selectedApp.id);
    } catch (err: unknown) {
      onError(err instanceof Error ? err.message : 'Override failed');
    }
  };

  if (!selectedApp) {
    return (
      <div className="rounded-2xl border border-[#DCE4F2] bg-white p-8 text-center text-xs text-[#4A5878] space-y-2">
        <div className="inline-flex items-center gap-1.5 rounded-full bg-[#F2FAF3] px-3 py-1 font-bold text-[#17803A]">
          <ShieldCheck className="h-3.5 w-3.5" /> Working Capital & Digital Infrastructure Only
        </div>
        <p className="font-semibold text-[#162E6E]">
          No Working Capital or Digital Infrastructure Financing applications are currently in the queue.
        </p>
        <p>
          Payroll Financing and Salary Advance facilities are fully secured and exempt from Alternative-Data Risk Scoring
          {exemptCount > 0 ? ` (${exemptCount} fully secured application${exemptCount > 1 ? 's' : ''} excluded).` : '.'}
        </p>
      </div>
    );
  }

  const sc = payload?.scorecard;
  const gate = payload?.aiGovernanceGate;
  const versions: any[] = payload?.versions || [];
  const overrides: any[] = payload?.overrides || [];
  const documents: any[] = payload?.documents || [];
  const kycDocuments: any[] = payload?.kycDocuments || [];

  return (
    <div className="space-y-4">
      {/* Top Bar: Application Switcher + Quick Upload + Version Save */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#DCE4F2] bg-white px-5 py-3.5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-display text-lg font-extrabold text-[#162E6E]">
              SME Alternative-Data Credit Scoring
            </h1>
            <Badge tone="purple">Policy v1.0 Baseline</Badge>
            <Badge tone="orange">Working Capital & Digital Infra Only</Badge>
            {payload?.currentVersion > 0 && (
              <Badge tone="teal">Saved Snapshot v{payload.currentVersion}</Badge>
            )}
          </div>
          <p className="text-xs text-[#4A5878]">
            100-point scorecard (40/25/20/10/5), Data Confidence, 6-window timing & AI PD gate • Payroll Financing & Salary Advance are fully secured and exempt
            {exemptCount > 0 ? ` (${exemptCount} excluded)` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={selectedApp.id}
            onChange={(e) => onSelectAppId(e.target.value)}
            className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-semibold text-[#162E6E]"
          >
            {eligibleApps.map((a) => (
              <option key={a.id} value={a.id}>
                {a.application_no} — {a.borrower_name} [{a.product_family === 'DIGITAL_INFRASTRUCTURE' ? 'Digital Infra' : 'Working Capital'}] ({formatKes(a.requested_amount_cents)})
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setTab('documents')}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 font-semibold transition ${
              tab === 'documents'
                ? 'border-[#17803A] bg-[#17803A] text-white'
                : 'border-[#17803A]/40 bg-[#F2FAF3] text-[#126430] hover:bg-[#17803A] hover:text-white'
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            Upload Docs ({documents.length})
          </button>
          {canEdit && (
            <button
              type="button"
              disabled={saving || !inputs}
              onClick={handleSaveSnapshot}
              className="rc-btn-primary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 font-semibold disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Scoring...' : `Save Assessment (v${(payload?.currentVersion || 0) + 1})`}
            </button>
          )}
        </div>
      </div>

      {payload?.eligible === false ? (
        <div className="rounded-2xl border border-[#17803A]/40 bg-[#F2FAF3] p-6 text-xs text-[#126430]">
          <div className="flex items-center gap-2 font-bold text-[#162E6E]">
            <ShieldCheck className="h-4 w-4 text-[#17803A]" /> Fully Secured Facility — Risk Scoring Not Required
          </div>
          <p className="mt-1.5">{payload.exemptReason}</p>
        </div>
      ) : loading || !sc || !inputs ? (
        <div className="rounded-2xl border border-[#DCE4F2] bg-white p-10 text-center text-xs text-[#4A5878]">
          Evaluating Policy v1.0 alternative-data scorecard...
        </div>
      ) : (
        <>
          {sc.creditMemo && (
            <section className="rounded-2xl border border-[#DCE4F2] bg-white p-4 text-sm">
              <h2 className="font-bold text-[#162E6E]">Credit officer memo</h2>
              <p className="my-2">{sc.creditMemo.text}</p>
              <p className="text-xs text-[#4A5878]">{sc.creditMemo.provider} · Assessment v{payload.currentVersion}</p>
            </section>
          )}
          {/* ==================== 4 SEPARATE OUTPUT CARDS (SECTION 1.2 & 8.2) ==================== */}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {/* 1. Deterministic 100-Point Policy Score */}
            <div className="rounded-2xl border-t-4 border-t-[#162E6E] border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">
                <span>1. Policy Scorecard</span>
                <Badge tone={bandTone(sc.is_provisional ? 'PROVISIONAL' : sc.score_band)}>
                  {sc.is_provisional ? 'PROVISIONAL' : sc.score_band}
                </Badge>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="font-mono-num text-3xl font-extrabold text-[#162E6E]">
                  {sc.is_provisional ? sc.assessed_points : sc.policy_score}
                </span>
                <span className="font-mono-num text-xs font-bold text-[#4A5878]">
                  / {sc.is_provisional ? `${sc.assessed_max} assessed` : '100'}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                {sc.is_provisional
                  ? 'Not rescaled to 100 (Missing-Data Rule)'
                  : `Grade ${sc.risk_grade} • Complete 5-category score`}
              </div>
            </div>

            {/* 2. Separate Data Confidence Score (0-100) */}
            <div className="rounded-2xl border-t-4 border-t-[#17803A] border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">
                <span>2. Data Confidence</span>
                <Badge tone={bandTone(sc.data_confidence.band)}>{sc.data_confidence.band}</Badge>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="font-mono-num text-3xl font-extrabold text-[#17803A]">
                  {sc.data_confidence.score}
                </span>
                <span className="font-mono-num text-xs font-bold text-[#4A5878]">/ 100</span>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                Separate evidence quality (never added to score)
              </div>
            </div>

            {/* 3. Separate AI 12-Month PD Governance Gate */}
            <div className="rounded-2xl border-t-4 border-t-[#0149C5] border border-[#DCE4F2] bg-white p-4 shadow-xs">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">
                <span>3. AI 12-Month PD</span>
                <Badge tone="purple">SHADOW PILOT</Badge>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Lock className="h-5 w-5 text-[#0149C5]" />
                <span className="font-display text-lg font-extrabold text-[#162E6E]">NOT AVAILABLE</span>
              </div>
              <div className="mt-1 text-[11px] text-[#4A5878]">
                Gate: {gate?.maturedOutcomes ?? 0}/1,000 outcomes • {gate?.defaultEvents ?? 0}/100 defaults
              </div>
            </div>

            {/* 4. Decision Recommendation & Human Accountability */}
            <div className="rounded-2xl border-t-4 border-t-[#1F9D45] border border-[#DCE4F2] bg-white p-4 shadow-xs min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-bold uppercase tracking-wider text-[#4A5878]">
                <span>4. Recommendation</span>
                <Badge tone={bandTone(sc.decision_status)} className="max-w-full whitespace-normal text-right leading-tight">
                  {sc.decision_status.replace(/_/g, ' ')}
                </Badge>
              </div>
              <div className="mt-2 text-xs font-bold text-[#162E6E]">
                Human Review Mandatory
              </div>
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[#4A5878]">
                <span>{sc.reason_codes.hard_stop_flags.length} hard-stop flag(s)</span>
                {canApprove && ['SUBMITTED', 'UNDERWRITING', 'CONDITIONALLY_APPROVED'].includes(selectedApp.status) && (
                  <button
                    type="button"
                    onClick={() => onOpenDecisionModal(selectedApp)}
                    className="font-bold text-[#0149C5] hover:underline"
                  >
                    Decide →
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Hard-Stop / Provisional Warning Strip */}
          {(sc.reason_codes.hard_stop_flags.length > 0 || sc.is_provisional) && (
            <div className="rounded-2xl border border-[#B42318]/40 bg-[#FEF3F2] p-4 text-xs">
              <div className="flex items-center gap-2 font-extrabold text-[#B42318]">
                <ShieldAlert className="h-4 w-4" />
                {sc.reason_codes.hard_stop_flags.length > 0
                  ? 'Hard-Stop Governance Flags Triggered — Manual / Fraud Review Required'
                  : 'Provisional Assessment — Incomplete Evidence or <6 Months Coverage'}
              </div>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[#4A5878]">
                {sc.reason_codes.hard_stop_flags.map((f: string, idx: number) => (
                  <li key={`hs-${idx}`} className="font-semibold text-[#B42318]">{f}</li>
                ))}
                {sc.provisional_reasons.map((r: string, idx: number) => (
                  <li key={`pr-${idx}`}>{r}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Sub-Tab Switcher */}
          <div className="flex flex-wrap gap-1.5 rounded-2xl border border-[#DCE4F2] bg-white px-4 py-2.5 text-xs">
            {(
              [
                { id: 'documents', label: `Evidence & Documents (${documents.length})`, icon: Upload },
                { id: 'scorecard', label: '100-Point Policy Matrix (25 Factors)', icon: Activity },
                { id: 'timing', label: 'Six-Window Payment-Timing Chart', icon: BarChart3 },
                { id: 'financials', label: 'Financials, DRR/MRR/ARR & Reconciliation', icon: FileSpreadsheet },
                { id: 'governance', label: 'Data Confidence, AI Gate & Audit Trail', icon: Cpu },
              ] as { id: LabTab; label: string; icon: any }[]
            ).map((t) => {
              const Icon = t.icon;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 font-semibold transition ${
                    tab === t.id
                      ? 'bg-[#162E6E] text-white shadow-xs'
                      : 'text-[#4A5878] hover:bg-[#F1F6FF] hover:text-[#162E6E]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" /> {t.label}
                </button>
              );
            })}
          </div>

          {/* ==================== TAB 0: DOCUMENTS & EVIDENCE VAULT ==================== */}
          {tab === 'documents' && (
            <RiskEvidencePanel
              applicationId={selectedApp.id}
              borrowerName={selectedApp.borrower_name}
              documents={documents}
              kycDocuments={kycDocuments}
              canEdit={canEdit}
              canDelete={canDelete}
              onReload={() => loadScorecard(selectedApp.id)}
              onApplyExtractedStatement={(ext, docTitle) => {
                setInputs((prev: any) => ({
                  ...prev,
                  statementCoverageMonths: ext.monthsCovered || prev.statementCoverageMonths,
                  monthlyOperatingRevenueKes: ext.avgMonthlyRevenueKes || prev.monthlyOperatingRevenueKes,
                  monthlyOperatingExpenseKes: ext.avgMonthlyExpenseKes || prev.monthlyOperatingExpenseKes,
                  ttmOperatingReceiptsKes: (ext.avgMonthlyRevenueKes || prev.monthlyOperatingRevenueKes) * 12,
                  excludedTransfersKes: ext.excludedTransfersKes ?? prev.excludedTransfersKes,
                  positiveCashFlowMonths6m: ext.positiveCashFlowMonths6m ?? prev.positiveCashFlowMonths6m,
                  monthlyReceiptCvPct: ext.monthlyReceiptCvPct ?? prev.monthlyReceiptCvPct,
                  recentRevenueTrendPct: ext.recentRevenueTrendPct ?? prev.recentRevenueTrendPct,
                  reconciledWithinTolerance: ext.reconciledWithinTolerance ?? prev.reconciledWithinTolerance,
                  paymentWindows: ext.paymentWindows?.length === 6 ? ext.paymentWindows : prev.paymentWindows,
                }));
                setTab('timing');
                onNotify(
                  `Applied extracted cash flows & 6-window timing from "${docTitle}". Review and click Save Assessment to persist.`
                );
              }}
              onFlagIntegrityOnScorecard={(docTitle) => {
                setInputs((prev: any) => ({ ...prev, statementIntegrityConcern: true }));
                onNotify(
                  `Flagged "${docTitle}" for integrity concern and enabled Policy v1.0 Hard-Stop flag. Click Save Assessment to record.`
                );
              }}
              onNotify={onNotify}
              onError={onError}
            />
          )}

          {/* ==================== TAB 1: 100-POINT POLICY SCORECARD ==================== */}
          {tab === 'scorecard' && (
            <div className="space-y-4">
              {/* 5 Category Ceiling Strip (40 / 25 / 20 / 10 / 5) */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                {sc.category_scores.map((cat: any) => {
                  const pct = cat.maxPoints > 0 ? Math.round((cat.points / cat.maxPoints) * 100) : 0;
                  return (
                    <div key={cat.category} className="rounded-2xl border border-[#DCE4F2] bg-white p-4 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-[#0149C5]">Cat {cat.category}</span>
                        {cat.hasMissingFactors && <Badge tone="orange">Has N/A</Badge>}
                      </div>
                      <div className="mt-1 font-bold text-[#162E6E]">{cat.name}</div>
                      <div className="mt-2 flex items-baseline justify-between font-mono-num">
                        <span className="text-lg font-extrabold text-[#162E6E]">{cat.points}</span>
                        <span className="text-[11px] text-[#4A5878]">
                          / {cat.assessedMax === cat.maxPoints ? cat.maxPoints : `${cat.assessedMax} (${cat.maxPoints} max)`}
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[#DCE4F2]">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-[#162E6E] to-[#126430]"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Qualitative & Bureau Controls (Categories 3, 4, 5) */}
              <div className="grid gap-4 lg:grid-cols-3 text-xs">
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 space-y-2.5">
                  <h3 className="font-extrabold text-[#162E6E]">Cat 3: Company Structure & Resilience (20 pts)</h3>
                  {[
                    { key: 'keyPersonContinuityScore', label: '3.1 Key-person continuity (0–6)', max: 6 },
                    { key: 'managementDelegationScore', label: '3.2 Management delegation (0–4)', max: 4 },
                    { key: 'financialControlsScore', label: '3.3 Financial controls (0–4)', max: 4 },
                    { key: 'supplierResilienceScore', label: '3.4 Supplier resilience (0–3)', max: 3 },
                    { key: 'registrationComplianceScore', label: '3.5 Licences & compliance (0–3)', max: 3 },
                  ].map((item) => (
                    <div key={item.key} className="flex items-center justify-between gap-2">
                      <span className="text-[#4A5878]">{item.label}</span>
                      <NumberField
                        type="number"
                        min={0}
                        max={item.max}
                        value={inputs[item.key] ?? 0}
                        onChange={(e) => setInputs({ ...inputs, [item.key]: Number(e.target.value) })}
                        className="w-16 rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1 text-right font-mono-num font-bold text-[#162E6E]"
                      />
                    </div>
                  ))}
                  <label className="flex items-center gap-2 pt-1 font-semibold text-[#B42318]">
                    <input
                      type="checkbox"
                      checked={!!inputs.legalEligibilityBreach}
                      onChange={(e) => setInputs({ ...inputs, legalEligibilityBreach: e.target.checked })}
                    />
                    Confirmed legal / licensing eligibility breach (hold)
                  </label>
                </div>

                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 space-y-2.5">
                  <h3 className="font-extrabold text-[#162E6E]">Cat 4: Lawful CRB Bureau Status (10 pts)</h3>
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold text-[#4A5878]">4.1 Company History (4 pts)</label>
                    <select
                      value={inputs.crbHistoryBand || ''}
                      onChange={(e) => setInputs({ ...inputs, crbHistoryBand: e.target.value || null })}
                      className="w-full rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2.5 py-1.5"
                    >
                      <option value="">N/A (Not supplied — Provisional)</option>
                      <option value="CLEAN_24M">4 pts — Established, clean 24m</option>
                      <option value="CLEAN_LIMITED_OR_MINOR">3 pts — Clean limited / 1 minor cured</option>
                      <option value="THIN_OR_CURED_30_59">2 pts — Thin-file / 1 cured 30–59d</option>
                      <option value="RESOLVED_60_89_OR_REPEATED">1 pt — Resolved 60–89d / repeated 30–59d</option>
                      <option value="CURRENT_90_PLUS_DEFAULT">0 pts — Current 90+ DPD / default</option>
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="mb-1 block text-[11px] font-semibold text-[#4A5878]">4.2 Arrears (2 pts)</label>
                      <select
                        value={inputs.crbCurrentArrearsBand || ''}
                        onChange={(e) => setInputs({ ...inputs, crbCurrentArrearsBand: e.target.value || null })}
                        className="w-full rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1.5"
                      >
                        <option value="NONE">2 — None</option>
                        <option value="MINOR_1_29_OR_RECENT_CURED">1 — 1–29 DPD</option>
                        <option value="ACTIVE_30_PLUS_OR_DEFAULT">0 — 30+ DPD</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] font-semibold text-[#4A5878]">4.3 Directors (2 pts)</label>
                      <select
                        value={inputs.crbDirectorsBand || ''}
                        onChange={(e) => setInputs({ ...inputs, crbDirectorsBand: e.target.value || null })}
                        className="w-full rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1.5"
                      >
                        <option value="CLEAN">2 — Clean</option>
                        <option value="THIN_OR_OLD_RESOLVED">1 — Thin/Old</option>
                        <option value="ACTIVE_ADVERSE">0 — Adverse</option>
                      </select>
                    </div>
                  </div>
                  <label className="flex items-center gap-2 font-semibold text-[#B42318]">
                    <input
                      type="checkbox"
                      checked={!!inputs.crbUnderActiveDispute}
                      onChange={(e) => setInputs({ ...inputs, crbUnderActiveDispute: e.target.checked })}
                    />
                    CRB record under active dispute (suspend reliance)
                  </label>
                </div>

                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-4 space-y-2.5">
                  <h3 className="font-extrabold text-[#162E6E]">Cat 5: Operating Maturity (5 pts) & Reasons</h3>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[#4A5878]">5.1 Verified Trading Years</span>
                    <div className="flex items-center gap-1.5">
                      <NumberField
                        type="number"
                        step="0.5"
                        min={0}
                        disabled={inputs.verifiedYearsOperating === null}
                        value={inputs.verifiedYearsOperating ?? ''}
                        onChange={(e) => setInputs({ ...inputs, verifiedYearsOperating: Number(e.target.value) })}
                        className="w-16 rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1 text-right font-mono-num font-bold"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setInputs({
                            ...inputs,
                            verifiedYearsOperating: inputs.verifiedYearsOperating === null ? 4.5 : null,
                          })
                        }
                        className="rounded-lg border border-[#DCE4F2] px-2 py-1 text-[10px] font-bold text-[#4A5878]"
                      >
                        {inputs.verifiedYearsOperating === null ? 'Set Yrs' : 'Mark N/A'}
                      </button>
                    </div>
                  </div>
                  <div className="rounded-xl bg-[#F7F9FE] p-2.5 space-y-1">
                    <div className="text-[10px] font-bold uppercase text-[#17803A]">Positive Contributors</div>
                    {sc.reason_codes.positive.length === 0 ? (
                      <div className="text-[11px] text-[#4A5878]">None flagged yet.</div>
                    ) : (
                      sc.reason_codes.positive.slice(0, 3).map((r: string, i: number) => (
                        <div key={i} className="text-[11px] text-[#162E6E]">• {r}</div>
                      ))
                    )}
                    {sc.reason_codes.negative.length > 0 && (
                      <>
                        <div className="pt-1 text-[10px] font-bold uppercase text-[#B42318]">Negative Contributors</div>
                        {sc.reason_codes.negative.slice(0, 3).map((r: string, i: number) => (
                          <div key={i} className="text-[11px] text-[#B42318]">• {r}</div>
                        ))}
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Full 25-Factor Explainable Audit Table */}
              <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] font-bold uppercase text-[#4A5878]">
                    <tr>
                      <th className="px-4 py-2.5">Code & Factor</th>
                      <th className="px-4 py-2.5">Observed Value</th>
                      <th className="px-4 py-2.5">Threshold Band Met</th>
                      <th className="px-4 py-2.5">Evidence Ref</th>
                      <th className="px-4 py-2.5 text-right">Points</th>
                      <th className="px-4 py-2.5 text-right">Override</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DCE4F2]">
                    {sc.category_scores.flatMap((c: any) => c.factors).map((f: any) => (
                      <tr key={f.code} className="hover:bg-[#F7F9FE]">
                        <td className="px-4 py-2.5">
                          <span className="font-mono-num font-bold text-[#0149C5]">{f.code}</span>{' '}
                          <span className="font-semibold text-[#162E6E]">{f.label}</span>
                          {f.exceptionFlag && (
                            <Badge tone="magenta" className="ml-1.5">{f.exceptionFlag}</Badge>
                          )}
                        </td>
                        <td className="px-4 py-2.5 font-mono-num text-[#0F1B3D]">{f.observedValue}</td>
                        <td className="px-4 py-2.5 text-[#4A5878]">{f.thresholdMet}</td>
                        <td className="px-4 py-2.5 text-[11px] text-[#4A5878]">{f.evidenceRef}</td>
                        <td className="px-4 py-2.5 text-right font-mono-num font-extrabold">
                          {f.status === 'NA' ? (
                            <Badge tone="orange">N/A</Badge>
                          ) : (
                            <span className={f.points === 0 ? 'text-[#B42318]' : 'text-[#162E6E]'}>
                              {f.points} / {f.maxPoints}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {canEdit ? (
                            <button
                              type="button"
                              onClick={() => {
                                setOverrideFactor(f);
                                setOverrideForm({
                                  correctedValue: String(f.points ?? ''),
                                  reasonCode: 'VERIFIED_OFFLINE_EVIDENCE',
                                  rationale: '',
                                });
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-[#DCE4F2] px-2 py-1 text-[10px] font-semibold text-[#162E6E] hover:bg-[#F1F6FF]"
                            >
                              <Edit3 className="h-3 w-3" /> Override
                            </button>
                          ) : (
                            <span className="text-[10px] text-[#4A5878]">Locked</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ==================== TAB 2: SIX-WINDOW PAYMENT-TIMING ANALYTICS ==================== */}
          {tab === 'timing' && (
            <div className="space-y-4">
              {sc.payment_timing.insufficient_history_warning && (
                <div className="flex items-center gap-2 rounded-2xl border border-[#F59E0B]/50 bg-[#FFFBEB] px-4 py-3 text-xs font-bold text-[#9C5C00]">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  {sc.payment_timing.insufficient_history_warning}
                </div>
              )}

              <div className="grid gap-4 lg:grid-cols-12">
                {/* Visual Six-Window Daily-Normalized Bar Chart (8 cols) */}
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 lg:col-span-8">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-extrabold text-[#162E6E]">
                        Average Daily Verified Operating Receipts by Date Window
                      </h2>
                      <p className="text-[11px] text-[#4A5878]">
                        Non-overlapping calendar-normalized windows (26th–Month-End normalized by actual days)
                      </p>
                    </div>
                    <Badge tone="teal">{sc.payment_timing.reliability_band}</Badge>
                  </div>

                  {(() => {
                    const wins: any[] = sc.payment_timing.windows || [];
                    const maxDaily = Math.max(1, ...wins.map((w) => w.avgDailyKes));
                    return (
                      <div className="grid grid-cols-6 gap-2.5 pt-4">
                        {wins.map((w) => {
                          const hPct = Math.max(12, Math.round((w.avgDailyKes / maxDaily) * 100));
                          const barColor = w.isPeak
                            ? 'bg-gradient-to-t from-[#126430] to-[#126430]'
                            : w.isLowest
                            ? 'bg-gradient-to-t from-[#B45309] to-[#F59E0B]'
                            : 'bg-gradient-to-t from-[#162E6E] to-[#0149C5]';
                          return (
                            <div key={w.windowId} className="flex flex-col items-center">
                              <div className="mb-1 text-center font-mono-num text-[10px] font-extrabold text-[#162E6E]">
                                KES {Math.round(w.avgDailyKes / 1000)}k/d
                              </div>
                              <div className="flex h-44 w-full items-end rounded-xl bg-[#F7F9FE] p-1.5 border border-[#DCE4F2]">
                                <div
                                  className={`w-full rounded-lg transition-all ${barColor}`}
                                  style={{ height: `${hPct}%` }}
                                  title={`${w.label}: KES ${w.avgDailyKes.toLocaleString()}/day (${w.sharePct}% share, ${w.txCount} txs)`}
                                />
                              </div>
                              <div className="mt-2 text-center text-[11px] font-bold text-[#162E6E]">{w.label}</div>
                              <div className="font-mono-num text-[10px] font-semibold text-[#4A5878]">
                                {w.sharePct}% • {w.txCount} tx
                              </div>
                              {w.isPeak && (
                                <span className="mt-1 rounded-full bg-[#17803A]/15 px-1.5 py-0.5 text-[9px] font-extrabold text-[#126430]">
                                  PEAK
                                </span>
                              )}
                              {w.isLowest && (
                                <span className="mt-1 rounded-full bg-[#B42318]/15 px-1.5 py-0.5 text-[9px] font-extrabold text-[#B42318]">
                                  LOWEST
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}
                </div>

                {/* Peak / Lowest Summary & Payment-Cycle Controls (4 cols) */}
                <div className="space-y-3 rounded-2xl border border-[#DCE4F2] bg-white p-5 text-xs lg:col-span-4">
                  <h3 className="font-extrabold text-[#162E6E]">Payment-Cycle Reliability (Factor 1.6)</h3>
                  <div className="rounded-xl border border-[#17803A]/30 bg-[#F2FAF3] p-3">
                    <div className="text-[10px] font-bold uppercase text-[#126430]">Peak Collection Window</div>
                    <div className="mt-0.5 text-sm font-extrabold text-[#162E6E]">
                      {sc.payment_timing.peak_payment_window?.label || 'N/A'} — KES{' '}
                      {(sc.payment_timing.peak_payment_window?.avgDailyKes || 0).toLocaleString()}/day
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#B42318]/30 bg-[#FEF3F2] p-3">
                    <div className="text-[10px] font-bold uppercase text-[#B42318]">Lowest Collection Window</div>
                    <div className="mt-0.5 text-sm font-extrabold text-[#162E6E]">
                      {sc.payment_timing.lowest_payment_window?.label || 'N/A'} — KES{' '}
                      {(sc.payment_timing.lowest_payment_window?.avgDailyKes || 0).toLocaleString()}/day
                    </div>
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Peak / Adjacent Window Repeatability (%)</label>
                    <NumberField
                      type="number"
                      min={0}
                      max={100}
                      value={inputs.peakWindowRepeatPct ?? 0}
                      onChange={(e) => setInputs({ ...inputs, peakWindowRepeatPct: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">
                      Months w/ Liquidity Shortfall Near Obligations
                    </label>
                    <NumberField
                      type="number"
                      min={0}
                      max={12}
                      value={inputs.shortfallMonthsCount}
                      onChange={(e) => setInputs({ ...inputs, shortfallMonthsCount: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                    <p className="mt-1 text-[10px] text-[#B42318]">
                      Rule 1.6 Override: 2+ shortfall months forces Factor 1.6 to 0/5 regardless of peak %.
                    </p>
                  </div>
                </div>
              </div>

              {/* Six-Window Transaction & Ticket Table (Editable) */}
              <div className="overflow-x-auto rounded-2xl border border-[#DCE4F2] bg-white">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[#DCE4F2] bg-[#F7F9FE] text-[10px] font-bold uppercase text-[#4A5878]">
                    <tr>
                      <th className="px-4 py-2.5">Date Window</th>
                      <th className="px-4 py-2.5">Calendar Days</th>
                      <th className="px-4 py-2.5">Verified Receipts (KES)</th>
                      <th className="px-4 py-2.5">Avg Daily (KES)</th>
                      <th className="px-4 py-2.5">Share %</th>
                      <th className="px-4 py-2.5">Tx Count</th>
                      <th className="px-4 py-2.5">Avg / Median Ticket</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#DCE4F2]">
                    {sc.payment_timing.windows.map((w: any, idx: number) => (
                      <tr key={w.windowId}>
                        <td className="px-4 py-2.5 font-bold text-[#162E6E]">W{w.windowId}: {w.label}</td>
                        <td className="px-4 py-2.5 font-mono-num">{w.calendarDays}d</td>
                        <td className="px-4 py-2.5">
                          <NumberField
                            type="number"
                            min={0}
                            value={inputs.paymentWindows[idx]?.verifiedReceiptsKes ?? w.verifiedReceiptsKes}
                            onChange={(e) => {
                              const next = [...inputs.paymentWindows];
                              next[idx] = { ...next[idx], verifiedReceiptsKes: Number(e.target.value) };
                              setInputs({ ...inputs, paymentWindows: next });
                            }}
                            className="w-32 rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1 font-mono-num font-bold"
                          />
                        </td>
                        <td className="px-4 py-2.5 font-mono-num font-bold text-[#17803A]">
                          KES {w.avgDailyKes.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 font-mono-num">{w.sharePct}%</td>
                        <td className="px-4 py-2.5">
                          <NumberField
                            type="number"
                            min={0}
                            value={inputs.paymentWindows[idx]?.txCount ?? w.txCount}
                            onChange={(e) => {
                              const next = [...inputs.paymentWindows];
                              next[idx] = { ...next[idx], txCount: Number(e.target.value) };
                              setInputs({ ...inputs, paymentWindows: next });
                            }}
                            className="w-20 rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1 font-mono-num"
                          />
                        </td>
                        <td className="px-4 py-2.5 font-mono-num text-[#4A5878]">
                          KES {w.avgTicketKes.toLocaleString()} / {w.medianTicketKes.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ==================== TAB 3: FINANCIALS, DRR/MRR/ARR & RECONCILIATION ==================== */}
          {tab === 'financials' && (
            <div className="grid gap-5 lg:grid-cols-12 text-xs">
              {/* Left: Statement Coverage, Reconciliation & Revenue Inputs (7 cols) */}
              <div className="space-y-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 lg:col-span-7">
                <h2 className="text-sm font-extrabold text-[#162E6E]">
                  Statement Coverage, Reconciliation & Cash-Flow Inputs
                </h2>

                <div className="grid gap-3 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Coverage Months (Min 6)</label>
                    <NumberField
                      type="number"
                      min={1}
                      max={24}
                      value={inputs.statementCoverageMonths}
                      onChange={(e) => setInputs({ ...inputs, statementCoverageMonths: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Excluded Transfers (KES)</label>
                    <NumberField
                      type="number"
                      min={0}
                      value={inputs.excludedTransfersKes}
                      onChange={(e) => setInputs({ ...inputs, excludedTransfersKes: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Verified Inflows (%)</label>
                    <NumberField
                      type="number"
                      min={0}
                      max={100}
                      step="0.5"
                      value={inputs.verifiedOperatingInflowsPct ?? 0}
                      onChange={(e) => setInputs({ ...inputs, verifiedOperatingInflowsPct: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-4 rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                  <label className="flex items-center gap-2 font-semibold text-[#162E6E]">
                    <input
                      type="checkbox"
                      checked={inputs.reconciledWithinTolerance}
                      onChange={(e) => setInputs({ ...inputs, reconciledWithinTolerance: e.target.checked })}
                    />
                    Opening + Credits − Debits = Closing (Reconciled)
                  </label>
                  <label className="flex items-center gap-2 font-semibold text-[#B42318]">
                    <input
                      type="checkbox"
                      checked={!!inputs.statementIntegrityConcern}
                      onChange={(e) => setInputs({ ...inputs, statementIntegrityConcern: e.target.checked })}
                    />
                    Suspected Statement Tampering (Fraud Hold)
                  </label>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Monthly Operating Revenue (KES)</label>
                    <NumberField
                      type="number"
                      min={0}
                      value={inputs.monthlyOperatingRevenueKes}
                      onChange={(e) => {
                        const rev = Number(e.target.value);
                        setInputs({ ...inputs, monthlyOperatingRevenueKes: rev, ttmOperatingReceiptsKes: rev * 12 });
                      }}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Monthly Operating Expense (KES)</label>
                    <NumberField
                      type="number"
                      min={0}
                      value={inputs.monthlyOperatingExpenseKes}
                      onChange={(e) => setInputs({ ...inputs, monthlyOperatingExpenseKes: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Existing Monthly Debt Service (KES)</label>
                    <NumberField
                      type="number"
                      min={0}
                      value={inputs.existingMonthlyDebtServiceKes}
                      onChange={(e) => setInputs({ ...inputs, existingMonthlyDebtServiceKes: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Proposed Monthly Instalment (KES)</label>
                    <NumberField
                      type="number"
                      min={0}
                      value={inputs.proposedMonthlyInstalmentKes}
                      onChange={(e) => setInputs({ ...inputs, proposedMonthlyInstalmentKes: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Liquidity Buffer (Days)</label>
                    <NumberField
                      type="number"
                      min={0}
                      value={inputs.liquidityBufferDays ?? 0}
                      onChange={(e) => setInputs({ ...inputs, liquidityBufferDays: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Top-Customer Share (%)</label>
                    <NumberField
                      type="number"
                      min={0}
                      max={100}
                      value={inputs.topCustomerSharePct ?? 0}
                      onChange={(e) => setInputs({ ...inputs, topCustomerSharePct: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-bold text-[#162E6E]">Positive Cash Months (0–6)</label>
                    <NumberField
                      type="number"
                      min={0}
                      max={6}
                      value={inputs.positiveCashFlowMonths6m ?? 0}
                      onChange={(e) => setInputs({ ...inputs, positiveCashFlowMonths6m: Number(e.target.value) })}
                      className="w-full rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] px-3 py-2 font-mono-num"
                    />
                  </div>
                </div>

                <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5 space-y-2.5">
                  <label className="flex items-center gap-2 font-bold text-[#162E6E]">
                    <input
                      type="checkbox"
                      checked={inputs.recurringRevenueEvidenced}
                      onChange={(e) => setInputs({ ...inputs, recurringRevenueEvidenced: e.target.checked })}
                    />
                    Recurring Revenue Evidenced (Only label MRR / DRR / ARR when supported!)
                  </label>
                  {inputs.recurringRevenueEvidenced && (
                    <div>
                      <label className="mb-1 block font-bold text-[#162E6E]">Verified MRR (KES) → auto computes DRR (÷30.4) & ARR (×12)</label>
                      <NumberField
                        type="number"
                        min={0}
                        value={inputs.mrrVerifiedKes ?? 0}
                        onChange={(e) => setInputs({ ...inputs, mrrVerifiedKes: Number(e.target.value) })}
                        className="w-full rounded-xl border border-[#DCE4F2] bg-white px-3 py-2 font-mono-num"
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* Right: Computed Core Financial Indicators (5 cols) */}
              <div className="space-y-4 lg:col-span-5">
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5 space-y-3">
                  <h3 className="text-sm font-extrabold text-[#162E6E]">Derived Financial Indicators (Appendix C)</h3>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
                      <div className="text-[10px] text-[#4A5878]">TTM Operating Receipts</div>
                      <div className="font-mono-num text-sm font-extrabold text-[#162E6E]">
                        KES {sc.financial_metrics.ttm_operating_receipts_kes.toLocaleString()}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
                      <div className="text-[10px] text-[#4A5878]">Operating Profit Margin</div>
                      <div className="font-mono-num text-sm font-extrabold text-[#17803A]">
                        {sc.financial_metrics.operating_margin_pct}%
                      </div>
                    </div>
                    <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
                      <div className="text-[10px] text-[#4A5878]">Pro-forma DSCR</div>
                      <div className="font-mono-num text-sm font-extrabold text-[#162E6E]">
                        {sc.financial_metrics.dscr_proforma !== null ? `${sc.financial_metrics.dscr_proforma}x` : 'N/A'}
                      </div>
                    </div>
                    <div className="rounded-xl bg-[#F7F9FE] p-3 border border-[#DCE4F2]">
                      <div className="text-[10px] text-[#4A5878]">Liquidity Buffer</div>
                      <div className="font-mono-num text-sm font-extrabold text-[#0149C5]">
                        {sc.financial_metrics.liquidity_buffer_days ?? 'N/A'} days
                      </div>
                    </div>
                  </div>

                  {sc.financial_metrics.recurring_evidenced ? (
                    <div className="rounded-xl border border-[#17803A]/30 bg-[#F2FAF3] p-3.5 space-y-1.5">
                      <div className="font-bold text-[#126430]">Verified Recurring Run-Rate (MRR / DRR / ARR)</div>
                      <div className="flex justify-between font-mono-num">
                        <span>MRR:</span> <strong>KES {(sc.financial_metrics.mrr_verified_kes || 0).toLocaleString()}</strong>
                      </div>
                      <div className="flex justify-between font-mono-num">
                        <span>DRR (MRR ÷ 30.4):</span> <strong>KES {(sc.financial_metrics.drr_verified_kes || 0).toLocaleString()}/day</strong>
                      </div>
                      <div className="flex justify-between font-mono-num">
                        <span>ARR (MRR × 12):</span> <strong>KES {(sc.financial_metrics.arr_verified_kes || 0).toLocaleString()}</strong>
                      </div>
                      <div className="flex justify-between border-t border-[#17803A]/20 pt-1.5 font-mono-num">
                        <span>70% ISP ARR Cap:</span>
                        <strong className={sc.financial_metrics.arr_cap_breached ? 'text-[#B42318]' : 'text-[#17803A]'}>
                          KES {(sc.financial_metrics.arr_70pct_cap_kes || 0).toLocaleString()}
                          {sc.financial_metrics.arr_cap_breached ? ' (BREACHED)' : ' (PASS)'}
                        </strong>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3.5">
                      <div className="font-bold text-[#162E6E]">Non-Recurring Business Model</div>
                      <p className="mt-1 text-[11px] text-[#4A5878]">
                        MRR/DRR/ARR suppressed per Section 4.1 (not evidenced). Annualised operating-receipt estimate:{' '}
                        <strong className="font-mono-num text-[#162E6E]">
                          KES {sc.financial_metrics.annualised_estimate_kes.toLocaleString()}
                        </strong>.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ==================== TAB 4: DATA CONFIDENCE, AI GATE & AUDIT TRAIL ==================== */}
          {tab === 'governance' && (
            <div className="grid gap-5 lg:grid-cols-12 text-xs">
              {/* Left: Separate Data Confidence Editor (6 cols) */}
              <div className="space-y-4 rounded-2xl border border-[#DCE4F2] bg-white p-5 lg:col-span-6">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-extrabold text-[#162E6E]">
                    Separate Data Confidence Score (0–100)
                  </h2>
                  <Badge tone={bandTone(sc.data_confidence.band)}>
                    {sc.data_confidence.score}/100 ({sc.data_confidence.band})
                  </Badge>
                </div>
                <p className="text-[11px] text-[#4A5878]">
                  Section 8.1: Governs review intensity, NOT borrower credit quality. Never added to the 100-point policy score.
                </p>
                {[
                  { key: 'coverageAndRecency', label: 'Coverage & recency', max: 25 },
                  { key: 'sourceProvenance', label: 'Source provenance / authenticity', max: 20 },
                  { key: 'reconciliation', label: 'Reconciliation & transfer deduplication', max: 20 },
                  { key: 'transactionClassification', label: 'Transaction classification confidence', max: 15 },
                  { key: 'crossSourceConsistency', label: 'Cross-source consistency', max: 10 },
                  { key: 'identityDocumentConsistency', label: 'Identity / document consistency', max: 10 },
                ].map((c) => (
                  <div key={c.key} className="space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-[#162E6E]">{c.label}</span>
                      <div className="flex items-center gap-1.5 font-mono-num">
                        <NumberField
                          type="number"
                          min={0}
                          max={c.max}
                          value={inputs.confidenceComponents[c.key]}
                          onChange={(e) =>
                            setInputs({
                              ...inputs,
                              confidenceComponents: {
                                ...inputs.confidenceComponents,
                                [c.key]: Number(e.target.value),
                              },
                            })
                          }
                          className="w-14 rounded-lg border border-[#DCE4F2] bg-[#F7F9FE] px-2 py-1 text-right font-bold"
                        />
                        <span className="text-[#4A5878]">/ {c.max}</span>
                      </div>
                    </div>
                  </div>
                ))}

                {/* Compliance Notices */}
                <div className="rounded-xl border border-[#162E6E]/20 bg-[#F1F6FF] p-3.5 space-y-1.5">
                  <div className="font-bold text-[#162E6E]">Kenyan Regulatory & Privacy Safeguards</div>
                  {sc.compliance_notices.map((n: string, i: number) => (
                    <div key={i} className="text-[11px] text-[#4A5878]">• {n}</div>
                  ))}
                </div>
              </div>

              {/* Right: AI PD Governance Gate + Immutable Versions + Overrides (6 cols) */}
              <div className="space-y-4 lg:col-span-6">
                <div className="rounded-2xl border border-[#0149C5]/40 bg-gradient-to-br from-[#162E6E] to-[#042895] p-5 text-white">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-extrabold text-[#7BE495]">
                      <Cpu className="h-4 w-4" /> AI 12-Month PD Model Governance Gate
                    </span>
                    <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[10px] font-bold">
                      SHADOW / PILOT ONLY
                    </span>
                  </div>
                  <p className="mt-2 text-[11px] text-white/85">
                    Target: <strong>DEFAULT_WITHIN_12M</strong> (90+ DPD, write-off, or distressed restructure). Mature-label rule forbids training on uncensored active loans or policy score.
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-3 text-[11px]">
                    <div className="rounded-xl bg-white/10 p-3">
                      <div>Matured 12m Outcomes</div>
                      <div className="mt-1 font-mono-num text-base font-extrabold text-[#BDF1C5]">
                        {gate?.maturedOutcomes ?? 0} / 1,000
                      </div>
                    </div>
                    <div className="rounded-xl bg-white/10 p-3">
                      <div>Observed Default Events</div>
                      <div className="mt-1 font-mono-num text-base font-extrabold text-[#BDF1C5]">
                        {gate?.defaultEvents ?? 0} / 100
                      </div>
                    </div>
                  </div>
                </div>

                {/* Immutable Snapshot History */}
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
                  <h3 className="mb-2.5 inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                    <History className="h-4 w-4 text-[#0149C5]" /> Immutable Assessment Snapshots ({versions.length})
                  </h3>
                  {versions.length === 0 ? (
                    <p className="text-[#4A5878]">
                      No saved snapshot yet. Click <strong>Save Assessment (v1)</strong> above to persist an immutable versioned snapshot.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {versions.map((v) => (
                        <div key={v.id} className="flex items-center justify-between rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                          <div>
                            <div className="font-bold text-[#162E6E]">
                              v{v.version} • {v.is_provisional ? `Provisional ${v.assessed_points}/${v.assessed_max}` : `${v.policy_score}/100 (${v.score_band})`}
                            </div>
                            <div className="text-[10px] text-[#4A5878]">
                              Conf: {v.data_confidence_score}/100 ({v.data_confidence_band}) • By {v.assessed_by}
                            </div>
                          </div>
                          <Badge tone={bandTone(v.decision_status)}>{v.decision_status}</Badge>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Human Reviewer Overrides */}
                <div className="rounded-2xl border border-[#DCE4F2] bg-white p-5">
                  <h3 className="mb-2.5 inline-flex items-center gap-1.5 text-sm font-extrabold text-[#162E6E]">
                    <ShieldCheck className="h-4 w-4 text-[#17803A]" /> Human Reviewer Override Log ({overrides.length})
                  </h3>
                  {overrides.length === 0 ? (
                    <p className="text-[#4A5878]">No human overrides logged. Use <strong>Override</strong> on any factor row to log a reasoned adjustment.</p>
                  ) : (
                    <div className="space-y-2">
                      {overrides.map((o) => (
                        <div key={o.id} className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
                          <div className="flex items-center justify-between">
                            <span className="font-bold text-[#162E6E]">
                              Factor {o.factor_code}: {o.original_value} → {o.corrected_value}
                            </span>
                            <Badge tone="orange">{o.reason_code}</Badge>
                          </div>
                          <div className="mt-1 text-[11px] text-[#4A5878]">
                            {o.rationale} — <em>{o.reviewer_name}</em>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* Human Override Modal (Section 8.3) */}
      <Modal
        open={!!overrideFactor}
        onClose={() => setOverrideFactor(null)}
        title={overrideFactor ? `Record Human Override — Factor ${overrideFactor.code}` : ''}
      >
        {overrideFactor && (
          <form onSubmit={handleRecordOverride} className="space-y-3 text-xs">
            <div className="rounded-xl border border-[#DCE4F2] bg-[#F7F9FE] p-3">
              <div className="font-bold text-[#162E6E]">{overrideFactor.label}</div>
              <div className="mt-0.5 text-[#4A5878]">
                Raw observed value: <strong>{overrideFactor.observedValue}</strong> ({overrideFactor.points ?? 'N/A'}/{overrideFactor.maxPoints})
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Corrected Value / Points</label>
                <input
                  required
                  value={overrideForm.correctedValue}
                  onChange={(e) => setOverrideForm({ ...overrideForm, correctedValue: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-3 py-2"
                />
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#162E6E]">Reason Code</label>
                <select
                  value={overrideForm.reasonCode}
                  onChange={(e) => setOverrideForm({ ...overrideForm, reasonCode: e.target.value })}
                  className="w-full rounded-xl border border-[#DCE4F2] px-2.5 py-2"
                >
                  <option value="VERIFIED_OFFLINE_EVIDENCE">VERIFIED_OFFLINE_EVIDENCE</option>
                  <option value="SEASONAL_CYCLE_CONFIRMED">SEASONAL_CYCLE_CONFIRMED</option>
                  <option value="CRB_DISPUTE_EVIDENCE">CRB_DISPUTE_EVIDENCE</option>
                  <option value="CLASSIFICATION_CORRECTION">CLASSIFICATION_CORRECTION</option>
                </select>
              </div>
            </div>
            <div>
              <label className="mb-1 block font-bold text-[#162E6E]">Mandatory Audit Rationale</label>
              <textarea
                required
                rows={3}
                placeholder="Explain the supporting evidence justifying this reviewer override (raw model value remains preserved)..."
                value={overrideForm.rationale}
                onChange={(e) => setOverrideForm({ ...overrideForm, rationale: e.target.value })}
                className="w-full rounded-xl border border-[#DCE4F2] p-2.5"
              />
            </div>
            <button type="submit" className="rc-btn-primary w-full rounded-xl py-2.5 font-semibold">
              <CheckCircle2 className="mr-1.5 inline h-4 w-4" /> Log Immutable Human Override
            </button>
          </form>
        )}
      </Modal>
    </div>
  );
};
