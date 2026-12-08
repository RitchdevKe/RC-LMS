import type { DatabaseSync } from 'node:sqlite';

const evidenceRequests: Record<string, string> = {
  cmp_0367de60bb2c: 'Creation or import record for campaign n5, 2026-11-28 12:17:44 +03:00, showing the campaign ID, creator account and timestamp.',
  cmp_bacc45d7db52: 'Creation or import record for campaign pp-probe-1795856993, 2026-11-28 12:09:53 +03:00, showing the campaign ID, creator account and timestamp.',
  com_1: 'Seed 6994444 defines DRW-HIST-001 and PB-HIST-001. Obtain the September 28 posted drawdown or disbursement voucher for fac_pf_1, sme_1, KES 600,000 and referral ref_1. The source is absent from production.',
  com_3: 'Seed 6994444 identifies SA-000001. Obtain the dated disbursement voucher or approved commission correction explaining November 16 on the accrual versus November 25 on payment pay_seed_1, gross KES 10,000, referral ref_1.',
  stsk_seed_1: 'Task update stup_seed_2 names Mercy Chebet. Obtain her staff or historical user ID and Support Desk assignment record for TSK-2026-0001.',
  stsk_seed_4: 'Completion update stup_seed_4 names Mercy Chebet. Obtain her staff or historical user ID valid at completion of TSK-2026-0004.',
  sa_seed_1: 'Successful outbound pay_seed_1, MPESA-SEED-KVN01. Obtain the provider statement entry for KES 9,250 net, beneficiary and value date, or the provider mapping to its statement reference.',
  pb_seed_1: 'Obtain approved October 2026 PB-00001 employee file for sme_1: five employee IDs, individual net salaries, deductions, payout amounts and approval reference. Bulk payment pay_seed_2 totals KES 650,000, deductions zero.',
  app_3f203e1c2408: 'Conversion event aud_40f7db4a4a93 links opp_2 to APP-2026-0107 and sme_86eb5cde54fb. Obtain the December 3 submission packet showing the digital infrastructure product version, rates and submitted KYC evidence IDs and versions.',
  app_pending_1: 'Obtain the November 25 submission packet for APP-2026-0101, sme_1, with the digital infrastructure product version, rates and submitted KYC evidence IDs and versions.',
  app_pending_2: 'Obtain the November 25 submission packet for APP-2026-0102, sme_2, with the digital infrastructure product version, rates and submitted KYC evidence IDs and versions.',
  app_pending_3: 'Obtain the November 25 submission packet for APP-2026-0103, ind_1, with the working capital product version, rates and submitted KYC evidence IDs and versions.',
};

const assignments = [
  { task: 'stsk_seed_2', staff: 'stf_3', user: 'usr_finance_1' },
  { task: 'stsk_seed_3', staff: 'stf_2', user: 'usr_credit_1' },
];

export function followUpOwnershipReview(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('support_tasks') WHERE name='assigned_staff_id'").get()) {
    db.exec('ALTER TABLE support_tasks ADD COLUMN assigned_staff_id TEXT REFERENCES internal_staff(id)');
  }
  const pending = db.prepare(`SELECT r.record_table,r.record_id,r.source_ref FROM ownership_review r
    WHERE r.disposition='OPEN' AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.id='ownership_followup_'||r.record_id)`).all();
  if (!pending.length) return;
  db.exec('SAVEPOINT ownership_followup');
  try {
    for (const finding of pending) {
      const id = String(finding.record_id);
      let state = 'OPEN';
      let source = evidenceRequests[id];
      const assignment = assignments.find(item => item.task === id);
      if (assignment && finding.record_table === 'support_tasks') {
        const identity = db.prepare(`SELECT s.id, l.id AS login_id FROM support_tasks t
          JOIN internal_staff s ON s.id=? AND s.full_name=t.assigned_to AND s.department=t.department
          JOIN login_activity_logs l ON l.user_id=? AND l.portal='ADMIN' AND l.full_name=s.full_name AND l.status='SUCCESS'
          WHERE t.id=? AND t.assigned_user_id IS NULL AND t.assigned_staff_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM internal_staff other WHERE other.id<>s.id AND other.full_name=s.full_name)
          ORDER BY l.created_at,l.id LIMIT 1`).get(assignment.staff, assignment.user, id);
        if (!identity) continue;
        db.prepare('UPDATE support_tasks SET assigned_staff_id=? WHERE id=?').run(assignment.staff, id);
        state = 'STAFF_LINKED';
        source = 'internal_staff/'+assignment.staff+'; historical login_activity_logs/'+identity.login_id;
      }
      if (!source) continue;
      const reviewer = 'SYSTEM:ownership-followup-20261208';
      db.prepare(`UPDATE ownership_review SET disposition=?,source_ref=?,reviewed_at=CURRENT_TIMESTAMP,reviewed_by=?
        WHERE record_table=? AND record_id=?`).run(state, source, reviewer, finding.record_table, id);
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,
        before_json,after_json,created_at) VALUES(?,'ownership-followup-20261208',?,'SYSTEM','ADMIN',
        'OWNERSHIP_FOLLOWUP_RECORDED',?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).run(
        'ownership_followup_'+id, reviewer, String(finding.record_table).toUpperCase(), id,
        JSON.stringify({disposition:'OPEN',source:finding.source_ref}), JSON.stringify({disposition:state,source}));
    }
    db.exec('RELEASE ownership_followup');
  } catch (error) {
    db.exec('ROLLBACK TO ownership_followup; RELEASE ownership_followup');
    throw error;
  }
}
