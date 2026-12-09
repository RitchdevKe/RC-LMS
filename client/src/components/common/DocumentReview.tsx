import React, { useEffect, useState } from 'react';
import { apiFetch, getStoredToken } from '../../api/client';

export function DocumentReview({ summary, reviewPath, pdfPath }: { summary: any; reviewPath: string; pdfPath: string }) {
  const [updated,setUpdated] = useState<any>(null);
  const [source,setSource] = useState('');
  const [error,setError] = useState('');
  const review = updated || summary?.documentReview;
  useEffect(() => {
    if (review?.status !== 'QUEUED') return;
    let active = true;
    const timer = setInterval(async () => {
      try {
        const {review: current} = await apiFetch<{review:any}>(reviewPath);
        if (active && current && current.status !== 'QUEUED') setUpdated(current);
      } catch { if (active) setError('Unable to refresh review status.'); }
    },4000);
    return () => {active=false; clearInterval(timer);};
  },[review?.status,reviewPath]);
  useEffect(() => () => {if (source) URL.revokeObjectURL(source);},[source]);
  async function loadSource() {
    try {
      const result = await fetch('/api'+pdfPath,{headers:{Authorization:'Bearer '+getStoredToken()}});
      if (!result.ok) throw Error();
      setSource(URL.createObjectURL(new Blob([await result.arrayBuffer()],{type:'application/pdf'})));
      setError('');
    } catch {setError('Unable to load the original PDF.');}
  }
  const metrics = summary?.cashMetrics;
  if (!review && !metrics) return null;
  const kes = (value: number | null) => value === null ? 'Insufficient evidence' : 'KES ' + value.toLocaleString('en-KE',{maximumFractionDigits:2});
  return <section className="my-3 space-y-2 rounded-xl border bg-white p-3 text-xs">
    {review && <>
      <h4 className="font-bold">Document review</h4>
      <p>{review.scope} · {review.reason || 'Issuer confirmation required.'}</p>
      {review.scope?.startsWith('PDF') && review.pages?.length > 0 && !source &&
        <button type="button" className="underline" onClick={loadSource}>Load original PDF for page links</button>}
      {error && <p role="status">{error}</p>}
      {review.pages?.filter((p: any) => p.status === 'MANUAL_REVIEW').map((p: any) =>
        <p key={p.page}>Page {p.page}: {p.reason}</p>)}
      {review.findings.map((finding: any, index: number) =>
        <p key={index}><strong>{finding.kind === 'concern' ? 'Review concern · ' : ''}{finding.label}</strong> {finding.sources?.length ? finding.sources.map((s: any, i: number) => <span key={i}> · {source ? <a className="underline" target="_blank" rel="noopener noreferrer" href={source+'#page='+s.page}>Page {s.page}</a> : <>Page {s.page}</>}: “{s.quote}”</span>) : <> — “{finding.quote}” (page unrecorded)</>}</p>)}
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
