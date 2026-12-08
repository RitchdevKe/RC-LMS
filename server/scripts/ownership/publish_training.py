"""Publish verified synthetic traces from a separate training DB to the live audit trail."""
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

training, production = map(Path, sys.argv[1:])
if training.samefile(production):
    raise ValueError('Training and production must be separate')
report_path = Path(str(training) + '.json')
report = json.loads(report_path.read_bytes())
dataset = 'ownership-training-v1'
assert report['dataset'] == dataset
expected = set('cmp_0367de60bb2c cmp_bacc45d7db52 stsk_seed_1 stsk_seed_4 app_pending_1 app_pending_2 '
               'app_pending_3 app_3f203e1c2408 com_1 com_3 sa_seed_1 pb_seed_1'.split())
assert len(report['traces']) == 12 and {r['historical'] for r in report['traces']} == expected
with sqlite3.connect(training.resolve().as_uri()+'?mode=ro', uri=True) as source:
    assert source.execute('PRAGMA integrity_check').fetchone() == ('ok',)
    assert not source.execute('PRAGMA foreign_key_check').fetchone()
    for item in report['traces']:
        e = item['evidence']
        for key in ('packet','statementFile','payrollFile'):
            if key in e:
                contents, digest = source.execute('SELECT contents,sha256 FROM training_source_files WHERE filename=?',
                                                  (e[key]['filename'],)).fetchone()
                assert hashlib.sha256(contents.encode()).hexdigest() == digest == e[key]['sha256']
fingerprint = hashlib.sha256(report_path.read_bytes()).hexdigest()
with sqlite3.connect(production.resolve().as_uri()+'?mode=rw', uri=True, timeout=20) as db:
    db.execute('PRAGMA foreign_keys=ON')
    db.execute('BEGIN IMMEDIATE')
    for row in report['traces']:
        old_id = row['historical']
        original = db.execute('SELECT disposition FROM ownership_review WHERE record_id=?',(old_id,)).fetchall()
        assert original == [('OPEN',)], old_id
        key = dataset + ':' + old_id
        data = json.dumps({'dataset':dataset, 'reportSha256':fingerprint, 'trace':row},sort_keys=True)
        prior = db.execute('SELECT action,after_json FROM audit_events WHERE id=?',(key,)).fetchone()
        if prior:
            assert prior == ('TRAINING_WORKFLOW_VERIFIED',data), key
            continue
        db.execute("""INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,
                   entity_id,after_json,reason,created_at) VALUES(?,?,'SYSTEM:training','SYSTEM','ADMIN',
                   'TRAINING_WORKFLOW_VERIFIED','TRAINING_WORKFLOW',?,?,?,?)""",
                   (key,dataset,key,data,'Synthetic workflow in separate training database',report['verifiedAt']))
    assert db.execute('SELECT count(*) FROM audit_events WHERE correlation_id=? AND action=?',
                      (dataset,'TRAINING_WORKFLOW_VERIFIED')).fetchone() == (12,)
    assert db.execute('PRAGMA quick_check').fetchone() == ('ok',)
    assert not db.execute('PRAGMA foreign_key_check').fetchone()
print('12 training audit entries verified; all 12 historical findings OPEN; report SHA-256',fingerprint)
