import type { AuthUser, UserAccessContext, UserCapabilities } from '../types';

/** Same rule as the API: a feature setting outranks the role's general action, and the submodule must be open. */
export function mayDo(user: AuthUser | undefined, action: keyof UserCapabilities, ...submodules: string[]): boolean {
  const access = user?.access;
  if (!access) return false;
  if (access.roleCode === 'SUPER_ADMIN') return true;
  const general = access.roleCapabilities || access.capabilities;
  return submodules.some((id) => access.allowedSubmodules.includes(id) && (access.features?.[`${id}#${action}`] ?? general[action]));
}

// Screens that open with another submodule's permission.
const SCREEN_PERMISSIONS: Record<string, string[]> = {
  'crm:sales-team': ['affiliates:partners'],
  'payments:outbound': ['payments:outbound', 'loans:salary-advance'],
  'affiliates:commissions': ['affiliates:commissions', 'payments:commissions'],
};

/** The user as they stand on one screen, so its buttons follow the features allowed there. */
export function userOnScreen(user: AuthUser, screen: string): AuthUser {
  const access = user.access;
  if (user.portal !== 'ADMIN' || !access || access.roleCode === 'SUPER_ADMIN' || !Object.keys(access.features || {}).length) return user;
  const ids = SCREEN_PERMISSIONS[screen] || [screen];
  const keys = Object.keys(access.roleCapabilities || access.capabilities) as Array<keyof UserCapabilities>;
  const capabilities = Object.fromEntries(keys.map((k) => [k, mayDo(user, k, ...ids)])) as unknown as UserCapabilities;
  return { ...user, access: { ...access, capabilities } as UserAccessContext };
}
