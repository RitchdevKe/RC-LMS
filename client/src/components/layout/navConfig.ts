import { PortalType } from '../../types';

export interface NavChild {
  id: string;
  label: string;
}

export interface NavModule {
  id: string;
  label: string;
  iconName: string;
  badge?: string;
  children: NavChild[];
}

// Menu placement does not change the permissions enforced by the API.
export function canOpenNav(id: string, allowed: readonly string[]) {
  if (id === 'crm:sales-team') return allowed.includes('affiliates:partners');
  if (id === 'payments:outbound' && allowed.includes('loans:salary-advance')) return true;
  return allowed.includes(id);
}

export const ADMIN_NAV_MODULES: NavModule[] = [
  {
    id: 'dashboard',
    label: 'Dashboard',
    iconName: 'LayoutDashboard',
    children: [
      { id: 'dashboard:overview', label: 'Overview' },
      { id: 'dashboard:quick-stats', label: 'Quick Stats' },
      { id: 'dashboard:quick-search', label: 'Quick Search' },
      { id: 'dashboard:seer-ai', label: 'Seer AI' },
    ],
  },
  {
    id: 'registration',
    label: 'Registration',
    iconName: 'Building2',
    children: [
      { id: 'registration:smes', label: 'SMEs' },
      { id: 'registration:individuals', label: 'Individuals' },
      { id: 'registration:branches', label: 'Branches' },
      { id: 'registration:customer360', label: 'Customer 360' },
      { id: 'kyc:verification', label: 'Verification' },
      { id: 'kyc:documents', label: 'Documents' },
      { id: 'kyc:compliance', label: 'Compliance' },
    ],
  },
  {
    id: 'crm',
    label: 'CRM',
    iconName: 'Handshake',
    children: [
      { id: 'crm:sales-team', label: 'Sales Team' },
      { id: 'crm:leads', label: 'Leads' },
      { id: 'crm:campaigns', label: 'Campaigns' },
      { id: 'crm:opportunities', label: 'Opportunities' },
      { id: 'crm:timeline', label: 'Timeline' },
    ],
  },
  {
    id: 'credit',
    label: 'Credit',
    iconName: 'Scale',
    children: [
      { id: 'credit:applications', label: 'Assessments' },
      { id: 'credit:affordability', label: 'Risk Scoring' },
      { id: 'credit:decisions', label: 'Committee' },
      { id: 'credit:products', label: 'Products' },
    ],
  },
  {
    id: 'loans',
    label: 'Facilities',
    iconName: 'Landmark',
    children: [
      { id: 'loans:register', label: 'Register' },
      { id: 'loans:salary-advance', label: 'Salary Advance' },
      { id: 'loans:payroll-financing', label: 'Payroll Credit' },
      { id: 'loans:working-capital', label: 'Working Capital' },
      { id: 'loans:digital-infra', label: 'Digital Infra' },
    ],
  },
  {
    id: 'payroll',
    label: 'External Payroll',
    iconName: 'Users',
    children: [
      { id: 'payroll:batches', label: 'Batches' },
      { id: 'payroll:maturity', label: 'Maturities' },
      { id: 'payroll:rosters', label: 'Rosters' },
    ],
  },
  {
    id: 'payments',
    label: 'Payments',
    iconName: 'ArrowLeftRight',
    children: [
      { id: 'payments:inbound', label: 'Inbound' },
      { id: 'payments:outbound', label: 'Outbound' },
      { id: 'payments:invoices', label: 'Invoices' },
      { id: 'payments:reconciliations', label: 'Reconciliations' },
      { id: 'payments:commissions', label: 'Commissions' },
    ],
  },
  {
    id: 'collections',
    label: 'Collections',
    iconName: 'AlertTriangle',
    children: [
      { id: 'collections:arrears', label: 'Arrears & PAR' },
      { id: 'collections:ptp', label: 'Promises to Pay' },
      { id: 'collections:employer-followups', label: 'Employer Follow-ups' },
      { id: 'collections:legal', label: 'Legal, CRB & Write-Offs' },
    ],
  },
  {
    id: 'operations',
    label: 'Operations',
    iconName: 'GitBranch',
    children: [
      { id: 'operations:queues', label: 'Work Queues & SLA' },
      { id: 'operations:approvals', label: 'Approvals (4-Eyes)' },
      { id: 'operations:exceptions', label: 'Exceptions & Retries' },
      { id: 'operations:controls', label: 'Controls & EOD Runbook' },
    ],
  },
  {
    id: 'assets',
    label: 'Collateral',
    iconName: 'Server',
    children: [
      { id: 'assets:registry', label: 'Collateral Register' },
      { id: 'assets:coverage', label: 'Facility Coverage & LTV' },
      { id: 'assets:compliance', label: 'Perfection, MPSR & Insurance' },
    ],
  },
  {
    id: 'accounting',
    label: 'Accounting',
    iconName: 'BookOpen',
    children: [
      { id: 'accounting:trial-balance', label: 'Trial Balance & COA' },
      { id: 'accounting:journals', label: 'Journals & Adjustments' },
      { id: 'accounting:statements', label: 'P&L & Balance Sheet' },
      { id: 'accounting:periods', label: 'Treasury & Period Close' },
    ],
  },
  {
    id: 'hr',
    label: 'Internal Payroll',
    iconName: 'Briefcase',
    children: [
      { id: 'hr:staff', label: 'Staff & Compensation' },
      { id: 'hr:advances', label: 'Staff Advances (0% Fee)' },
      { id: 'hr:payroll', label: 'Payroll Runs & Payslips' },
      { id: 'hr:statutory', label: 'Statutory & Tax (KRA/SHIF)' },
    ],
  },
  {
    id: 'affiliates',
    label: 'Affiliates',
    iconName: 'Award',
    children: [
      { id: 'affiliates:partners', label: 'Partners & Leaderboard' },
      { id: 'affiliates:referrals', label: 'Referrals & Year-1 Window' },
      { id: 'affiliates:commissions', label: 'Commissions & Payouts' },
    ],
  },
  {
    id: 'support',
    label: 'Support',
    iconName: 'LifeBuoy',
    children: [
      { id: 'support:cases', label: 'Cases' },
      { id: 'support:communications', label: 'Communications' },
      { id: 'support:tasks', label: 'Tasks' },
    ],
  },
  {
    id: 'reports',
    label: 'Reports',
    iconName: 'BarChart3',
    children: [
      { id: 'reports:portfolio', label: 'Executive & Portfolio' },
      { id: 'reports:risk-payroll', label: 'Payroll & Credit Risk' },
      { id: 'reports:treasury-compliance', label: 'Treasury, Tax & Compliance' },
      { id: 'reports:archive', label: 'Custom Builder & Archive' },
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    iconName: 'Settings',
    children: [
      { id: 'settings:profile', label: 'Profile' },
      { id: 'settings:roles', label: 'Roles' },
      { id: 'settings:permissions', label: 'Permissions' },
      { id: 'settings:approvals', label: 'Approval Rules' },
      { id: 'settings:widgets', label: 'Widgets' },
      { id: 'settings:rates-rules', label: 'Rates & Rules' },
      { id: 'settings:constants', label: 'Constants' },
      { id: 'settings:audit-trail', label: 'Audit Trail' },
    ],
  },
  {
    id: 'testing-dashboard',
    label: 'Testing Dashboard',
    iconName: 'Smartphone',
    children: [
      { id: 'testing-dashboard:preview', label: 'Portal Preview' },
    ],
  },
];

export const PORTAL_NAVS: Record<Exclude<PortalType, 'ADMIN'>, NavModule[]> = {
  CLIENT: [
    {
      id: 'client-dash',
      label: 'Dashboard',
      iconName: 'LayoutDashboard',
      children: [
        { id: 'client:dashboard', label: 'Overview' },
        { id: 'client:analytics', label: 'Analytics' },
      ],
    },
    {
      id: 'client-scoring-mod',
      label: 'Credit Scoring',
      iconName: 'Scale',
      children: [
        { id: 'client:ai-scoring', label: 'AI Assessment' },
        { id: 'client:scoring-history', label: 'Score History' },
      ],
    },
    {
      id: 'client-split-mod',
      label: 'Split Payments',
      iconName: 'GitBranch',
      children: [
        { id: 'client:split-setup', label: 'Paybill & APIs' },
        { id: 'client:split-ledger', label: 'Daily Deductions' },
      ],
    },
    {
      id: 'client-products',
      label: 'Products',
      iconName: 'Layers',
      children: [
        { id: 'client:products', label: 'Catalogue' },
        { id: 'client:apply', label: 'Apply Now' },
        { id: 'client:applications', label: 'Applications' },
      ],
    },
    {
      id: 'client-lending',
      label: 'Facilities',
      iconName: 'Landmark',
      children: [
        { id: 'client:facilities', label: 'Active Loans' },
        { id: 'client:schedules', label: 'Schedules' },
      ],
    },
    {
      id: 'client-payments',
      label: 'Payments',
      iconName: 'ArrowLeftRight',
      children: [
        { id: 'client:pay', label: 'Make Payment' },
        { id: 'client:receipts', label: 'Receipts' },
      ],
    },
    {
      id: 'client-kyc-mod',
      label: 'KYC & Docs',
      iconName: 'ShieldCheck',
      children: [
        { id: 'client:kyc', label: 'Profile KYC' },
        { id: 'client:documents', label: 'Documents' },
      ],
    },
    {
      id: 'client-contracts-mod',
      label: 'Contracts',
      iconName: 'BookOpen',
      children: [{ id: 'client:contracts', label: 'Agreements' }],
    },
    {
      id: 'client-team-mod',
      label: 'Team & Users',
      iconName: 'Users',
      children: [{ id: 'client:team', label: 'Users & Roles' }],
    },
    {
      id: 'client-support-mod',
      label: 'Support',
      iconName: 'LifeBuoy',
      children: [{ id: 'client:support', label: 'Help Desk' }],
    },
  ],
  SME: [
    {
      id: 'sme-dash',
      label: 'Dashboard',
      iconName: 'LayoutDashboard',
      children: [
        { id: 'sme:dashboard', label: 'Overview' },
        { id: 'sme:analytics', label: 'Analytics' },
      ],
    },
    {
      id: 'sme-workforce',
      label: 'Workforce',
      iconName: 'Users',
      children: [
        { id: 'sme:roster', label: 'Roster' },
        { id: 'sme:roster-upload', label: 'Monthly roll call' },
        { id: 'sme:roster-history', label: 'Snapshots' },
      ],
    },
    {
      id: 'sme-payroll-mod',
      label: 'Payroll',
      iconName: 'Wallet',
      children: [
        { id: 'sme:payroll-prepare', label: 'New Batch' },
        { id: 'sme:payroll', label: 'Batches' },
      ],
    },
    {
      id: 'sme-sa-mod',
      label: 'Advances',
      iconName: 'Briefcase',
      children: [
        { id: 'sme:sa-ledger', label: 'SA Ledger' },
        { id: 'sme:sa-remit', label: 'Remittances' },
      ],
    },
    {
      id: 'sme-credit',
      label: 'Facilities',
      iconName: 'Landmark',
      children: [
        { id: 'sme:facilities', label: 'Credit Lines' },
        { id: 'sme:apply', label: 'Apply Credit' },
      ],
    },
    {
      id: 'sme-repayments-mod',
      label: 'Repayments',
      iconName: 'ArrowLeftRight',
      children: [
        { id: 'sme:repayments', label: 'Pay Now' },
        { id: 'sme:receipts', label: 'Receipts' },
      ],
    },
    {
      id: 'sme-collateral-mod',
      label: 'Collateral',
      iconName: 'Server',
      children: [{ id: 'sme:assets', label: 'Assets & Rights' }],
    },
    {
      id: 'sme-docs-mod',
      label: 'Documents',
      iconName: 'ShieldCheck',
      children: [{ id: 'sme:kyb', label: 'KYB & Contracts' }],
    },
    {
      id: 'sme-org-mod',
      label: 'Company',
      iconName: 'Building2',
      children: [
        { id: 'sme:team', label: 'Team & Roles' },
        { id: 'sme:branches', label: 'Branches' },
        { id: 'sme:support', label: 'Support' },
      ],
    },
  ],
  EMPLOYEE: [
    {
      id: 'emp-dash',
      label: 'Dashboard',
      iconName: 'LayoutDashboard',
      children: [{ id: 'employee:dashboard', label: 'Overview' }],
    },
    {
      id: 'emp-adv',
      label: 'Advances',
      iconName: 'Wallet',
      children: [
        { id: 'employee:eligibility', label: 'Request Now' },
        { id: 'employee:calculator', label: '1/3 Calculator' },
      ],
    },
    {
      id: 'emp-ussd',
      label: 'USSD',
      iconName: 'Smartphone',
      children: [{ id: 'employee:ussd', label: 'Dial *658*3#' }],
    },
    {
      id: 'emp-records',
      label: 'History',
      iconName: 'Landmark',
      children: [
        { id: 'employee:history', label: 'My Advances' },
        { id: 'employee:statements', label: 'Statements' },
      ],
    },
    {
      id: 'emp-profile',
      label: 'Profile',
      iconName: 'Users',
      children: [
        { id: 'employee:profile', label: 'Employment' },
        { id: 'employee:snapshots', label: 'Salary Log' },
      ],
    },
    {
      id: 'emp-security',
      label: 'Security',
      iconName: 'ShieldCheck',
      children: [{ id: 'employee:security', label: 'OTP & Access' }],
    },
    {
      id: 'emp-support',
      label: 'Support',
      iconName: 'LifeBuoy',
      children: [{ id: 'employee:support', label: 'Help & FAQs' }],
    },
  ],
  AFFILIATE: [
    {
      id: 'aff-home',
      label: 'Affiliates',
      iconName: 'Award',
      children: [
        { id: 'affiliate:dashboard', label: 'Overview' },
        { id: 'affiliate:referrals', label: 'Referrals' },
        { id: 'affiliate:commissions', label: 'Commissions' },
      ],
    },
  ],
};
