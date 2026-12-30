import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { formatKes } from '../../types';
import { StatementActions, StatementSheet } from '../../components/LoanStatement';
import { statementCompany, type StatementModel } from '../../components/statement/model';
import { STATEMENT_STATUSES, type SalaryReport } from '../../components/SalaryStatement';

type Source = {
  advance_no:string; status:string; requested_amount_cents:number; processing_fee_cents:number;
  net_payout_cents:number; remaining_recovery_cents:number; snapshot_period:string;
  channel:string; settled_at?:string; recovery_statement_ref?:string;
};
type Employee = SalaryReport['employees'][number];
const date = (iso:string)=>iso.slice(0,10).split('-').reverse().join('/');
const num = (n:number)=>formatKes(n).slice(4);
const keyOf = (e:Employee)=>e.batches[0].advance_no;

function reconcile(report:SalaryReport, advances:Source[]) {
  const paid = advances.filter(a=>STATEMENT_STATUSES.includes(a.status));
  const rows = new Map(paid.map(a=>[a.advance_no,a]));
  if (!paid.length || rows.size!==paid.length || rows.size!==report.count) return null;
  const seen = new Set<string>();
  const fields = ['gross','fee','net','recovered','balance'] as const;
  for(const e of report.employees) {
    if (!e.batches.length) return null;
    for(const b of e.batches) {
      const a=rows.get(b.advance_no);
      if (!a || seen.has(b.advance_no) || !b.account_no || b.gross!==a.requested_amount_cents ||
        b.fee!==a.processing_fee_cents || b.net!==a.net_payout_cents || b.balance!==a.remaining_recovery_cents ||
        b.gross!==b.balance+b.recovered) return null;
      seen.add(b.advance_no);
    }
    if(fields.some(k=>e.batches.reduce((s,b)=>s+b[k],0)!==e.totals[k]))return null;
  }
  if(seen.size!==rows.size || fields.some(k=>report.employees.reduce((s,e)=>s+e.totals[k],0)!==report.total[k]))return null;
  return rows;
}

function employerModel(report:SalaryReport, rows:Map<string,Source>, selected?:Employee): StatementModel {
  const {asOf,issuer}=report;
  const people=selected?[selected]:report.employees;
  const t=selected?selected.totals:report.total;
  const count=selected?selected.batches.length:report.count;
  const owing=t.balance>0;
  const overdue=people.some(e=>e.batches.some(b=>b.balance>0 && rows.get(b.advance_no)?.status==='EMPLOYER_OVERDUE'));
  const pct=t.gross?Math.min(100,Math.floor(t.recovered*100/t.gross)):0;
  const reference=(selected?'EMP-':'ORG-')+(selected?people[0].batches[0].account_no:people[0].batches[0].salary_account)+'-'+asOf.replaceAll('-','');
  return {
    combined:true,plan:undefined, company:statementCompany(issuer), product:selected?'Employee salary advances':'Employer salary advances',
    owner:selected?.name || people[0].company, ownerLines:selected?[selected.company]:[people.length+' '+(people.length===1?'employee':'employees')+' with paid advances'],
    asOf:date(asOf), account:people[0].batches[0].salary_account,reference,
    status:!owing?{text:'PAID',tone:'good'}:overdue?{text:'OVERDUE',tone:'bad'}:{text:t.recovered?'PART PAID':'UNPAID',tone:'plain'},
    details:[['Issued',date(asOf)],['Advances',String(count)],['Net paid',formatKes(t.net)],['Currency','KES']],
    tiles:[['Advanced',formatKes(t.gross)],['Fees included',formatKes(t.fee)],['Recovered',formatKes(t.recovered)],['Balance due',formatKes(t.balance)]],
    bars:[{title:'Repayment progress',right:formatKes(t.recovered)+' of '+formatKes(t.gross),pct,
      left:pct+'% recovered',note:owing?formatKes(t.balance)+' outstanding':'Fully repaid',good:true}],
    months:people.map(e=>({
      name:e.name+' · '+e.batches.length+' '+(e.batches.length===1?'advance':'advances')+' · Due '+formatKes(e.totals.balance),
      closing:'',
      lines:e.batches.map(b=>{
        const r=rows.get(b.advance_no)!;
        return {date:date(b.requested), text:[b.advance_no+' · '+b.account_no,
          r.snapshot_period && 'Payroll '+r.snapshot_period,
          'Fee '+num(b.fee)+' / Net '+num(b.net),'Cumulative '+num(b.accumulated),
          r.settled_at && 'Settled '+date(r.settled_at)].filter(Boolean).join('\n'),
          ref:[b.provider_ref,b.recovery || r.recovery_statement_ref].filter(Boolean).join('\n') || '-',
          debit:num(b.gross),credit:num(b.recovered),balance:num(b.balance)};
      }),
    })),
    totals:[['Total advanced',num(t.gross)],['Total recovered',num(t.recovered)]],
    result:['Balance due',formatKes(t.balance)],owing,
    uses:['Amounts in KES. Fees are included in the gross advance. Cumulative borrowing is per employee before repayments. Pending and failed payouts are excluded.'],
    how:{lead:owing?'Recover the outstanding balance through payroll or remittance.':'No outstanding balance.',
      text:'Pay the employer salary advance account only. Employee subaccounts are for tracking.'},
    file:'MKASH - Salary advances - '+reference,
  };
}

export function EmployerStatement({advances,refresh}:{advances:Source[];refresh:()=>void}) {
  const [report,setReport]=useState<SalaryReport>();
  const [selection,select]=useState('');
  const [error,fail]=useState('');
  const [revision,reload]=useState(0);
  useEffect(()=>{
    let active=true;
    apiFetch<SalaryReport>('/sme/salary-statement').then(data=>{if(active)setReport(data);})
      .catch(e=>{if(active)fail(e instanceof Error?e.message:'Unable to load the statement.');});
    return ()=>{active=false;};
  },[revision]);
  const rows=useMemo(()=>report && reconcile(report,advances),[report,advances]);
  const employee=rows && report?.employees.find(e=>keyOf(e)===selection);
  const model=report && rows && (!selection || employee) ? employerModel(report,rows,employee || undefined):null;
  const retry=()=>{refresh();select('');fail('');setReport(undefined);reload(n=>n+1);};
  return <section id="employer-statement" aria-label="Salary advance statement" className="pay-report">
    {error || (report && !model) ? <div role="alert">
      {error || 'The ledger and statement differ. Refresh to check the latest payments.'}
      <button type="button" className="pay-refresh" onClick={retry}>Refresh statement</button>
    </div> : !model || !report || !rows ? <p role="status">Checking the statement against paid advances…</p> :
    <>
      <div className="pay-tools">
        <label>Statement for
          <select value={selection} onChange={e=>select(e.target.value)}>
            <option value="">All employees</option>
            {report.employees.map(e=><option key={keyOf(e)} value={keyOf(e)}>{e.name} · {keyOf(e)}</option>)}
          </select>
        </label>
        <button type="button" onClick={retry}><RefreshCw size={15}/> Refresh statement</button>
        <StatementActions m={model}/>
      </div>
      <StatementSheet m={model}>
        <section className="pay-people">
          <h2>Employee breakdown</h2>
          <p>Open an employee to see each advance, payment reference and balance.</p>
          {(employee?[employee]:report.employees).map(e=><details key={keyOf(e)} open={employee===e || report.employees.length===1}>
            <summary>
              <span><b>{e.name}</b><small>{e.batches.length} {e.batches.length===1?'advance':'advances'}</small></span>
              <span><small>Advanced</small><b>{formatKes(e.totals.gross)}</b></span>
              <span><small>Recovered</small><b>{formatKes(e.totals.recovered)}</b></span>
              <span><small>Balance due</small><b>{formatKes(e.totals.balance)}</b></span>
              <ChevronDown size={18} aria-hidden="true"/>
            </summary>
            {e.batches.map(b=>{
              const r=rows.get(b.advance_no)!;
              return <div key={b.advance_no} className="pay-item">
                <div><strong>{b.advance_no} · Subaccount {b.account_no}</strong>
                  <span>{date(b.requested)} · {r.channel==='EMPLOYEE_PORTAL'?'Staff app':r.channel} · {r.snapshot_period || 'No payroll period'}</span>
                </div>
                <dl>{[['Advanced',b.gross],['Fee',b.fee],['Net paid',b.net],['Recovered',b.recovered],['Due',b.balance],['Total borrowed to date',b.accumulated]].map(([name,n])=>
                  <div key={name}><dt>{name}</dt><dd>{formatKes(Number(n))}</dd></div>)}</dl>
                <p>Payout reference · {b.provider_ref || 'Unavailable'}</p>
                {(b.recovery || r.recovery_statement_ref) && <p>Recovery · {b.recovery || r.recovery_statement_ref}</p>}
                {r.settled_at && <p>Settled · {date(r.settled_at)}</p>}
              </div>;
            })}
          </details>)}
        </section>
      </StatementSheet>
    </>}
  </section>;
}
