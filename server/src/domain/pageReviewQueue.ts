import { createHash } from 'node:crypto';
import { withProvenanceActor } from '../db/provenance.js';
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { reviewDocument } from './documentReview.js';

export const queuedReview = {status:'QUEUED',scope:'PDF',reason:'Page review in progress.',findings:[],pages:[]};
const running = new WeakSet<DatabaseSync>();

export async function processQueuedReviews(db: DatabaseSync) {
  if (running.has(db)) return;
  running.add(db);
  try {
    for (;;) {
      const row = db.prepare(`SELECT id, path, portal, sha256_hash FROM (
        SELECT id, stored_path AS path, 'main' AS portal, sha256_hash, created_at FROM credit_score_documents
        WHERE json_extract(extracted_summary_json,'$.documentReview.status')='QUEUED'
        UNION ALL SELECT id, NULL, 'borrower', sha256_hash, created_at FROM client_ai_scoring_docs
        WHERE json_extract(extracted_json,'$.documentReview.status')='QUEUED'
      ) ORDER BY created_at, id LIMIT 1`).get();
      if (!row) break;
      const main = row.portal === 'main';
      let result;
      try {
        const bytes = main ? await fs.promises.readFile(String(row.path))
          : db.prepare('SELECT content FROM scoring_pdf_sources WHERE document_id=?').get(row.id)?.content;
        if (!(bytes instanceof Uint8Array) || createHash('sha256').update(bytes).digest('hex') !== row.sha256_hash) throw Error('Missing original');
        result = await reviewDocument(Buffer.from(bytes),'application/pdf','source.pdf');
      } catch {
        result = {...queuedReview,status:'MANUAL_REVIEW',reason:'Original PDF unavailable or its digest differs from the uploaded file.'};
      }
      const update = main ? "UPDATE credit_score_documents SET extracted_summary_json=json_set(extracted_summary_json,'$.documentReview',json(?)) WHERE id=?"
        : "UPDATE client_ai_scoring_docs SET extracted_json=json_set(extracted_json,'$.documentReview',json(?)) WHERE id=?";
      db.prepare(update).run(JSON.stringify(result),row.id);
    }
  } finally { running.delete(db); }
}

export function startPageReviews(db: DatabaseSync) {
  void withProvenanceActor('SYSTEM:document-review', () => processQueuedReviews(db)).catch(() => console.error('Unable to process pending document reviews'));
}
