import { useEffect, useRef, useState } from 'react';
import { Download, FileText, Printer, Search, X } from 'lucide-react';
import { apiFetch } from '../../api/client';
import type { AuthUser } from '../../types';
import { mayDo } from '../../utils/access';

const groups = [
  ['ALL','All'],
  ['SALARY_ADVANCE','Salary Advances','loans:salary-advance'],
  ['PAYROLL_FINANCING','Payroll Credit','loans:payroll-financing','loans:register'],
  ['WORKING_CAPITAL','Working Capital','loans:working-capital','loans:register'],
  ['DIGITAL_INFRASTRUCTURE','Digital Infra','loans:digital-infra','loans:register'],
  ['INDIVIDUAL_LOAN','Individual Loans','loans:register'],
  ['SME','SMEs & Employers','registration:smes'],
  ['INDIVIDUAL','Individuals','registration:individuals'],
  ['PAYROLL_BATCH','Payroll Batches','payroll:batches'],
];
const label=(key:string)=>groups.find(g=>g[0]===key)?.[1]??key;
type Hit={id:string;title:string;subtitle:string;type:string;status:string};
type Result={results:Hit[];truncated?:boolean};
const heading=['Category','Name or reference','Details','Status'];
const status=(row:Hit)=>row.status?.replaceAll('_',' ')||'—';
const cells=(row:Hit)=>[label(row.type),row.title,row.subtitle,status(row)];
const csvCell=(s:string)=>'"'+(/^\s*[=+@-]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
const control='inline-flex items-center justify-center min-h-11 gap-1.5 rounded-xl px-2 sm:gap-2 sm:px-4 font-semibold text-white shadow-sm disabled:cursor-not-allowed disabled:opacity-50';

export function QuickSearch({user,compact=false}:{user?:AuthUser;compact?:boolean}){
  const [category,select]=useState('ALL');
  const [query,change]=useState('');
  const [data,set]=useState<Result>();
  const [busy,wait]=useState(false);
  const [error,fail]=useState('');
  const [exporting,exportBusy]=useState(false);
  const revision=useRef(0);
  const input=useRef<HTMLInputElement>(null);
  const options=groups.filter(([k,,...ids])=>k==='ALL'||mayDo(user,'canView',...ids));
  const allowed=mayDo(user,'canView','dashboard:quick-search');
  const matches=data?.results??[];
  function reset(){
    revision.current++;
    set(undefined);fail('');wait(false);
  }
  async function find(key:string){
    reset();
    const q=query.trim();
    if(!q && key==='ALL'){input.current?.focus();return;}
    const run=revision.current;
    wait(true);
    try {
      const result=await apiFetch<Result>('/dashboard/quick-search?'+new URLSearchParams({category:key,q}),{cache:'no-store'});
      if(revision.current===run)set(result);
    }catch{if(revision.current===run)fail('Search failed. Please try again.');}
    finally{if(revision.current===run)wait(false);}
  }
  useEffect(()=>()=>{revision.current++;},[]);
  async function output(mode:'csv'|'pdf'|'print'){
    if(!matches.length||exporting)return;
    exportBusy(true);fail('');
    try{
      const name='MKASH-'+category.toLowerCase()+'-search';
      if(mode==='csv'){
        const rows=[heading,...matches.map(cells)].map(r=>r.map(csvCell).join(','));
        const url=URL.createObjectURL(new Blob(['\uFEFF',rows.join('\r\n')],{type:'text/csv;charset=utf-8'}));
        const a=document.createElement('a');a.href=url;a.download=name+'.csv';a.click();
        setTimeout(()=>URL.revokeObjectURL(url),10000);return;
      }
      if(mode==='print'){
        const frame=document.createElement('iframe');
        frame.title='Print search results';
        frame.style.cssText='position:fixed;width:1px;height:1px;border:0;bottom:0';
        document.body.appendChild(frame);
        const printWindow=frame.contentWindow!;
        const page=printWindow.document;
        page.title='MKASH Quick Search';
        const style=page.createElement('style');
        style.textContent='body{font:11pt/1.45 sans-serif}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:7px;border:1px solid #acadb3;overflow-wrap:anywhere}tr{break-inside:avoid}h1{color:#360864;font-size:16pt}';
        page.head.appendChild(style);
        const title=page.createElement('h1');
        title.textContent='MKASH · Quick Search · '+label(category);
        const table=page.createElement('table');
        const header=table.createTHead().insertRow();
        for(const text of heading){const cell=page.createElement('th');cell.textContent=text;header.appendChild(cell)}
        const body=table.createTBody();
        for(const match of matches){const row=body.insertRow();for(const text of cells(match))row.insertCell().textContent=text;}
        page.body.append(title,table);
        printWindow.onafterprint=()=>frame.remove();
        setTimeout(()=>frame.remove(),120000);
        printWindow.print();
        return;
      }
      const [{jsPDF},{autoTable}]=await Promise.all([import('jspdf'),import('jspdf-autotable')]);
      const doc=new jsPDF({unit:'pt'});
      doc.setFillColor('#360864').rect(0,0,595,72,'F');
      doc.setTextColor('#ffffff').setFontSize(17).text('MKASH   /   Quick Search',36,30);
      doc.setFontSize(11).text(label(category)+'    |    '+matches.length+' displayed records    |    '+new Date().toLocaleDateString('en-GB'),36,52);
      autoTable(doc,{head:[heading],body:matches.map(cells),startY:89,margin:36,headStyles:{fillColor:'#510c77'},styles:{cellPadding:6,fontSize:9,overflow:'linebreak'}});
      doc.save(name+'.pdf');
    }catch{fail('Export failed. Please try again.');}finally{exportBusy(false);}
  }
  if(!allowed)return null;
  return <section aria-label="Quick search" className="min-w-0 space-y-4">
    {!compact && <div><h1 className="font-display text-xl font-bold text-[#310264]">Quick Search</h1>
      <p className="mt-1 text-sm text-[#5b4d72]">Select a category to browse records or enter a name, reference or loan account.</p></div>}
    <form onSubmit={e=>{e.preventDefault();void find(category)}} className="space-y-3">
      <div className="relative">
        <Search size={21} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[#716584]"/>
        <input ref={input} maxLength={100} aria-label="Search customer, facility or payroll batch" value={query}
          onChange={e=>{reset();change(e.target.value)}}
          placeholder={category==='ALL'?'Search by name, account, reference or full ID':'Search within '+label(category)+'…'}
          className="min-h-14 w-full min-w-0 max-[320px]:placeholder:text-transparent rounded-2xl border border-[#dcd6e6] bg-white py-3 pl-12 pr-11 text-base text-[#241138] shadow-sm outline-offset-2 focus:outline-2 focus:outline-[#620c98]"/>
        {query&&<button aria-label="Clear search" className="absolute top-1/2 right-1 grid h-11 w-10 -translate-y-1/2 place-items-center" type="button" onClick={()=>{change('');reset();input.current?.focus()}}><X size={18}/></button>}
      </div>
      <div className="flex flex-wrap items-center gap-2 max-sm:[&>button]:grow">
        <button className={control+' bg-[#460775]'} disabled={busy||(!query.trim()&&category==='ALL')}><Search size={16}/>Search</button>
        {(!compact||matches.length>0)&&<>
          <button className={control+' bg-[#08744e] sm:ml-auto'} type="button" disabled={exporting||!matches.length} onClick={()=>output('csv')}><Download size={17}/>CSV</button>
          <button className={control+' bg-[#b01f43]'} type="button" disabled={exporting||!matches.length} onClick={()=>output('pdf')}><FileText size={17}/>PDF</button>
          <button className={control+' bg-[#402b56]'} type="button" disabled={exporting||!matches.length} onClick={()=>output('print')}><Printer size={17}/>Print</button>
        </>}
      </div>
      {!compact&&<div role="group" aria-label="Search categories" className="flex flex-wrap gap-2">
        {options.map(([key,title])=><button type="button" key={key} aria-pressed={key===category}
          onClick={()=>{select(key);void find(key)}}
          className={'min-h-11 max-w-full rounded-full border px-3 py-2 text-sm font-medium shadow-sm transition '+(category===key?'border-[#49046d] bg-gradient-to-r from-[#42076c] to-[#89106d] font-bold text-white':'border-[#ded9e9] bg-white text-[#352448] hover:border-[#960997]')}>{title}</button>)}
      </div>}
    </form>
    {error&&<p role="alert" className="text-red-800">{error}</p>}
    {(busy||data)&&<p role="status" className="text-sm text-[#564368]">{busy?'Searching…':!matches.length?'No matching records within your access.':data?.truncated?'Showing the latest 100 matches. Refine your search for older records. Exports include only the displayed results.':matches.length+(matches.length===1?' result':' results')+' · '+label(category)}</p>}
    {!!matches.length&&<ul className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {matches.map(r=><li key={r.type+r.id} className="min-w-0 space-y-2 rounded-2xl border border-[#e5dff0] bg-white p-4 shadow-sm [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold"><span className="rounded-lg bg-[#f5edff] px-2 py-1 text-[#590978]">{label(r.type)}</span><span className="text-[#385359]">{status(r)}</span></div>
        <h2 className="text-base font-bold text-[#270b44]">{r.title}</h2><p className="text-sm text-[#57496a]">{r.subtitle}</p>
      </li>)}
    </ul>}
  </section>;
}
