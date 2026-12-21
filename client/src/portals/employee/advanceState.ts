export type Eligibility = {
  eligible: boolean;
  reasons: string[];
  employeeName: string;
  employeeStatus: string;
  smeName: string;
  employerActive: boolean;
  rosterApproved: boolean;
  productActive: boolean;
  payoutReady: boolean;
  payoutChannel: string;
  snapshotId: string | null;
  periodLabel: string | null;
  currentPeriod: string;
  netSalaryCents: number;
  availableLimitCents: number;
  salaryLimitCents: number;
  minimumRequestCents: number;
  maximumRequestCents: number;
  tierCents: number[];
  feeBps: number;
  withinWindow: boolean;
  windowStartDay: number;
  windowEndDay: number;
  currentDayOfMonth: number;
  permitUser?: string;
};

export function monthLabel(period: string | null) {
  if (!period || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return period || 'Unconfirmed period';
  return new Date(period + '-01T00:00:00Z').toLocaleDateString('en-KE', {timeZone:'UTC', month:'long', year:'numeric'});
}

function nextWindow(e: Eligibility) {
  const [year, month] = e.currentPeriod.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1 + Number(e.currentDayOfMonth > e.windowEndDay), e.windowStartDay));
  return date.toLocaleDateString('en-GB', {timeZone:'UTC', day:'numeric', month:'long', year:'numeric'});
}

// The server decides eligibility. These descriptions only explain the next step.
export function requestState(e: Eligibility, ready: boolean, failed: boolean, preview?: boolean) {
  const blocked = (title: string, detail: string, action: string, route: string) =>
    ({open:false, title, detail, action, route});
  if (failed) return blocked('Refresh needed', 'We could not check the latest payroll and limit.', 'Retry', 'retry');
  if (!ready) return blocked('Checking availability', 'Updating your payroll and limit…', '', '');
  if (preview) return blocked('Read-only preview', 'Only the employee can request an advance from their own account.', '', '');
  if (e.eligible && e.tierCents.length) return {
    open:true, title:'Available', detail:'Choose a permitted amount to review your payout.', action:'Request advance', route:'employee:eligibility'
  };
  const reasons = e.reasons.filter(r=>!r.startsWith('This payroll exception') && !r.startsWith('Salary Advance window'));
  const reason = reasons[0];
  if (!e.employerActive || !e.productActive)
    return blocked('Programme unavailable', reason || 'Ask your employer to check enrolment.', 'Get help', 'employee:support');
  if (!e.snapshotId || !e.rosterApproved || e.employeeStatus !== 'ACTIVE')
    return blocked('Check payroll', reason || 'Ask Payroll to confirm your monthly roster and net salary.', 'View salary source', 'employee:profile');
  if (!e.payoutReady)
    return blocked('Check payout details', 'Ask Payroll to confirm your advance payout details.', 'View profile', 'employee:profile');
  if (!e.feeBps) return blocked('Employer rate missing','Ask MKASH to approve your company’s salary advance fee.','Get help','employee:support');
  if (reasons.some(r=>/expired|pricing changed/.test(r)))
    return blocked('Approval needs review', reason, 'Get help', 'employee:support');
  if (/manual salary advance limit|below KES 10,000|confirm the salary advance fee/.test(reason||''))
    return blocked('Check your limit', reason, 'Get help', 'employee:support');
  if (!e.tierCents.length || e.availableLimitCents <= 0)
    return blocked('No available amount', reason || 'Your remaining limit is below the permitted amounts.', 'View deductions', 'employee:history');
  if (!e.withinWindow)
    return blocked('Window closed', 'The next request window opens on ' + nextWindow(e) + ', Nairobi time.', 'View salary source', 'employee:profile');
  if ((e.permitUser || e.reasons.some(r=>r.startsWith('This payroll exception'))) && !reason)
    return blocked('Registered phone only', 'Dial *658*3# from your registered M-Pesa number. This approval applies only to handset requests.', 'USSD instructions', 'employee:ussd');
  return blocked('Request unavailable', reason || e.reasons[0] || 'Check your eligibility with MKASH.', 'Get help', 'employee:support');
}

export type RequestState = ReturnType<typeof requestState>;

export function statusLabel(status: string) {
  const names: Record<string,string> = {
    REQUESTED:'Payout pending', DISBURSED:'Paid out', EMPLOYER_OVERDUE:'Employer repayment overdue',
    SETTLED_BY_PAYROLL_NETTING:'Repaid through payroll', SETTLED_BY_EMPLOYER_REMITTANCE:'Repaid by employer',
    FAILED:'Payout failed',
  };
  return names[status] || status.replaceAll('_',' ').toLowerCase();
}
