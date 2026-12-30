import type { SalaryReport } from '../../components/SalaryStatement';
import { statementCompany, type StatementModel, type Month } from '../../components/statement/model';
import { formatKes } from '../../types';
import { monthLabel } from './advanceState';
import type { RecordRow } from './AdvanceHistory';

const date = (s:string) => s.slice(0,10).split('-').reverse().join('/');
const money = (n:number) => formatKes(n).slice(4);

// Each line is a separate advance with its own balance, not a dated payment entry.
export function combinedStatement(report:SalaryReport, rows:RecordRow[]): StatementModel | null {
  const {issuer, employees, asOf, total:t, count}=report;
  if (employees.length!==1 || !count || count!==rows.length) return null;
  const {name,company,batches}=employees[0];
  const records=new Map(rows.map(row=>[row.advance_no,row]));
  if (batches.length!==count || records.size!==count) return null;
  const months = new Map<string,Month>();
  let overdue=false;
  let gross=0, fee=0, net=0, recovered=0, balance=0;
  for (const b of batches) {
    const r=records.get(b.advance_no);
    if (!r || r.account_no!==b.account_no || r.requested_amount_cents!==b.gross ||
      r.processing_fee_cents!==b.fee || r.net_payout_cents!==b.net ||
      r.remaining_recovery_cents!==b.balance || b.gross!==b.balance+b.recovered) return null;
    records.delete(b.advance_no);
    gross+=b.gross; fee+=b.fee; net+=b.net; recovered+=b.recovered; balance+=b.balance;
    if (b.accumulated!==gross) return null;
    if (r.status==='EMPLOYER_OVERDUE' && b.balance>0) overdue=true;
    const group=monthLabel(r.salary_period);
    if (!months.has(group)) months.set(group,{name:'Payroll · '+group,lines:[],closing:''});
    months.get(group)!.lines.push({
      date:date(b.requested),
      text:[b.advance_no+' · '+b.account_no, r.channel==='EMPLOYEE_PORTAL'?'Staff app':r.channel, 'Fee '+money(b.fee)+' / Net '+money(b.net),
        'Cumulative '+money(b.accumulated),r.settled_at?'Settled '+date(r.settled_at):''].filter(Boolean).join('\n'),
      ref:[b.provider_ref,b.recovery || r.recovery_statement_ref || r.recovery_journal_no].filter(Boolean).join('\n') || '-',
      debit:money(b.gross),credit:money(b.recovered),balance:money(b.balance),
    });
  }
  if (gross!==t.gross || fee!==t.fee || net!==t.net || recovered!==t.recovered || balance!==t.balance) return null;
  const pct=t.gross ? Math.min(100,Math.floor(t.recovered*100/t.gross)) : 0;
  const owing=t.balance>0;
  const stamp=asOf.replaceAll('-','');
  const reference='SA-'+batches[0].account_no+'-'+stamp;
  return {
    combined:true,plan:undefined,company:statementCompany(issuer),product:'Salary advance · All batches',
    owner:name,ownerLines:[company],account:'',reference,asOf:date(asOf),
    status:!owing ? {text:'PAID',tone:'good'} : overdue ? {text:'OVERDUE',tone:'bad'} :
      {text:t.recovered?'PART PAID':'UNPAID',tone:'plain'},
    details:[['Issued',date(asOf)],['Advances',String(count)],['Net paid',formatKes(t.net)],['Currency','KES']],
    tiles:[['Amount advanced',formatKes(t.gross)],['Fees included',formatKes(t.fee)],
      ['Recovered',formatKes(t.recovered)],['Balance due',formatKes(t.balance)]],
    bars:[{title:'Repayment progress',right:formatKes(t.recovered)+' of '+formatKes(t.gross),
      pct,left:pct+'% repaid',note:owing?formatKes(t.balance)+' outstanding':'Fully repaid',good:true}],
    months:[...months.values()],
    totals:[['Total advanced',money(t.gross)],['Total recovered',money(t.recovered)]],
    result:['Balance due',formatKes(t.balance)],owing,
    uses:['Amounts in KES. Fees were deducted at payout. Cumulative amounts show total borrowing before repayments. Each balance is for one advance.'],
    how:{lead:owing?'Your employer recovers '+formatKes(t.balance)+' through payroll.':'No outstanding salary advances.',
      text:'Quote the advance number or employee subaccount for support. Only the employer account accepts payments.'},
    file:'MKASH - Salary advances - '+asOf,
  };
}
