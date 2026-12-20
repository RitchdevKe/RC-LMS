import {formatKes} from '../../types';
export function IndividualQuote({amount,days,rate}:{amount:number;days:number;rate?:number}){
  if(rate==null)return <p role="alert">Pricing unavailable. Refresh before proceeding.</p>;
  const interest=Math.round(amount*rate*(days/30)/10000);
  return <div className="rounded-xl bg-[#f1f8fa] p-3 text-xs text-[#075962]">
    <strong>Individual Loan &middot; {rate/100}% per month &middot; {days/30} month{days===30?'':'s'}</strong>
    <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
      <div>Upfront interest<strong className="block">{formatKes(interest)}</strong></div>
      <div>Net payout<strong className="block">{formatKes(amount-interest)}</strong></div>
      <div>Due at maturity<strong className="block">{formatKes(amount)}</strong></div>
    </div>
  </div>
}
