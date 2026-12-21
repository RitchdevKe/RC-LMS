export const RECEIPT_EVIDENCE_SELECT = `SELECT r.*, f.facility_no, f.product_family, d.drawdown_no, i.invoice_no,
  re.statement_ref, re.id AS statement_id, re.match_status AS reconciliation_status,
  original.journal_no, disposition.journal_no AS clearing_journal_no
  FROM payment_receipts r
  JOIN facilities f ON f.id=r.facility_id
  LEFT JOIN facility_drawdowns d ON d.id=r.drawdown_id AND d.facility_id=r.facility_id
  LEFT JOIN invoices i ON i.id=r.invoice_id AND i.facility_id=r.facility_id
  LEFT JOIN journals original ON original.id=(
    SELECT CASE WHEN COUNT(*)=1 THEN MAX(j.id) END FROM journals j WHERE j.status='POSTED' AND (
      (j.source_module IN ('PAYMENTS','COLLECTIONS_RECOVERY','INVOICE_SETTLEMENT') AND j.source_event_id=r.id)
      OR EXISTS(SELECT 1 FROM mpesa_c2b_transactions c WHERE c.receipt_id=r.id AND j.source_event_id IN ('C2B_'||c.id,'C2B_ALLOC_'||c.id))
      OR (j.source_module='TREASURY' AND j.source_event_id='RCP_CLEARED_' || upper(r.id))
    ))
  LEFT JOIN journals disposition ON disposition.source_module='PAYMENTS' AND disposition.source_event_id=
    CASE r.clearing_status WHEN 'CLEARED' THEN 'CLR-' || r.id WHEN 'RETURNED' THEN 'RET-' || r.id END
  LEFT JOIN reconciliation_entries re ON re.id=(
    SELECT e.id FROM reconciliation_entries e WHERE e.matched_entity_type='PAYMENT_RECEIPT' AND e.matched_entity_id=r.id
      AND e.direction='INBOUND' AND e.channel=r.channel AND upper(trim(e.statement_ref))=upper(trim(r.external_ref))
    ORDER BY (e.match_status='MATCHED') DESC,e.created_at DESC,e.id DESC LIMIT 1)`;
