import { Download } from 'lucide-react';
import { StatementButton } from '../../components/LoanStatement';
import { formatKes } from '../../types';
import { monthLabel, statusLabel } from './advanceState';

type RecordRow = {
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

export function AdvanceHistory({rows,download,help}:{rows:RecordRow[];download:(name:string,record:unknown)=>void;help:()=>void}) {
  const groups = new Map<string,RecordRow[]>();
  for (const row of rows) {
    const month=row.salary_period || 'Payroll month unavailable';
    if(!groups.has(month)) groups.set(month,[]);
    groups.get(month)!.push(row);
  }
  return <div className="staff-records">
    {Array.from(groups,([month,entries])=><section key={month}>
      <h3>{monthLabel(month)} <span>· {entries.length} {entries.length===1?'request':'requests'}</span></h3>
      {entries.map(h=><details key={h.id} className="staff-record">
        <summary>
          <span>{day(h.requested_at)} · {statusLabel(h.status)}</span>
          <strong>{formatKes(h.requested_amount_cents)}</strong>
        </summary>
        <div className="staff-record-body">
          {h.status==='REQUESTED'&&<p role="status">Payment has not been confirmed. Refresh history to check before requesting again.</p>}
          {h.status==='FAILED'&&<p>Payout failed. <button type="button" className="staff-link" onClick={help}>Get help</button></p>}
          <dl>
            <div><dt>Requested via</dt><dd>{h.channel==='EMPLOYEE_PORTAL'?'Staff portal':h.channel}</dd></div>
            <div><dt>Processing fee</dt><dd>{formatKes(h.processing_fee_cents)}</dd></div>
            <div><dt>{['REQUESTED','FAILED'].includes(h.status)?'Quoted net payout':'Net payout'}</dt><dd>{formatKes(h.net_payout_cents)}</dd></div>
            {h.remaining_recovery_cents>0&&<div><dt>Outstanding</dt><dd>{formatKes(h.remaining_recovery_cents)}</dd></div>}
            {h.recovery_amount_cents!=null&&<div><dt>Recovered</dt><dd>{formatKes(h.recovery_amount_cents)}</dd></div>}
            {h.settled_at&&<div><dt>Settled</dt><dd>{day(h.settled_at)}</dd></div>}
          </dl>
          <StatementButton id={h.id} advance/>
          <details>
            <summary>Details &amp; receipt</summary>
            <dl>
              {[
                ['Advance',h.advance_no],['Loan account',h.account_no],['Provider reference',h.provider_ref],
                ['Salary',formatKes(h.net_salary_snapshot_cents)],['Salary snapshot',h.snapshot_id],
                ['Confirmed roster',h.confirmed_roster_id],['Payout statement',h.outbound_statement_ref],
                ['Payout journal',h.disbursement_journal_no || (h.status==='REQUESTED'?'Awaiting settlement':'No linked journal')],
                ['Journal status',h.disbursement_journal_status],['Recovery statement',h.recovery_statement_ref],
                ['Payroll batch',h.recovery_batch_no],['Settlement',h.settlement_ref],
                ['Recovery journal',h.recovery_journal_no || h.payroll_netting_journal_no || (h.settlement_ref?'Journal unverified':'')],
              ].map(([label,value])=>value?<div key={label}><dt>{label}</dt><dd>{value}</dd></div>:null)}
            </dl>
            <button type="button" className="staff-link" onClick={()=>download(h.advance_no+'_statement.json',h)}>
              <Download size={16}/> Download JSON
            </button>
          </details>
        </div>
      </details>)}
    </section>)}
  </div>;
}
