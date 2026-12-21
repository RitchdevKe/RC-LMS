// One demand source for dashboard, credit and portfolio reporting. An approved
// payroll request is counted once, even when its batch is pending or partly paid.
export const OPEN_LOAN_DEMAND = `(
  SELECT a.id, a.application_no AS reference, a.product_family, a.created_at,
         a.requested_amount_cents, a.borrower_name, a.status
  FROM credit_applications a
  WHERE a.status IN ('SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED','APPROVED')
    AND a.product_family <> 'PAYROLL_FINANCING' AND a.structure <> 'REVOLVING'
    AND NOT EXISTS (SELECT 1 FROM facilities f WHERE f.application_id=a.id
      AND (f.disbursed_principal_cents > 0 OR f.status IN ('SETTLED','WRITTEN_OFF')
        OR EXISTS (SELECT 1 FROM facility_drawdowns d WHERE d.facility_id=f.id)))
  UNION ALL
  SELECT a.id, a.application_no, a.product_family, a.created_at,
         a.requested_amount_cents-COALESCE(f.disbursed_principal_cents,0), a.borrower_name, a.status
  FROM credit_applications a
  JOIN payroll_application_intents i ON i.application_id=a.id AND i.kind='LOAN'
  LEFT JOIN facilities f ON f.application_id=a.id
  WHERE a.product_family='PAYROLL_FINANCING'
    AND a.status IN ('SUBMITTED','UNDERWRITING','CONDITIONALLY_APPROVED','APPROVED')
    AND (f.id IS NULL OR f.status='ACTIVE')
    AND a.requested_amount_cents>COALESCE(f.disbursed_principal_cents,0)
  UNION ALL
  SELECT b.id, b.batch_no, f.product_family, COALESCE(b.locked_at,b.created_at),
         COALESCE(CAST(ROUND(b.total_net_salary_cents*10000.0/(10000-t.fee_bps)) AS INTEGER)-t.funded_cents,SUM(l.net_salary_cents)), f.obligor_name, b.status
  FROM payroll_batches b
  JOIN facilities f ON f.id=b.facility_id AND f.obligor_id=b.sme_id AND f.product_family='PAYROLL_FINANCING'
  LEFT JOIN payroll_batch_terms t ON t.batch_id=b.id
  JOIN payroll_lines l ON l.batch_id=b.id AND l.payout_status IN ('PENDING','FAILED')
  WHERE b.status IN ('SME_APPROVED','RELEASE_PENDING','PARTIALLY_DISBURSED')
    AND b.approved_by_sme IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM payroll_application_intents i WHERE i.application_id=f.application_id AND i.kind='LOAN')
  GROUP BY b.id HAVING SUM(l.net_salary_cents)>0
)`;
