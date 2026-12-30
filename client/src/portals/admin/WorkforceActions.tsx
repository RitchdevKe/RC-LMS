import {useState} from 'react';
import {UserPlus, Upload, Download, CalendarCheck, Wallet, Banknote, X} from 'lucide-react';
import {apiFetch} from '../../api/client';
import type {AuthUser} from '../../types';
import {mayDo} from '../../utils/access';
import {SalaryStatement} from '../../components/SalaryStatement';
import {MonthlyRoster} from '../sme/MonthlyRoster';
import {downloadRollCall,type Member} from '../sme/rollCallFile';
import {EmployerCreditLimits} from './EmployerCreditLimits';

const button='inline-flex min-h-11 max-w-full items-center justify-center gap-2 rounded-xl border border-[#CBD8F2] bg-white px-3 py-2 text-sm font-semibold text-[#052A95] shadow-sm hover:bg-blue-50';
export function WorkforceActions({company,user,reload}:{company:string;user?:AuthUser;reload:()=>void}){
 const [panel,open]=useState('');
 const [error,fail]=useState('');
 const [busy,wait]=useState(false);
 const canView=mayDo(user,'canView','payroll:rosters');
 const add=canView&&!user?.isPreview&&mayDo(user,'canAdd','payroll:rosters')&&mayDo(user,'canEdit','payroll:rosters');
 const show=(key:string)=>{
   if(['new','upload','monthly'].includes(panel)&&!confirm('Close employee preparation? Unsaved entries will be lost.'))return;
   fail('');open(key);
 };
 async function download(){
   fail('');wait(true);
   try{
     const {period,rows}=await apiFetch<{period:string;rows:Member[]}>('/sme/roster/monthly?smeId='+encodeURIComponent(company));
     downloadRollCall(period,rows);
   }catch(e){fail((e as Error).message)}finally{wait(false)}
 }
 return <section aria-label="Workforce actions" className="min-w-0 space-y-3">
   <div className="flex flex-wrap gap-2">
    {add&&<>
     <button className="rc-btn-primary inline-flex min-h-11 items-center gap-2 rounded-xl px-4 py-2 text-sm font-bold" onClick={()=>show('new')}><UserPlus size={17}/>Add employee</button>
     <button className={button} onClick={()=>show('upload')}><Upload size={16}/>Upload Excel</button>
    </>}
    {canView&&<>
     {!user?.isPreview&&<button className={button} onClick={download} disabled={busy}><Download size={16}/>{busy?'Preparing…':'Download roster'}</button>}
     <button className={button} onClick={()=>show('monthly')}><CalendarCheck size={16}/>Monthly roll call</button>
    </>}
    {mayDo(user,'canView','registration:customer360','registration:smes','payroll:rosters')&&<button className={button} onClick={()=>show('limits')}><Wallet size={16}/>Credit limits</button>}
    <button className={button} onClick={()=>document.getElementById('company-advances')?.focus()}><Banknote size={16}/>Salary advances</button>
    {!user?.isPreview&&mayDo(user,'canView','loans:salary-advance')&&<SalaryStatement smeId={company}/>}
   </div>
   {error&&<p role="alert" className="text-sm text-rose-800">{error}</p>}
   {panel&&<div className="pay-workspace min-w-0 space-y-3 rounded-2xl border border-blue-100 bg-[#F3F6FC] p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
     <h3 className="font-bold text-[#162E6E]">{{new:'Add employee',upload:'Upload new employees',monthly:'Monthly roll call',limits:'Credit limits'}[panel]}</h3>
     <button className={button} onClick={()=>show('')}><X size={16}/>Close</button>
    </div>
    {panel==='limits'?<EmployerCreditLimits employerId={company} changed={reload}/>:<MonthlyRoster key={panel} scope={company} focus={panel==='monthly'?'':panel} onReload={reload}/>}
   </div>}
 </section>;
}
