import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

const path = process.argv[2];
if (!path || !existsSync(path)) throw new Error('Supply an existing application database path');
const db = new DatabaseSync(path);
const batch = 'registration-training-v1';
const source = 'server/seeds/registration-training.mjs';
const actor = 'seed:' + batch;
const now = new Date().toISOString();
const employer = 'sme_training_001';

const records = [
  ['smes', 'SME', {
    id: employer, legal_name: 'Training Seed Employer 001', trading_name: 'Training Seed Employer 001',
    registration_number: 'SEED-REG-001', kra_pin: 'SEED-PIN-001', sector: 'Training', county: 'Kiambu',
    address: 'Training Campus A', primary_contact_name: 'Seed Coordinator', primary_contact_phone: '0000000000',
    primary_contact_email: 'coordinator@example.invalid', next_payroll_date: '2027-01-28', payroll_day_of_month: 28,
    salary_advance_enabled: 0, payroll_financing_enabled: 0, status: 'ONBOARDING', kyb_status: 'PENDING',
    created_by: actor, created_at: now,
  }],
  ['sme_branches', 'BRANCH', {
    id: 'branch_training_001', sme_id: employer, branch_name: 'Training Campus A', branch_type: 'HEAD_OFFICE',
    county: 'Kiambu', address: 'Training Campus A',
  }],
  ['individual_customers', 'INDIVIDUAL', {
    id: 'ind_training_001', full_name: 'Training Seed Individual 001', national_id: 'SEED-ID-001',
    phone: '0000000000', email: 'individual@example.invalid', county: 'Kiambu',
    created_by: actor, created_at: now, kyc_status: 'PENDING',
  }],
];

db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
try {
  // Older registry databases predate these columns in the application schema.
  for (const [table, column] of [['smes', 'created_by'], ['individual_customers', 'created_by'], ['individual_customers', 'county']]) {
    const columns = db.prepare('PRAGMA table_info(' + table + ')').all();
    if (!columns.some(entry => entry.name === column)) {
      db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' TEXT');
    }
  }
  let inserted = 0;
  for (const [table, type, row] of records) {
    const auditId = batch + ':' + row.id;
    const existing = db.prepare('SELECT id FROM ' + table + ' WHERE id=?').get(row.id);
    const audit = db.prepare('SELECT entity_id, actor_user_id FROM audit_events WHERE id=?').get(auditId);
    if (existing && audit?.entity_id === row.id && audit.actor_user_id === actor) continue;
    if (existing || audit) throw new Error('Seed identity conflict for ' + row.id);
    const columns = Object.keys(row);
    db.prepare('INSERT INTO ' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')').run(...Object.values(row));
    db.prepare(`INSERT INTO audit_events (id, correlation_id, actor_user_id, actor_role, portal, sme_id, action,
        entity_type, entity_id, after_json, reason, created_at) VALUES (?, ?, ?, 'SEED', 'ADMIN', ?, 'TRAINING_RECORD_SEEDED', ?, ?, ?, ?, ?)`)
      .run(auditId, batch, actor, type === 'INDIVIDUAL' ? null : employer, type, row.id, JSON.stringify(row), source, now);
    inserted++;
  }
  db.exec('COMMIT');
  console.log(batch, inserted, 'records inserted');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
} finally {
  db.close();
}
