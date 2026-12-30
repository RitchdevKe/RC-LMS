const words = (code: string) => { const text = code.replace(/_/g, ' ').toLowerCase(); return text.charAt(0).toUpperCase() + text.slice(1); };
const DUE_RULES: Record<string, string> = {
  BEFORE_25TH_NEXT_MONTH: 'Due before the 25th', PF_BEFORE_25TH_DAY: 'Due before the 25th', BEFORE_NEXT_PAYROLL: 'Due before next payroll',
  WITHIN_30_DAYS: 'Due in 30 days', EARLIEST_OF_30D_24TH_NEXT_PAYROLL: 'Earliest due date applies',
};
/** Plain words for the rule that set a drawdown's due date. */
export const dueRuleLabel = (code?: string | null) => code ? DUE_RULES[code] ?? words(code) : 'Standard terms';
/** Plain words for how a loan is repaid. */
export const repaymentModeLabel = (code?: string | null) => !code ? '—' : code === 'MANUAL_BANK_MPESA_CHEQUE' ? 'Bank, M-Pesa or cheque' : words(code);
