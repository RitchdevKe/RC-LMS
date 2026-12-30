export type PortalType = 'ADMIN' | 'CLIENT' | 'SME' | 'EMPLOYEE' | 'AFFILIATE';

export interface UserCapabilities {
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canApprove: boolean;
  canImport: boolean;
  canActivate: boolean;
  canDeactivate: boolean;
  canPublish: boolean;
  canPay: boolean;
  canResolve: boolean;
  canView: boolean;
  canCancel: boolean;
}

export interface UserAccessContext {
  roleId: string | null;
  roleCode: string;
  roleName: string;
  /** Actions allowed on the open screen. */
  capabilities: UserCapabilities;
  /** The role's general actions. */
  roleCapabilities?: UserCapabilities;
  /** Actions switched on or off inside one submodule, keyed `submodule#action`. */
  features?: Record<string, boolean>;
  allowedSubmodules: string[];
  allowedWidgets: string[];
}

export interface AuthUser {
  isPreview?: boolean;
  userId: string;
  email: string;
  fullName: string;
  portal: PortalType;
  role: string;
  roleId?: string | null;
  smeId: string | null;
  companyName?: string | null;
  individualId: string | null;
  employeeId: string | null;
  affiliateId: string | null;
  access?: UserAccessContext;
}

export interface PersonaItem {
  id: string;
  email: string;
  full_name: string;
  portal: PortalType;
  role: string;
  sme_id: string | null;
  sme_name: string | null;
}

export interface NotificationItem {
  id: string;
  target_portal?: string;
  /** APPROVAL_TASK items are live reminders of approvals waiting on this user; link is the screen that decides them. */
  kind?: 'APPROVAL_TASK';
  link?: string;
  count?: number;
  title: string;
  message: string;
  severity: 'INFO' | 'SUCCESS' | 'WARNING' | 'ALERT';
  is_read: number;
  created_at: string;
}

export function formatKes(cents: number): string {
  const kes = (cents || 0) / 100;
  return `KES ${kes.toLocaleString('en-KE', {
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function maskId(val: string | null | undefined, masked: boolean): string {
  if (!val) return '—';
  if (!masked) return val;
  if (val.length <= 4) return '****';
  return `${'*'.repeat(val.length - 4)}${val.slice(-4)}`;
}
