import { NET_PAY_BANDS, MIN_NET_KES, MAX_BANDED_KES } from '../../../server/src/domain/salaryBands';
const kes=(amount:number)=>amount.toLocaleString('en-KE');
export function SalaryBands({expanded=false}:{expanded?:boolean}){
  return <details open={expanded} className="min-w-0 rounded-2xl border border-[#D0DCF2] bg-white p-3 text-sm text-[#122654]">
    <summary className="cursor-pointer font-bold leading-6">Salary advance limits</summary>
    <p className="my-2">Based on confirmed monthly net pay in KES. Each upper bound is included.</p>
    <dl className="divide-y divide-[#DAE3F5] tabular-nums">
      <div className="flex flex-wrap justify-between gap-1 py-2"><dt>Below {kes(MIN_NET_KES)}</dt><dd>No advance</dd></div>
      {NET_PAY_BANDS.map(([max,limit],i)=>
        <div key={max} className="flex flex-wrap justify-between gap-1 py-2">
          <dt>{i===0?kes(MIN_NET_KES):'Over '+kes(NET_PAY_BANDS[i-1][0])} to {kes(max)}</dt>
          <dd className="font-bold text-[#082D92]">KES {kes(limit)}</dd>
        </div>)}
      <div className="flex flex-wrap justify-between gap-1 py-2"><dt>Above {kes(MAX_BANDED_KES)}</dt><dd className="font-semibold">Manual approval</dd></div>
    </dl>
    <p className="mt-2 text-[#3C4F75]">Request in KES 1,000 steps. Outstanding and pending advances reduce the amount available. Employer and individual limits still apply.</p>
  </details>;
}
