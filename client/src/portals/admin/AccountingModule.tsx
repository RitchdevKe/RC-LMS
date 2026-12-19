import { QaAdvanceLedger, type QaStatement } from '../../components/QaAdvanceLedger';
import { useInitiatorMayApprove } from '../../hooks/useApprovalControls';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Calendar,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Layers,
  Lock,
  LockOpen,
  PieChart,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { apiFetch } from '../../api/client';
import { AuthUser, formatKes } from '../../types';
import { Badge } from '../../components/common/Badge';

export interface ManualJournalRequest {
  id: string;
  description: string;
  posting_date: string;
  source_reference: string | null;
  lines_json: string;
  total_cents: number;
  status: 'PENDING' | 'POSTED' | 'REJECTED';
  requested_by: string;
  requested_by_name: string;
  requested_at: string;
  decided_by_name: string | null;
  decision_notes: string | null;
}

export interface AccountingPayload {
  manualJournalRequests?: ManualJournalRequest[];
  qaStatements?: QaStatement[];
  trialBalance: {
    asOfDate: string | null;
    accounts: Array<{
      code: string;
      name: string;
      account_type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
      normal_balance: 'DEBIT' | 'CREDIT';
      total_debit_cents: number;
      total_credit_cents: number;
      net_balance_cents: number;
    }>;
    totalDebitsCents: number;
    totalCreditsCents: number;
    isBalanced: boolean;
  };
  financialStatements: {
    asOfDate: string | null;
    incomeStatement: {
      incomeAccounts: any[];
      expenseAccounts: any[];
      totalIncomeCents: number;
      totalExpenseCents: number;
      netIncomeCents: number;
    };
    balanceSheet: {
      assetAccounts: any[];
      liabilityAccounts: any[];
      equityAccounts: any[];
      totalAssetsCents: number;
      totalLiabilitiesCents: number;
      totalEquityCents: number;
      currentPeriodEarningsCents: number;
      totalLiabilitiesAndEquityCents: number;
      isBalanced: boolean;
    };
  };
  journals: any[];
  journalLines: any[];
  periods: any[];
  summary: {
    kcbBankCents: number;
    mpesaFloatCents: number;
    liquidFloatCents: number;
    grossPortfolioCents: number;
    allowanceCents: number;
    netPortfolioCents: number;
    suspenseAndClearingCents: number;
    unclearedChequesCents?: number;
    unallocatedSuspenseCents?: number;
    statutoryPayrollLiabilityCents?: number;
    manualJournalsCount?: number;
    reversalJournalsCount?: number;
    totalJournalVolumeCents?: number;
    netIncomeCents: number;
    totalAssetsCents: number;
    totalLiabilitiesCents: number;
    openPeriodsCount: number;
    closedPeriodsCount: number;
  };
}

interface AccountingModuleProps {
  activeNav?: string;
  accData: AccountingPayload;
  user?: AuthUser;
  onReload: (asOf?: string) => void;
  onNotify: (msg: string) => void;
  onError: (err: string) => void;
}

interface DraftLine {
  accountCode: string;
  debitKes: number;
  creditKes: number;
  subledgerRef: string;
  memo: string;
}

const ACCOUNT_CLASSES: Array<{
  type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
  label: string;
  tone: 'purple' | 'orange' | 'teal' | 'green' | 'magenta';
}> = [
  { type: 'ASSET', label: 'Assets', tone: 'purple' },
  { type: 'LIABILITY', label: 'Liabilities', tone: 'orange' },
  { type: 'EQUITY', label: 'Equity', tone: 'teal' },
  { type: 'INCOME', label: 'Income', tone: 'green' },
  { type: 'EXPENSE', label: 'Expenses', tone: 'magenta' },
];

const TYPE_TONE: Record<string, 'purple' | 'orange' | 'teal' | 'green' | 'magenta'> = {
  ASSET: 'purple',
  LIABILITY: 'orange',
  EQUITY: 'teal',
  INCOME: 'green',
  EXPENSE: 'magenta',
};

const JOURNAL_TEMPLATES = [
  {
    label: 'KCB -> M-Pesa Float',
    description: 'Treasury float rebalance from KCB Clearing to M-Pesa B2C/Paybill',
    lines: [
      { accountCode: '1020', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'M-Pesa float credit' },
      { accountCode: '1010', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'KCB bank transfer' },
    ],
  },
  {
    label: 'IFRS-9 Provision',
    description: 'Monthly IFRS-9 expected credit loss allowance adjustment',
    lines: [
      { accountCode: '5030', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'Impairment charge' },
      { accountCode: '1290', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'Allowance for credit losses' },
    ],
  },
  {
    label: 'Clear Suspense (2200)',
    description: 'Recognize fee income from a previously unidentified receipt',
    lines: [
      { accountCode: '2200', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'Clear suspense balance' },
      { accountCode: '4010', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'Matched interest/fee recognition' },
    ],
  },
  {
    label: 'Staff Payroll Accrual',
    description: 'Accrue internal payroll cost to salaries payable',
    lines: [
      { accountCode: '5020', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'Internal payroll cost recognition' },
      { accountCode: '2140', debitKes: 0, creditKes: 0, subledgerRef: '', memo: 'Salaries payable' },
    ],
  },
];

function downloadCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (value: string | number) => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[\s]*[=+@-]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  };
  const csv = [headers.map(esc).join(','), ...rows.map(row => row.map(esc).join(','))].join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const AccountingModule: React.FC<AccountingModuleProps> = ({
  activeNav,
  accData,
  user,
  onReload,
  onNotify,
  onError,
}) => {
  const caps = user?.access?.capabilities;
  const canAdd = !user || Boolean(caps?.canAdd);
  const canApprove = !user || Boolean(caps?.canApprove);
  const rawSub = activeNav?.startsWith('accounting:') ? activeNav.split(':')[1] : 'trial-balance';
  const sub: 'trial-balance' | 'journals' | 'statements' | 'periods' =
    rawSub === 'journals' || rawSub === 'statements' || rawSub === 'periods' ? rawSub : 'trial-balance';

  const [asOfDate, setAsOfDate] = useState(accData.trialBalance?.asOfDate || '');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [tbSearch, setTbSearch] = useState('');

  // Account Ledger Drill-Down state
  const [selectedAcctCode, setSelectedAcctCode] = useState<string>('1010');
  const [drawerAcctCode, setDrawerAcctCode] = useState<string | null>(null);
  const [ledgerData, setLedgerData] = useState<any | null>(null);
  const [ledgerError, setLedgerError] = useState('');
  const [loadingLedger, setLoadingLedger] = useState(false);

  // Journals filters & inspector
  const [jrnSearch, setJrnSearch] = useState('');
  const [jrnModuleFilter, setJrnModuleFilter] = useState('ALL');
  const [expandedJrnId, setExpandedJrnId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Modals
  const [newJrnOpen, setNewJrnOpen] = useState(false);
  const [jrnDesc, setJrnDesc] = useState('');
  const [sourceReference, setSourceReference] = useState('');
  const [jrnPostingDate, setJrnPostingDate] = useState(new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10));
  const [draftLines, setDraftLines] = useState<DraftLine[]>([
    { accountCode: '1010', debitKes: 0, creditKes: 0, subledgerRef: '', memo: '' },
    { accountCode: '3010', debitKes: 0, creditKes: 0, subledgerRef: '', memo: '' },
  ]);

  const [newAcctOpen, setNewAcctOpen] = useState(false);
  const [acctForm, setAcctForm] = useState({
    code: '',
    name: '',
    accountType: 'EXPENSE' as 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE',
    normalBalance: 'DEBIT' as 'DEBIT' | 'CREDIT',
  });

  const [reverseModal, setReverseModal] = useState<any | null>(null);
  const [reverseReason, setReverseReason] = useState('');

  const [periodModal, setPeriodModal] = useState<{ periodKey: string; action: 'CLOSE' | 'REOPEN' } | null>(null);
  const journalSelfOk = useInitiatorMayApprove('MANUAL_JOURNAL');
  const [periodNotes, setPeriodNotes] = useState('');

  const tb = accData.trialBalance;
  const fs = accData.financialStatements;
  const journals = accData.journals || [];
  const periods = accData.periods || [];
  const summary = accData.summary;

  useEffect(() => {
    if (!selectedAcctCode || (sub !== 'trial-balance' && !drawerAcctCode)) return;
    let active = true;
    setLoadingLedger(true);
    setLedgerError('');
    setLedgerData(null);
    const cutoff = accData.trialBalance?.asOfDate;
    const query = cutoff ? `?asOf=${encodeURIComponent(cutoff)}` : '';
    apiFetch(`/finance/accounting/accounts/${encodeURIComponent(selectedAcctCode)}/ledger${query}`)
      .then((res) => {
        if (active) setLedgerData(res);
      })
      .catch((err) => {
        if (active) setLedgerError(err instanceof Error ? err.message : 'Could not load account postings.');
      })
      .finally(() => {
        if (active) setLoadingLedger(false);
      });
    return () => {
      active = false;
    };
  }, [selectedAcctCode, accData, sub, drawerAcctCode]);

  const classStats = useMemo(() => {
    const accounts = tb?.accounts || [];
    return ACCOUNT_CLASSES.map((c) => {
      const items = accounts.filter((a) => a.account_type === c.type);
      const debitClass = c.type === 'ASSET' || c.type === 'EXPENSE';
      const netCents = items.reduce((sum, a) => sum + (debitClass ? 1 : -1) * (a.total_debit_cents - a.total_credit_cents), 0);
      return { ...c, count: items.length, netCents };
    });
  }, [tb]);

  const filteredAccounts = useMemo(() => {
    const q = tbSearch.trim().toLowerCase();
    return (tb?.accounts || []).filter((a) => {
      if (typeFilter !== 'ALL' && a.account_type !== typeFilter) return false;
      if (q && !`${a.code} ${a.name} ${a.account_type}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [tb, typeFilter, tbSearch]);

  const sourceModules = useMemo(() => {
    const set = new Set<string>();
    journals.forEach((j) => {
      if (j.source_module) set.add(j.source_module);
    });
    return Array.from(set).sort();
  }, [journals]);

  const filteredJournals = useMemo(() => {
    const q = jrnSearch.trim().toLowerCase();
    return journals.filter((j) => {
      if (jrnModuleFilter !== 'ALL' && j.source_module !== jrnModuleFilter) return false;
      if (q && !`${j.journal_no} ${j.description} ${j.source_module} ${j.source_event_id} ${j.posting_date}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [journals, jrnSearch, jrnModuleFilter]);

  const statementRatios = useMemo(() => {
    const income = fs?.incomeStatement.totalIncomeCents || 0;
    const netIncome = fs?.incomeStatement.netIncomeCents || 0;
    const totalAssets = fs?.balanceSheet.totalAssetsCents || 0;
    const grossBook = summary?.grossPortfolioCents || 0;
    const allowance = summary?.allowanceCents || 0;
    const liquid = summary?.liquidFloatCents || 0;
    const netPortfolio = summary?.netPortfolioCents || 0;

    return {
      operatingMarginPct: income > 0 ? Math.round((netIncome / income) * 1000) / 10 : null,
      portfolioSharePct: totalAssets > 0 ? Math.round((netPortfolio / totalAssets) * 1000) / 10 : null,
      liquidRatioPct: totalAssets > 0 ? Math.round((liquid / totalAssets) * 1000) / 10 : null,
      ifrs9CoveragePct: grossBook > 0 ? Math.round((allowance / grossBook) * 1000) / 10 : null,
    };
  }, [fs, summary]);

  const draftDebitSum = draftLines.reduce((s, l) => s + Number(l.debitKes || 0), 0);
  const draftCreditSum = draftLines.reduce((s, l) => s + Number(l.creditKes || 0), 0);
  const draftDiff = Math.round((draftDebitSum - draftCreditSum) * 100) / 100;
  const isDraftBalanced = draftDebitSum > 0 && draftDiff === 0;

  const manualJournalsCount =
    summary?.manualJournalsCount ??
    journals.filter((j) => String(j.source_module || '').startsWith('MANUAL')).length;
  const reversalJournalsCount =
    summary?.reversalJournalsCount ?? journals.filter((j) => j.source_module === 'REVERSAL').length;
  const totalJournalVolumeCents =
    summary?.totalJournalVolumeCents ?? journals.reduce((s, j) => s + Number(j.total_cents || 0), 0);

  const drillToAccount = (code: string) => {
    setSelectedAcctCode(code);
    setDrawerAcctCode(code);
  };

  const applyTemplate = (tpl: (typeof JOURNAL_TEMPLATES)[number]) => {
    const availableCodes = new Set((tb?.accounts || []).map((a) => a.code));
    const fallbackCode = tb?.accounts?.[0]?.code || '1010';
    setJrnDesc(tpl.description);
    setDraftLines(
      tpl.lines.map((l) => ({
        ...l,
        accountCode: availableCodes.has(l.accountCode) ? l.accountCode : fallbackCode,
      }))
    );
  };

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } catch (e: unknown) {
      onError(e instanceof Error ? e.message : 'Accounting operation failed');
    } finally {
      setBusyId(null);
    }
  };

  const handlePostMultiLine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isDraftBalanced) {
      onError(`Journal is out of balance by KES ${Math.abs(draftDiff).toLocaleString()}. Debits must equal Credits.`);
      return;
    }
    await runAction('post-jrn', async () => {
      await apiFetch('/finance/accounting/manual-journal', {
        method: 'POST',
        body: JSON.stringify({
          description: jrnDesc,
          sourceReference: sourceReference.trim(),
          sourceModule: sub === 'periods' ? 'MANUAL_CLOSING' : 'MANUAL_ADJUSTMENT',
          postingDate: jrnPostingDate,
          lines: draftLines,
        }),
      });
      setNewJrnOpen(false);
      setJrnDesc('');
      setSourceReference('');
      setDraftLines([{ accountCode: '1010', debitKes: 0, creditKes: 0, subledgerRef: '', memo: '' }, { accountCode: '3010', debitKes: 0, creditKes: 0, subledgerRef: '', memo: '' }]);
      onNotify('Journal submitted. A different approver must post it before it reaches the General Ledger.');
      onReload(asOfDate || undefined);
    });
  };

  const decideManualJournal = async (request: ManualJournalRequest, decision: 'APPROVE' | 'REJECT') => {
    const notes = decision === 'REJECT' ? window.prompt('Reason for rejecting this journal')?.trim() : undefined;
    if (decision === 'REJECT' && !notes) return;
    await runAction(`mjr-${request.id}`, async () => {
      const res = await apiFetch<{ pendingApproval?: boolean; message?: string }>(`/finance/accounting/manual-journal/requests/${request.id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, notes }),
      });
      onNotify(res?.pendingApproval ? res.message || 'Approval recorded.' : decision === 'APPROVE' ? 'Journal posted to the General Ledger.' : 'Journal rejected.');
      onReload(asOfDate || undefined);
    });
  };

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('new-acct', async () => {
      await apiFetch('/finance/accounting/accounts', {
        method: 'POST',
        body: JSON.stringify(acctForm),
      });
      setNewAcctOpen(false);
      setSelectedAcctCode(acctForm.code.trim());
      setTypeFilter('ALL');
      setTbSearch('');
      setAcctForm({ code: '', name: '', accountType: 'EXPENSE', normalBalance: 'DEBIT' });
      onNotify(`GL Account ${acctForm.code} added to Chart of Accounts.`);
      onReload(asOfDate || undefined);
    });
  };

  const handleReverseJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reverseModal) return;
    await runAction(reverseModal.id, async () => {
      await apiFetch(`/finance/accounting/journals/${reverseModal.id}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason: reverseReason }),
      });
      setReverseModal(null);
      setReverseReason('');
      onNotify(`Compensating reversal journal posted for ${reverseModal.journal_no}.`);
      onReload(asOfDate || undefined);
    });
  };

  const handlePeriodAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!periodModal) return;
    await runAction(periodModal.periodKey, async () => {
      await apiFetch(`/finance/accounting/periods/${periodModal.periodKey}/close`, {
        method: 'POST',
        body: JSON.stringify({ action: periodModal.action, notes: periodNotes }),
      });
      setPeriodModal(null);
      setPeriodNotes('');
      onNotify(`Period ${periodModal.periodKey} ${periodModal.action === 'CLOSE' ? 'closed & locked' : 'reopened'}.`);
      onReload(asOfDate || undefined);
    });
  };

  const exportTrialBalanceCsv = () => {
    downloadCsv(
      `ritch-capital-trial-balance-${tb.asOfDate || 'live'}.csv`,
      ['Code', 'Account Name', 'Type', 'Normal Balance', 'Total Debit (KES)', 'Total Credit (KES)', 'Net Balance (KES)'],
      filteredAccounts.map((a) => [
        a.code,
        a.name,
        a.account_type,
        a.normal_balance,
        (a.total_debit_cents / 100).toFixed(2),
        (a.total_credit_cents / 100).toFixed(2),
        (a.net_balance_cents / 100).toFixed(2),
      ])
    );
  };

  const exportAccountLedgerCsv = () => {
    if (!ledgerData?.entries || ledgerData.account?.code !== selectedAcctCode) return;
    downloadCsv(
      `ritch-capital-gl-${selectedAcctCode}-${ledgerData.asOfDate || 'live'}-ledger.csv`,
      ['Journal No', 'Posting Date', 'Source Module', 'Source Event', 'Subledger Ref', 'Description', 'Debit (KES)', 'Credit (KES)', 'Running Balance (KES)'],
      ledgerData.entries.map((e: any) => [
        e.journal_no,
        e.posting_date,
        e.source_module,
        e.source_event_id,
        e.subledger_ref || '',
        e.memo || e.journal_description || '',
        (Number(e.debit_cents || 0) / 100).toFixed(2),
        (Number(e.credit_cents || 0) / 100).toFixed(2),
        (Number(e.running_balance_cents || 0) / 100).toFixed(2),
      ])
    );
  };

  const exportJournalsCsv = () => {
    downloadCsv(
      `ritch-capital-journals-${asOfDate || 'live'}.csv`,
      ['Journal No', 'Posting Date', 'Source Module', 'Source Reference', 'Description', 'Lines', 'Total (KES)', 'Status'],
      filteredJournals.map((j) => [
        j.journal_no,
        j.posting_date,
        j.source_module,
        j.source_event_id,
        j.description,
        (j.lines || []).length,
        (Number(j.total_cents || 0) / 100).toFixed(2),
        j.status,
      ])
    );
  };

  const exportStatementsCsv = () => {
    const rows: (string | number)[][] = [];
    rows.push(['INCOME STATEMENT (P&L)', '', '']);
    (fs?.incomeStatement.incomeAccounts || []).forEach((a) =>
      rows.push(['INCOME', `${a.code} ${a.name}`, ((a.total_credit_cents - a.total_debit_cents) / 100).toFixed(2)])
    );
    (fs?.incomeStatement.expenseAccounts || []).forEach((a) =>
      rows.push(['EXPENSE', `${a.code} ${a.name}`, (-((a.total_debit_cents - a.total_credit_cents) / 100)).toFixed(2)])
    );
    rows.push(['NET INCOME', 'Net Operating Surplus / (Deficit)', ((fs?.incomeStatement.netIncomeCents || 0) / 100).toFixed(2)]);
    rows.push(['', '', '']);
    rows.push(['BALANCE SHEET', '', '']);
    (fs?.balanceSheet.assetAccounts || []).forEach((a) =>
      rows.push(['ASSET', `${a.code} ${a.name}`, (a.carrying_balance_cents / 100).toFixed(2)])
    );
    rows.push(['TOTAL ASSETS', '', ((fs?.balanceSheet.totalAssetsCents || 0) / 100).toFixed(2)]);
    (fs?.balanceSheet.liabilityAccounts || []).forEach((a) =>
      rows.push(['LIABILITY', `${a.code} ${a.name}`, (a.carrying_balance_cents / 100).toFixed(2)])
    );
    (fs?.balanceSheet.equityAccounts || []).forEach((a) =>
      rows.push(['EQUITY', `${a.code} ${a.name}`, (a.carrying_balance_cents / 100).toFixed(2)])
    );
    rows.push(['CUMULATIVE EARNINGS', 'Net Income', ((fs?.balanceSheet.currentPeriodEarningsCents || 0) / 100).toFixed(2)]);
    rows.push(['TOTAL LIAB + EQUITY', '', ((fs?.balanceSheet.totalLiabilitiesAndEquityCents || 0) / 100).toFixed(2)]);
    downloadCsv(`ritch-capital-financial-statements-${fs.asOfDate || 'live'}.csv`, ['Section', 'Account', 'Amount (KES)'], rows);
  };

  return (
    <div className="space-y-6">
      {/* ===================================================================== */}
      {/* SUBMODULE 1: TRIAL BALANCE & COA (accounting:trial-balance)           */}
      {/* ===================================================================== */}
      {sub === 'trial-balance' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#310264] via-[#4A0580] to-[#9403AC] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <BookOpen className="h-3.5 w-3.5" />
                  General Ledger &amp; Chart of Accounts
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Trial Balance Control &amp; T-Account Ledger Drill-Down
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Real-time double-entry Trial Balance, custom GL account setup, class composition &amp; running-balance T-statements.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-2.5 py-1.5 text-xs">
                  <Calendar className="h-3.5 w-3.5 text-[#FE9A02]" />
                  <input
                    type="date"
                    aria-label="Report as of"
                    value={asOfDate}
                    onChange={(e) => {
                      setAsOfDate(e.target.value);
                      onReload(e.target.value || undefined);
                    }}
                    className="bg-transparent text-xs text-white focus:outline-none"
                  />
                  {asOfDate && (
                    <button
                      type="button"
                      onClick={() => {
                        setAsOfDate('');
                        onReload(undefined);
                      }}
                      className="rounded-md bg-white/20 px-1.5 py-0.5 text-[10px] font-bold hover:bg-white/30"
                    >
                      Live
                    </button>
                  )}
                </div>
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => setNewAcctOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Add GL Account
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportTrialBalanceCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export TB CSV
                </button>
                <button
                  type="button"
                  onClick={() => onReload(asOfDate || undefined)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
            </div>
          </div>

          {/* TB-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Control Equation</span>
                <Badge tone={tb?.isBalanced ? 'teal' : 'red'}>
                  {tb?.isBalanced ? 'DR = CR MATCHED' : 'MISMATCH'}
                </Badge>
              </div>
              <div className="mt-1.5 whitespace-nowrap font-mono-num text-lg xl:text-xl font-extrabold text-[#310264]">
                {formatKes(tb?.totalDebitsCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Cumulative Trial Balance turnover</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Chart of Accounts</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">
                {tb?.accounts?.length || 0} <span className="text-xs font-semibold text-[#5B4D72]">GL Codes</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {filteredAccounts.length} matching active filter
              </div>
            </div>

            <button
              type="button"
              onClick={() => setSelectedAcctCode('1010')}
              className="rounded-2xl border border-[#E6E0F0] bg-white p-4 text-left shadow-2xs transition hover:border-[#087F8C]"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Liquid Treasury Float</div>
              <div className="mt-1 whitespace-nowrap font-mono-num text-lg xl:text-xl font-extrabold text-[#087F8C]">
                {formatKes(summary?.liquidFloatCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                KCB {formatKes(summary?.kcbBankCents || 0)} · M-Pesa {formatKes(summary?.mpesaFloatCents || 0)}
              </div>
            </button>

            <button
              type="button"
              onClick={() => setSelectedAcctCode('1210')}
              className="rounded-2xl border border-[#E6E0F0] bg-white p-4 text-left shadow-2xs transition hover:border-[#310264]"
            >
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Net Loan Portfolio (GL)</div>
              <div className="mt-1 whitespace-nowrap font-mono-num text-lg xl:text-xl font-extrabold text-[#310264]">
                {formatKes(summary?.netPortfolioCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Gross {formatKes(summary?.grossPortfolioCents || 0)} − Allow {formatKes(summary?.allowanceCents || 0)}
              </div>
            </button>
          </div>

          {/* 5-Class COA Composition Strip */}
          <div className="grid gap-2.5 sm:grid-cols-5">
            {classStats.map((cls) => {
              const active = typeFilter === cls.type;
              return (
                <button
                  key={cls.type}
                  type="button"
                  onClick={() => setTypeFilter(active ? 'ALL' : cls.type)}
                  className={`rounded-2xl border p-3.5 text-left transition ${
                    active
                      ? 'border-[#310264] bg-[#FAF5FF] ring-1 ring-[#9403AC]/30'
                      : 'border-[#E6E0F0] bg-white hover:border-[#9403AC]/60'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <Badge tone={cls.tone}>{cls.label}</Badge>
                    <span className="font-mono-num text-[10px] font-bold text-[#5B4D72]">{cls.count} accts</span>
                  </div>
                  <div className="mt-2 font-mono-num text-sm font-extrabold text-[#310264]">{formatKes(cls.netCents)}</div>
                </button>
              );
            })}
          </div>

          {/* Split-Pane Trial Balance & Sticky Account Ledger Drill-Down */}
          <div className="grid gap-5 lg:grid-cols-12">
            <div className="lg:col-span-7 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {['ALL', 'ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'].map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTypeFilter(t)}
                      className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${
                        typeFilter === t
                          ? 'border-[#310264] bg-[#310264] text-white'
                          : 'border-[#E6E0F0] bg-white text-[#5B4D72] hover:border-[#9403AC]'
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <div className="relative min-w-[190px]">
                  <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5B4D72]" />
                  <input
                    value={tbSearch}
                    onChange={(e) => setTbSearch(e.target.value)}
                    placeholder="Filter GL code or name..."
                    className="w-full rounded-xl border border-[#E6E0F0] py-1.5 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
                  />
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                      <th className="px-2 py-2">Code</th>
                      <th className="px-2 py-2">Account Name</th>
                      <th className="px-2 py-2">Type</th>
                      <th className="px-2 py-2 text-right whitespace-nowrap">Debit</th>
                      <th className="px-2 py-2 text-right whitespace-nowrap">Credit</th>
                      <th className="px-2 py-2 text-right whitespace-nowrap">Net Bal</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E6E0F0]">
                    {filteredAccounts.map((a) => {
                      const isSel = selectedAcctCode === a.code;
                      return (
                        <tr
                          key={a.code}
                          tabIndex={0}
                          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedAcctCode(a.code); } }}
                          onClick={() => setSelectedAcctCode(a.code)}
                          className={`cursor-pointer transition ${
                            isSel ? 'bg-[#FAF5FF] font-semibold' : 'hover:bg-[#FAF8FD]'
                          }`}
                        >
                          <td className="px-2 py-2.5 font-mono-num font-bold text-[#310264] whitespace-nowrap">{a.code}</td>
                          <td className="px-2 py-2.5 text-[#1A0D2E]">{a.name}</td>
                          <td className="px-2 py-2.5 whitespace-nowrap">
                            <Badge tone={TYPE_TONE[a.account_type] || 'slate'}>{a.account_type}</Badge>
                          </td>
                          <td className="px-2 py-2.5 text-right font-mono-num whitespace-nowrap">{formatKes(a.total_debit_cents)}</td>
                          <td className="px-2 py-2.5 text-right font-mono-num whitespace-nowrap">{formatKes(a.total_credit_cents)}</td>
                          <td className="px-2 py-2.5 text-right font-mono-num font-bold text-[#310264] whitespace-nowrap">
                            {formatKes(a.net_balance_cents)}
                          </td>
                        </tr>
                      );
                    })}
                    <tr className="bg-[#310264] font-bold text-white">
                      <td colSpan={3} className="px-2 py-2.5">CONTROL TOTALS · ALL ACCOUNTS</td>
                      <td className="px-2 py-2.5 text-right font-mono-num whitespace-nowrap">{formatKes(tb?.totalDebitsCents || 0)}</td>
                      <td className="px-2 py-2.5 text-right font-mono-num whitespace-nowrap">{formatKes(tb?.totalCreditsCents || 0)}</td>
                      <td className="px-2 py-2.5 text-right whitespace-nowrap">{tb?.isBalanced ? 'BALANCED ✓' : 'CHECK'}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right 5 Cols: Account T-Statement Drill-Down */}
            <div className="lg:col-span-5">
              <div className="sticky top-4 rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3 text-xs shadow-xs">
                <div className="flex items-start justify-between gap-2 border-b border-[#E6E0F0] pb-3">
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#9403AC]">Account Ledger T-Statement</div>
                    <h2 className="mt-0.5 text-sm font-extrabold text-[#310264]">
                      {ledgerData?.account ? `${ledgerData.account.code} — ${ledgerData.account.name}` : `GL ${selectedAcctCode}`}
                    </h2>
                    {ledgerData?.account && (
                      <div className="mt-1 flex items-center gap-1.5">
                        <Badge tone={TYPE_TONE[ledgerData.account.account_type] || 'purple'}>{ledgerData.account.account_type}</Badge>
                        <Badge tone="slate">Normal: {ledgerData.account.normal_balance}</Badge>
                      </div>
                    )}
                  </div>
                  <div className="text-right">
                    <div className="text-[10px] text-[#5B4D72]">Closing Balance</div>
                    <div className="font-mono-num text-base font-extrabold text-[#310264]">
                      {formatKes(ledgerData?.closingBalanceCents || 0)}
                    </div>
                    {(ledgerData?.entries || []).length > 0 && (
                      <button
                        type="button"
                        onClick={exportAccountLedgerCsv}
                        className="mt-1 inline-flex items-center gap-1 text-[10px] font-bold text-[#087F8C] hover:underline"
                      >
                        <Download className="h-3 w-3" /> Export GL CSV
                      </button>
                    )}
                  </div>
                </div>

                {loadingLedger ? (
                  <div className="py-8 text-center text-[#5B4D72]">Loading account ledger...</div>
                ) : !ledgerData || (ledgerData.entries || []).length === 0 ? (
                  <div className="rounded-xl bg-[#FAF8FD] p-6 text-center text-[#5B4D72]">
                    {ledgerError || `No postings for GL ${selectedAcctCode} through this reporting date.`}
                  </div>
                ) : (
                  <div className="max-h-[480px] space-y-2 overflow-y-auto pr-1">
                    {ledgerData.entries.map((e: any) => (
                      <div key={e.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono-num font-bold text-[#310264]">{e.journal_no}</span>
                          <span className="font-mono-num text-[10px] text-[#5B4D72]">{e.posting_date}</span>
                        </div>
                        <div className="font-medium text-[#1A0D2E]">{e.memo || e.journal_description}</div>
                        <div className="break-all text-[10px] text-[#5B4D72]">{e.source_module} · {e.source_event_id}</div>
                        {e.subledger_ref && (
                          <div className="font-mono-num text-[10px] text-[#9403AC]">Subledger: {e.subledger_ref}</div>
                        )}
                        <div className="flex items-center justify-between border-t border-[#E6E0F0] pt-1.5 font-mono-num text-[11px]">
                          <span>
                            {e.debit_cents > 0 ? (
                              <span className="font-bold text-[#310264]">DR {formatKes(e.debit_cents)}</span>
                            ) : (
                              <span className="font-bold text-[#087F8C]">CR {formatKes(e.credit_cents)}</span>
                            )}
                          </span>
                          <span className="text-[#5B4D72]">
                            Bal: <strong className="text-[#1A0D2E]">{formatKes(e.running_balance_cents)}</strong>
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 2: JOURNALS & ADJUSTMENTS (accounting:journals)             */}
      {/* ===================================================================== */}
      {sub === 'journals' && (
        <div className="space-y-5">
          <QaAdvanceLedger records={accData.qaStatements || []} />
          {(accData.manualJournalRequests || []).some((r) => r.status === 'PENDING') && (
            <div className="rounded-2xl border border-[#FE9A02]/40 bg-amber-50/60 p-4 text-xs">
              <h2 className="font-display text-sm font-bold text-[#310264]">Manual journals awaiting a second approver</h2>
              <p className="mt-0.5 text-[11px] text-[#5B4D72]">A journal reaches the General Ledger only after someone other than its preparer posts it.</p>
              <div className="mt-3 space-y-2">
                {(accData.manualJournalRequests || []).filter((r) => r.status === 'PENDING').map((r) => {
                  const lines = (() => { try { return JSON.parse(r.lines_json) as Array<{ accountCode: string; debitCents?: number; creditCents?: number }>; } catch { return []; } })();
                  const mine = user?.userId === r.requested_by && !journalSelfOk;
                  return (
                    <div key={r.id} className="rounded-xl border border-[#E6E0F0] bg-white p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="font-semibold text-[#310264]">{r.description}</div>
                          <div className="text-[11px] text-[#5B4D72]">
                            Dated {r.posting_date} · KES {(r.total_cents / 100).toLocaleString()} · prepared by {r.requested_by_name}
                            {r.source_reference ? ` · ref ${r.source_reference}` : ''}
                          </div>
                        </div>
                        {canApprove && (mine ? (
                          <span className="rounded-lg bg-[#F4F0FA] px-2 py-1 text-[11px] text-[#5B4D72]">Waiting for another approver</span>
                        ) : (
                          <div className="flex gap-2">
                            <button type="button" disabled={busyId === `mjr-${r.id}`} onClick={() => decideManualJournal(r, 'APPROVE')}
                              className="rounded-lg bg-[#087F8C] px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50">Post journal</button>
                            <button type="button" disabled={busyId === `mjr-${r.id}`} onClick={() => decideManualJournal(r, 'REJECT')}
                              className="rounded-lg border border-rose-300 px-3 py-1.5 text-[11px] font-semibold text-rose-700 disabled:opacity-50">Reject</button>
                          </div>
                        ))}
                      </div>
                      <table className="mt-2 w-full text-[11px]">
                        <tbody>
                          {lines.map((l, i) => (
                            <tr key={i} className="border-t border-[#F4F0FA]">
                              <td className="py-1 font-mono-num">{l.accountCode}</td>
                              <td className="py-1 text-right font-mono-num">{l.debitCents ? `Dr ${(l.debitCents / 100).toLocaleString()}` : ''}</td>
                              <td className="py-1 text-right font-mono-num">{l.creditCents ? `Cr ${(l.creditCents / 100).toLocaleString()}` : ''}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <div className="rounded-2xl bg-gradient-to-r from-[#9403AC] via-[#6b0382] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <Layers className="h-3.5 w-3.5" />
                  Double-Entry Vouchers &amp; Journal Audit Log
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Multi-Line Journal Composer, Subledger Postings &amp; Reversals
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Post balanced multi-line entries using instant templates, inspect automated engine vouchers, or issue compensating reversals.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => setNewJrnOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Prepare Multi-Line Journal
                  </button>
                )}
                <button
                  type="button"
                  onClick={exportJournalsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Download className="h-3.5 w-3.5" /> Export Vouchers CSV
                </button>
                <button
                  type="button"
                  onClick={() => onReload(asOfDate || undefined)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
            </div>
          </div>

          {/* Journal-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Posted Vouchers</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#310264]">{journals.length}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">{filteredJournals.length} matching filters</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Gross Journal Turnover</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#9403AC]">
                {formatKes(totalJournalVolumeCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Sum of debited voucher leg value</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Manual vs Automated</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-num text-xl font-extrabold text-[#087F8C]">{manualJournalsCount}</span>
                <span className="text-xs text-[#5B4D72]">manual adjustments</span>
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                {Math.max(0, journals.length - manualJournalsCount - reversalJournalsCount)} engine-posted vouchers
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Compensating Reversals</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#A30653]">{reversalJournalsCount}</div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Immutable audit-safe corrections</div>
            </div>
          </div>

          {/* Quick Double-Entry Templates Launcher */}
          {canAdd && <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4">
            <div className="mb-2.5 flex items-center gap-2 text-xs font-extrabold text-[#310264]">
              <Sparkles className="h-3.5 w-3.5 text-[#F86805]" />
              Double-Entry Templates
            </div>
            <div className="flex flex-wrap gap-2">
              {JOURNAL_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.label}
                  type="button"
                  onClick={() => {
                    applyTemplate(tpl);
                    setNewJrnOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 text-xs font-semibold text-[#310264] transition hover:border-[#9403AC] hover:bg-[#FAF5FF]"
                >
                  <Plus className="h-3 w-3 text-[#9403AC]" /> {tpl.label}
                </button>
              ))}
            </div>
          </div>}

          {/* Filterable Expandable Voucher Register */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#5B4D72]" />
                <input
                  value={jrnSearch}
                  onChange={(e) => setJrnSearch(e.target.value)}
                  placeholder="Search journal no, source, description, posting date..."
                  className="w-full rounded-xl border border-[#E6E0F0] py-2 pl-8 pr-3 text-xs focus:border-[#9403AC] focus:outline-none"
                />
              </div>
              <select
                value={jrnModuleFilter}
                onChange={(e) => setJrnModuleFilter(e.target.value)}
                className="rounded-xl border border-[#E6E0F0] px-3 py-2 text-xs"
              >
                <option value="ALL">All Source Modules</option>
                {sourceModules.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>

            <div className="space-y-2.5">
              {filteredJournals.length === 0 ? (
                <div className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-8 text-center text-xs text-[#5B4D72]">
                  No journal vouchers match your search filter.
                </div>
              ) : (
                filteredJournals.map((j) => {
                  const expanded = expandedJrnId === j.id;
                  return (
                    <div key={j.id} className="rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div onClick={() => setExpandedJrnId(expanded ? null : j.id)} className="cursor-pointer flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-num font-extrabold text-[#310264]">{j.journal_no}</span>
                            <Badge tone="purple">{j.source_module}</Badge>
                            <Badge tone={j.status === 'POSTED' ? 'teal' : 'magenta'}>{j.status}</Badge>
                            <span className="font-mono-num text-[11px] text-[#5B4D72]">{j.posting_date}</span>
                          </div>
                          <div className="mt-1 font-semibold text-[#1A0D2E]">{j.description}</div>
                        </div>
                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <div className="font-mono-num font-extrabold text-[#310264]">{formatKes(j.total_cents || 0)}</div>
                            <div className="text-[10px] text-[#5B4D72]">{(j.lines || []).length} lines</div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setExpandedJrnId(expanded ? null : j.id)}
                            className="rounded-lg border border-[#E6E0F0] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#310264] hover:border-[#9403AC]"
                          >
                            {expanded ? 'Hide Lines' : 'Inspect Lines'}
                          </button>
                          {j.status === 'POSTED' && ['MANUAL_ADJUSTMENT', 'MANUAL_ACCRUAL', 'MANUAL_CLOSING'].includes(j.source_module) && canApprove && (
                            <button
                              type="button"
                              onClick={() => {
                                setReverseModal(j);
                                setReverseReason('');
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                            >
                              <RotateCcw className="h-3 w-3" /> Reverse
                            </button>
                          )}
                        </div>
                      </div>

                      {expanded && <p className="mt-3 break-all text-[#5B4D72]">Source reference <strong>{j.source_event_id}</strong> · Posted by {j.posted_by}</p>}
                      {expanded && (j.lines || []).length > 0 && (
                        <div className="mt-3 overflow-x-auto rounded-xl border border-[#E6E0F0] bg-white">
                          <table className="w-full text-left text-[11px]">
                            <thead>
                              <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                                <th className="px-3 py-1.5">Account</th>
                                <th className="px-3 py-1.5">Subledger Ref</th>
                                <th className="px-3 py-1.5">Memo</th>
                                <th className="px-3 py-1.5 text-right">Debit</th>
                                <th className="px-3 py-1.5 text-right">Credit</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[#E6E0F0]">
                              {j.lines.map((l: any) => (
                                <tr key={l.id}>
                                  <td className="px-3 py-1.5">
                                    <button
                                      type="button"
                                      onClick={() => drillToAccount(l.account_code)}
                                      className="font-mono-num font-bold text-[#310264] hover:text-[#9403AC] hover:underline"
                                      title="Open in Account T-Ledger"
                                    >
                                      {l.account_code}
                                    </button>{' '}
                                    <span className="font-medium text-[#1A0D2E]">{l.account_name}</span>
                                  </td>
                                  <td className="px-3 py-1.5 font-mono-num text-[#9403AC]">{l.subledger_ref || '—'}</td>
                                  <td className="px-3 py-1.5 text-[#5B4D72]">{l.memo || '—'}</td>
                                  <td className="px-3 py-1.5 text-right font-mono-num">{l.debit_cents > 0 ? formatKes(l.debit_cents) : '—'}</td>
                                  <td className="px-3 py-1.5 text-right font-mono-num">{l.credit_cents > 0 ? formatKes(l.credit_cents) : '—'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 3: P&L & BALANCE SHEET (accounting:statements)              */}
      {/* ===================================================================== */}
      {sub === 'statements' && fs && (
        <div className="accounting-statements space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#087F8C] via-[#06636e] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  IFRS Financial Reporting &amp; Ratio Analysis
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Statement of Profit &amp; Loss and Statement of Financial Position
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Cumulative posted balances {fs.asOfDate ? `through ${fs.asOfDate}` : 'through the latest journal'}. Select an account to inspect its postings.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-2.5 py-1.5 text-xs">
                  <Calendar className="h-3.5 w-3.5 text-[#FE9A02]" />
                  <input
                    type="date"
                    aria-label="Report as of"
                    value={asOfDate}
                    onChange={(e) => {
                      setAsOfDate(e.target.value);
                      onReload(e.target.value || undefined);
                    }}
                    className="bg-transparent text-xs text-white focus:outline-none"
                  />
                  {asOfDate && (
                    <button
                      type="button"
                      onClick={() => {
                        setAsOfDate('');
                        onReload(undefined);
                      }}
                      className="rounded-md bg-white/20 px-1.5 py-0.5 text-[10px] font-bold hover:bg-white/30"
                    >
                      Live
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={exportStatementsCsv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                >
                  <Download className="h-3.5 w-3.5" /> Export IFRS CSV
                </button>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <Printer className="h-3.5 w-3.5" /> Print / PDF
                </button>
              </div>
            </div>
          </div>

          {/* Statements-Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Operating Revenue</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-emerald-700">
                {formatKes(fs.incomeStatement.totalIncomeCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Interest, access &amp; maintenance fees</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Net Operating P&amp;L</div>
              <div
                className={`mt-1 font-mono-num text-xl font-extrabold ${
                  fs.incomeStatement.netIncomeCents >= 0 ? 'text-[#087F8C]' : 'text-[#A30653]'
                }`}
              >
                {formatKes(fs.incomeStatement.netIncomeCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">
                Expenses: {formatKes(fs.incomeStatement.totalExpenseCents)}
              </div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Total Balance Sheet Assets</div>
              <div className="mt-1 whitespace-nowrap font-mono-num text-lg xl:text-xl font-extrabold text-[#310264]">
                {formatKes(fs.balanceSheet.totalAssetsCents)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Carrying assets net of IFRS-9</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Accounting Equation</div>
              <div className="mt-1.5">
                <Badge tone={fs.balanceSheet.isBalanced ? 'teal' : 'red'}>
                  {fs.balanceSheet.isBalanced ? 'ASSETS = LIAB + EQUITY ✓' : 'EQUATION MISMATCH'}
                </Badge>
              </div>
              <div className="mt-1.5 font-mono-num text-[11px] text-[#5B4D72]">
                L+E: {formatKes(fs.balanceSheet.totalLiabilitiesAndEquityCents)}
              </div>
            </div>
          </div>

          {/* IFRS Financial Ratios Strip */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-4 py-3 text-xs">
              <span className="font-semibold text-[#5B4D72]">Net Operating Margin</span>
              <span className="font-mono-num font-extrabold text-[#310264]">{statementRatios.operatingMarginPct === null ? '—' : `${statementRatios.operatingMarginPct}%`}</span>
            </div>
            <div className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-4 py-3 text-xs">
              <span className="font-semibold text-[#5B4D72]">Portfolio / Total Assets</span>
              <span className="font-mono-num font-extrabold text-[#087F8C]">{statementRatios.portfolioSharePct === null ? '—' : `${statementRatios.portfolioSharePct}%`}</span>
            </div>
            <div className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-4 py-3 text-xs">
              <span className="font-semibold text-[#5B4D72]">Cash Float / Total Assets</span>
              <span className="font-mono-num font-extrabold text-[#9403AC]">{statementRatios.liquidRatioPct === null ? '—' : `${statementRatios.liquidRatioPct}%`}</span>
            </div>
            <div className="flex items-center justify-between rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-4 py-3 text-xs">
              <span className="font-semibold text-[#5B4D72]">IFRS-9 Allowance / Book</span>
              <span className="font-mono-num font-extrabold text-[#F86805]">{statementRatios.ifrs9CoveragePct === null ? '—' : `${statementRatios.ifrs9CoveragePct}%`}</span>
            </div>
          </div>

          {/* Side-by-Side IFRS Statements */}
          <div className="grid gap-5 lg:grid-cols-2">
            {/* P&L */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4 text-xs">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-2">
                <h2 className="text-sm font-extrabold text-[#310264]">Statement of Profit &amp; Loss (Income Statement)</h2>
                <PieChart className="h-4 w-4 text-[#087F8C]" />
              </div>

              <div className="space-y-1.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Operating Revenue &amp; Fee Income</div>
                {fs.incomeStatement.incomeAccounts.map((a: any) => (
                  <button
                    key={a.code}
                    type="button"
                    onClick={() => drillToAccount(a.code)}
                    className="flex w-full justify-between border-b border-[#E6E0F0]/60 py-1.5 text-left transition hover:bg-[#FAF5FF]"
                  >
                    <span>
                      <span className="font-mono-num font-bold text-[#310264]">{a.code}</span> {a.name}
                    </span>
                    <span className="font-mono-num font-semibold">{formatKes(a.total_credit_cents - a.total_debit_cents)}</span>
                  </button>
                ))}
                <div className="flex justify-between pt-1 font-bold text-emerald-800">
                  <span>Total Operating Income</span>
                  <span className="font-mono-num">{formatKes(fs.incomeStatement.totalIncomeCents)}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#A30653]">Operating &amp; Impairment Expenses</div>
                {fs.incomeStatement.expenseAccounts.map((a: any) => (
                  <button
                    key={a.code}
                    type="button"
                    onClick={() => drillToAccount(a.code)}
                    className="flex w-full justify-between border-b border-[#E6E0F0]/60 py-1.5 text-left transition hover:bg-[#FAF5FF]"
                  >
                    <span>
                      <span className="font-mono-num font-bold text-[#310264]">{a.code}</span> {a.name}
                    </span>
                    <span className="font-mono-num font-semibold text-[#A30653]">
                      {formatKes(a.total_credit_cents - a.total_debit_cents)}
                    </span>
                  </button>
                ))}
                <div className="flex justify-between pt-1 font-bold text-[#A30653]">
                  <span>Total Operating Expenses</span>
                  <span className="font-mono-num">{formatKes(-fs.incomeStatement.totalExpenseCents)}</span>
                </div>
              </div>

              <div className="flex items-center justify-between rounded-xl bg-[#310264] px-4 py-3 text-sm font-extrabold text-white">
                <span>Net Operating Surplus / (Deficit)</span>
                <span className="font-mono-num">{formatKes(fs.incomeStatement.netIncomeCents)}</span>
              </div>
            </div>

            {/* Balance Sheet */}
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4 text-xs">
              <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-2">
                <h2 className="text-sm font-extrabold text-[#310264]">Statement of Financial Position (Balance Sheet)</h2>
                <CheckCircle2 className="h-4 w-4 text-[#087F8C]" />
              </div>

              <div className="space-y-1.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#310264]">Assets (Net of IFRS-9 Allowance)</div>
                {fs.balanceSheet.assetAccounts.map((a: any) => (
                  <button
                    key={a.code}
                    type="button"
                    onClick={() => drillToAccount(a.code)}
                    className="flex w-full justify-between border-b border-[#E6E0F0]/60 py-1.5 text-left transition hover:bg-[#FAF5FF]"
                  >
                    <span>
                      <span className="font-mono-num font-bold text-[#310264]">{a.code}</span> {a.name}
                    </span>
                    <span className={`font-mono-num font-semibold ${a.carrying_balance_cents < 0 ? 'text-[#A30653]' : ''}`}>
                      {formatKes(a.carrying_balance_cents)}
                    </span>
                  </button>
                ))}
                <div className="flex justify-between rounded-lg bg-[#FAF5FF] px-3 py-2 font-extrabold text-[#310264]">
                  <span>Total Assets</span>
                  <span className="font-mono-num">{formatKes(fs.balanceSheet.totalAssetsCents)}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[#F86805]">Liabilities &amp; Equity</div>
                {fs.balanceSheet.liabilityAccounts.map((a: any) => (
                  <button
                    key={a.code}
                    type="button"
                    onClick={() => drillToAccount(a.code)}
                    className="flex w-full justify-between border-b border-[#E6E0F0]/60 py-1.5 text-left transition hover:bg-[#FAF5FF]"
                  >
                    <span>
                      <span className="font-mono-num font-bold text-[#310264]">{a.code}</span> {a.name}
                    </span>
                    <span className="font-mono-num font-semibold">{formatKes(a.carrying_balance_cents)}</span>
                  </button>
                ))}
                {fs.balanceSheet.equityAccounts.map((a: any) => (
                  <button
                    key={a.code}
                    type="button"
                    onClick={() => drillToAccount(a.code)}
                    className="flex w-full justify-between border-b border-[#E6E0F0]/60 py-1.5 text-left transition hover:bg-[#FAF5FF]"
                  >
                    <span>
                      <span className="font-mono-num font-bold text-[#310264]">{a.code}</span> {a.name}
                    </span>
                    <span className="font-mono-num font-semibold">{formatKes(a.carrying_balance_cents)}</span>
                  </button>
                ))}
                <div className="flex justify-between border-b border-[#E6E0F0]/60 py-1.5 font-semibold text-[#087F8C]">
                  <span>Cumulative Net Earnings (from P&amp;L)</span>
                  <span className="font-mono-num">{formatKes(fs.balanceSheet.currentPeriodEarningsCents)}</span>
                </div>
                <div className="flex justify-between rounded-lg bg-[#310264] px-3 py-2 font-extrabold text-white">
                  <span>Total Liabilities &amp; Equity</span>
                  <span className="font-mono-num">{formatKes(fs.balanceSheet.totalLiabilitiesAndEquityCents)}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUBMODULE 4: TREASURY & PERIOD CLOSE (accounting:periods)             */}
      {/* ===================================================================== */}
      {sub === 'periods' && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-gradient-to-r from-[#A30653] via-[#7c0440] to-[#310264] p-5 text-white shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-widest text-[#FE9A02]">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Treasury Clearing Control &amp; Month-End Period Close
                </div>
                <h1 className="mt-1 font-display text-xl font-extrabold tracking-tight">
                  Suspense Clearing Controls &amp; Fiscal Period Lock Register
                </h1>
                <p className="mt-0.5 text-xs text-white/80">
                  Verify cash floats, uncleared cheques, and unallocated suspense before locking fiscal periods against backdated entries.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {canAdd && (
                  <button
                    type="button"
                    onClick={() => setNewJrnOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#F86805] px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-[#E05C00]"
                  >
                    <Plus className="h-3.5 w-3.5" /> Post Closing Adjustment
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onReload(asOfDate || undefined)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3 py-2 text-xs font-semibold text-white transition hover:bg-white/20"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Refresh
                </button>
              </div>
            </div>
          </div>

          {/* Period & Clearing Only 4-Card KPI Strip */}
          <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Closed &amp; Locked Months</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#A30653]">
                {summary?.closedPeriodsCount || 0}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Protected against backdated edits</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Open Posting Months</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#087F8C]">
                {summary?.openPeriodsCount || 0}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">Active ledger posting windows</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Suspense &amp; Cheques Clearing</div>
              <div className="mt-1 font-mono-num text-xl font-extrabold text-[#F86805]">
                {formatKes(summary?.suspenseAndClearingCents || 0)}
              </div>
              <div className="mt-1 text-[11px] text-[#5B4D72]">GL 1030 Cheques + GL 2200 Suspense</div>
            </div>

            <div className="rounded-2xl border border-[#E6E0F0] bg-white p-4 shadow-2xs">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-[#5B4D72]">Trial Balance Status</div>
              <div className="mt-1.5">
                <Badge tone={tb?.isBalanced ? 'teal' : 'red'}>
                  {tb?.isBalanced ? 'BALANCED' : 'OUT OF BALANCE — BLOCKED'}
                </Badge>
              </div>
              <div className="mt-1.5 text-[11px] text-[#5B4D72]">Each close checks the trial balance at that month-end.</div>
            </div>
          </div>

          {/* Pre-Close Treasury & Suspense Control Panel */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Wallet className="h-4 w-4 text-[#9403AC]" />
                <h2 className="text-sm font-extrabold text-[#310264]">
                  Pre-Close Treasury &amp; Control Account Check (Click Any Control Account to Audit T-Ledger)
                </h2>
              </div>
              <Badge tone="purple">{tb?.asOfDate ? 'Clearing positions at '+tb.asOfDate : 'Current clearing positions'}</Badge>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {[
                { code: '1010', title: 'KCB Operating Bank', amount: summary?.kcbBankCents || 0 },
                { code: '1020', title: 'M-Pesa Paybill Float', amount: summary?.mpesaFloatCents || 0 },
                { code: '1030', title: 'Uncleared Cheques', amount: summary?.unclearedChequesCents ?? 0 },
                { code: '2200', title: 'Unallocated Suspense', amount: summary?.unallocatedSuspenseCents ?? 0 },
                { code: '2130', title: 'Statutory Payroll Tax', amount: summary?.statutoryPayrollLiabilityCents ?? 0 },
              ].map((ctrl) => (
                <button
                  key={ctrl.code}
                  type="button"
                  onClick={() => drillToAccount(ctrl.code)}
                  className="group rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3.5 text-left transition hover:border-[#9403AC] hover:bg-[#FAF5FF]"
                >
                  <div className="flex items-center justify-between text-[10px] font-bold uppercase text-[#5B4D72]">
                    <span>GL {ctrl.code}</span>
                    <ArrowRight className="h-3 w-3 text-[#9403AC] opacity-0 transition group-hover:opacity-100" />
                  </div>
                  <div className="mt-0.5 text-xs font-bold text-[#1A0D2E]">{ctrl.title}</div>
                  <div className="mt-1.5 font-mono-num text-sm font-extrabold text-[#310264]">
                    {formatKes(ctrl.amount)}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Fiscal Period Close Locks Table */}
          <div className="rounded-2xl border border-[#E6E0F0] bg-white p-5 space-y-4">
            <div>
              <h2 className="text-sm font-extrabold text-[#310264]">Accounting Period Close &amp; Backdated Posting Locks</h2>
              <p className="text-xs text-[#5B4D72]">
                Closing a period locks all journal postings for that month at the General Ledger engine level until explicitly reopened with an audit reason.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E6E0F0] bg-[#FAF8FD] text-[10px] uppercase text-[#5B4D72]">
                    <th className="px-3 py-2.5">Period (YYYY-MM)</th>
                    <th className="px-3 py-2.5">Postings</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5">Closed By / At</th>
                    <th className="px-3 py-2.5">Audit Remarks</th>
                    <th className="px-3 py-2.5 text-right">Control Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6E0F0]">
                  {periods.map((p) => (
                    <tr key={p.period_key} className="hover:bg-[#FAF8FD]/60">
                      <td className="px-3 py-3 font-mono-num font-extrabold text-[#310264]">{p.period_key}</td>
                      <td className="px-3 py-3 font-mono-num text-[#5B4D72]">{p.jrn_count ?? 0} vouchers</td>
                      <td className="px-3 py-3">
                        <Badge tone={p.status === 'CLOSED' ? 'magenta' : 'teal'}>
                          {p.status === 'CLOSED' ? <Lock className="h-3 w-3" /> : <LockOpen className="h-3 w-3" />}
                          {p.status}
                        </Badge>
                      </td>
                      <td className="px-3 py-3 text-[11px] text-[#5B4D72]">
                        {p.closed_by ? `${p.closed_by} · ${String(p.closed_at || '').slice(0, 10)}` : 'Open for posting'}
                      </td>
                      <td className="px-3 py-3 text-[11px] text-[#5B4D72]">{p.notes || '—'}</td>
                      <td className="px-3 py-3 text-right">
                        {canApprove ? (
                          p.status === 'OPEN' ? (
                            <button
                              type="button"
                              onClick={() => {
                                setPeriodModal({ periodKey: p.period_key, action: 'CLOSE' });
                                setPeriodNotes('');
                              }}
                              className="inline-flex items-center gap-1 rounded-xl bg-[#310264] px-3 py-1.5 font-semibold text-white hover:bg-[#4A0580]"
                            >
                              <Lock className="h-3 w-3" /> Close &amp; Lock
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setPeriodModal({ periodKey: p.period_key, action: 'REOPEN' });
                                setPeriodNotes('');
                              }}
                              className="inline-flex items-center gap-1 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-3 py-1.5 font-semibold text-[#310264] hover:border-[#9403AC]"
                            >
                              <LockOpen className="h-3 w-3" /> Reopen Period
                            </button>
                          )
                        ) : (
                          <span className="text-[11px] font-semibold text-[#5B4D72]">View Only</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 1: MULTI-LINE BALANCED MANUAL JOURNAL BUILDER                   */}
      {/* ===================================================================== */}
      {newJrnOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">Prepare Balanced Journal for Approval</h3>
              <button type="button" aria-label="Close journal composer" onClick={() => setNewJrnOpen(false)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handlePostMultiLine} className="mt-4 space-y-4 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-bold uppercase text-[#5B4D72] mr-1">Presets:</span>
                {JOURNAL_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.label}
                    type="button"
                    onClick={() => applyTemplate(tpl)}
                    className="rounded-lg border border-[#E6E0F0] bg-[#FAF8FD] px-2.5 py-1 text-[11px] font-semibold text-[#310264] hover:border-[#9403AC]"
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <label className="mb-1 block font-bold text-[#310264]">Journal Description</label>
                  <input
                    required
                    value={jrnDesc}
                    onChange={(e) => setJrnDesc(e.target.value)}
                    placeholder="e.g., Monthly KCB bank charges & M-Pesa float top-up"
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Posting Date</label>
                  <input
                    type="date"
                    required
                    value={jrnPostingDate}
                    onChange={(e) => setJrnPostingDate(e.target.value)}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                </div>
              </div>

              <label className="block font-bold text-[#310264]">Source document reference
                <input required value={sourceReference} onChange={e => setSourceReference(e.target.value)} className="mt-1 w-full rounded-xl border border-[#E6E0F0] px-3 py-2" />
              </label>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-[#310264]">Journal Lines</span>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftLines([...draftLines, { accountCode: '1010', debitKes: 0, creditKes: 0, subledgerRef: '', memo: '' }])
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-[#FAF5FF] px-2.5 py-1 font-semibold text-[#9403AC] hover:bg-[#9403AC] hover:text-white"
                  >
                    <Plus className="h-3 w-3" /> Add Line
                  </button>
                </div>

                {draftLines.map((line, idx) => (
                  <div key={idx} className="grid grid-cols-12 items-center gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-2">
                    <select
                      value={line.accountCode}
                      onChange={(e) => {
                        const next = [...draftLines];
                        next[idx] = { ...line, accountCode: e.target.value };
                        setDraftLines(next);
                      }}
                      className="col-span-4 rounded-lg border border-[#E6E0F0] bg-white px-2 py-1.5 text-[11px]"
                    >
                      {(tb?.accounts || []).map((a) => (
                        <option key={a.code} value={a.code}>{a.code} — {a.name}</option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="Debit KES"
                      value={line.debitKes || ''}
                      onChange={(e) => {
                        const next = [...draftLines];
                        next[idx] = { ...line, debitKes: Number(e.target.value), creditKes: Number(e.target.value) > 0 ? 0 : line.creditKes };
                        setDraftLines(next);
                      }}
                      className="col-span-2 rounded-lg border border-[#E6E0F0] bg-white px-2 py-1.5 font-mono-num"
                    />
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="Credit KES"
                      value={line.creditKes || ''}
                      onChange={(e) => {
                        const next = [...draftLines];
                        next[idx] = { ...line, creditKes: Number(e.target.value), debitKes: Number(e.target.value) > 0 ? 0 : line.debitKes };
                        setDraftLines(next);
                      }}
                      className="col-span-2 rounded-lg border border-[#E6E0F0] bg-white px-2 py-1.5 font-mono-num"
                    />
                    <input
                      placeholder="Subledger Ref"
                      value={line.subledgerRef}
                      onChange={(e) => {
                        const next = [...draftLines];
                        next[idx] = { ...line, subledgerRef: e.target.value };
                        setDraftLines(next);
                      }}
                      className="col-span-3 rounded-lg border border-[#E6E0F0] bg-white px-2 py-1.5"
                    />
                    <div className="col-span-1 text-right">
                      {draftLines.length > 2 && (
                        <button
                          type="button"
                          aria-label={`Remove line ${idx + 1}`}
                          onClick={() => setDraftLines(draftLines.filter((_, i) => i !== idx))}
                          className="text-rose-600 hover:text-rose-800"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] px-4 py-2.5">
                <div className="font-mono-num">
                  Total DR: <strong className="text-[#310264]">KES {draftDebitSum.toLocaleString()}</strong> · Total CR:{' '}
                  <strong className="text-[#087F8C]">KES {draftCreditSum.toLocaleString()}</strong>
                </div>
                <Badge tone={isDraftBalanced ? 'teal' : 'red'}>
                  {isDraftBalanced ? 'BALANCED (DR = CR) ✓' : `OUT OF BALANCE BY KES ${Math.abs(draftDiff).toLocaleString()}`}
                </Badge>
              </div>

              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setNewJrnOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={!sourceReference.trim() || !jrnDesc.trim() || !isDraftBalanced || busyId === 'post-jrn'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">
                  Submit for Approval
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: ADD CUSTOM GL ACCOUNT */}
      {newAcctOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">Add GL Account to Chart of Accounts</h3>
              <button type="button" onClick={() => setNewAcctOpen(false)} aria-label="Close account form" className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleCreateAccount} className="mt-4 space-y-3 text-xs">
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">GL Code</label>
                  <input
                    required
                    aria-label="GL Code" maxLength={20} value={acctForm.code}
                    onChange={(e) => setAcctForm({ ...acctForm, code: e.target.value })}
                    placeholder="e.g., 5040"
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2 font-mono-num"
                  />
                </div>
                <div className="col-span-2">
                  <label className="mb-1 block font-bold text-[#310264]">Account Name</label>
                  <input
                    required
                    aria-label="Account Name" value={acctForm.name}
                    onChange={(e) => setAcctForm({ ...acctForm, name: e.target.value })}
                    placeholder="e.g., Bank Charges & M-Pesa Tariffs"
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Account Type</label>
                  <select
                    aria-label="Account type" value={acctForm.accountType}
                    onChange={(e) => {
                      const t = e.target.value as any;
                      setAcctForm({
                        ...acctForm,
                        accountType: t,
                        normalBalance: t === 'ASSET' || t === 'EXPENSE' ? 'DEBIT' : 'CREDIT',
                      });
                    }}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  >
                    <option value="ASSET">ASSET</option>
                    <option value="LIABILITY">LIABILITY</option>
                    <option value="EQUITY">EQUITY</option>
                    <option value="INCOME">INCOME</option>
                    <option value="EXPENSE">EXPENSE</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block font-bold text-[#310264]">Normal Balance</label>
                  <select
                    aria-label="Normal balance" value={acctForm.normalBalance}
                    onChange={(e) => setAcctForm({ ...acctForm, normalBalance: e.target.value as any })}
                    className="w-full rounded-xl border border-[#E6E0F0] px-3 py-2"
                  >
                    <option value="DEBIT">DEBIT</option>
                    <option value="CREDIT">CREDIT</option>
                  </select>
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setNewAcctOpen(false)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === 'new-acct'} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">
                  {busyId === 'new-acct' ? 'Adding...' : 'Add Account'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 3: COMPENSATING REVERSAL CONFIRMATION */}
      {reverseModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#A30653]">Post Compensating Reversal</h3>
              <button type="button" aria-label="Close reversal" onClick={() => setReverseModal(null)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handleReverseJournal} className="mt-4 space-y-3 text-xs">
              <div className="rounded-xl bg-[#FAF8FD] p-3">
                <div className="font-mono-num font-bold text-[#310264]">{reverseModal.journal_no}</div>
                <div className="text-[#5B4D72]">{reverseModal.description}</div>
              </div>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Audit Reason for Reversal</label>
                <textarea
                  required
                  rows={2}
                  value={reverseReason}
                  onChange={(e) => setReverseReason(e.target.value)}
                  placeholder="e.g., Posted to wrong cost centre; replacing with corrected entry."
                  className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setReverseModal(null)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={!reverseReason.trim() || busyId === reverseModal.id} className="rounded-xl bg-[#A30653] px-4 py-2 font-bold text-white hover:bg-[#820442] disabled:opacity-50">
                  {busyId === reverseModal.id ? 'Reversing...' : 'Confirm Reversal'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: PERIOD CLOSE / REOPEN */}
      {periodModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#E6E0F0] pb-3">
              <h3 className="font-display text-base font-extrabold text-[#310264]">
                {periodModal.action === 'CLOSE' ? `Close & Lock Period ${periodModal.periodKey}` : `Reopen Period ${periodModal.periodKey}`}
              </h3>
              <button type="button" aria-label="Close period decision" onClick={() => setPeriodModal(null)} className="text-[#5B4D72]"><X className="h-4 w-4" /></button>
            </div>
            <form onSubmit={handlePeriodAction} className="mt-4 space-y-3 text-xs">
              <p className="text-[#5B4D72]">
                {periodModal.action === 'CLOSE'
                  ? 'Closing this period snapshots control totals and blocks any backdated journal postings into this month.'
                  : 'Reopening this period allows audit adjustment journals to be posted into this month.'}
              </p>
              <div>
                <label className="mb-1 block font-bold text-[#310264]">Audit Remarks</label>
                <textarea
                  required
                  rows={2}
                  value={periodNotes}
                  onChange={(e) => setPeriodNotes(e.target.value)}
                  placeholder="Enter sign-off or reopening audit remarks..."
                  className="w-full rounded-xl border border-[#E6E0F0] p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setPeriodModal(null)} className="rounded-xl border border-[#E6E0F0] px-4 py-2 font-semibold text-[#5B4D72]">Cancel</button>
                <button type="submit" disabled={busyId === periodModal.periodKey || !periodNotes.trim()} className="rc-btn-primary rounded-xl px-4 py-2 font-bold disabled:opacity-50">
                  {busyId === periodModal.periodKey ? 'Saving...' : `Confirm ${periodModal.action === 'CLOSE' ? 'Lock' : 'Reopen'}`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 5: IN-PLACE T-ACCOUNT LEDGER INSPECTOR (Zero Cross-Submodule Jumps) */}
      {drawerAcctCode && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A0D2E]/50 p-4 backdrop-blur-xs">
          <div className="max-h-[88vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-[#E6E0F0] bg-white p-6 shadow-2xl space-y-4 text-xs">
            <div className="flex items-start justify-between border-b border-[#E6E0F0] pb-3">
              <div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-[#9403AC]">
                  Account T-Ledger · GL {drawerAcctCode}
                </div>
                <h3 className="mt-0.5 font-display text-base font-extrabold text-[#310264]">
                  {ledgerData?.account?.code === drawerAcctCode ? ledgerData.account.name : `Loading ${drawerAcctCode}...`}
                </h3>
                {ledgerData?.account?.code === drawerAcctCode && (
                  <div className="mt-0.5 text-[11px] text-[#5B4D72]">
                    {ledgerData.account.account_type} · Normal Balance: {ledgerData.account.normal_balance}
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label="Close T-Ledger modal"
                onClick={() => setDrawerAcctCode(null)}
                className="text-[#5B4D72] hover:text-[#310264]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {loadingLedger ? (
              <div className="p-8 text-center text-[#5B4D72]">Loading running-balance T-account entries...</div>
            ) : ledgerError ? (
              <p role="alert">{ledgerError}</p>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-3 rounded-xl border border-[#E6E0F0] bg-[#FAF8FD] p-3 font-mono-num">
                  <div>
                    <div className="font-sans text-[10px] text-[#5B4D72]">Total Debits</div>
                    <strong className="text-[#310264]">{formatKes(ledgerData?.totalDebitsCents || 0)}</strong>
                  </div>
                  <div>
                    <div className="font-sans text-[10px] text-[#5B4D72]">Total Credits</div>
                    <strong className="text-[#087F8C]">{formatKes(ledgerData?.totalCreditsCents || 0)}</strong>
                  </div>
                  <div>
                    <div className="font-sans text-[10px] text-[#5B4D72]">Closing Balance</div>
                    <strong className="text-[#9403AC]">{formatKes(ledgerData?.closingBalanceCents || 0)}</strong>
                  </div>
                </div>
                <div className="max-h-96 space-y-2 overflow-y-auto pr-1">
                  {(ledgerData?.entries || []).length === 0 ? (
                    <p className="rounded-xl bg-[#FAF8FD] p-4 text-center text-[#5B4D72]">No postings for this GL account yet.</p>
                  ) : (
                    (ledgerData?.entries || []).map((e: any) => (
                      <div key={e.id} className="rounded-xl border border-[#E6E0F0] p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono-num font-bold text-[#310264]">{e.journal_no} · {e.posting_date}</span>
                          <Badge tone="purple">{e.source_module}</Badge>
                        </div>
                        <div className="mt-1 font-medium text-[#1A0D2E]">{e.journal_description}</div>
                        <div className="break-all text-[10px] text-[#5B4D72]">{e.source_module} · {e.source_event_id}{e.subledger_ref ? ` · ${e.subledger_ref}` : ''}</div>
                        <div className="mt-1.5 flex items-center justify-between font-mono-num text-[11px]">
                          <span>
                            {e.debit_cents > 0 ? <strong className="text-[#310264]">DR {formatKes(e.debit_cents)}</strong> : <strong className="text-[#087F8C]">CR {formatKes(e.credit_cents)}</strong>}
                          </span>
                          <span className="text-[#5B4D72]">
                            Bal: <strong className="text-[#1A0D2E]">{formatKes(e.running_balance_cents)}</strong>
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
