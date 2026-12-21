import { PortalType } from '../../types';

// A submodule that lives inside another one. It keeps its own permission ID.
export interface NavTab {
  id: string;
  label: string;
  /** Module key its permission is stored under, when it differs from the menu it appears in. */
  moduleKey?: string;
  /** Shown as part of the main screen rather than as a separate tab. */
  inline?: boolean;
}

export interface NavChild {
  id: string;
  label: string;
  /** Module key its permission is stored under, when it differs from the menu it appears in. */
  moduleKey?: string;
  /** Tab name for the main screen when the submodule has tabs. */
  tabLabel?: string;
  tabs?: NavTab[];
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
  if (id === 'affiliates:commissions' && allowed.includes('payments:commissions')) return true;
  return allowed.includes(id);
}

/** Tabs of a submodule this user may open, the main screen first. */
export function openTabs(child: NavChild, allowed?: readonly string[]): NavTab[] {
  const all: NavTab[] = [{ id: child.id, label: child.tabLabel || child.label }, ...(child.tabs || [])];
  return allowed?.length ? all.filter((tab) => canOpenNav(tab.id, allowed)) : all;
}

/** Tabs to offer beside the open screen; empty when there is nothing to switch to. */
export function siblingTabs(activeNav: string, allowed?: readonly string[]): NavTab[] {
  const child = ADMIN_NAV_MODULES.flatMap((m) => m.children)
    .find((c) => c.id === activeNav || c.tabs?.some((tab) => tab.id === activeNav));
  if (!child) return [];
  const open = openTabs(child, allowed);
  const tabs = open[0]?.id === child.id ? open.filter((tab) => !tab.inline) : open;
  return tabs.length > 1 ? tabs : [];
}

export const ADMIN_NAV_MODULES: NavModule[] = [
  {
    id: 'dashboard',
    label: 'Dashboard',
    iconName: 'LayoutDashboard',
    children: [
      {
        id: 'dashboard:overview',
        label: 'Overview',
        tabs: [
          { id: 'dashboard:quick-stats', label: 'Quick Stats', inline: true },
          { id: 'dashboard:quick-search', label: 'Quick Search', inline: true },
        ],
      },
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
      {
        id: 'kyc:verification',
        label: 'Verification',
        tabLabel: 'Customers',
        tabs: [{ id: 'kyc:documents', label: 'Documents' }],
      },
      { id: 'kyc:compliance', label: 'Compliance' },
    ],
  },
  {
    id: 'crm',
    label: 'CRM',
    iconName: 'Handshake',
    children: [
      { id: 'crm:sales-team', label: 'Sales Team' },
      { id: 'crm:enquiries', label: 'Enquiries' },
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
      {
        id: 'credit:applications',
        label: 'Assessments',
        tabLabel: 'Applications',
        tabs: [
          { id: 'credit:affordability', label: 'Risk Scoring' },
          { id: 'credit:decisions', label: 'Committee' },
        ],
      },
      {
        id: 'credit:products',
        label: 'Products',
        tabLabel: 'Products',
        tabs: [{ id: 'loans:register', label: 'Loan Register', moduleKey: 'loans' }],
      },
      { id: 'loans:salary-advance', label: 'Salary Advance', moduleKey: 'loans' },
      {
        id: 'loans:payroll-financing',
        label: 'Payroll Credit',
        moduleKey: 'loans',
        tabLabel: 'Facilities',
        tabs: [{ id: 'payroll:maturity', label: 'Maturities', moduleKey: 'payroll' }],
      },
      { id: 'loans:working-capital', label: 'Working Capital', moduleKey: 'loans' },
      { id: 'loans:digital-infra', label: 'Digital Infra', moduleKey: 'loans' },
    ],
  },
  {
    id: 'payroll',
    label: 'External Payroll',
    iconName: 'Users',
    children: [
      { id: 'payroll:batches', label: 'Batches' },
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
    ],
  },
  {
    id: 'collections',
    label: 'Collections',
    iconName: 'AlertTriangle',
    children: [
      {
        id: 'collections:arrears',
        label: 'Arrears',
        tabLabel: 'Facilities',
        tabs: [{ id: 'collections:employer-followups', label: 'Employers' }],
      },
      { id: 'collections:ptp', label: 'Promises' },
      { id: 'collections:legal', label: 'Legal Recovery' },
    ],
  },
  {
    id: 'operations',
    label: 'Operations',
    iconName: 'GitBranch',
    children: [
      {
        id: 'operations:queues',
        label: 'Work Queues',
        tabLabel: 'Queues',
        tabs: [{ id: 'support:tasks', label: 'Support Tasks', moduleKey: 'support' }],
      },
      { id: 'operations:approvals', label: 'Approvals' },
      { id: 'operations:exceptions', label: 'Exceptions' },
      { id: 'operations:controls', label: 'End of Day' },
    ],
  },
  {
    id: 'assets',
    label: 'Collateral',
    iconName: 'Server',
    children: [
      {
        id: 'assets:registry',
        label: 'Register',
        tabLabel: 'Assets',
        tabs: [{ id: 'assets:coverage', label: 'Coverage' }],
      },
      { id: 'assets:compliance', label: 'Perfection' },
    ],
  },
  {
    id: 'accounting',
    label: 'Accounting',
    iconName: 'BookOpen',
    children: [
      { id: 'accounting:trial-balance', label: 'Trial Balance' },
      { id: 'accounting:journals', label: 'Journals' },
      { id: 'accounting:statements', label: 'Statements' },
      { id: 'accounting:periods', label: 'Period Close' },
    ],
  },
  {
    id: 'hr',
    label: 'Internal Payroll',
    iconName: 'Briefcase',
    children: [
      { id: 'hr:staff', label: 'Staff' },
      { id: 'hr:advances', label: 'Advances' },
      { id: 'hr:payroll', label: 'Payroll Runs' },
      { id: 'hr:statutory', label: 'Statutory' },
    ],
  },
  {
    id: 'affiliates',
    label: 'Affiliates',
    iconName: 'Award',
    children: [
      { id: 'affiliates:partners', label: 'Partners' },
      { id: 'affiliates:referrals', label: 'Referrals' },
      {
        id: 'affiliates:commissions',
        label: 'Commissions',
        tabLabel: 'Ledger',
        tabs: [{ id: 'payments:commissions', label: 'By Salesperson', moduleKey: 'payments' }],
      },
    ],
  },
  {
    id: 'support',
    label: 'Support',
    iconName: 'LifeBuoy',
    children: [
      { id: 'support:cases', label: 'Cases' },
      { id: 'support:communications', label: 'Messages' },
    ],
  },
  {
    id: 'reports',
    label: 'Reports',
    iconName: 'BarChart3',
    children: [
      { id: 'reports:portfolio', label: 'Portfolio' },
      { id: 'reports:risk-payroll', label: 'Risk' },
      { id: 'reports:treasury-compliance', label: 'Compliance' },
      { id: 'reports:archive', label: 'Archive' },
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    iconName: 'Settings',
    children: [
      { id: 'settings:profile', label: 'Profile' },
      {
        id: 'settings:roles',
        label: 'Roles',
      },
      { id: 'settings:approvals', label: 'Approval Rules' },
      { id: 'settings:widgets', label: 'Widgets', tabs: [{ id: 'settings:permissions', label: 'Permissions', inline: true }] },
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
        { id: 'sme:roster', label: 'Roster', tabs: [{ id: 'sme:roster-history', label: 'History', inline: true }] },
        { id: 'sme:roster-upload', label: 'Monthly roll call' },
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
      children: [{ id: 'employee:eligibility', label: 'Request Now' }],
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
      children: [{ id: 'employee:history', label: 'My Advances' }],
    },
    {
      id: 'emp-profile',
      label: 'Profile',
      iconName: 'Users',
      children: [{ id: 'employee:profile', label: 'Employment' }],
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
