import { PortalType } from './types';

export type PortalDeploymentMode = 'ALL' | 'SME' | 'EMPLOYEE' | 'CLIENT';

export function getPortalMode(): PortalDeploymentMode {
  const winMode = (window as unknown as { __RITCH_PORTAL_MODE__?: string }).__RITCH_PORTAL_MODE__;
  const envMode = import.meta.env.VITE_PORTAL_MODE as string | undefined;
  const raw = (winMode || envMode || '').toUpperCase();
  if (raw === 'SME' || raw === 'EMPLOYEE' || raw === 'CLIENT') {
    return raw;
  }
  const port = window.location.port;
  if (port === '4001') return 'SME';
  if (port === '4002') return 'EMPLOYEE';
  if (port === '4003') return 'CLIENT';
  const host = window.location.hostname.toLowerCase();
  if (host.startsWith('payroll.')) return 'SME';
  if (host.startsWith('staff.')) return 'EMPLOYEE';
  if (host.startsWith('sme.')) return 'CLIENT';
  return 'ALL';
}

export function portalTitleForMode(mode: PortalDeploymentMode): string {
  switch (mode) {
    case 'SME':
      return 'MKASH — Employer Portal';
    case 'EMPLOYEE':
      return 'MKASH — Employee Portal';
    case 'CLIENT':
      return 'MKASH — Client Portal';
    default:
      return 'MKASH';
  }
}

/** Browser tab title. The Main address also serves signed-in sales people. */
export function tabTitle(mode: PortalDeploymentMode, userPortal?: PortalType): string {
  const portal = mode === 'ALL' ? userPortal ?? 'ADMIN' : mode;
  const names: Record<PortalType, string> = { ADMIN: 'Main', SME: 'Payroll', CLIENT: 'SME', EMPLOYEE: 'Staff', AFFILIATE: 'Sales' };
  return `Mkash: ${names[portal]} Portal`;
}

export function isUserAllowedInMode(portal: PortalType, mode: PortalDeploymentMode): boolean {
  if (mode === 'ALL') return true;
  return portal === mode;
}
