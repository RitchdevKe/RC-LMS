import { unzipSync,strFromU8 } from 'fflate';
import { workbook } from '../admin/deskExports';
import { readRosterCsv } from './rosterCsv';

export type Member={revision?:string;id:string;name:string;idNo:string;phone:string;salary:string;email:string;status:string;channel:string;account:string;bank:string};
const columns=['Full name','National ID','M-Pesa number','Net salary KES','Email','Status','Employee ref'];
export function downloadRollCall(period:string,rows:Member[]){
  workbook('MKASH-roll-call-'+period,[columns,...rows.map(r=>[r.name,r.idNo,r.phone,/^\d+(?:\.\d{1,2})?$/.test(r.salary)?Number(r.salary):r.salary,r.email,r.status,r.id])]);
}

async function sheet(file:File){
  let size=0;
  const bytes=new Uint8Array(await file.arrayBuffer());
  if(bytes[0]!==80||bytes[1]!==75)throw Error('Cannot open this file. Save it as an unprotected Excel workbook (.xlsx) or CSV.');
  const data=unzipSync(bytes,{filter:f=>{
    if(!['xl/worksheets/sheet1.xml','xl/sharedStrings.xml'].includes(f.name))return false;
    size+=f.originalSize;
    if(size>12000000)throw Error('Workbook is too large. Use fewer rows.');
    return true;
  }});
  function parse(key:string){
    if(!data[key])throw Error('Use the first sheet in the MKASH Excel file.');
    const xml=strFromU8(data[key]);
    if(/<!DOCTYPE/i.test(xml))throw Error('Unsupported workbook format.');
    const doc=new DOMParser().parseFromString(xml,'application/xml');
    if(doc.querySelector('parsererror'))throw Error('Cannot read this Excel file.');
    return doc;
  }
  const text=(e:Element)=>Array.from(e.getElementsByTagNameNS('*','t'),n=>n.textContent||'').join('');
  const strings=data['xl/sharedStrings.xml']?Array.from(parse('xl/sharedStrings.xml').getElementsByTagNameNS('*','si'),text):[];
  const rows=parse('xl/worksheets/sheet1.xml').getElementsByTagNameNS('*','row');
  return Array.from(rows,row=>{
    const values:string[]=[];
    for(const cell of Array.from(row.getElementsByTagNameNS('*','c'))){
      const ref=cell.getAttribute('r');
      const i=ref ? (/^[A-G]\d+$/.test(ref)?ref.charCodeAt(0)-65:7) : values.length;
      if(cell.getElementsByTagNameNS('*','f').length||cell.getAttribute('t')==='e')throw Error('Replace formulas and errors with plain values before uploading.');
      const v=cell.getElementsByTagNameNS('*','v')[0]?.textContent||'';
      const type=cell.getAttribute('t');
      const value=type==='s'?strings[Number(v)]:type==='inlineStr'?text(cell):v;
      if(value===undefined||i>6&&value)throw Error('Use only the columns in the MKASH template.');
      if(i<=6)values[i]=value.trim();
    }
    return values;
  }).filter(r=>r.some(Boolean));
}

export async function importRollCall(file:File,rows:Member[],canAdd:boolean){
  if(file.size>5000000)throw Error('Choose a file smaller than 5 MB.');
  if(!/\.(xlsx|csv)$/i.test(file.name))throw Error('Use .xlsx or .csv. For older Excel files, choose Save As and select Excel Workbook (.xlsx).');
  const [head,...lines]=/\.csv$/i.test(file.name)?readRosterCsv(await file.text()):await sheet(file).catch(e=>{
    if(typeof e.code==='number')throw Error('This workbook is damaged. Download a new template and try again.');
    throw e;
  });
  while(head?.length&&!head[head.length-1])head.pop();
  const legacy=head?.join(',')==='FullName,NationalID,Phone,NetSalaryKES,Channel,Account';
  if(!legacy&&head?.join(',')!==columns.join(','))throw Error('Download the prefilled Excel file and keep its headings unchanged.');
  if(!lines.length||lines.length>10000)throw Error('Include 1 to 10,000 employees.');
  const next=rows.slice(),ids=new Map(rows.map((r,i)=>[r.idNo,i])),refs=new Map(rows.map((r,i)=>[r.id,i]));
  const seen=new Set<string>(),used=new Set<number>();
  lines.forEach(([name='',idNo='',mobile='',salary='',email='',status='',id=''],i)=>{
    const label='Row '+(i+2)+' - ';
    if(!legacy&&lines[i].slice(7).some(Boolean))throw Error(label+'use only the seven template columns.');
    if(!/^\d{5,12}$/.test(idNo))throw Error(label+'enter the National ID as digits. Format the ID column as text to preserve leading zeroes.');
    if(seen.has(idNo))throw Error(label+'missing or repeated National ID.');
    seen.add(idNo);
    const pos=id?refs.get(id):ids.get(idNo);
    if(id&&pos===undefined)throw Error(label+'unknown employee reference. Download the latest file.');
    if(ids.has(idNo)&&ids.get(idNo)!==pos)throw Error(label+'National ID belongs to another employee.');
    if(pos!==undefined&&used.has(pos))throw Error(label+'repeated employee reference.');
    if(pos===undefined&&!canAdd)throw Error(label+'you cannot add employees.');
    const original=pos===undefined?undefined:rows[pos];
    if(pos!==undefined)used.add(pos);
    const channel=legacy&&email?email.toUpperCase():original?.channel||'MPESA';
    const account=legacy&&status?status:original?.account||'';
    if(legacy){
      if(!['MPESA','BANK','AIRTEL'].includes(channel))throw Error(label+'invalid payroll channel.');
      if(channel==='MPESA'&&status&&status.replace(/^(\+?254|0)/,'')!==mobile.replace(/^(\+?254|0)/,''))throw Error(label+'M-Pesa account must match the mobile.');
      email=original?.email||'';status=original?.status||'';
    }
    const phone=/^[17]\d{8}$/.test(mobile)?'0'+mobile:mobile;
    if(/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(salary))salary=salary.replace(/,/g,'');
    if(!/^\d{1,10}(?:\.\d{1,2})?$/.test(salary)||Number(salary)<=0)throw Error(label+'enter a positive net salary in KES with up to two decimals.');
    status=status.toUpperCase();
    if(!['','ACTIVE','LEFT','SUSPENDED','DEACTIVATED','FIRED'].includes(status))throw Error(label+'use ACTIVE or LEFT for attendance.');
    next[pos??next.length]={revision:original?.revision||'',id:original?.id||'',name,idNo,phone,salary,email,status,channel,account,bank:original?.bank||''};
  });
  return next;
}
