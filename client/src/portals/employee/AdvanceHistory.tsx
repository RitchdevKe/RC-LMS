import { useMemo } from 'react';
import { ChevronDown, Download, FileText, RefreshCw, Wallet } from 'lucide-react';
import { PrivateSalary } from './SalaryPrivacy';
import { StatementActions, StatementButton, StatementSheet } from '../../components/LoanStatement';
import { STATEMENT_STATUSES, type SalaryReport } from '../../components/SalaryStatement';
import { formatKes } from '../../types';
import { monthLabel, statusLabel } from './advanceState';
import { combinedStatement } from './combinedStatement';

export type RecordRow = {
  id:string; advance_no:string; salary_period:string; requested_at:string; settled_at:string;
  status:string; channel:string; requested_amount_cents:number; net_salary_snapshot_cents:number;
  net_payout_cents:number; processing_fee_cents:number; remaining_recovery_cents:number;
  recovery_amount_cents:number | null; account_no:string; provider_ref:string; disbursement_journal_no:string;
  disbursement_journal_status:string; recovery_statement_ref:string; recovery_batch_no:string;
  recovery_journal_no:string; payroll_netting_journal_no:string; settlement_ref:string;
  outbound_statement_ref:string; snapshot_id:string; confirmed_roster_id:string;
};

function day(value:string) {
  return new Date(value).toLocaleDateString('en-GB',{timeZone:'Africa/Nairobi',day:'numeric',month:'short',year:'numeric'});
}



type Props = {
  rows:RecordRow[];
  report:SalaryReport | null;
  download:(name:string,record:unknown)=>void;
  help:()=>void;
  refresh:()=>void;
  request:()=>void;
};

function Entries({rows,report,download,help}:Pick<Props,'rows'|'report'|'download'|'help'>) {
  const groups = new Map<string,RecordRow[]>();
  const batches = new Map(report?.employees[0]?.batches.map(b=>[b.advance_no,b]));
  for (const row of rows) {
    const month=row.salary_period || 'Payroll month unavailable';
    if(!groups.has(month)) groups.set(month,[]);
    groups.get(month)!.push(row);
  }
  return <div className="staff-records">
    {Array.from(groups,([month,entries])=><section key={month}>
      <div className="staff-month">
        <h3>{monthLabel(month)}</h3>
        <span>{entries.length} {entries.length===1?'request':'requests'}
          {report && <> · Advanced <b>{formatKes(entries.reduce((sum,r)=>sum+r.requested_amount_cents,0))}</b>
            {' · '}Due <b>{formatKes(entries.reduce((sum,r)=>sum+r.remaining_recovery_cents,0))}</b></>}
        </span>
      </div>
      {entries.map(h=>{
        const batch=batches.get(h.advance_no);
        const paid=STATEMENT_STATUSES.includes(h.status);
        return <details key={h.id} className="staff-record">
          <summary>
            <span className="staff-entry-id"><FileText size={18}/><span><b>{h.advance_no}</b><small>{day(h.requested_at)} · {h.channel==='EMPLOYEE_PORTAL'?'Staff app':h.channel}</small></span></span>
            <span className="staff-entry-status" data-status={h.status}>{statusLabel(h.status)}</span>
            <span><small>{paid?'Advanced':'Requested'}</small><b>{formatKes(h.requested_amount_cents)}</b></span>
            <span><small>{paid?'Balance due':'Quoted net'}</small><b>{formatKes(paid?h.remaining_recovery_cents:h.net_payout_cents)}</b></span>
            <ChevronDown aria-hidden="true" size={19}/>
          </summary>
          <div className="staff-record-body">
            {h.status==='REQUESTED'&&<p role="status">Payment has not been confirmed. Refresh history to check before requesting again.</p>}
            {h.status==='FAILED'&&<p>Payout failed. <button type="button" className="staff-link" onClick={help}>Get help</button></p>}
            <dl>
              <div><dt>Processing fee</dt><dd>{formatKes(h.processing_fee_cents)}</dd></div>
              <div><dt>{paid?'Net payout':'Quoted net payout'}</dt><dd>{formatKes(h.net_payout_cents)}</dd></div>
              {paid&&<div><dt>Recovered</dt><dd>{formatKes(h.requested_amount_cents-h.remaining_recovery_cents)}</dd></div>}
              {batch&&<div><dt>Total borrowed to this date</dt><dd>{formatKes(batch.accumulated)}</dd></div>}
              {h.settled_at&&<div><dt>Settled</dt><dd>{day(h.settled_at)}</dd></div>}
            </dl>
            {paid&&h.account_no&&<StatementButton id={h.id} advance account={h.account_no}/>}
            <details>
            <summary>Details &amp; receipt</summary>
            <dl>
              <div><dt>Net salary</dt><dd><PrivateSalary cents={h.net_salary_snapshot_cents}/></dd></div>
              {[
                ['Advance',h.advance_no],['Employee subaccount',h.account_no],['Provider reference',h.provider_ref],
                ['Salary snapshot',h.snapshot_id],
                ['Confirmed roster',h.confirmed_roster_id],['Payout statement',h.outbound_statement_ref],
                ['Payout journal',h.disbursement_journal_no || (h.status==='REQUESTED'?'Awaiting settlement':'No linked journal')],
                ['Journal status',h.disbursement_journal_status],['Recovery statement',h.recovery_statement_ref],
                ['Recovered on statement',h.recovery_amount_cents == null ? '' : formatKes(h.recovery_amount_cents)],
                ['Payroll batch',h.recovery_batch_no],['Settlement',h.settlement_ref],
                ['Recovery journal',h.recovery_journal_no || h.payroll_netting_journal_no || (h.settlement_ref?'Journal unverified':'')],
              ].map(([label,value])=>value?<div key={label}><dt>{label}</dt><dd>{value}</dd></div>:null)}
            </dl>
            <p className="mt-2 text-xs">The JSON receipt includes your salary and payout details. Keep it private.</p>
            <button type="button" className="staff-link" onClick={()=>download(h.advance_no+'_statement.json',h)}>
              <Download size={16}/> Download JSON
            </button>
          </details>
          </div>
        </details>;
      })}
    </section>)}
  </div>;
}

export function AdvanceHistory({rows,report,download,help,refresh,request}:Props) {
  const paid = useMemo(()=>rows.filter(r=>STATEMENT_STATUSES.includes(r.status)),[rows]);
  const other = rows.filter(r=>!STATEMENT_STATUSES.includes(r.status));
  const model = useMemo(()=>report && combinedStatement(report,paid),[report,paid]);
  const history = <Entries rows={paid} report={model?report:null} download={download} help={help}/>;
  return <div className="staff-history">
    <div className="staff-history-heading">
      <div><h1>History &amp; statements</h1><p>Salary advances · All payroll months</p>{report?.employees[0]?.batches[0]?.account_no&&<p>Tracking only · Employee subaccount <strong>{report.employees[0].batches[0].account_no}</strong></p>}</div>
      <div className="staff-tools">
        <button type="button" className="staff-link" onClick={refresh}><RefreshCw size={15}/>Refresh history</button>
        {model&&<StatementActions m={model}/>}
      </div>
    </div>
    {model ? <StatementSheet m={model}>
      <section className="staff-paid">
        <h2>Advance activity</h2>
        <p>Grouped by payroll month. Open an advance for its fees, repayments and individual statement.</p>
        {history}
      </section>
    </StatementSheet> : paid.length ? <div className="staff-panel">
      <p role="alert">The combined statement could not be verified. Refresh history to check the latest records.</p>
      {history}
    </div> : <div className="staff-empty">
      <Wallet size={32}/><h2>{other.length?'No paid advances yet':'No advances yet'}</h2>
      <p>Your statement will appear here after your first confirmed payout.</p>
      {!other.length&&<button type="button" onClick={request}>Check eligibility</button>}
    </div>}
    {other.length>0 && <section className="staff-panel staff-other">
      <h2>Other requests</h2>
      <p>These requests have no confirmed payout and are excluded from statement totals.</p>
      <Entries rows={other} report={null} download={download} help={help}/>
    </section>}
  </div>;
}
