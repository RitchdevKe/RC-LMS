export const ALLOWED_SME_ROLES = new Set([
  'PRIMARY_OWNER',
  'HR_MANAGER',
  'FINANCE_MANAGER',
  'ACCOUNTS_OFFICER',
  'PAYROLL_PREPARER',
  'PAYROLL_APPROVER',
  'DIRECTOR',
]);

export const TEAM_SELECT = `SELECT u.id, u.email, u.phone, u.full_name, u.role, u.role_id, u.portal, u.sme_id, u.mfa_enabled, u.status, u.created_at,
  u.individual_id, u.employee_id, u.affiliate_id, COALESCE(u.department, 'Operations') AS department,
  creator.actor_user_id AS created_by_user_id, creator.portal AS created_by_portal
  FROM users u LEFT JOIN audit_events creator ON creator.rowid=(
    SELECT MIN(e.rowid) FROM audit_events e WHERE e.entity_type='USER' AND e.entity_id=u.id
    AND e.action IN ('USER_CREATED','USER_REGISTERED') AND (e.sme_id IS NULL OR e.sme_id=u.sme_id))`;

export const BRANCH_SELECT = `SELECT b.*, s.legal_name AS sme_name, s.is_isp_telecom, s.sector,
  creator.actor_user_id AS created_by_user_id, creator.portal AS created_by_portal
  FROM sme_branches b JOIN smes s ON s.id=b.sme_id LEFT JOIN audit_events creator ON creator.rowid=(
    SELECT MIN(e.rowid) FROM audit_events e WHERE e.entity_type='SME_BRANCH' AND e.entity_id=b.id
    AND e.action='BRANCH_CREATED' AND e.sme_id=b.sme_id)`;
