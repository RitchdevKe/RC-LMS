import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const activity = new AsyncLocalStorage<{ actor: string; correlation: string }>();

export function withProvenanceActor<T>(actor: string, action: () => T): T {
  return activity.run({ actor, correlation: activity.getStore()?.correlation ?? randomUUID() }, action);
}

// Each application connection installs its own triggers. A failed transaction also
// rolls back its attribution rows. Never copy payloads, credentials or session keys.
export function installRecordProvenance(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS record_provenance (
    sequence INTEGER PRIMARY KEY, record_table TEXT NOT NULL, record_key TEXT NOT NULL,
    operation TEXT NOT NULL, actor TEXT NOT NULL, correlation_id TEXT, recorded_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS record_provenance_record ON record_provenance(record_table,record_key);
  CREATE INDEX IF NOT EXISTS record_provenance_trace ON record_provenance(correlation_id);`);
  db.function('record_actor', () => activity.getStore()?.actor ?? 'SYSTEM:application');
  db.function('record_correlation', () => activity.getStore()?.correlation ?? null);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    const table = String(name);
    if (!/^[a-z_][a-z0-9_]*$/.test(table) || ['record_provenance','sessions','idempotency_keys'].includes(table)) continue;
    const keys = db.prepare(`PRAGMA table_info("${table}")`).all()
      .filter(col => Number(col.pk) > 0).sort((a,b) => Number(a.pk) - Number(b.pk));
    if (!keys.length) continue;
    for (const operation of ['insert','update','delete']) {
      const row = operation === 'delete' ? 'OLD' : 'NEW';
      const keyValues = keys.map(col => row + '."' + String(col.name).replace(/"/g, '""') + '"');
      const recordKey = keyValues.length === 1 ? keyValues[0] : 'json_array(' + keyValues.join(',') + ')';
      db.exec(`CREATE TEMP TRIGGER "provenance_${table}_${operation}" AFTER ${operation} ON main."${table}"
        BEGIN INSERT INTO record_provenance(record_table,record_key,operation,actor,correlation_id,recorded_at)
        VALUES ('${table}',CAST(${recordKey} AS TEXT),'${operation}',record_actor(),record_correlation(),strftime('%Y-%m-%dT%H:%M:%fZ','now')); END`);
    }
  }
}
