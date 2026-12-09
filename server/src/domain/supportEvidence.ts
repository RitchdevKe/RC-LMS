export const SUPPORT_CASE_SELECT = `SELECT c.*, creator.actor_user_id AS created_by_user_id
  FROM support_cases c LEFT JOIN audit_events creator ON creator.rowid=(
    SELECT MIN(e.rowid) FROM audit_events e WHERE e.entity_type='SUPPORT_CASE' AND e.entity_id=c.id
      AND e.action='SUPPORT_CASE_CREATED')`;

export const SUPPORT_MESSAGE_SELECT = `SELECT m.*, author.actor_user_id AS sender_user_id, author.portal AS sender_portal
  FROM support_case_messages m JOIN support_cases c ON c.id=m.case_id
  LEFT JOIN audit_events author ON author.rowid=(
    SELECT MIN(e.rowid) FROM audit_events e WHERE e.entity_type='SUPPORT_CASE' AND e.entity_id=c.id
      AND e.action IN ('SUPPORT_CASE_CREATED','SUPPORT_CASE_MESSAGE_POSTED','SUPPORT_CASE_UPDATED','SUPPORT_CASE_RESOLVED')
      AND json_extract(CASE WHEN json_valid(e.after_json) THEN e.after_json END,'$.messageId')=m.id)`;
