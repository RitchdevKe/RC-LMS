import { NumberField } from '../../components/common/NumberField';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  Bell,
  Calendar,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Eye,
  FileCode2,
  GitBranch,
  KeyRound,
  Link2,
  Lock,
  Pause,
  Play,
  Printer,
  RefreshCw,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  Upload,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

interface ClientSplitPaymentsModuleProps {
  user: AuthUser;
  activeNav: string;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

interface SplitMandate {
  preferences?: { shortcodeType: 'PAYBILL' | 'TILL'; satisfied: boolean; shielded: boolean; carry: boolean };
  id: string;
  facility_id: string | null;
  company_paybill_no: string;
  company_account_name: string;
  ritch_paybill_no: string;
  ritch_whitelisted: number;
  daraja_consumer_key: string;
  daraja_consumer_secret: string;
  daraja_passkey: string;
  daraja_initiator_name: string;
  webhook_url: string;
  monthly_instalment_cents: number;
  billing_cycle_days: number;
  daily_target_cents: number;
  mpesa_charge_cents: number;
  sweep_cutoff_eat: string;
  status: string;
  last_tested_at: string | null;
}

interface SplitCycle {
  id: string;
  cycle_date: string;
  daily_target_cents: number;
  carry_forward_in_cents: number;
  total_required_cents: number;
  mpesa_charge_cents: number;
  gross_inflows_cents: number;
  available_paybill_balance_cents: number;
  deducted_principal_cents: number;
  deducted_mpesa_fee_cents: number;
  untouched_sme_funds_cents: number;
  carry_forward_out_cents: number;
  status: string;
  swept_at: string | null;
}

interface SplitEvent {
  id: string;
  cycle_date: string;
  event_type: string;
  amount_cents: number;
  fee_cents: number;
  provider_ref: string | null;
  narration: string;
  created_at: string;
}

interface SplitPayload {
  simulationEnabled: boolean;
  owner: { name: string; companyName: string };
  ritchPaybillNo: string;
  sweepCutoffEat: string;
  mandate: SplitMandate | null;
  facilities: Array<{
    id: string;
    facility_no?: string;
    facility_number?: string;
    product_family: string;
    disbursed_principal_cents?: number;
    outstanding_principal_cents: number;
    status: string;
  }>;
  todayCycle: SplitCycle | null;
  cycles: SplitCycle[];
  events: SplitEvent[];
}

function cycleBadgeTone(status: string): 'teal' | 'gold' | 'red' | 'purple' | 'green' {
  switch (status) {
    case 'SATISFIED':
      return 'green';
    case 'PARTIAL_SWEEP_11PM':
      return 'gold';
    case 'MISSED_11PM':
      return 'red';
    default:
      return 'teal';
  }
}

function eventBadgeTone(eventType: string): 'teal' | 'gold' | 'red' | 'purple' | 'green' {
  switch (eventType) {
    case 'AUTO_DEDUCTED':
      return 'green';
    case 'API_CONNECTED':
      return 'teal';
    case 'EXCESS_UNTOUCHED':
      return 'purple';
    case 'SWEEP_11PM_PARTIAL':
    case 'CARRY_FORWARD_POSTED':
      return 'gold';
    case 'SWEEP_11PM_ZERO':
      return 'red';
    default:
      return 'purple';
  }
}

function estimateMpesaFeeKes(dailyTargetKes: number): number {
  if (dailyTargetKes <= 0) return 0;
  if (dailyTargetKes <= 500) return 15;
  if (dailyTargetKes <= 2500) return 35;
  if (dailyTargetKes <= 10000) return 75;
  if (dailyTargetKes <= 35000) return 105;
  return 110;
}

function computeEatSweepCountdown(): string {
  const eatMs = Date.now() + 3 * 3600_000;
  const eatNow = new Date(eatMs);
  const cutoff = new Date(eatMs);
  cutoff.setUTCHours(23, 0, 0, 0);
  if (eatNow.getTime() >= cutoff.getTime()) {
    cutoff.setUTCDate(cutoff.getUTCDate() + 1);
  }
  const diffSec = Math.max(0, Math.floor((cutoff.getTime() - eatNow.getTime()) / 1000));
  const hrs = String(Math.floor(diffSec / 3600)).padStart(2, '0');
  const mins = String(Math.floor((diffSec % 3600) / 60)).padStart(2, '0');
  const secs = String(diffSec % 60).padStart(2, '0');
  return `${hrs}:${mins}:${secs}`;
}

export const ClientSplitPaymentsModule: React.FC<ClientSplitPaymentsModuleProps> = ({
  user,
  activeNav,
  onNotify,
  onError,
}) => {
  const [payload, setPayload] = useState<SplitPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [syncingFacility, setSyncingFacility] = useState(false);
  const restricted = user.isPreview || ['VIEWER','OPERATIONS_OFFICER'].includes(user.role);
  const [simulating, setSimulating] = useState(false);
  const [sweeping, setSweeping] = useState(false);
  const [runningScenario, setRunningScenario] = useState<string | null>(null);

  // Setup Wizard state (Paybill & APIs)
  const [setupStep, setSetupStep] = useState<1 | 2 | 3>(1);
  const [shortcodeType, setShortcodeType] = useState<'PAYBILL' | 'TILL'>('PAYBILL');
  const [facilityId, setFacilityId] = useState('');
  const [companyPaybillNo, setCompanyPaybillNo] = useState('');
  const [companyAccountName, setCompanyAccountName] = useState('');
  const [ritchWhitelisted, setRitchWhitelisted] = useState(false);
  const [darajaConsumerKey, setDarajaConsumerKey] = useState('');
  const [darajaConsumerSecret, setDarajaConsumerSecret] = useState('');
  const [darajaPasskey, setDarajaPasskey] = useState('');
  const [darajaInitiatorName, setDarajaInitiatorName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [monthlyInstalmentKes, setMonthlyInstalmentKes] = useState(0);
  const [billingCycleDays, setBillingCycleDays] = useState(30);
  const [mpesaChargeKes, setMpesaChargeKes] = useState(55);
  const [uploadedCredFileName, setUploadedCredFileName] = useState<string | null>(null);
  const [alertSatisfied, setAlertSatisfied] = useState(true);
  const [alertShielded, setAlertShielded] = useState(true);
  const [alertCarryFwd, setAlertCarryFwd] = useState(true);
  const [dayTestInflowKes, setDayTestInflowKes] = useState(5000);

  // Daily Deductions telemetry state
  const [inflowAmountKes, setInflowAmountKes] = useState(2500);
  const [payerName, setPayerName] = useState('Customer Till Collection');
  const [simCycleDate, setSimCycleDate] = useState('');
  const [eatCountdown, setEatCountdown] = useState<string>(() => computeEatSweepCountdown());

  // Tabbed Workspace + Filters + Audit Drawer
  const [ledgerTab, setLedgerTab] = useState<'LEDGER' | 'EVENTS' | 'CHART'>('LEDGER');
  const [eventFilter, setEventFilter] = useState<'ALL' | 'AUTO_DEDUCTED' | 'UNTOUCHED' | 'SWEEP_CF'>('ALL');
  const [cycleFilter, setCycleFilter] = useState<'ALL' | 'SATISFIED' | 'LISTENING' | 'UNMET'>('ALL');
  const [inspectedCycle, setInspectedCycle] = useState<SplitCycle | null>(null);

  const hydrateForm = (data: SplitPayload) => {
    const m = data.mandate;
    if (m) {
      setShortcodeType(m.preferences?.shortcodeType ?? 'PAYBILL');
      setAlertSatisfied(m.preferences?.satisfied ?? true);
      setAlertShielded(m.preferences?.shielded ?? true);
      setAlertCarryFwd(m.preferences?.carry ?? true);
      setFacilityId(m.facility_id || '');
      setCompanyPaybillNo(m.company_paybill_no || '');
      setCompanyAccountName(m.company_account_name || data.owner?.companyName || '');
      setRitchWhitelisted(Boolean(m.ritch_whitelisted));
      setDarajaConsumerKey(m.daraja_consumer_key || '');
      setDarajaConsumerSecret('');
      setDarajaPasskey('');
      setDarajaInitiatorName(m.daraja_initiator_name || '');
      setWebhookUrl(m.webhook_url || '');
      setMonthlyInstalmentKes((m.monthly_instalment_cents ?? 0) / 100);
      setBillingCycleDays(m.billing_cycle_days || 30);
      setMpesaChargeKes(Math.round((m.mpesa_charge_cents ?? 5500) / 100));
    } else {
      setRitchWhitelisted(data.simulationEnabled);
      setWebhookUrl(data.simulationEnabled ? 'https://example.invalid/callback' : '');
      setDarajaInitiatorName(data.simulationEnabled ? 'ritch_split_api' : '');
      setMonthlyInstalmentKes(data.simulationEnabled ? 90000 : 0);
      setFacilityId(data.facilities?.[0]?.id || '');
      setCompanyAccountName(data.owner?.companyName || user.fullName || '');
    }
    if (data.todayCycle?.cycle_date && !simCycleDate) {
      setSimCycleDate(data.todayCycle.cycle_date);
    }
  };

  const loadData = async () => {
    setLoading(true);
    try {
      const data = await apiFetch<SplitPayload>('/client-smart/split-payments');
      setPayload(data);
      hydrateForm(data);
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to load Split Payments module');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [user.userId]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setEatCountdown(computeEatSweepCountdown());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const schedulePreview = useMemo(() => {
    const days = Math.max(1, Number(billingCycleDays) || 30);
    const monthly = Math.max(0, Number(monthlyInstalmentKes) || 0);
    const fee = Math.max(0, Number(mpesaChargeKes) || 0);
    const dailyTarget = Math.round(monthly / days);
    const totalThreshold = dailyTarget + fee;
    return { days, monthly, fee, dailyTarget, totalThreshold };
  }, [monthlyInstalmentKes, billingCycleDays, mpesaChargeKes]);

  const whatIfDayResult = useMemo(() => {
    const inflows = Math.max(0, dayTestInflowKes);
    const threshold = schedulePreview.totalThreshold;
    if (inflows >= threshold && threshold > 0) {
      return {
        shieldActivated: true,
        deductedPrincipal: schedulePreview.dailyTarget,
        mpesaFee: schedulePreview.fee,
        untouchedSme: inflows - threshold,
        carryForward: 0,
      };
    }
    const estFee = inflows > 5 ? Math.min(estimateMpesaFeeKes(inflows), Math.max(0, inflows - 1)) : 0;
    const sweptPrincipal = Math.max(0, inflows - estFee);
    const carryFwd = Math.max(0, schedulePreview.dailyTarget - sweptPrincipal);
    return {
      shieldActivated: false,
      deductedPrincipal: sweptPrincipal,
      mpesaFee: estFee,
      untouchedSme: 0,
      carryForward: carryFwd,
    };
  }, [dayTestInflowKes, schedulePreview]);

  const diagnostics = useMemo(() => {
    const m = payload?.mandate;
    const hasPaybill = Boolean(companyPaybillNo.trim());
    const isWhitelisted = ritchWhitelisted;
    const hasDaraja =
      Boolean(darajaConsumerKey.trim()) &&
      (Boolean(darajaConsumerSecret.trim()) || Boolean(m?.daraja_consumer_secret));
    const isVerified = payload?.simulationEnabled && m?.status === 'ACTIVE' && Boolean(m?.last_tested_at);
    return {
      score: [hasPaybill, isWhitelisted, hasDaraja, isVerified].filter(Boolean).length,
      checks: [
        { label: 'OAuth Consumer Keys & Passkey', ok: hasDaraja },
        { label: 'C2B Paybill / Till Webhook', ok: hasPaybill && Boolean(webhookUrl.trim()) },
        { label: 'B2B Settlement Whitelist (4092811)', ok: isWhitelisted },
        { label: '23:00 EAT Sweep & Live Ping', ok: isVerified },
      ],
    };
  }, [payload?.mandate, companyPaybillNo, webhookUrl, ritchWhitelisted, darajaConsumerKey, darajaConsumerSecret]);

  const todayStats = useMemo(() => {
    const c = payload?.todayCycle;
    if (!c) {
      return {
        requiredCents: schedulePreview.dailyTarget * 100,
        feeCents: schedulePreview.fee * 100,
        thresholdCents: schedulePreview.totalThreshold * 100,
        collectedCents: 0,
        availableCents: 0,
        deductedPrincipalCents: 0,
        deductedFeeCents: 0,
        untouchedCents: 0,
        carryInCents: 0,
        carryOutCents: 0,
        progressPct: 0,
        retainedPct: 0,
        status: 'LISTENING',
      };
    }
    const thresholdCents = c.total_required_cents + c.mpesa_charge_cents;
    const fundedCents =
      c.status === 'SATISFIED'
        ? thresholdCents
        : c.deducted_principal_cents + c.deducted_mpesa_fee_cents + c.available_paybill_balance_cents;
    const progressPct = thresholdCents > 0 ? Math.min(100, Math.round((fundedCents / thresholdCents) * 100)) : 0;
    const gross = Math.max(0, c.gross_inflows_cents);
    const retainedPct = gross > 0 ? Math.min(100, Math.round((c.untouched_sme_funds_cents / gross) * 100)) : 0;
    return {
      requiredCents: c.total_required_cents,
      feeCents: c.mpesa_charge_cents,
      thresholdCents,
      collectedCents: gross,
      availableCents: c.available_paybill_balance_cents,
      deductedPrincipalCents: c.deducted_principal_cents,
      deductedFeeCents: c.deducted_mpesa_fee_cents,
      untouchedCents: c.untouched_sme_funds_cents,
      carryInCents: c.carry_forward_in_cents,
      carryOutCents: c.carry_forward_out_cents,
      progressPct,
      retainedPct,
      status: c.status,
    };
  }, [payload?.todayCycle, schedulePreview]);

  const sweepPreview = useMemo(() => {
    const avail = todayStats.availableCents;
    const req = todayStats.requiredCents;
    if (todayStats.status === 'SATISFIED') {
      return { canSweep: false, estPrincipalCents: 0, estFeeCents: 0, estCarryForwardCents: 0 };
    }
    if (avail <= 0) {
      return { canSweep: true, estPrincipalCents: 0, estFeeCents: 0, estCarryForwardCents: req };
    }
    const tariff = avail > 500 ? estimateMpesaFeeKes(Math.round(avail / 100)) * 100 : 0;
    const fee = Math.min(tariff, Math.max(0, avail - 100));
    const principal = Math.min(req, Math.max(0, avail - fee));
    const carryFwd = Math.max(0, req - principal);
    return { canSweep: true, estPrincipalCents: principal, estFeeCents: fee, estCarryForwardCents: carryFwd };
  }, [todayStats]);

  const heatmapDays = useMemo(() => {
    const byDate = new Map<string, SplitCycle>();
    for (const c of payload?.cycles || []) {
      byDate.set(c.cycle_date, c);
    }
    const anchorIso = payload?.todayCycle?.cycle_date || new Date().toISOString().slice(0, 10);
    const anchorMs = new Date(`${anchorIso.slice(0, 10)}T00:00:00Z`).getTime();
    const cells: Array<{ iso: string; dayNum: string; cycle: SplitCycle | null }> = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(anchorMs - i * 86400_000);
      const iso = d.toISOString().slice(0, 10);
      cells.push({
        iso,
        dayNum: iso.slice(8, 10),
        cycle: byDate.get(iso) || null,
      });
    }
    return cells;
  }, [payload?.cycles, payload?.todayCycle]);

  const chronologicalCycles = useMemo(
    () => [...(payload?.cycles || [])].slice(0, 12).reverse(),
    [payload?.cycles]
  );

  const filteredEvents = useMemo(() => {
    const list = payload?.events || [];
    if (eventFilter === 'ALL') return list;
    if (eventFilter === 'AUTO_DEDUCTED') return list.filter((e) => e.event_type === 'AUTO_DEDUCTED');
    if (eventFilter === 'UNTOUCHED') return list.filter((e) => e.event_type === 'EXCESS_UNTOUCHED');
    return list.filter((e) =>
      ['SWEEP_11PM_PARTIAL', 'SWEEP_11PM_ZERO', 'CARRY_FORWARD_POSTED'].includes(e.event_type)
    );
  }, [payload?.events, eventFilter]);

  const filteredCycles = useMemo(() => {
    const list = payload?.cycles || [];
    if (cycleFilter === 'ALL') return list;
    if (cycleFilter === 'SATISFIED') return list.filter((c) => c.status === 'SATISFIED');
    if (cycleFilter === 'LISTENING') return list.filter((c) => c.status === 'LISTENING');
    return list.filter((c) => ['PARTIAL_SWEEP_11PM', 'MISSED_11PM'].includes(c.status));
  }, [payload?.cycles, cycleFilter]);

  const inspectedCycleEvents = useMemo(() => {
    if (!inspectedCycle) return [];
    return (payload?.events || []).filter((e) => e.cycle_date === inspectedCycle.cycle_date);
  }, [inspectedCycle, payload?.events]);

  const copyToClipboard = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`Copied ${label} (${text}) to clipboard.`);
    } catch {
      onError(`Could not copy ${label}.`);
    }
  };

  const handleDownloadSampleDarajaJson = () => {
    const sample = {
      companyPaybillNo: companyPaybillNo || '5421800',
      consumerKey: 'daraja_ck_live_sample_9821',
      consumerSecret: 'daraja_cs_live_sample_4410',
      passkey: 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919',
      initiatorName: 'ritch_split_api',
      webhookUrl,
    };
    const blob = new Blob([JSON.stringify(sample, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sample_daraja_split_credentials.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleLoadSandboxCreds = () => {
    if (!companyPaybillNo.trim()) setCompanyPaybillNo('5421800');
    setDarajaConsumerKey('daraja_ck_sandbox_88210');
    setDarajaConsumerSecret('daraja_cs_sandbox_secret_771');
    setDarajaPasskey('daraja_pk_sandbox_passkey_2026');
    setDarajaInitiatorName('ritch_split_api');
    setRitchWhitelisted(true);
    setUploadedCredFileName('sandbox_preset_credentials.json');
    onNotify('Loaded Safaricom Daraja sandbox credentials. Click Verify & Activate Auto-Deduction to connect.');
  };

  const handleSyncFromFacility = async () => {
    if (!facilityId) {
      onError('Select a linked loan facility first.');
      return;
    }
    setSyncingFacility(true);
    try {
      const res = await apiFetch<{
        dailySplit?: {
          nextMonthlyInstalmentCents: number;
          dailyTargetCents: number;
          estimatedMpesaFeeCents: number;
        };
      }>(`/credit/facilities/${facilityId}/schedule`);
      const nextMonthly = Math.round(Number(res?.dailySplit?.nextMonthlyInstalmentCents || 0) / 100);
      const nextFee = Math.round(Number(res?.dailySplit?.estimatedMpesaFeeCents || 0) / 100);
      if (nextMonthly > 0) {
        setMonthlyInstalmentKes(nextMonthly);
        setBillingCycleDays(30);
        setMpesaChargeKes(nextFee > 0 ? nextFee : estimateMpesaFeeKes(Math.ceil(nextMonthly / 30)));
        onNotify(`Synced monthly instalment (${formatKes(nextMonthly * 100)}) from linked facility schedule.`);
      } else {
        onNotify('Selected facility has zero remaining scheduled instalments.');
      }
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to sync facility schedule');
    } finally {
      setSyncingFacility(false);
    }
  };

  const handleCredentialFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setUploadedCredFileName(file.name);
      if (file.name.toLowerCase().endsWith('.json') || text.trim().startsWith('{')) {
        const parsed = JSON.parse(text) as Record<string, string>;
        if (parsed.consumerKey || parsed.consumer_key || parsed.DARAJA_CONSUMER_KEY) {
          setDarajaConsumerKey(String(parsed.consumerKey || parsed.consumer_key || parsed.DARAJA_CONSUMER_KEY));
        }
        if (parsed.consumerSecret || parsed.consumer_secret || parsed.DARAJA_CONSUMER_SECRET) {
          setDarajaConsumerSecret(
            String(parsed.consumerSecret || parsed.consumer_secret || parsed.DARAJA_CONSUMER_SECRET)
          );
        }
        if (parsed.passkey || parsed.DARAJA_PASSKEY) {
          setDarajaPasskey(String(parsed.passkey || parsed.DARAJA_PASSKEY));
        }
        if (parsed.initiatorName || parsed.initiator_name || parsed.DARAJA_INITIATOR) {
          setDarajaInitiatorName(String(parsed.initiatorName || parsed.initiator_name || parsed.DARAJA_INITIATOR));
        }
        if (parsed.paybill || parsed.companyPaybillNo || parsed.shortcode) {
          setCompanyPaybillNo(String(parsed.paybill || parsed.companyPaybillNo || parsed.shortcode));
        }
        if (parsed.webhookUrl || parsed.webhook_url) {
          setWebhookUrl(String(parsed.webhookUrl || parsed.webhook_url));
        }
      } else {
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
          const idx = line.indexOf('=');
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim().toUpperCase();
          const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
          if (k.includes('CONSUMER_KEY')) setDarajaConsumerKey(v);
          if (k.includes('CONSUMER_SECRET')) setDarajaConsumerSecret(v);
          if (k.includes('PASSKEY')) setDarajaPasskey(v);
          if (k.includes('INITIATOR')) setDarajaInitiatorName(v);
          if (k.includes('PAYBILL') || k.includes('SHORTCODE')) setCompanyPaybillNo(v);
          if (k.includes('WEBHOOK')) setWebhookUrl(v);
        }
      }
      onNotify(`Loaded Daraja API credentials from ${file.name}.`);
    } catch {
      onError('Could not parse credential file. Upload valid JSON or KEY=VALUE .env/.txt format.');
    }
  };

  const buildMandatePayload = (statusOverride?: 'DRAFT' | 'ACTIVE' | 'PAUSED') => ({
    preferences: { shortcodeType, satisfied: alertSatisfied, shielded: alertShielded, carry: alertCarryFwd },
    facilityId: facilityId || null,
    companyPaybillNo: companyPaybillNo.trim(),
    companyAccountName: companyAccountName.trim() || user.fullName,
    ritchWhitelisted,
    darajaConsumerKey: darajaConsumerKey.trim() || undefined,
    darajaConsumerSecret: darajaConsumerSecret.trim() || undefined,
    darajaPasskey: darajaPasskey.trim() || undefined,
    darajaInitiatorName: darajaInitiatorName.trim() || undefined,
    webhookUrl: webhookUrl.trim(),
    monthlyInstalmentKes: Number(monthlyInstalmentKes),
    billingCycleDays: Number(billingCycleDays),
    mpesaChargeKes: Number(mpesaChargeKes),
    ...(statusOverride ? { status: statusOverride } : {}),
  });

  const handleSaveMandate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyPaybillNo.trim()) {
      onError('Enter your Company Paybill / Till shortcode.');
      setSetupStep(1);
      return;
    }
    setSaving(true);
    try {
      await apiFetch('/client-smart/split-payments/mandate', {
        method: 'PUT',
        body: JSON.stringify(buildMandatePayload()),
      });
      onNotify('Paybill mandate & Daraja configuration saved.');
      await loadData();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to save mandate');
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePauseResume = async () => {
    if (!payload?.mandate) return;
    const next = payload.mandate.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
    setTogglingPause(true);
    try {
      await apiFetch('/client-smart/split-payments/mandate', {
        method: 'PUT',
        body: JSON.stringify(buildMandatePayload(next)),
      });
      onNotify(`Split-payment mandate is now ${next}.`);
      await loadData();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to update mandate status');
    } finally {
      setTogglingPause(false);
    }
  };

  const handleTestAndActivate = async () => {
    if (!companyPaybillNo.trim()) {
      onError('Enter your Company Paybill / Till shortcode in Step 1 first.');
      setSetupStep(1);
      return;
    }
    setTesting(true);
    try {
      await apiFetch('/client-smart/split-payments/mandate', {
        method: 'PUT',
        body: JSON.stringify(buildMandatePayload()),
      });
      const res = await apiFetch<{ connected: boolean; mandate: SplitMandate }>(
        '/client-smart/split-payments/test-connection',
        {
          method: 'POST',
          body: JSON.stringify({}),
        }
      );
      if (res.connected) {
        onNotify(`Simulation activated for Paybill ${res.mandate.company_paybill_no} is ACTIVE and listening for split payments.`);
      }
      await loadData();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Connection verification failed');
    } finally {
      setTesting(false);
    }
  };

  const handleSimulateInflow = async (amountOverride?: number, customNarration?: string) => {
    const amt = amountOverride ?? Number(inflowAmountKes);
    if (!amt || amt <= 0) {
      onError('Enter a positive incoming M-Pesa inflow amount.');
      return;
    }
    setSimulating(true);
    try {
      const res = await apiFetch<{ autoDeducted: boolean; untouchedCents: number; cycle: SplitCycle }>(
        '/client-smart/split-payments/inflow',
        {
          method: 'POST',
          body: JSON.stringify({
            amountKes: amt,
            payerName: customNarration || payerName.trim() || 'Customer Till Collection',
            cycleDate: simCycleDate.trim() || undefined,
          }),
        }
      );
      if (res.autoDeducted) {
        onNotify(
          `Shield Activated! Deducted ${formatKes(res.cycle.deducted_principal_cents)} + ${formatKes(
            res.cycle.deducted_mpesa_fee_cents
          )} fee. Excess ${formatKes(res.cycle.untouched_sme_funds_cents)} protected.`
        );
      } else if (res.untouchedCents > 0) {
        onNotify(
          `Revenue Shield active — incoming ${formatKes(amt * 100)} left 100% untouched on your SME Paybill.`
        );
      } else {
        onNotify(
          `Buffered ${formatKes(amt * 100)} (${formatKes(
            res.cycle.available_paybill_balance_cents
          )} toward ${formatKes(res.cycle.total_required_cents + res.cycle.mpesa_charge_cents)} trigger).`
        );
      }
      await loadData();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Failed to process Paybill inflow');
    } finally {
      setSimulating(false);
    }
  };

  const handleRun11pmSweep = async () => {
    setSweeping(true);
    try {
      const res = await apiFetch<{
        closedCycle: SplitCycle;
        nextDayCycle: SplitCycle;
        shortfallCarriedForwardCents: number;
      }>('/client-smart/split-payments/run-11pm-sweep', {
        method: 'POST',
        body: JSON.stringify({ cycleDate: simCycleDate.trim() || undefined }),
      });
      setSimCycleDate(res.nextDayCycle.cycle_date);
      onNotify(
        `11:00 PM EAT Sweep completed (${res.closedCycle.status}). Carried forward ${formatKes(
          res.shortfallCarriedForwardCents
        )} to ${res.nextDayCycle.cycle_date}.`
      );
      await loadData();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : '11:00 PM EAT sweep failed');
    } finally {
      setSweeping(false);
    }
  };

  const handleRunScenario = async (scenario: 'GOOD_DAY' | 'SLOW_SWEEP' | 'SHIELD_EXCESS') => {
    setRunningScenario(scenario);
    try {
      const targetDate = simCycleDate.trim() || undefined;
      if (scenario === 'GOOD_DAY') {
        await apiFetch('/client-smart/split-payments/inflow', {
          method: 'POST',
          body: JSON.stringify({ amountKes: 2000, payerName: 'Morning Paybill Sales', cycleDate: targetDate }),
        });
        await apiFetch('/client-smart/split-payments/inflow', {
          method: 'POST',
          body: JSON.stringify({ amountKes: 4500, payerName: 'Afternoon Retail Receipts', cycleDate: targetDate }),
        });
        onNotify('Good Business Day scenario completed: daily split settled & excess revenue shielded.');
      } else if (scenario === 'SLOW_SWEEP') {
        await apiFetch('/client-smart/split-payments/inflow', {
          method: 'POST',
          body: JSON.stringify({ amountKes: 1200, payerName: 'Low-Volume Collections', cycleDate: targetDate }),
        });
        const sweepRes = await apiFetch<{ nextDayCycle: SplitCycle; shortfallCarriedForwardCents: number }>(
          '/client-smart/split-payments/run-11pm-sweep',
          {
            method: 'POST',
            body: JSON.stringify({ cycleDate: targetDate }),
          }
        );
        setSimCycleDate(sweepRes.nextDayCycle.cycle_date);
        onNotify(
          `Slow Day 11:00 PM EAT Sweep complete: ${formatKes(
            sweepRes.shortfallCarriedForwardCents
          )} carried into ${sweepRes.nextDayCycle.cycle_date}.`
        );
      } else {
        await handleSimulateInflow(6000, 'Post-Threshold Untouched SME Receipt');
        return;
      }
      await loadData();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Scenario execution failed');
    } finally {
      setRunningScenario(null);
    }
  };

  const exportCyclesCsv = () => {
    const rows = filteredCycles;
    if (rows.length === 0) return;
    const header = [
      'Cycle Date',
      'Status',
      'Daily Target KES',
      'Carry Forward In KES',
      'Total Required KES',
      'M-Pesa Charge KES',
      'Gross Inflows KES',
      'Deducted Principal KES',
      'Deducted M-Pesa Fee KES',
      'Untouched SME Funds KES',
      'Carry Forward Out KES',
    ];
    const csv = [
      header.join(','),
      ...rows.map((r) =>
        [
          r.cycle_date,
          r.status,
          (r.daily_target_cents / 100).toFixed(2),
          (r.carry_forward_in_cents / 100).toFixed(2),
          (r.total_required_cents / 100).toFixed(2),
          (r.mpesa_charge_cents / 100).toFixed(2),
          (r.gross_inflows_cents / 100).toFixed(2),
          (r.deducted_principal_cents / 100).toFixed(2),
          (r.deducted_mpesa_fee_cents / 100).toFixed(2),
          (r.untouched_sme_funds_cents / 100).toFixed(2),
          (r.carry_forward_out_cents / 100).toFixed(2),
        ].join(',')
      ),
    ].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ritch_split_payments_ledger_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const isSetupView = activeNav === 'client:split-setup';
  const mandateStatus = payload?.mandate?.status || 'DRAFT';
  const ritchPaybill = payload?.ritchPaybillNo || '4092811';

  return (
    <div className="space-y-6">
      {payload && !payload.simulationEnabled && <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
        Automatic splits are unavailable. The ledger shows historical records. A saved mandate does not confirm a live Daraja connection.
      </p>}
      {isSetupView ? (
        <>
          {/* COMPACT EXECUTIVE STATUS BAR */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#230347] via-[#310264] to-[#5B06B8] p-6 text-white shadow-xl">
            <div className="absolute -right-12 -top-12 h-52 w-52 rounded-full bg-[#FE9A02]/15 blur-3xl pointer-events-none" />
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
              <div className="space-y-1.5 max-w-2xl">
                <div className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-wider text-purple-100">
                  <GitBranch className="w-3.5 h-3.5 text-amber-300" />
                  Split-Paybill Onboarding Studio &bull; {companyPaybillNo || 'Unlinked'} &rarr; Ritch {ritchPaybill}
                </div>
                <h2 className="text-2xl font-bold tracking-tight">Paybill Whitelisting &amp; Daraja API Studio</h2>
                <p className="text-xs sm:text-sm text-purple-100/90">
                  Complete the 3 guided steps below to link your Paybill, whitelist MKASH (`{ritchPaybill}`), and
                  protect excess inflows with one daily auto-split.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <div className="rounded-2xl bg-white/10 border border-white/15 px-3.5 py-2 text-right backdrop-blur-md">
                  <span className="text-[10px] uppercase tracking-wider text-purple-200 font-semibold block">
                    Mandate
                  </span>
                  <span className="text-sm font-bold flex items-center gap-1.5 justify-end">
                    {mandateStatus === 'ACTIVE' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-300" />
                    ) : (
                      <Clock className="w-3.5 h-3.5 text-amber-300" />
                    )}
                    {mandateStatus === 'ACTIVE' && !payload?.simulationEnabled ? 'Activation unverified' : mandateStatus}
                  </span>
                </div>
                {payload?.mandate && (mandateStatus === 'ACTIVE' || mandateStatus === 'PAUSED') && (
                  <button
                    type="button"
                    disabled={restricted || togglingPause || (mandateStatus === 'PAUSED' && !payload?.simulationEnabled)}
                    onClick={handleTogglePauseResume}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-white/15 hover:bg-white/25 border border-white/25 px-3.5 py-2.5 text-xs font-bold text-white"
                  >
                    {mandateStatus === 'ACTIVE' ? (
                      <>
                        <Pause className="w-3.5 h-3.5" /> Pause
                      </>
                    ) : (
                      <>
                        <Play className="w-3.5 h-3.5" /> Resume
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* 3-STEP ONBOARDING WIZARD (7 COLS) + STICKY DAY SIMULATOR (5 COLS) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <form
              onSubmit={handleSaveMandate}
              className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-sm space-y-5 text-xs"
            >
              {/* Clickable 3-Step Pill Bar */}
              <div className="grid grid-cols-3 gap-2 rounded-2xl bg-[#FAF8FD] p-1.5 border border-[#E6E0F0]">
                {[
                  { id: 1 as const, label: '1. Paybill & Rules' },
                  { id: 2 as const, label: '2. Whitelist 4092811' },
                  { id: 3 as const, label: '3. Daraja & Alerts' },
                ].map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setSetupStep(s.id)}
                    className={`rounded-xl py-2.5 px-2 font-bold text-center transition-all ${
                      setupStep === s.id
                        ? 'bg-[#310264] text-white shadow-xs'
                        : setupStep > s.id
                        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                        : 'text-[#5B4D72] hover:bg-purple-50'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>

              {setupStep === 1 && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-base font-bold text-[#310264]">Step 1 — Paybill Channel &amp; Daily Slice</h3>
                      <p className="text-[#5B4D72]">Configure your collection Paybill and monthly repayment split.</p>
                    </div>
                    <div className="inline-flex rounded-xl bg-slate-100 p-1">
                      {(['PAYBILL', 'TILL'] as const).map((tp) => (
                        <button
                          key={tp}
                          type="button"
                          onClick={() => setShortcodeType(tp)}
                          className={`rounded-lg px-3 py-1 font-semibold ${
                            shortcodeType === tp ? 'bg-white text-[#310264] shadow-xs' : 'text-slate-600'
                          }`}
                        >
                          {tp === 'PAYBILL' ? 'M-Pesa Paybill' : 'Buy Goods Till'}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">
                        {shortcodeType === 'PAYBILL' ? 'Company Paybill Number' : 'Buy Goods Till Number'}
                      </label>
                      <input
                        type="text"
                        value={companyPaybillNo}
                        onChange={(e) => setCompanyPaybillNo(e.target.value)}
                        placeholder="e.g. 5421800"
                        className="w-full rounded-xl border border-[#E6E0F0] px-3.5 py-2.5 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-[#310264]"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">Business Account Name</label>
                      <input
                        type="text"
                        value={companyAccountName}
                        onChange={(e) => setCompanyAccountName(e.target.value)}
                        placeholder="e.g. Acme Fibre Enterprises"
                        className="w-full rounded-xl border border-[#E6E0F0] px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#310264]"
                      />
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="font-semibold text-slate-600">Linked Loan Facility</label>
                      <button
                        type="button"
                        disabled={!facilityId || syncingFacility}
                        onClick={handleSyncFromFacility}
                        className="inline-flex items-center gap-1 font-bold text-[#087F8C] hover:underline disabled:opacity-40"
                      >
                        <RefreshCw className={`w-3 h-3 ${syncingFacility ? 'animate-spin' : ''}`} />
                        Sync from Schedule
                      </button>
                    </div>
                    <select
                      value={facilityId}
                      onChange={(e) => setFacilityId(e.target.value)}
                      className="w-full rounded-xl border border-[#E6E0F0] bg-white px-3.5 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#310264]"
                    >
                      <option value="">General SME Repayment Mandate</option>
                      {(payload?.facilities || []).map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.facility_no || f.facility_number || f.id} — {f.product_family} (Bal:{' '}
                          {formatKes(f.outstanding_principal_cents)})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">Monthly (KES)</label>
                      <NumberField
                        type="number"
                        min={1000}
                        value={monthlyInstalmentKes}
                        onChange={(e) => setMonthlyInstalmentKes(Number(e.target.value))}
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-sm font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">Days / Month</label>
                      <NumberField
                        type="number"
                        min={1}
                        max={31}
                        value={billingCycleDays}
                        onChange={(e) => setBillingCycleDays(Number(e.target.value))}
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-sm font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1.5">M-Pesa Fee (KES)</label>
                      <NumberField
                        type="number"
                        min={0}
                        value={mpesaChargeKes}
                        onChange={(e) => setMpesaChargeKes(Number(e.target.value))}
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 text-sm font-mono"
                      />
                    </div>
                  </div>

                  <div className="flex justify-end pt-3 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setSetupStep(2)}
                      className="inline-flex items-center gap-2 rounded-xl bg-[#310264] hover:bg-[#45078A] px-5 py-2.5 font-bold text-white"
                    >
                      Continue: Whitelist {ritchPaybill} <ArrowRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}

              {setupStep === 2 && (
                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="text-base font-bold text-[#310264] flex items-center gap-2">
                        <ShieldCheck className="w-4 h-4 text-[#087F8C]" />
                        Step 2 — Whitelist MKASH Settlement Paybill
                      </h3>
                      <p className="text-[#5B4D72] mt-0.5">
                        Authorize automated B2B split settlement from your shortcode to Paybill{' '}
                        <span className="font-mono font-bold text-[#310264]">{ritchPaybill}</span>.
                      </p>
                    </div>
                    <Badge tone={ritchWhitelisted ? 'green' : 'gold'}>
                      {ritchWhitelisted ? 'Authorized' : 'Pending'}
                    </Badge>
                  </div>

                  <div className="rounded-2xl border border-purple-200 bg-[#FAF8FD] p-4 space-y-3">
                    {[
                      {
                        step: '1. Log in to Safaricom M-Pesa Org Portal',
                        detail: 'Open Organization Shortcode Management -> Business Manager -> B2B Beneficiaries.',
                      },
                      {
                        step: `2. Add MKASH Paybill ${ritchPaybill}`,
                        detail: 'Add as an approved B2B settlement payee for automated daily split transfers.',
                      },
                      {
                        step: '3. Register C2B Confirmation Webhook',
                        detail: 'Paste the MKASH C2B listener URL so incoming customer payments trigger instantaneously.',
                      },
                    ].map((row) => (
                      <div key={row.step} className="rounded-xl bg-white border border-purple-100 p-3">
                        <p className="font-bold text-[#310264]">{row.step}</p>
                        <p className="text-[11px] text-[#5B4D72] mt-0.5">{row.detail}</p>
                      </div>
                    ))}
                  </div>

                  <div className="grid sm:grid-cols-2 gap-3">
                    <div className="rounded-xl border border-[#E6E0F0] p-3 flex items-center justify-between gap-2">
                      <div>
                        <span className="text-[10px] uppercase text-[#5B4D72] font-semibold block">
                          Ritch Paybill
                        </span>
                        <span className="font-mono font-bold text-base text-[#310264]">{ritchPaybill}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyToClipboard(ritchPaybill, 'Ritch Settlement Paybill')}
                        className="rounded-lg border border-purple-200 bg-[#FAF8FD] px-2.5 py-1.5 font-semibold text-[#310264] inline-flex items-center gap-1"
                      >
                        <Copy className="w-3 h-3" /> Copy
                      </button>
                    </div>
                    <div className="rounded-xl border border-[#E6E0F0] p-3 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-[10px] uppercase text-[#5B4D72] font-semibold block">
                          Callback Endpoint
                        </span>
                        <span className="font-mono text-[11px] text-slate-700 truncate block">{webhookUrl}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyToClipboard(webhookUrl, 'Callback URL')}
                        className="rounded-lg border border-purple-200 bg-[#FAF8FD] px-2.5 py-1.5 font-semibold text-[#310264] inline-flex items-center gap-1 shrink-0"
                      >
                        <Copy className="w-3 h-3" /> Copy
                      </button>
                    </div>
                  </div>

                  <label className="flex items-center gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3.5 font-semibold text-emerald-950 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ritchWhitelisted}
                      onChange={(e) => setRitchWhitelisted(e.target.checked)}
                      className="rounded border-emerald-400 text-emerald-700"
                    />
                    I confirm Paybill {ritchPaybill} has been whitelisted on M-Pesa Org Portal for automated daily splits.
                  </label>

                  <div className="flex items-center justify-between pt-3 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setSetupStep(1)}
                      className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      &larr; Paybill &amp; Rules
                    </button>
                    <button
                      type="button"
                      onClick={() => setSetupStep(3)}
                      className="inline-flex items-center gap-2 rounded-xl bg-[#310264] hover:bg-[#45078A] px-5 py-2.5 font-bold text-white"
                    >
                      Continue: Daraja Keys &amp; Alerts <ArrowRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}

              {setupStep === 3 && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <h3 className="text-base font-bold text-[#310264] flex items-center gap-2">
                        <KeyRound className="w-4 h-4 text-[#5B06B8]" />
                        Step 3 — Daraja API Keys, Diagnostics &amp; Alerts
                      </h3>
                      <p className="text-[#5B4D72] mt-0.5">
                        {payload?.simulationEnabled ? 'Load seed credentials to simulate activation.' : 'Save configuration only. Secret entry is disabled until secure live onboarding is available.'}
                      </p>
                    </div>
                    {payload?.simulationEnabled && <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={restricted || !payload?.simulationEnabled}
                        onClick={handleLoadSandboxCreds}
                        className="rounded-xl border border-teal-200 bg-teal-50 hover:bg-teal-100 px-2.5 py-1.5 font-semibold text-teal-900"
                      >
                        Sandbox Preset
                      </button>
                      <button
                        type="button"
                        onClick={handleDownloadSampleDarajaJson}
                        className="rounded-xl border border-[#E6E0F0] bg-white hover:bg-slate-50 px-2.5 py-1.5 font-semibold text-slate-700 inline-flex items-center gap-1"
                      >
                        <Download className="w-3 h-3" /> Sample JSON
                      </button>
                      <label className="inline-flex items-center gap-1 cursor-pointer rounded-xl border border-purple-200 bg-[#FAF8FD] hover:bg-purple-50 px-2.5 py-1.5 font-semibold text-[#310264]">
                        <Upload className="w-3 h-3 text-[#5B06B8]" /> Upload API
                        <input
                          type="file"
                          accept=".json,.env,.txt"
                          className="hidden"
                          onChange={(e) => handleCredentialFile(e.target.files?.[0])}
                        />
                      </label>
                    </div>}
                  </div>

                  {uploadedCredFileName && (
                    <div className="flex items-center gap-2 rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 font-medium text-emerald-800">
                      <FileCode2 className="w-4 h-4 shrink-0" />
                      Imported credentials from <span className="font-mono font-semibold">{uploadedCredFileName}</span>
                    </div>
                  )}

                  <div className="grid sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">Daraja Consumer Key</label>
                      <input
                        type="text"
                        value={darajaConsumerKey}
                        onChange={(e) => setDarajaConsumerKey(e.target.value)}
                        placeholder="daraja_ck_live_9821"
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">
                        Consumer Secret {payload?.mandate?.daraja_consumer_secret ? '(Stored)' : ''}
                      </label>
                      <input
                        type="password"
                        disabled={!payload?.simulationEnabled} value={darajaConsumerSecret}
                        onChange={(e) => setDarajaConsumerSecret(e.target.value)}
                        placeholder={payload?.mandate?.daraja_consumer_secret || 'Enter secret'}
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">
                        Passkey {payload?.mandate?.daraja_passkey ? '(Stored)' : ''}
                      </label>
                      <input
                        type="password"
                        disabled={!payload?.simulationEnabled} value={darajaPasskey}
                        onChange={(e) => setDarajaPasskey(e.target.value)}
                        placeholder={payload?.mandate?.daraja_passkey || 'Enter passkey'}
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-600 mb-1">B2B Initiator Username</label>
                      <input
                        type="text"
                        value={darajaInitiatorName}
                        onChange={(e) => setDarajaInitiatorName(e.target.value)}
                        className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="font-semibold text-slate-600 mb-1 flex items-center gap-1.5">
                      <Link2 className="w-3.5 h-3.5 text-slate-400" /> C2B Webhook URL
                    </label>
                    <input
                      type="url"
                      value={webhookUrl}
                      onChange={(e) => setWebhookUrl(e.target.value)}
                      className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono text-slate-700"
                    />
                  </div>

                  {/* 4-Point Connection Diagnostics Panel */}
                  <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 space-y-2">
                    <div className="flex items-center justify-between font-bold text-[#310264]">
                      <span>4-Point Connection Diagnostics</span>
                      <Badge tone={diagnostics.score === 4 ? 'green' : 'gold'}>{diagnostics.score}/4 Ready</Badge>
                    </div>
                    <div className="grid sm:grid-cols-2 gap-2">
                      {diagnostics.checks.map((chk) => (
                        <div
                          key={chk.label}
                          className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-medium ${
                            chk.ok
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                              : 'border-slate-200 bg-white text-slate-500'
                          }`}
                        >
                          <CheckCircle2
                            className={`w-3.5 h-3.5 shrink-0 ${chk.ok ? 'text-emerald-600' : 'text-slate-300'}`}
                          />
                          <span className="truncate">{chk.label}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Notification Preferences */}
                  <div className="rounded-xl border border-slate-200 p-3.5 space-y-2">
                    <p className="font-bold text-[#0f172a] flex items-center gap-1.5">
                      <Bell className="w-3.5 h-3.5 text-[#087F8C]" />
                      Notification preferences (delivery integration pending)
                    </p>
                    <div className="grid sm:grid-cols-3 gap-2">
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={alertSatisfied}
                          onChange={(e) => setAlertSatisfied(e.target.checked)}
                        />
                        Daily split cleared
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={alertShielded}
                          onChange={(e) => setAlertShielded(e.target.checked)}
                        />
                        Excess shield active
                      </label>
                      <label className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={alertCarryFwd}
                          onChange={(e) => setAlertCarryFwd(e.target.checked)}
                        />
                        11PM carry-forward
                      </label>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setSetupStep(2)}
                      className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      &larr; Back
                    </button>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="submit"
                        disabled={restricted || saving}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-white hover:bg-[#FAF8FD] px-4 py-2.5 font-bold text-[#310264]"
                      >
                        {saving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5 text-[#087F8C]" />}
                        Save Config
                      </button>
                      <button
                        type="button"
                        onClick={handleTestAndActivate}
                        disabled={restricted || !payload?.simulationEnabled || testing || !ritchWhitelisted}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-[#310264] to-[#5B06B8] hover:from-[#230347] hover:to-[#45078A] px-5 py-2.5 font-bold text-white shadow-sm disabled:opacity-50"
                      >
                        {testing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5 text-amber-300" />}
                        Verify &amp; Activate Auto-Deduction
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </form>

            {/* STICKY RIGHT COLUMN: LIVE BLUEPRINT & INTERACTIVE DAY-FLOW TESTER */}
            <div className="lg:col-span-5 lg:sticky lg:top-4 space-y-4 text-xs">
              <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-sm text-[#310264]">Live Daily Split Blueprint</span>
                  <Badge tone="teal">Once Daily</Badge>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="rounded-xl bg-[#FAF8FD] border border-[#E6E0F0] p-3">
                    <span className="text-[#5B4D72] block">Monthly Instalment</span>
                    <span className="font-mono font-bold text-base text-[#0f172a]">
                      {formatKes(schedulePreview.monthly * 100)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-[#FAF8FD] border border-[#E6E0F0] p-3">
                    <span className="text-[#5B4D72] block">Daily Principal Slice</span>
                    <span className="font-mono font-bold text-base text-[#310264]">
                      {formatKes(schedulePreview.dailyTarget * 100)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-amber-50/50 border border-amber-200 p-3">
                    <span className="text-amber-800 block">M-Pesa B2B Fee</span>
                    <span className="font-mono font-bold text-base text-amber-950">
                      {formatKes(schedulePreview.fee * 100)}
                    </span>
                  </div>
                  <div className="rounded-xl bg-emerald-50/60 border border-emerald-200 p-3">
                    <span className="text-emerald-800 block">Auto-Split Trigger</span>
                    <span className="font-mono font-bold text-base text-emerald-950">
                      {formatKes(schedulePreview.totalThreshold * 100)}
                    </span>
                  </div>
                </div>

                {/* Interactive "What-If" Day Inflow Tester */}
                <div className="rounded-2xl border border-teal-200 bg-teal-50/40 p-4 space-y-3">
                  <div className="flex items-center justify-between font-bold text-[#06636D]">
                    <span className="flex items-center gap-1.5">
                      <Sliders className="w-3.5 h-3.5" /> Test a Day&apos;s Paybill Inflows
                    </span>
                    <span className="font-mono">{formatKes(dayTestInflowKes * 100)}</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={25000}
                    step={500}
                    value={dayTestInflowKes}
                    onChange={(e) => setDayTestInflowKes(Number(e.target.value))}
                    className="w-full accent-[#087F8C]"
                  />
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-lg bg-white border border-slate-200 p-2">
                      <span className="text-[10px] text-slate-500 block">Ritch Split</span>
                      <span className="font-mono font-bold text-[#310264]">
                        {formatKes(whatIfDayResult.deductedPrincipal * 100)}
                      </span>
                    </div>
                    <div className="rounded-lg bg-white border border-slate-200 p-2">
                      <span className="text-[10px] text-slate-500 block">M-Pesa Fee</span>
                      <span className="font-mono font-bold text-slate-700">
                        {formatKes(whatIfDayResult.mpesaFee * 100)}
                      </span>
                    </div>
                    <div
                      className={`rounded-lg border p-2 ${
                        whatIfDayResult.shieldActivated
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                          : 'bg-amber-50 border-amber-200 text-amber-900'
                      }`}
                    >
                      <span className="text-[10px] block">
                        {whatIfDayResult.shieldActivated ? 'Untouched SME' : '11PM Carry-Fwd'}
                      </span>
                      <span className="font-mono font-bold">
                        {formatKes(
                          (whatIfDayResult.shieldActivated
                            ? whatIfDayResult.untouchedSme
                            : whatIfDayResult.carryForward) * 100
                        )}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 rounded-xl bg-purple-50/70 border border-purple-100 p-3 text-[#310264]">
                  <Lock className="w-4 h-4 shrink-0 text-[#5B06B8]" />
                  <span>
                    Once threshold clears, MKASH locks today&apos;s mandate so further receipts stay{' '}
                    <strong>100% untouched</strong>.
                  </span>
                </div>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          {/* DAILY DEDUCTIONS TELEMETRY HERO */}
          <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#064e56] via-[#087F8C] to-[#0f766e] p-6 sm:p-7 text-white shadow-xl">
            <div className="absolute -right-12 -top-12 h-56 w-56 rounded-full bg-teal-300/15 blur-3xl pointer-events-none" />
            <div className="relative flex flex-col lg:flex-row lg:items-center lg:justify-between gap-5">
              <div className="space-y-2 max-w-2xl">
                <div className="inline-flex items-center gap-2 rounded-full bg-white/15 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-teal-50">
                  <Activity className="w-3.5 h-3.5" />
                  Live Revenue Shield &amp; Split Collector
                </div>
                <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
                  Daily Deductions, Heatmap &amp; Carry-Forward Console
                </h2>
                <p className="text-sm text-teal-50/90 leading-relaxed">
                  Listening on Paybill{' '}
                  <span className="font-mono font-bold text-white">
                    {payload?.mandate?.company_paybill_no || 'Not Linked'}
                  </span>{' '}
                  &rarr; Ritch Paybill <span className="font-mono font-bold text-white">{ritchPaybill}</span>.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <div className="rounded-2xl bg-white/15 border border-white/20 px-4 py-2 text-right backdrop-blur-md">
                  <p className="text-[10px] uppercase tracking-wider text-teal-100 font-semibold">
                    23:00 EAT Sweep In
                  </p>
                  <p className="font-mono text-lg font-extrabold text-white">{eatCountdown}</p>
                </div>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white/15 hover:bg-white/25 border border-white/20 px-3.5 py-2.5 text-xs font-semibold text-white"
                >
                  <Printer className="w-3.5 h-3.5" /> Print Pack
                </button>
                <button
                  type="button"
                  aria-label="Refresh split ledger"
                  onClick={loadData}
                  disabled={loading}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-white/15 hover:bg-white/25 border border-white/20 px-3.5 py-2.5 text-xs font-semibold text-white"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            </div>
          </div>

          {mandateStatus !== 'ACTIVE' && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-bold text-amber-950">Paybill Mandate is currently {mandateStatus}</p>
                  <p className="text-amber-800">
                    {payload?.mandate
                      ? `Activate your mandate right here (whitelisting ${ritchPaybill}) to start auto-deducting daily inflows.`
                      : `Configure your Paybill & Daraja credentials in Paybill & APIs from the sidebar before activating.`}
                  </p>
                </div>
              </div>
              {payload?.mandate && mandateStatus === 'PAUSED' && (
                <button
                  type="button"
                  disabled={restricted || togglingPause || (mandateStatus === 'PAUSED' && !payload?.simulationEnabled)}
                  onClick={handleTogglePauseResume}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] hover:bg-[#e05b00] px-4 py-2 font-bold text-white shrink-0 disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5" />
                  {togglingPause ? 'Resuming...' : 'Resume Mandate'}
                </button>
              )}
              {payload?.mandate && mandateStatus !== 'PAUSED' && (
                <button
                  type="button"
                  disabled={restricted || !payload?.simulationEnabled || testing || saving}
                  onClick={handleTestAndActivate}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] hover:bg-[#e05b00] px-4 py-2 font-bold text-white shrink-0 disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {testing ? 'Activating...' : 'Verify & Activate Mandate'}
                </button>
              )}
            </div>
          )}

          {/* REVENUE SHIELD LIVE CARD (VISUAL 3-STAGE MONEY FLOW) */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Shield
                  className={`w-5 h-5 ${
                    todayStats.status === 'SATISFIED' ? 'text-emerald-600' : 'text-[#087F8C]'
                  }`}
                />
                <span className="font-bold text-sm text-[#0f172a]">
                  Today&apos;s Revenue Shield &amp; Split Breakdown ({simCycleDate || payload?.todayCycle?.cycle_date || 'Today'})
                </span>
              </div>
              <Badge tone={cycleBadgeTone(todayStats.status)}>
                {todayStats.status === 'SATISFIED'
                  ? 'SHIELD ACTIVE — 100% FURTHER INFLOWS UNTOUCHED'
                  : todayStats.status.replace(/_/g, ' ')}
              </Badge>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-center">
              <div className="flex items-center gap-3 rounded-xl bg-[#FAF8FD] border border-[#E6E0F0] p-3">
                <svg viewBox="0 0 72 72" className="w-16 h-16 shrink-0">
                  <circle cx="36" cy="36" r="27" fill="none" stroke="#E6E0F0" strokeWidth="7" />
                  <circle
                    cx="36"
                    cy="36"
                    r="27"
                    fill="none"
                    stroke={todayStats.status === 'SATISFIED' ? '#10b981' : '#087F8C'}
                    strokeWidth="7"
                    strokeLinecap="round"
                    strokeDasharray="169.6"
                    strokeDashoffset={169.6 * (1 - todayStats.progressPct / 100)}
                    transform="rotate(-90 36 36)"
                  />
                  <text x="36" y="40" textAnchor="middle" className="fill-[#310264] font-bold text-xs font-mono">
                    {todayStats.progressPct}%
                  </text>
                </svg>
                <div>
                  <span className="text-[11px] text-[#5B4D72] block">Required Threshold</span>
                  <span className="font-mono font-bold text-sm text-[#0f172a]">
                    {formatKes(todayStats.thresholdCents)}
                  </span>
                  <span className="text-[10px] text-[#5B4D72] block">
                    {formatKes(todayStats.requiredCents)} + {formatKes(todayStats.feeCents)} fee
                  </span>
                </div>
              </div>

              <div className="rounded-xl bg-slate-50 border border-slate-200 p-3.5">
                <span className="text-[11px] text-slate-500 font-semibold block">1. Gross Paybill Receipts</span>
                <span className="font-mono font-bold text-xl text-[#0f172a] mt-0.5 block">
                  {formatKes(todayStats.collectedCents)}
                </span>
                <span className="text-[10px] text-slate-500">Buffer waiting: {formatKes(todayStats.availableCents)}</span>
              </div>

              <div className="rounded-xl bg-purple-50/50 border border-purple-200 p-3.5">
                <span className="text-[11px] text-purple-800 font-semibold block">2. Deducted Split + Fee</span>
                <span className="font-mono font-bold text-xl text-[#310264] mt-0.5 block">
                  {formatKes(todayStats.deductedPrincipalCents)}
                </span>
                <span className="text-[10px] text-purple-700">
                  M-Pesa tariff paid: {formatKes(todayStats.deductedFeeCents)}
                </span>
              </div>

              <div className="rounded-xl bg-emerald-50/60 border border-emerald-200 p-3.5">
                <span className="text-[11px] text-emerald-800 font-semibold block">
                  3. Shielded SME Revenue Kept
                </span>
                <span className="font-mono font-bold text-xl text-emerald-950 mt-0.5 block">
                  {formatKes(todayStats.untouchedCents)}
                </span>
                <span className="text-[10px] text-emerald-700">
                  {todayStats.collectedCents > 0
                    ? `${todayStats.retainedPct}% of today's receipts untouched`
                    : 'Protected automatically once trigger met'}
                </span>
              </div>
            </div>
          </div>

          {/* CONDITIONAL CARRY-FORWARD RECOVERY TRACKER */}
          {(todayStats.carryInCents > 0 || todayStats.carryOutCents > 0) && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50/70 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs">
              <div>
                <p className="font-bold text-amber-950">Carry-Forward Recovery Tracker Active</p>
                <p className="text-amber-800">
                  Prior unmet shortfall of <strong>{formatKes(todayStats.carryInCents)}</strong> was folded into
                  today&apos;s target ({formatKes(todayStats.requiredCents)}).
                </p>
              </div>
              <Badge tone="gold">
                {todayStats.status === 'SATISFIED'
                  ? 'Carry-Forward Cleared Today'
                  : `Pending: ${formatKes(todayStats.carryOutCents > 0 ? todayStats.carryOutCents : todayStats.carryInCents)}`}
              </Badge>
            </div>
          )}

          {/* 30-DAY HEATMAP (6 COLS) + 1-CLICK SCENARIO & C2B SIMULATOR (6 COLS) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-bold text-sm text-[#310264] flex items-center gap-1.5">
                    <Calendar className="w-4 h-4 text-[#087F8C]" />
                    30-Day Paybill Collection Heatmap
                  </h3>
                  <p className="text-[11px] text-[#5B4D72]">Click any highlighted day tile to open its Split Audit.</p>
                </div>
                <div className="flex items-center gap-2 text-[10px] text-[#5B4D72]">
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500 inline-block" /> Satisfied
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-xs bg-amber-400 inline-block" /> 11PM Sweep
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2.5 h-2.5 rounded-xs bg-teal-500 inline-block" /> Listening
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-6 sm:grid-cols-10 gap-2">
                {heatmapDays.map((cell) => {
                  const st = cell.cycle?.status;
                  const cls =
                    st === 'SATISFIED'
                      ? 'bg-emerald-500 text-white hover:bg-emerald-600'
                      : st === 'PARTIAL_SWEEP_11PM'
                      ? 'bg-amber-400 text-amber-950 hover:bg-amber-500'
                      : st === 'MISSED_11PM'
                      ? 'bg-rose-500 text-white hover:bg-rose-600'
                      : st === 'LISTENING'
                      ? 'bg-[#087F8C] text-white ring-2 ring-[#087F8C]/30'
                      : 'bg-slate-100 text-slate-400';
                  return (
                    <button
                      key={cell.iso}
                      type="button"
                      disabled={!cell.cycle}
                      onClick={() => cell.cycle && setInspectedCycle(cell.cycle)}
                      title={
                        cell.cycle
                          ? `${cell.iso} (${st}) — Deducted ${formatKes(cell.cycle.deducted_principal_cents)}`
                          : `${cell.iso} — No active cycle`
                      }
                      className={`h-10 rounded-xl font-mono font-bold text-[11px] transition flex flex-col items-center justify-center ${cls} disabled:cursor-default`}
                    >
                      <span>{cell.dayNum}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {payload?.simulationEnabled && <div className="lg:col-span-6 rounded-2xl border border-[#E6E0F0] bg-white p-5 shadow-sm space-y-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-bold text-sm text-[#310264] flex items-center gap-1.5">
                    <Wallet className="w-4 h-4 text-[#F86805]" />
                    1-Click Scenario Runner &amp; C2B Simulator
                  </h3>
                  <p className="text-[11px] text-[#5B4D72]">{payload?.simulationEnabled ? 'Run scenarios against isolated seed data.' : 'Scenario posting is available only in an isolated test database.'}</p>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-[#5B4D72] font-semibold">Date:</span>
                  <input
                    type="date"
                    value={simCycleDate}
                    onChange={(e) => setSimCycleDate(e.target.value)}
                    className="rounded-lg border border-[#E6E0F0] px-2 py-1 font-mono text-[11px]"
                  />
                </div>
              </div>

              <div className="grid sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={restricted || !payload?.simulationEnabled || runningScenario !== null || mandateStatus !== 'ACTIVE'}
                  onClick={() => handleRunScenario('GOOD_DAY')}
                  className="rounded-xl border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 p-2.5 text-left disabled:opacity-40"
                >
                  <span className="font-bold text-emerald-950 block">Good Business Day</span>
                  <span className="text-[10px] text-emerald-700">+2k then +4.5k (Shield)</span>
                </button>
                <button
                  type="button"
                  disabled={restricted || !payload?.simulationEnabled || runningScenario !== null || mandateStatus !== 'ACTIVE'}
                  onClick={() => handleRunScenario('SLOW_SWEEP')}
                  className="rounded-xl border border-amber-200 bg-amber-50 hover:bg-amber-100 p-2.5 text-left disabled:opacity-40"
                >
                  <span className="font-bold text-amber-950 block">Slow Day + 11PM Sweep</span>
                  <span className="text-[10px] text-amber-800">+1.2k &rarr; Carry-Forward</span>
                </button>
                <button
                  type="button"
                  disabled={restricted || !payload?.simulationEnabled || runningScenario !== null || mandateStatus !== 'ACTIVE'}
                  onClick={() => handleRunScenario('SHIELD_EXCESS')}
                  className="rounded-xl border border-purple-200 bg-purple-50 hover:bg-purple-100 p-2.5 text-left disabled:opacity-40"
                >
                  <span className="font-bold text-[#310264] block">Excess +KES 6,000</span>
                  <span className="text-[10px] text-[#5B4D72]">100% untouched test</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1 border-t border-slate-100">
                <div>
                  <label className="block text-[11px] font-semibold text-slate-500 mb-1">Custom Amount (KES)</label>
                  <NumberField
                    type="number"
                    min={1}
                    value={inflowAmountKes}
                    onChange={(e) => setInflowAmountKes(Number(e.target.value))}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-slate-500 mb-1">Narration</label>
                  <input
                    type="text"
                    value={payerName}
                    onChange={(e) => setPayerName(e.target.value)}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                </div>
                <div className="flex items-end">
                  <button
                    type="button"
                    disabled={restricted || !payload?.simulationEnabled || simulating || mandateStatus !== 'ACTIVE'}
                    onClick={() => handleSimulateInflow()}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#087F8C] hover:bg-[#06636D] py-2 font-bold text-white disabled:opacity-40"
                  >
                    <Sparkles className="w-3.5 h-3.5" /> Post Inflow
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3 flex items-center justify-between gap-3">
                <div className="text-[11px] text-amber-900">
                  <strong>11:00 PM EAT Sweep:</strong>{' '}
                  {sweepPreview.canSweep
                    ? `Sweeps ${formatKes(sweepPreview.estPrincipalCents)} + carries ${formatKes(
                        sweepPreview.estCarryForwardCents
                      )}.`
                    : 'Today already SATISFIED — rolls to clean next cycle.'}
                </div>
                <button
                  type="button"
                  disabled={restricted || !payload?.simulationEnabled || sweeping || mandateStatus !== 'ACTIVE'}
                  onClick={handleRun11pmSweep}
                  className="rounded-xl bg-[#F86805] hover:bg-[#e05b00] px-3.5 py-2 text-[11px] font-bold text-white shrink-0 disabled:opacity-40"
                >
                  Run 11PM Sweep
                </button>
              </div>
            </div>}
          </div>

          {/* TABBED BOTTOM WORKSPACE (LEDGER / WEBHOOK STREAM / RETENTION CHART) */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white shadow-sm overflow-hidden text-xs">
            <div className="px-5 py-3.5 border-b border-[#E6E0F0] flex flex-wrap items-center justify-between gap-3 bg-[#FAF8FD]">
              <div className="inline-flex rounded-xl bg-white p-1 border border-[#E6E0F0]">
                {[
                  { id: 'LEDGER' as const, label: `Day-by-Day Ledger (${filteredCycles.length})` },
                  { id: 'EVENTS' as const, label: `Webhook Stream (${filteredEvents.length})` },
                  { id: 'CHART' as const, label: 'Retention Chart' },
                ].map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setLedgerTab(t.id)}
                    className={`rounded-lg px-3.5 py-1.5 font-bold transition-colors ${
                      ledgerTab === t.id ? 'bg-[#310264] text-white' : 'text-[#5B4D72] hover:bg-purple-50'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {ledgerTab === 'LEDGER' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {(['ALL', 'SATISFIED', 'LISTENING', 'UNMET'] as const).map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setCycleFilter(tab)}
                      className={`rounded-lg px-2.5 py-1 font-semibold ${
                        cycleFilter === tab
                          ? 'bg-[#087F8C] text-white'
                          : 'bg-white border border-[#E6E0F0] text-[#5B4D72]'
                      }`}
                    >
                      {tab === 'UNMET' ? 'Partial / Missed' : tab}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={exportCyclesCsv}
                    disabled={filteredCycles.length === 0}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#E6E0F0] bg-white hover:bg-slate-50 px-3 py-1 font-semibold text-slate-700 disabled:opacity-40"
                  >
                    <Download className="w-3.5 h-3.5" /> CSV
                  </button>
                </div>
              )}

              {ledgerTab === 'EVENTS' && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: 'ALL', label: 'All' },
                      { id: 'AUTO_DEDUCTED', label: 'Auto-Deducted' },
                      { id: 'UNTOUCHED', label: 'Untouched Excess' },
                      { id: 'SWEEP_CF', label: '11PM Sweep / CF' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setEventFilter(tab.id)}
                      className={`rounded-lg px-2.5 py-1 font-semibold ${
                        eventFilter === tab.id
                          ? 'bg-[#310264] text-white'
                          : 'bg-white border border-[#E6E0F0] text-[#5B4D72]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {ledgerTab === 'LEDGER' && (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-[#E6E0F0] text-[#5B4D72] uppercase tracking-wider">
                      <th className="py-3 px-4 font-semibold">Date</th>
                      <th className="py-3 px-4 font-semibold">Status</th>
                      <th className="py-3 px-4 font-semibold text-right">Target + CF</th>
                      <th className="py-3 px-4 font-semibold text-right">Gross Inflows</th>
                      <th className="py-3 px-4 font-semibold text-right">Deducted</th>
                      <th className="py-3 px-4 font-semibold text-right">M-Pesa Fee</th>
                      <th className="py-3 px-4 font-semibold text-right">Untouched SME</th>
                      <th className="py-3 px-4 font-semibold text-right">Carry-Out</th>
                      <th className="py-3 px-4 font-semibold text-right">Audit</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]/70">
                    {filteredCycles.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-8 text-center text-[#5B4D72]">
                          No daily split cycles recorded for this filter.
                        </td>
                      </tr>
                    ) : (
                      filteredCycles.map((c) => (
                        <tr key={c.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4 font-mono font-semibold text-[#0f172a]">{c.cycle_date}</td>
                          <td className="py-3 px-4">
                            <Badge tone={cycleBadgeTone(c.status)}>{c.status.replace(/_/g, ' ')}</Badge>
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-semibold">
                            {formatKes(c.total_required_cents)}
                            {c.carry_forward_in_cents > 0 && (
                              <span className="block text-[10px] text-amber-700">
                                incl. {formatKes(c.carry_forward_in_cents)} CF
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right font-mono">{formatKes(c.gross_inflows_cents)}</td>
                          <td className="py-3 px-4 text-right font-mono font-semibold text-emerald-700">
                            {formatKes(c.deducted_principal_cents)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono text-slate-500">
                            {formatKes(c.deducted_mpesa_fee_cents)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-semibold text-[#087F8C]">
                            {formatKes(c.untouched_sme_funds_cents)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-semibold text-rose-700">
                            {formatKes(c.carry_forward_out_cents)}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => setInspectedCycle(c)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[#E6E0F0] bg-white hover:bg-purple-50 px-2.5 py-1 text-[11px] font-semibold text-[#310264]"
                            >
                              <Eye className="w-3 h-3" /> Inspect
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {ledgerTab === 'EVENTS' && (
              <div className="p-5 grid sm:grid-cols-2 gap-3 max-h-[420px] overflow-y-auto">
                {filteredEvents.length === 0 ? (
                  <p className="sm:col-span-2 py-8 text-center text-[#5B4D72]">
                    No webhook events match this filter.
                  </p>
                ) : (
                  filteredEvents.map((ev) => (
                    <div
                      key={ev.id}
                      className="rounded-xl border border-[#E6E0F0]/70 bg-[#FAF8FD] p-3 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Badge tone={eventBadgeTone(ev.event_type)}>{ev.event_type.replace(/_/g, ' ')}</Badge>
                        <span className="text-[11px] font-mono text-slate-400">
                          {ev.cycle_date} &bull; {ev.created_at.slice(11, 16)}
                        </span>
                      </div>
                      <p className="text-slate-700 leading-relaxed">{ev.narration}</p>
                      {(ev.amount_cents > 0 || ev.fee_cents > 0) && (
                        <div className="flex items-center justify-between text-[11px] font-mono text-slate-500">
                          <span>Amount: {formatKes(ev.amount_cents)}</span>
                          {ev.fee_cents > 0 && <span>Fee: {formatKes(ev.fee_cents)}</span>}
                          {ev.provider_ref && <span>{ev.provider_ref}</span>}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {ledgerTab === 'CHART' && (
              <div className="p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-[#0f172a]">
                    Deducted Principal (#310264) vs. Untouched SME Retained Revenue (#087F8C)
                  </span>
                  <BadgeCheck className="w-4 h-4 text-[#087F8C]" />
                </div>
                {chronologicalCycles.length === 0 ? (
                  <p className="py-8 text-center text-[#5B4D72]">No cycles available yet to chart.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <svg viewBox="0 0 680 150" className="w-full min-w-[460px] h-36">
                      {(() => {
                        const n = chronologicalCycles.length;
                        const maxVal = Math.max(
                          1,
                          ...chronologicalCycles.map((c) =>
                            Math.max(c.untouched_sme_funds_cents, c.deducted_principal_cents)
                          )
                        );
                        const slotW = 640 / Math.max(1, n);
                        return (
                          <>
                            <line x1="20" y1="120" x2="660" y2="120" stroke="#E6E0F0" strokeWidth="1" />
                            {chronologicalCycles.map((c, idx) => {
                              const xCenter = 20 + idx * slotW + slotW / 2;
                              const bw = Math.min(18, slotW * 0.3);
                              const hUntouched = Math.max(4, (c.untouched_sme_funds_cents / maxVal) * 95);
                              const hDeducted = Math.max(4, (c.deducted_principal_cents / maxVal) * 95);
                              return (
                                <g key={c.id} onClick={() => setInspectedCycle(c)} className="cursor-pointer">
                                  <title>
                                    {`${c.cycle_date}: Deducted ${formatKes(
                                      c.deducted_principal_cents
                                    )} | Untouched ${formatKes(c.untouched_sme_funds_cents)}`}
                                  </title>
                                  <rect
                                    x={xCenter - bw - 2}
                                    y={120 - hDeducted}
                                    width={bw}
                                    height={hDeducted}
                                    rx="3"
                                    fill="#310264"
                                  />
                                  <rect
                                    x={xCenter + 2}
                                    y={120 - hUntouched}
                                    width={bw}
                                    height={hUntouched}
                                    rx="3"
                                    fill="#087F8C"
                                  />
                                  <text
                                    x={xCenter}
                                    y="138"
                                    textAnchor="middle"
                                    className="fill-[#5B4D72] text-[10px] font-mono"
                                  >
                                    {c.cycle_date.slice(5)}
                                  </text>
                                </g>
                              );
                            })}
                          </>
                        );
                      })()}
                    </svg>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* SLIDE-OVER DAILY SPLIT AUDIT DRAWER */}
      {inspectedCycle && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/45 backdrop-blur-xs">
          <div className="w-full max-w-lg bg-white h-full shadow-2xl border-l border-[#E6E0F0] p-6 overflow-y-auto flex flex-col justify-between space-y-6 text-xs">
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-bold text-base text-[#310264]">
                      Split Audit — {inspectedCycle.cycle_date}
                    </span>
                    <Badge tone={cycleBadgeTone(inspectedCycle.status)}>
                      {inspectedCycle.status.replace(/_/g, ' ')}
                    </Badge>
                  </div>
                  <p className="text-[#5B4D72] mt-1">
                    Paybill {payload?.mandate?.company_paybill_no || '—'} &rarr; Ritch {ritchPaybill}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedCycle(null)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="rounded-2xl bg-[#FAF8FD] border border-[#E6E0F0] p-4 grid grid-cols-2 gap-3">
                <div>
                  <span className="text-[#5B4D72]">Daily Target + Carry-In</span>
                  <p className="font-mono font-bold text-[#0f172a] mt-0.5">
                    {formatKes(inspectedCycle.daily_target_cents)} + {formatKes(inspectedCycle.carry_forward_in_cents)}
                  </p>
                </div>
                <div>
                  <span className="text-[#5B4D72]">Gross C2B Inflows</span>
                  <p className="font-mono font-bold text-[#0f172a] mt-0.5">
                    {formatKes(inspectedCycle.gross_inflows_cents)}
                  </p>
                </div>
                <div>
                  <span className="text-[#5B4D72]">Deducted Principal</span>
                  <p className="font-mono font-bold text-emerald-700 mt-0.5">
                    {formatKes(inspectedCycle.deducted_principal_cents)}
                  </p>
                </div>
                <div>
                  <span className="text-[#5B4D72]">M-Pesa B2B Fee</span>
                  <p className="font-mono font-semibold text-slate-700 mt-0.5">
                    {formatKes(inspectedCycle.deducted_mpesa_fee_cents)}
                  </p>
                </div>
                <div>
                  <span className="text-[#5B4D72]">Untouched SME Retained</span>
                  <p className="font-mono font-bold text-[#087F8C] mt-0.5">
                    {formatKes(inspectedCycle.untouched_sme_funds_cents)}
                  </p>
                </div>
                <div>
                  <span className="text-[#5B4D72]">Carry-Forward Out</span>
                  <p className="font-mono font-bold text-rose-700 mt-0.5">
                    {formatKes(inspectedCycle.carry_forward_out_cents)}
                  </p>
                </div>
              </div>

              <div>
                <h4 className="font-bold text-[#310264] uppercase tracking-wider mb-2">
                  Cycle Webhook Events ({inspectedCycleEvents.length})
                </h4>
                {inspectedCycleEvents.length === 0 ? (
                  <p className="rounded-xl border border-slate-200 p-3 text-[#5B4D72]">
                    No webhook events logged for {inspectedCycle.cycle_date}.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {inspectedCycleEvents.map((ev) => (
                      <div key={ev.id} className="rounded-xl border border-slate-200 p-3 space-y-1">
                        <div className="flex items-center justify-between">
                          <Badge tone={eventBadgeTone(ev.event_type)}>{ev.event_type.replace(/_/g, ' ')}</Badge>
                          <span className="font-mono text-[11px] text-slate-400">{ev.created_at.slice(11, 16)}</span>
                        </div>
                        <p className="text-slate-700">{ev.narration}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="border-t border-slate-100 pt-4 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#310264] hover:bg-[#45078A] px-4 py-2 font-bold text-white"
              >
                <Printer className="w-3.5 h-3.5" />
                Print Daily Receipt
              </button>
              <button
                type="button"
                onClick={() => setInspectedCycle(null)}
                className="rounded-xl border border-slate-300 px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
