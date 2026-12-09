import React from 'react';

export function DocumentReview({ summary }: { summary: any }) {
  const review = summary?.documentReview;
  const metrics = summary?.cashMetrics;
  if (!review && !metrics) return null;
  const kes = (value: number | null) => value === null ? 'Insufficient evidence' : 'KES ' + value.toLocaleString('en-KE',{maximumFractionDigits:2});
  return <section className="my-3 space-y-2 rounded-xl border bg-white p-3 text-xs">
    {review && <>
      <h4 className="font-bold">Document review</h4>
      <p>{review.scope} · {review.reason || 'Issuer confirmation required.'}</p>
      {review.findings.map((finding: any, index: number) =>
        <p key={index}><strong>{finding.kind === 'concern' ? 'Review concern · ' : ''}{finding.label}</strong> — “{finding.quote}”</p>)}
    </>}
    {metrics && <>
      <h4 className="font-bold">Statement cash estimates · {metrics.fromMonth} to {metrics.toMonth}</h4>
      <p>Average recurring receipts per day (DRR) {kes(metrics.drrKes)} · per month (MRR) {kes(metrics.mrrKes)} · annualised (ARR) {kes(metrics.arrKes)}</p>
      <p>Average monthly classified operating spend (gross burn) {kes(metrics.grossMonthlyBurnKes)} · net burn {kes(metrics.netMonthlyBurnKes)}</p>
      <p>Unclassified credits {kes(metrics.unclassifiedCreditsKes)} · debits {kes(metrics.unclassifiedDebitsKes)}</p>
      <p>Estimates use explicitly labelled transactions over {metrics.months} calendar month(s), including partial months. A negative net burn means cash generation. Balance check: {summary.reconciliation?.status}.</p>
      <details><summary>Source table rows</summary>Recurring receipts: {metrics.recurringRows.join(', ') || 'None'}<br/>Operating receipts: {metrics.receiptRows.join(', ') || 'None'}<br/>Operating spend: {metrics.expenseRows.join(', ') || 'None'}</details>
    </>}
  </section>;
}
