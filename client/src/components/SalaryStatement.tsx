import { useState } from 'react';
import { Download } from 'lucide-react';
import { apiFetch } from '../api/client';

type Amounts={gross:number;fee:number;net:number;recovered:number;balance:number};
export type SalaryReport={
  issuer:Record<string,string>;asOf:string;count:number;total:Amounts;
  employees:{company:string;name:string;totals:Amounts;batches:(Amounts & {
    requested:string;advance_no:string;account_no:string;salary_account:string;provider_ref:string;recovery:string;accumulated:number
  })[]}[];
};
const money=(n:number)=>(n/100).toLocaleString('en-KE',{minimumFractionDigits:2,maximumFractionDigits:2});
const amounts=(a:Amounts)=>[a.gross,a.fee,a.net,a.recovered,a.balance].map(money);

async function download(report:SalaryReport,scope:string){
  const {issuer:c,employees,total,asOf,count}=report;
  const [{jsPDF},{autoTable},{picture}]=await Promise.all([import('jspdf'),import('jspdf-autotable'),import('./statement/pdf')]);
  const logo=await picture(c.logoDataUrl).catch(()=>null);
  const doc=new jsPDF({orientation:'landscape',unit:'pt',format:'a4'});
  const w=doc.internal.pageSize.width,h=doc.internal.pageSize.height;
  const body:string[][]=[];
  const subtotal=new Set<number>();
  for(const e of employees){
    for(const b of e.batches){
      body.push([e.name+'\n'+e.company+'\nEmployer SA '+b.salary_account,b.requested,b.advance_no+'\n'+b.account_no,
        [b.provider_ref,b.recovery].filter(Boolean).join('\n')||'-',...amounts(b),money(b.accumulated)]);
    }
    subtotal.add(body.length);
    body.push([e.name,'',e.batches.length+' batch'+(e.batches.length===1?'':'es'),'Subtotal',...amounts(e.totals),'']);
  }
  autoTable(doc,{
    margin:{top:130,left:26,right:26,bottom:44},
    head:[['Employee / employer','Requested','Batch / subaccount','Payout / recovery','Advanced','Fee','Net paid','Recovered','Balance','Cumulative']],
    body,foot:[['Total (KES)','',count+' batches','',...amounts(total),'']],showFoot:'lastPage',
    theme:'striped',rowPageBreak:'avoid',styles:{fontSize:8,cellPadding:5,halign:'right',valign:'middle'},
    columnStyles:{0:{halign:'left',cellWidth:124},1:{cellWidth:57},2:{halign:'left',cellWidth:95},3:{halign:'left',cellWidth:85}},
    headStyles:{fillColor:'#390767'},footStyles:{fillColor:'#00675F'},
    didParseCell:({section,row,cell})=>{
      if(section==='body'&&subtotal.has(row.index))Object.assign(cell.styles,{fillColor:'#F1E5FB',textColor:'#390767',fontStyle:'bold'});
    },
    willDrawPage:()=>{
      doc.setFillColor('#29073F').rect(0,0,w,70,'F');
      if(logo){
        const width=Math.min(100,42*logo.ratio),height=width/logo.ratio;
        if(c.logoDataUrl.startsWith('data:'))doc.setFillColor('#FFFFFF').roundedRect(22,9,108,52,4,4,'F');
        doc.addImage(logo.data,'PNG',26,35-height/2,width,height);
      }
      doc.setTextColor('#FFFFFF').setFont('helvetica','bold').setFontSize(14).text(c.companyName||'MKASH',146,24);
      doc.setFont('helvetica','normal').setFontSize(8).text([c.address,c.phone,c.email].filter(Boolean).join('  |  '),146,40,{maxWidth:w-180});
      doc.text([c.kraPin&&'KRA PIN '+c.kraPin,c.cbkLicense&&'CBK '+c.cbkLicense,c.paybill&&'Paybill '+c.paybill,c.settlementBank].filter(Boolean).join('  |  '),146,56,{maxWidth:w-180});
      doc.setTextColor('#390767').setFont('helvetica','bold').setFontSize(15).text('Salary advance statement',26,94);
      doc.setFontSize(10).text('Outstanding   KES '+money(total.balance),w-26,94,{align:'right'});
      doc.setFont('helvetica','normal').text(asOf+'    |    Employees '+employees.length+'    |    Advances '+count+'    |    Total advanced KES '+money(total.gross)+'    |    Recovered KES '+money(total.recovered),26,114);
    }
  });
  for(let page=1;page<=doc.getNumberOfPages();page++){
    doc.setPage(page).setTextColor('#625476').setFontSize(8).setFont('helvetica','normal');
    doc.text('All amounts in KES. Cumulative is the total borrowed by each employee before fees and repayments.',26,h-22);
    doc.text(page+' / '+doc.getNumberOfPages(),w-26,h-22,{align:'right'});
  }
  doc.save('salary-advances-'+scope+'-'+asOf+'.pdf');
}

/** Advances that were paid out, so they belong on a statement. */
export const STATEMENT_STATUSES=['DISBURSED','EMPLOYER_OVERDUE','SETTLED_BY_EMPLOYER_REMITTANCE','SETTLED_BY_PAYROLL_NETTING'];

export function SalaryStatement({smeId,employeeId,own}:{smeId?:string;employeeId?:string;own?:'employee'|'employer'}){
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const query=new URLSearchParams();
 if(smeId)query.set('smeId',smeId);
 if(employeeId)query.set('employeeId',employeeId);
 const run=async()=>{
   setBusy(true);setError('');
   try{await download(await apiFetch<SalaryReport>(own?(own==='employee'?'/employee/salary-statement':'/sme/salary-statement'):'/credit/salary-statements?'+query),employeeId||own==='employee'?'employee':smeId||own?'company':'all')}
   catch(err){setError(err instanceof Error?err.message:'Unable to download this statement.')}
   finally{setBusy(false)}
 };
 return <div><button type="button" disabled={busy} onClick={run} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-purple-200 bg-purple-50 px-3 py-2 font-bold text-purple-900 hover:bg-purple-100">
   <Download size={15}/>{busy?'Preparing PDF…':own?(own==='employee'?'Download my statement':'Download statement'):employeeId?'Employee statement · all batches':smeId?'Company statement · all employees':'All employers · PDF'}
 </button>{error&&<p role="alert" className="text-rose-800">{error}</p>}</div>
}
