import type { UserCapabilities } from './rbac.js';

type Action = Exclude<keyof UserCapabilities, 'canView'>;

/**
 * What can be switched on or off inside each submodule. A key is `submodule#action`, stored in role_permissions
 * beside the submodule IDs. Every entry must match an action the API checks for that submodule (see access.test.ts).
 * Roles, access and constants are missing on purpose: only a Super Admin may change those.
 */
const ACTIONS: Record<string, Partial<Record<Action, string>>> = {
  'registration:smes': { canAdd: 'Register companies', canEdit: 'Edit companies', canDelete: 'Close companies, remove branches', canApprove: 'Verify companies' },
  'registration:individuals': { canAdd: 'Register individuals', canEdit: 'Edit individuals', canApprove: 'Verify individuals' },
  'registration:branches': { canAdd: 'Add branches and directors', canEdit: 'Edit branches and directors', canDelete: 'Remove branches and directors' },
  'registration:customer360': { canAdd: 'Upload documents', canEdit: 'Edit customer details', canApprove: 'Verify customers and documents' },
  'kyc:verification': { canAdd: 'Upload documents', canEdit: 'Edit customer details', canApprove: 'Verify customers' },
  'kyc:documents': { canAdd: 'Upload documents', canApprove: 'Verify documents' },
  'kyc:compliance': { canApprove: 'Run external checks' },
  'crm:enquiries': { canAdd: 'Add enquiries and prepare registrations', canEdit: 'Update enquiries', canApprove: 'Approve registrations', canDelete: 'Delete enquiries' },
  'crm:leads': { canAdd: 'Add and promote leads', canEdit: 'Update leads' },
  'crm:campaigns': { canAdd: 'Create campaigns', canEdit: 'Change campaign status' },
  'crm:opportunities': { canAdd: 'Add opportunities', canEdit: 'Update opportunities', canApprove: 'Convert to customer' },
  'crm:timeline': { canAdd: 'Log activities', canEdit: 'Update activities' },
  'credit:applications': { canAdd: 'Create applications', canEdit: 'Update assessments', canDelete: 'Remove documents' },
  'credit:affordability': { canEdit: 'Score and override', canDelete: 'Remove documents' },
  'credit:decisions': { canApprove: 'Approve or decline loans' },
  'credit:products': { canAdd: 'Register products', canEdit: 'Edit products', canDelete: 'Delete products', canApprove: 'Approve pricing changes' },
  'loans:register': { canPay: 'Pay out and record repayments', canApprove: 'Restructure, approve repayments' },
  'loans:salary-advance': { canPay: 'Record employer remittances', canApprove: 'Approve repayments' },
  'loans:payroll-financing': { canPay: 'Record repayments', canApprove: 'Restructure, approve repayments' },
  'loans:working-capital': { canPay: 'Pay out and record repayments', canApprove: 'Restructure, approve repayments' },
  'loans:digital-infra': { canPay: 'Pay out and record repayments', canApprove: 'Restructure, approve repayments' },
  'payroll:maturity': { canPay: 'Record repayments' },
  'payroll:batches': { canAdd: 'Create batches', canEdit: 'Edit prepared batch payment details', canApprove: 'Approve and release batches', canPay: 'Record employer remittances' },
  'payroll:rosters': { canAdd: 'Add employees to drafts', canEdit: 'Prepare roster drafts', canApprove: 'Approve roll calls', canPay: 'Sign late payroll payout terms' },
  'payments:inbound': { canPay: 'Record payments', canEdit: 'Match paybill payments', canApprove: 'Approve repayments and cheques' },
  'payments:outbound': { canPay: 'Send and retry payouts' },
  'payments:invoices': { canAdd: 'Create invoices', canEdit: 'Update and share invoices', canPay: 'Record invoice payments', canApprove: 'Approve write-offs' },
  'payments:reconciliations': { canImport: 'Import statements', canResolve: 'Match and resolve entries', canEdit: 'Query M-Pesa records', canPay: 'Allocate paybill payments', canApprove: 'Clear cheques' },
  'payments:commissions': { canEdit: 'Change commission rates', canApprove: 'Approve commissions', canPay: 'Pay commissions' },
  'collections:arrears': { canAdd: 'Log actions and promises', canEdit: 'Update cases', canPay: 'Collect payments', canApprove: 'Record defaults' },
  'collections:employer-followups': { canAdd: 'Log follow-ups', canPay: 'Record remittances', canApprove: 'Approve write-offs' },
  'collections:ptp': { canAdd: 'Record promises', canEdit: 'Update promises', canPay: 'Send M-Pesa prompts' },
  'collections:legal': { canAdd: 'Log legal actions', canEdit: 'Update legal cases', canApprove: 'Provision and write off' },
  'operations:queues': { canAdd: 'Create work items', canEdit: 'Update work items', canResolve: 'Resolve work items' },
  'operations:approvals': { canApprove: 'Decide approvals' },
  'operations:exceptions': { canAdd: 'Raise exceptions', canResolve: 'Resolve exceptions' },
  'operations:controls': { canAdd: 'Create work items', canApprove: 'Sign off the day' },
  'assets:registry': { canAdd: 'Register assets', canEdit: 'Edit, inspect and release', canApprove: 'Approve revaluations and overrides' },
  'assets:coverage': { canAdd: 'Register assets', canEdit: 'Revalue and insure', canApprove: 'Approve revaluations and overrides' },
  'assets:compliance': { canEdit: 'Update perfection records' },
  'accounting:trial-balance': { canAdd: 'Add accounts' },
  'accounting:journals': { canAdd: 'Submit journals', canApprove: 'Approve and reverse journals' },
  'accounting:periods': { canAdd: 'Submit journals', canApprove: 'Close periods' },
  'hr:staff': { canAdd: 'Add staff', canEdit: 'Edit staff', canApprove: 'Approve staff changes', canPay: 'Pay staff advances' },
  'hr:advances': { canPay: 'Pay staff advances' },
  'hr:payroll': { canApprove: 'Run payroll', canPay: 'Pay salaries' },
  'hr:statutory': { canPay: 'Pay statutory remittances' },
  'affiliates:partners': { canAdd: 'Register partners', canEdit: 'Edit partners and rates', canApprove: 'Approve partner changes' },
  'affiliates:referrals': { canAdd: 'Log referrals', canApprove: 'Approve referrals' },
  'affiliates:commissions': { canApprove: 'Approve commissions', canPay: 'Pay commissions' },
  'support:cases': { canAdd: 'Open cases', canEdit: 'Reply and update cases', canResolve: 'Resolve cases' },
  'support:communications': { canAdd: 'Send messages', canApprove: 'Approve bulk messages' },
  'support:tasks': { canAdd: 'Create tasks', canEdit: 'Update tasks' },
  'reports:portfolio': { canAdd: 'Generate reports' },
  'reports:risk-payroll': { canAdd: 'Generate reports' },
  'reports:treasury-compliance': { canAdd: 'Generate reports' },
  'reports:archive': { canAdd: 'Generate and schedule reports', canEdit: 'Run and edit schedules' },
  'settings:profile': { canEdit: 'Edit company profile' },
  'settings:rates-rules': { canAdd: 'Add partner rates', canEdit: 'Change rates', canDelete: 'Remove partner rates', canApprove: 'Approve rate changes' },
};

/** Dashboard cards, stored per role in role_widgets and per person in role_permissions. */
const CARDS: Record<string, string> = {
  wgt_core_kpis: 'Key figures',
  wgt_disbursement_velocity: 'Disbursement chart',
  wgt_product_mix: 'Product mix',
  wgt_par_funnel: 'Arrears ageing',
  wgt_4eyes_approvals: 'Priority actions',
};
const CARD_PREFIX = 'dashboard:overview#';

export interface Feature { key: string; submoduleId: string; label: string; capability?: Action; widget?: string }
export const FEATURES: Feature[] = [
  ...Object.entries(CARDS).map(([widget, label]) => ({ key: CARD_PREFIX + widget, submoduleId: 'dashboard:overview', label, widget })),
  ...Object.entries(ACTIONS).flatMap(([submoduleId, actions]) => (Object.entries(actions) as Array<[Action, string]>)
    .map(([capability, label]) => ({ key: `${submoduleId}#${capability}`, submoduleId, label, capability }))),
];
export const FEATURE_BY_KEY = new Map(FEATURES.map((f) => [f.key, f]));
export const isFeatureKey = (id: string) => id.includes('#');
