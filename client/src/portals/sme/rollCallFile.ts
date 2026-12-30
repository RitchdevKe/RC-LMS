import { unzipSync,strFromU8 } from 'fflate';
import { workbook } from '../admin/deskExports';
import { readRosterCsv } from './rosterCsv';
import { NO_VALUE,TOO_LONG,columns,findHeadings,staffFromTable,type Member,type Table } from './rollCallRows';

export type { Member };
export function downloadRollCall(period:string,rows:Member[]){
  workbook('MKASH-roll-call-'+period,[columns,...rows.map(r=>[r.name,r.idNo,r.phone,/^\d+(?:\.\d{1,2})?$/.test(r.salary)?Number(r.salary):r.salary,r.email,r.status,r.id,
    r.channel,r.channel==='BANK'?r.bank:'',r.channel==='MPESA'?'':r.account])]);
}

const position=(ref:string)=>[...ref.replace(/\d+$/,'')].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0)-1;
function numeric(v:string){
  if(/^\d+$/.test(v))return v.length>15?TOO_LONG:v;
  if(!/e/i.test(v)||!Number.isFinite(Number(v)))return v;
  return Number(v)>=1e15?TOO_LONG:String(Number(v));
}

/** Every sheet in the workbook, as plain text. Formulas give their saved result. */
function sheets(bytes:Uint8Array):Table[]{
  if(bytes[0]!==80||bytes[1]!==75)throw Error('Cannot open this file. Save it as an unprotected Excel workbook (.xlsx) or CSV.');
  let size=0;
  const data=unzipSync(bytes,{filter:f=>{
    if(!/^xl\/(worksheets\/[^/]+|sharedStrings)\.xml$/.test(f.name))return false;
    size+=f.originalSize;
    if(size>12000000)throw Error('Workbook is too large. Keep only the staff list and upload again.');
    return true;
  }});
  function parse(name:string){
    const xml=strFromU8(data[name]);
    if(/<!DOCTYPE/i.test(xml))throw Error('Unsupported workbook format.');
    const doc=new DOMParser().parseFromString(xml,'application/xml');
    if(doc.querySelector('parsererror'))throw Error('Cannot read this Excel file.');
    return doc;
  }
  const text=(e:Element)=>Array.from(e.getElementsByTagNameNS('*','t'),n=>n.textContent||'').join('');
  const strings=data['xl/sharedStrings.xml']?Array.from(parse('xl/sharedStrings.xml').getElementsByTagNameNS('*','si'),text):[];
  return Object.keys(data).filter(n=>n.startsWith('xl/worksheets/')).map(name=>
    Array.from(parse(name).getElementsByTagNameNS('*','row'),(row,index)=>{
      const cells:string[]=[];
      let after=0;
      for(const cell of Array.from(row.getElementsByTagNameNS('*','c'))){
        const ref=cell.getAttribute('r')||'',at=/^[A-Z]{1,3}\d+$/.test(ref)?position(ref):after;
        after=at+1;
        if(at>199)continue;
        const type=cell.getAttribute('t'),v=cell.getElementsByTagNameNS('*','v')[0]?.textContent||'';
        const formula=cell.getElementsByTagNameNS('*','f').length>0;
        cells[at]=(type==='e'||formula&&!v&&type!=='str'?NO_VALUE:type==='s'?strings[Number(v)]??'':type==='inlineStr'?text(cell):type==='str'?v:numeric(v)).trim();
      }
      return {line:Number(row.getAttribute('r'))||index+1,cells:Array.from(cells,c=>c||'')};
    }).filter(r=>r.cells.some(Boolean)));
}

export async function importRollCall(file:File,rows:Member[],canAdd:boolean){
  if(file.size>5000000)throw Error('Choose a file smaller than 5 MB.');
  if(!/\.(xlsx|csv)$/i.test(file.name))throw Error('Use .xlsx or .csv. For older Excel files, choose Save As and select Excel Workbook (.xlsx).');
  if(/\.csv$/i.test(file.name))
    return staffFromTable(readRosterCsv((await file.text()).replace(/^\uFEFF/,'')).map((cells,i)=>({line:i+1,cells})),rows,canAdd);
  let all:Table[];
  try{all=sheets(new Uint8Array(await file.arrayBuffer()));}
  catch(e){
    if(typeof (e as {code?:unknown}).code==='number')throw Error('This workbook is damaged. Save it again in Excel and retry.');
    throw e;
  }
  const staff=all.filter(t=>findHeadings(t));
  if(staff.length>1)throw Error('More than one sheet has staff details. Keep only the sheet to upload.');
  return staffFromTable(staff[0]||all.sort((a,b)=>b.length-a.length)[0]||[],rows,canAdd);
}
