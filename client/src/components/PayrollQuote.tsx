const kes=(c:number)=>'KES '+(c/100).toLocaleString('en-KE',{minimumFractionDigits:2,maximumFractionDigits:2});
export const grossPayroll=(net:number,bps:number)=>Math.round(net*10000/(10000-bps));
export const ceiling=(net=0,bps=300,available=Infinity)=>Math.min(available,Math.ceil(grossPayroll(net,bps)/10000)*10000);
export function PayrollQuote({amount,line,net,choose}:{amount:number;line:any;net:number;choose:(n:number)=>void}){
 if(!line||!(amount>0))return null;
 const gross=Math.round(amount*100),bps=line.fee_bps;
 const fee=Math.round(gross*bps/10000);
 const cap=ceiling(net,bps,line.available??line.available_limit_cents);
 const suggestion=ceiling(gross,bps);
 return <section className="space-y-1 rounded-xl border border-purple-200 bg-purple-50 p-3 text-xs text-[#310264]" aria-label="Payroll fee estimate">
   <p>Processing fee ({bps/100}%) <b>{kes(fee)}</b> at release. Available for payroll <b>{kes(gross-fee)}</b>.</p>
   <p>Maximum request {kes(cap)}. Only the amount needed for employee pay and advance deductions is funded. Interest is {line.batch_rate_bps/100}% for 30 days on funded principal.</p>
   {suggestion>gross&&suggestion<=cap&&<button className="min-h-11 rounded-lg bg-[#480371] px-3 py-2 font-semibold text-white" type="button" onClick={()=>choose(suggestion/100)}>
     Request {kes(suggestion)} to cover {kes(gross)} after fees
   </button>}
   {suggestion>cap&&gross<=net&&gross<cap&&<p>Covering {kes(gross)} after the fee would exceed your available credit.</p>}
 </section>
}

export function PayrollBreakdown({batch:b}:{batch:any}){
 if(b?.rate_bps==null)return null;
 const funded=Number(b.funded_cents)>0;
 const principal=funded?b.funded_cents:grossPayroll(b.total_net_salary_cents,b.fee_bps);
 const fee=funded?b.fee_cents:principal-b.total_net_salary_cents;
 const interest=funded?b.interest_cents:Math.round(principal*b.rate_bps/10000);
 return <section className="my-3 space-y-3 rounded-xl border border-[#decfed] bg-[#fbf8ff] p-4 text-xs text-[#310264]" aria-label="Payroll financing breakdown">
   <h3 className="font-bold">{funded?'Funded payroll':'Estimated funding'} {b.loan_no&&' · '+b.loan_no}</h3>
   <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
   {Object.entries({'Gross principal':principal,['Fee withheld ('+b.fee_bps/100+'%)']:fee,'Payroll after fee':principal-fee,
      ['30-day interest ('+b.rate_bps/100+'%)']:interest,'Principal + interest':principal+interest,...(funded?{'Still due':b.loan_due}:{})})
     .map(([label,value])=><div key={label}>{label}<strong className="block break-words">{kes(Number(value))}</strong></div>)}
   </div>
   <p>{b.effective_maturity_date?'Due '+b.effective_maturity_date+'. ':'Due 30 days after disbursement. '}Each employee receives their allocated salary less outstanding advances.</p>
 </section>
}
