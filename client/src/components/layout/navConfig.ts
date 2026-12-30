import { PortalType } from '../../types';

// A submodule that lives inside another one. It keeps its own permission ID.
export interface NavTab {
  id: string;
  label: string;
  /** Module key its permission is stored under, when it differs from the menu it appears in. */
  moduleKey?: string;
  /** Screen that already shows or opens this one, so it needs no tab beside that screen. */
  partOf?: string;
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

/** Tabs to show for these screens: leaves out any that another open screen already contains. */
function visibleTabs(open: NavTab[]): NavTab[] {
  const tabs = open.filter((tab) => !tab.partOf || !open.some((other) => other.id === tab.partOf));
  return tabs.length > 1 ? tabs : [];
}

/** Tabs of a whole menu area, for the portals whose sidebar lists areas only. */
export function moduleTabs(module?: NavModule): NavTab[] {
  return module ? visibleTabs(module.children.flatMap((child) => openTabs(child))) : [];
}

/** Whether this tab is the open screen, or contains it. */
export function isOpenTab(tab: NavTab, activeNav: string, tabs: NavTab[]): boolean {
  if (tab.id === activeNav) return true;
  if (tabs.some((other) => other.id === activeNav)) return false;
  const all = [...ADMIN_NAV_MODULES, ...Object.values(PORTAL_NAVS).flat()].flatMap((m) => m.children).flatMap((c) => c.tabs || []);
  return all.some((other) => other.id === activeNav && other.partOf === tab.id);
}

/** Tabs to offer beside the open screen; empty when there is nothing to switch to. */
export function siblingTabs(activeNav: string, allowed?: readonly string[]): NavTab[] {
  const child = ADMIN_NAV_MODULES.flatMap((m) => m.children)
    .find((c) => c.id === activeNav || c.tabs?.some((tab) => tab.id === activeNav));
  return child ? visibleTabs(openTabs(child, allowed)) : [];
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
          { id: 'dashboard:quick-stats', label: 'Quick Stats', partOf: 'dashboard:overview' },
        ],
      },
      { id: 'dashboard:quick-search', label: 'Quick Search' },
      { id: 'dashboard:seer-ai', label: 'Seer AI' },
    ],
  },
  {
    id: 'registration',
    label: 'Registration',
    iconName: 'Building2',
    children: [
      {
        id: 'registration:smes',
        label: 'SMEs',
        tabLabel: 'Companies',
        tabs: [
          { id: 'registration:branches', label: 'Sites & Directors' },
          { id: 'registration:customer360', label: 'Customer 360' },
        ],
      },
      { id: 'registration:individuals', label: 'Individuals' },
      {
        id: 'kyc:verification',
        label: 'Verification',
        tabLabel: 'Customers',
        tabs: [
          { id: 'kyc:documents', label: 'Documents' },
          { id: 'kyc:compliance', label: 'Compliance' },
        ],
      },
    ],
  },
  {
    id: 'crm',
    label: 'CRM',
    iconName: 'Handshake',
    children: [
      {
        id: 'crm:leads',
        label: 'Leads',
        tabs: [
          { id: 'crm:enquiries', label: 'Enquiries' },
          { id: 'crm:opportunities', label: 'Opportunities' },
          { id: 'crm:timeline', label: 'Timeline' },
        ],
      },
      { id: 'crm:campaigns', label: 'Campaigns' },
      { id: 'crm:sales-team', label: 'Sales Team' },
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
      {
        id: 'loans:salary-advance',
        label: 'Loans',
        moduleKey: 'loans',
        tabLabel: 'Salary Advance',
        tabs: [
          { id: 'loans:payroll-financing', label: 'Payroll Credit', moduleKey: 'loans' },
          { id: 'payroll:maturity', label: 'Payroll Maturities', moduleKey: 'payroll' },
          { id: 'loans:working-capital', label: 'Working Capital', moduleKey: 'loans' },
          { id: 'loans:digital-infra', label: 'Digital Infra', moduleKey: 'loans' },
        ],
      },
    ],
  },
  {
    id: 'payroll',
    label: 'External Payroll',
    iconName: 'Users',
    children: [
      { id: 'payroll:batches', label: 'Batches', tabs: [{ id: 'payroll:rosters', label: 'Rosters' }] },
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
        tabs: [
          { id: 'collections:employer-followups', label: 'Employers' },
          { id: 'collections:ptp', label: 'Promises' },
          { id: 'collections:legal', label: 'Legal Recovery' },
        ],
      },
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
        tabs: [
          { id: 'operations:exceptions', label: 'Exceptions' },
          { id: 'support:tasks', label: 'Support Tasks', moduleKey: 'support' },
        ],
      },
      { id: 'operations:approvals', label: 'Approvals' },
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
        tabs: [
          { id: 'assets:coverage', label: 'Coverage' },
          { id: 'assets:compliance', label: 'Perfection' },
        ],
      },
    ],
  },
  {
    id: 'accounting',
    label: 'Accounting',
    iconName: 'BookOpen',
    children: [
      { id: 'accounting:statements', label: 'Statements', tabs: [{ id: 'accounting:trial-balance', label: 'Trial Balance' }] },
      { id: 'accounting:journals', label: 'Journals' },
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
      { id: 'hr:payroll', label: 'Payroll Runs', tabs: [{ id: 'hr:statutory', label: 'Statutory' }] },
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
      { id: 'support:cases', label: 'Cases', tabs: [{ id: 'support:communications', label: 'Messages' }] },
    ],
  },
  {
    id: 'reports',
    label: 'Reports',
    iconName: 'BarChart3',
    children: [
      {
        id: 'reports:portfolio',
        label: 'Portfolio',
        tabs: [
          { id: 'reports:risk-payroll', label: 'Risk' },
          { id: 'reports:treasury-compliance', label: 'Compliance' },
        ],
      },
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
        tabs: [
          { id: 'settings:widgets', label: 'Widgets' },
          { id: 'settings:permissions', label: 'Permissions', partOf: 'settings:widgets' },
        ],
      },
      { id: 'settings:approvals', label: 'Approval Rules' },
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
        { id: 'client:dashboard', label: 'Overview', tabs: [{ id: 'client:analytics', label: 'Analytics' }] },
      ],
    },
    {
      id: 'client-scoring-mod',
      label: 'Credit Scoring',
      iconName: 'Scale',
      children: [
        { id: 'client:ai-scoring', label: 'AI Assessment', tabs: [{ id: 'client:scoring-history', label: 'Score History' }] },
      ],
    },
    {
      id: 'client-split-mod',
      label: 'Split Payments',
      iconName: 'GitBranch',
      children: [
        { id: 'client:split-setup', label: 'Paybill & APIs', tabs: [{ id: 'client:split-ledger', label: 'Daily Deductions' }] },
      ],
    },
    {
      id: 'client-products',
      label: 'Products',
      iconName: 'Layers',
      children: [
        { id: 'client:products', label: 'Catalogue', tabs: [{ id: 'client:apply', label: 'Apply Now' }] },
        { id: 'client:applications', label: 'Applications' },
      ],
    },
    {
      id: 'client-lending',
      label: 'Facilities',
      iconName: 'Landmark',
      children: [
        { id: 'client:facilities', label: 'Loans & Statements', tabs: [{ id: 'client:schedules', label: 'Schedules' }] },
      ],
    },
    {
      id: 'client-payments',
      label: 'Payments',
      iconName: 'ArrowLeftRight',
      children: [
        { id: 'client:pay', label: 'Make Payment', tabs: [{ id: 'client:receipts', label: 'Receipts' }] },
      ],
    },
    {
      id: 'client-kyc-mod',
      label: 'KYC & Docs',
      iconName: 'ShieldCheck',
      children: [
        { id: 'client:kyc', label: 'Profile KYC', tabs: [{ id: 'client:documents', label: 'Documents' }] },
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
        { id: 'sme:dashboard', label: 'Overview', tabs: [{ id: 'sme:analytics', label: 'Analytics' }] },
      ],
    },
    {
      id: 'sme-workforce',
      label: 'Workforce',
      iconName: 'Users',
      children: [
        {
          id: 'sme:roster',
          label: 'Roster',
          tabs: [
            { id: 'sme:roster-history', label: 'History', partOf: 'sme:roster' },
            { id: 'sme:roster-upload', label: 'Monthly roll call' },
          ],
        },
      ],
    },
    {
      id: 'sme-payroll-mod',
      label: 'Payroll',
      iconName: 'Wallet',
      children: [
        { id: 'sme:payroll', label: 'Batches', tabs: [{ id: 'sme:payroll-prepare', label: 'New Batch', partOf: 'sme:payroll' }] },
      ],
    },
    {
      id: 'sme-sa-mod',
      label: 'Advances',
      iconName: 'Briefcase',
      children: [
        { id: 'sme:sa-ledger', label: 'SA Ledger', tabs: [{ id: 'sme:sa-remit', label: 'Remittances' }] },
      ],
    },
    {
      id: 'sme-credit',
      label: 'Facilities',
      iconName: 'Landmark',
      children: [
        { id: 'sme:facilities', label: 'Credit Lines', tabs: [{ id: 'sme:apply', label: 'Apply Credit', partOf: 'sme:facilities' }] },
      ],
    },
    {
      id: 'sme-repayments-mod',
      label: 'Repayments',
      iconName: 'ArrowLeftRight',
      children: [
        { id: 'sme:repayments', label: 'Pay Now', tabs: [{ id: 'sme:receipts', label: 'Receipts' }] },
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
      id: 'emp-dash', label: 'Home', iconName: 'LayoutDashboard',
      children: [{ id: 'employee:dashboard', label: 'Overview' }],
    },
    {
      id: 'emp-adv', label: 'Advance', iconName: 'Wallet',
      children: [
        { id: 'employee:eligibility', label: 'Request in app', tabs: [{ id: 'employee:ussd', label: 'USSD' }] },
      ],
    },
    {
      id: 'emp-records', label: 'History', iconName: 'Landmark',
      children: [{ id: 'employee:history', label: 'My advances' }],
    },
    {
      id: 'emp-profile', label: 'Profile', iconName: 'Users',
      children: [
        { id: 'employee:profile', label: 'Employment', tabs: [{ id: 'employee:security', label: 'Security', partOf: 'employee:profile' }] },
      ],
    },
    {
      id: 'emp-support', label: 'Help', iconName: 'LifeBuoy',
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
