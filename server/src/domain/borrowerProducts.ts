import type { DatabaseSync } from 'node:sqlite';

export function productError(db:DatabaseSync,type:string,id:string,family:string){
  if(type==='INDIVIDUAL')return family==='INDIVIDUAL_LOAN'?null:'Individual borrowers can only apply for Individual Loans.';
  const s=db.prepare('SELECT payroll_financing_enabled, working_capital_enabled FROM smes WHERE id=?').get(id);
  if(family==='WORKING_CAPITAL'&&s?.working_capital_enabled)return null;
  if(family==='PAYROLL_FINANCING'&&s?.payroll_financing_enabled)return null;
  if(family==='SALARY_ADVANCE')return 'Salary advances are for eligible employees through Staff or USSD.';
  return 'This product is unavailable for the registered borrower type.';
}
export function dueMonth(today:string,months:number){
  const [year,month,day]=today.split('-').map(Number);
  const last=new Date(Date.UTC(year,month+months-1,0)).getUTCDate();
  return new Date(Date.UTC(year,month+months-1,Math.min(day,last))).toISOString().slice(0,10);
}
