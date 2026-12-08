"""Reconcile the 2026-12-08 review. Default is a transactional rehearsal."""
import argparse
import hashlib
import json
import sqlite3
from collections import Counter
from pathlib import Path

SEED = 'git:6994444:server/src/db/seed.ts'
REPORT_FIELDS = ('id report_no report_key title as_of_date filters_json columns_json row_count '
                 'control_total_cents summary_json rows_snapshot_json generated_by created_at').split()
FACILITY_APPS = dict(fac_pf_1='app_1', fac_wc_1='app_2', fac_di_1='app_3',
                     fac_wc_2='app_4', fac_ind_1='app_5')
NEEDED = {
    'support_tasks': 'Personnel register or assignment by an active support manager',
    'credit_applications': 'Submission-time product version and KYC evidence export',
    'assets_collateral': 'Original asset registration or custody event',
    'campaigns': 'Campaign creation log or originating import',
    'payroll_batches': 'Approved employee-level payroll file for PB-00001',
    'salary_advances': 'Successful payment instruction and matched outbound statement',
    'journals': 'Original poster identity',
    'audit_events': 'Historical account and role evidence',
    'verification_checks': 'Original party and provider evidence',
    'generated_reports': 'Original signature or matching independent archive',
    'facilities': 'Matching original credit application',
    'commission_accruals': 'Uniquely attributed eligible disbursement with matching date and amount',
}


def reconcile(db, archive, archive_name, apps, table, row):
    key = row['id']
    if table == 'verification_checks' and row['subject_type'] == 'SME':
        if not db.execute('SELECT 1 FROM smes WHERE id=?', (row['subject_id'],)).fetchone():
            payload = json.dumps(dict(row), ensure_ascii=False)
            db.execute('INSERT INTO verification_quarantine(id,original_json,reason) VALUES(?,?,?)',
                       (key, payload, 'Unresolved SME in ownership review'))
            db.execute('DELETE FROM verification_checks WHERE id=?', (key,))
            return 'QUARANTINED', 'verification_quarantine/' + key, None
    if table == 'generated_reports':
        prior = archive.execute('SELECT * FROM generated_reports WHERE id=?', (key,)).fetchone()
        if prior and all(prior[k] == row[k] for k in REPORT_FIELDS):
            raw = json.dumps([prior[k] for k in REPORT_FIELDS], ensure_ascii=False, separators=(',', ':'))
            return 'BACKUP_BASELINE', archive_name + '/generated_reports/' + key, hashlib.sha256(raw.encode()).hexdigest()
    if table == 'audit_events':
        actor = row['actor_user_id']
        login = db.execute("""SELECT id FROM login_activity_logs WHERE user_id=? AND portal=?
            AND (role_name=? OR role_name=(SELECT name FROM system_roles WHERE code=?)) AND status='SUCCESS' ORDER BY created_at,id LIMIT 1""",
                           (actor, row['portal'], row['actor_role'], row['actor_role'])).fetchone()
        if login:
            return 'HISTORICAL_IDENTITY', 'login_activity_logs/' + login['id'] + ' user=' + actor, None
        lifecycle = db.execute("""SELECT id FROM audit_events WHERE entity_type='USER' AND entity_id=?
            AND action='USER_CREATED' AND json_valid(after_json) AND json_extract(after_json,'$.role')=?
            AND json_extract(after_json,'$.portal')=? ORDER BY created_at,id LIMIT 1""",
                               (actor, row['actor_role'], row['portal'])).fetchone()
        if lifecycle:
            return 'HISTORICAL_IDENTITY', 'audit_events/' + lifecycle['id'] + ' user=' + actor, None
        seed_roles = {'usr_admin_1': ('ADMIN', 'SUPER_ADMIN'), 'usr_aff_1': ('AFFILIATE', 'AFFILIATE_PARTNER'),
                      'usr_sme1_app': ('SME', 'PAYROLL_APPROVER'), 'usr_client_1': ('CLIENT', 'INDIVIDUAL_BORROWER'),
                      'usr_emp_1': ('EMPLOYEE', 'EMPLOYEE_BENEFICIARY')}
        if seed_roles.get(actor) == (row['portal'], row['actor_role']):
            return 'HISTORICAL_IDENTITY', SEED + '#' + actor, None
    if table == 'journals' and row['posted_by'] == 'usr_finance_1':
        return 'HISTORICAL_IDENTITY', SEED + '#usr_finance_1 (recorded poster)', None
    if table == 'campaigns':
        sources = {'cmp_1': ('LINKEDIN_B2B', 'linkedin_isp'), 'cmp_2': ('EMAIL_WHATSAPP', 'wa_payroll')}
        if sources.get(key) == (row['channel'], row['utm_source']):
            return 'SEED_ORIGIN', SEED + '#' + key, None
    if table == 'assets_collateral':
        sources = {'ast_2': ('fac_wc_1', 'CAK/TL/NFP/04192'), 'ast_3': (None, 'AS328941'),
                   'ast_4': ('fac_pf_1', 'UND-SF-2026-01')}
        if row['sme_id'] == 'sme_1' and sources.get(key) == (row['facility_id'], row['identifier_or_serial']):
            return 'SEED_ORIGIN', SEED + '#' + key + '; registration history unavailable', None
    if table == 'facilities':
        app = apps[FACILITY_APPS[key]]
        pairs = dict(application_id='id', obligor_id='borrower_id', obligor_type='borrower_type',
                     product_family='product_family', structure='structure', approved_limit_cents='requested_amount_cents')
        if all(row[k] == app[v] for k, v in pairs.items()) and row['product_subtype'] in (None, app['product_subtype']):
            conflict = db.execute('SELECT 1 FROM credit_applications WHERE id=? OR application_no=?',
                                  (app['id'], app['application_no'])).fetchone()
            if not conflict and not db.execute('SELECT 1 FROM application_submission_sources WHERE application_id=?',
                                               (app['id'],)).fetchone():
                columns = list(app)
                db.execute('INSERT INTO credit_applications (' + ','.join(columns) + ') VALUES (' +
                           ','.join('?' for _ in columns) + ')', list(app.values()))
                # The normal insertion trigger captures current evidence. This is a historical restore.
                db.execute('DELETE FROM application_submission_sources WHERE application_id=?', (app['id'],))
                return 'APPLICATION_RESTORED', SEED + '#' + app['id'] + '; submission evidence unavailable', None
    if table == 'commission_accruals' and row['product_family'] == 'PAYROLL_FINANCING' and not row['source_id']:
        candidates = db.execute("""SELECT d.id,d.drawdown_no FROM facility_drawdowns d
          JOIN facilities f ON f.id=d.facility_id AND f.obligor_id=d.sme_id AND f.product_family='PAYROLL_FINANCING'
          JOIN affiliate_referrals r ON r.sme_id=d.sme_id AND r.id=:referral_id AND r.affiliate_id=:affiliate_id
          JOIN smes s ON s.id=d.sme_id JOIN affiliates a ON a.id=r.affiliate_id AND a.status='ACTIVE'
          WHERE d.sme_id=:sme_id AND d.facility_id=:facility_id AND d.disbursement_date=:disbursement_date
          AND d.principal_cents=:commission_base_cents AND r.attribution_status='APPROVED'
          AND (s.referred_by_affiliate_id IS NULL OR s.referred_by_affiliate_id=r.affiliate_id)
          AND NOT EXISTS(SELECT 1 FROM affiliate_referrals x WHERE x.sme_id=s.id AND x.id<>r.id AND x.attribution_status='APPROVED')
          AND NOT EXISTS(SELECT 1 FROM journals j WHERE j.source_module='PAYROLL_FINANCING' AND j.source_event_id=d.payroll_batch_id)
          AND NOT EXISTS(SELECT 1 FROM commission_accruals c WHERE c.id<>:id AND
            ((c.source_type='DRAWDOWN' AND c.source_id=d.id) OR (c.facility_id=d.facility_id AND
            c.disbursement_date=d.disbursement_date AND c.commission_base_cents=d.principal_cents)))""", dict(row)).fetchall()
        if len(candidates) == 1:
            source = candidates[0]
            db.execute("UPDATE commission_accruals SET source_type='DRAWDOWN',source_id=?,source_ref=? WHERE id=?",
                       (source['id'], source['drawdown_no'], key))
            return 'SOURCE_LINKED', 'facility_drawdowns/' + source['id'], None
    return 'OPEN', NEEDED[table], None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--reviewer', required=True)
    args = parser.parse_args()
    if args.database.samefile(args.archive):
        parser.error('Specify an independent pre-review archive')
    manifest = json.loads(Path(__file__).with_name('review.json').read_text())
    archive = sqlite3.connect(args.archive.resolve().as_uri() + '?mode=ro', uri=True)
    db = sqlite3.connect(args.database.resolve().as_uri() + '?mode=rw', uri=True, timeout=30)
    db.row_factory = archive.row_factory = sqlite3.Row
    totals = Counter()
    db.execute('PRAGMA foreign_keys=ON')
    db.execute('BEGIN IMMEDIATE')
    try:
        for table, keys in manifest['findings'].items():
            if table not in NEEDED:
                raise ValueError(table)
            for key in keys:
                existing = db.execute('SELECT disposition FROM ownership_review WHERE record_table=? AND record_id=?',
                                      (table, key)).fetchone()
                if existing:
                    totals['previously reviewed'] += 1
                    continue
                row = db.execute(f'SELECT * FROM {table} WHERE id=?', (key,)).fetchone()
                if row is None:
                    raise ValueError('Missing reviewed row: ' + key)
                state, source, digest = reconcile(db, archive, args.archive.name, manifest['apps'], table, row)
                db.execute('INSERT INTO ownership_review(record_table,record_id,disposition,source_ref,sha256,reviewed_by) '
                           'VALUES(?,?,?,?,?,?)', (table, key, state, source, digest, args.reviewer))
                if state != 'OPEN':
                    audit_id = 'ownership_20261208_' + key
                    evidence = json.dumps({'disposition': state, 'source': source, 'baselineSha256': digest})
                    db.execute("""INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,
                        entity_type,entity_id,after_json,reason,created_at)
                        VALUES(?,'ownership-20261208',?,'SYSTEM','ADMIN','OWNERSHIP_REVIEW_RECORDED',?,?,?,
                        'Reconciled against historical source',strftime('%Y-%m-%dT%H:%M:%fZ','now'))""",
                               (audit_id, args.reviewer, table.upper(), key, evidence))
                print(table, key, state, source)
                totals[state] += 1
        if db.execute('PRAGMA quick_check').fetchone()[0] != 'ok' or db.execute('PRAGMA foreign_key_check').fetchone():
            raise RuntimeError('Integrity check failed')
        if args.apply:
            db.commit()
    finally:
        db.rollback()
        db.close()
        archive.close()
    print('Applied' if args.apply else 'Rehearsed', dict(totals))


if __name__ == '__main__':
    main()
