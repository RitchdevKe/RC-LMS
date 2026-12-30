/** Turns a staff table, in the MKASH template or the employer's own layout, into roll call entries. No browser code here. */
export type Member={revision?:string;id:string;name:string;idNo:string;phone:string;salary:string;email:string;status:string;channel:string;account:string;bank:string};
export type Table={line:number;cells:string[]}[];

export const columns=['Full name','National ID','M-Pesa number','Net salary KES','Email','Status','Employee ref','Payment method','Bank name','Account number'];
export const TOO_LONG='#LONG', NO_VALUE='#NOVALUE';
type Field='name'|'first'|'middle'|'last'|'idNo'|'phone'|'salary'|'email'|'status'|'id'|'channel'|'bank'|'account';
const headings:Record<Field,string[]>={
  name:['fullname','fullnames','name','names','employeename','employeenames','staffname','employee'],
  first:['firstname'],middle:['middlename','othername','othernames','secondname'],last:['lastname','surname'],
  idNo:['nationalid','nationalidno','nationalidnumber','id','idno','idnumber'],
  phone:['mpesanumber','mpesano','mpesa','mpesaphone','mpesaphonenumber','phone','phoneno','phonenumber','mobile','mobileno','mobilenumber','telephone','tel','telno'],
  salary:['netsalarykes','netsalary','netpay','netpaykes','netsalaryksh','netpayksh','net','takehome','takehomepay','salary','salarykes'],
  email:['email','emailaddress'],status:['status','employeestatus'],id:['employeeref'],
  channel:['paymentmethod','channel','payrollchannel','payoutchannel','paymentmode','modeofpayment'],
  bank:['bankname','bank'],account:['accountnumber','accountno','account','bankaccount','bankaccountnumber','bankaccountno','acno'],
};
const key=(s:string)=>s.toLowerCase().replace(/[^a-z]/g,'');
const mobile=(s:string)=>{const n=s.replace(/[\s()-]/g,'');return /^[17]\d{8}$/.test(n)?'0'+n:n;};
const methods:Record<string,string>={mpesa:'MPESA',mobile:'MPESA',mobilemoney:'MPESA',bank:'BANK',banktransfer:'BANK',eft:'BANK',airtel:'AIRTEL',airtelmoney:'AIRTEL'};

function mapping(cells:string[]){
  const found:Partial<Record<Field,number>>={};
  cells.forEach((cell,i)=>{
    const field=(Object.keys(headings) as Field[]).find(f=>headings[f].includes(key(cell||'')));
    if(!field)return;
    if(found[field]!==undefined)throw Error('Two columns look the same: “'+cells[found[field]!]+'” and “'+cell+'”. Keep only the one to use.');
    found[field]=i;
  });
  return found;
}
const complete=(m:Partial<Record<Field,number>>)=>(m.name!==undefined||m.first!==undefined)&&m.idNo!==undefined&&m.phone!==undefined&&m.salary!==undefined;

/** Company names and titles often sit above the table, so look for the headings in the first rows. */
export function findHeadings(table:Table){
  for(let i=0;i<Math.min(table.length,15);i++){
    // Count first: a title or a data row must not be judged as headings.
    const known=table[i].cells.filter(c=>Object.values(headings).some(h=>h.includes(key(c||'')))).length;
    if(known<3)continue;
    const map=mapping(table[i].cells);
    if(complete(map))return {at:i,map};
  }
}

export function staffFromTable(table:Table,rows:Member[],canAdd:boolean){
  const found=findHeadings(table);
  if(!found){
    const best=table.slice(0,15).map(r=>r.cells.map(c=>key(c||''))).sort((a,b)=>score(b)-score(a))[0]||[];
    const has=(f:Field)=>headings[f].some(h=>best.includes(h));
    const missing=[[has('name')||has('first'),'full name'],[has('idNo'),'National ID'],[has('phone'),'M-Pesa or phone number'],[has('salary'),'net salary']].filter(([ok])=>!ok).map(([,n])=>n);
    throw Error('Could not find these columns: '+missing.join(', ')+'. Add a heading for each, or use the MKASH template.');
  }
  const {at,map}=found, heading=table[at].cells;
  const next=rows.slice(),ids=new Map(rows.map((r,i)=>[r.idNo,i])),refs=new Map(rows.map((r,i)=>[r.id,i]));
  const seen=new Set<string>(),used=new Set<number>();
  let added=0,updated=0,ownRefs=0;
  const problems:string[]=[],phones=new Map<string,{line:number;active:boolean}[]>();
  let warning='';
  const lines=table.slice(at+1);
  if(lines.length>10000)throw Error('Include 1 to 10,000 employees.');
  for(const {line,cells} of lines)try{
    const get=(f:Field)=>map[f]===undefined?'':(cells[map[f]!]||'').trim();
    const label='Row '+line+' - ';
    const name=get('name')||[get('first'),get('middle'),get('last')].filter(Boolean).join(' ');
    let idNo=get('idNo');
    // Blank lines, totals and signature lines have neither an ID nor a phone.
    if(!idNo&&!get('phone')&&(!name||/^(grand |sub ?)?totals?\b/i.test(name)))continue;
    for(const f of Object.keys(map) as Field[])if(get(f)===NO_VALUE)
      throw Error(label+'the “'+heading[map[f]!]+'” cell has an error or a formula with no saved result. Open the file in Excel, fix it and save.');
    idNo=idNo.replace(/\s/g,'');
    if(!/^\d{5,12}$/.test(idNo))throw Error(label+'enter the National ID as digits. Format the ID column as text to preserve leading zeroes.');
    if(seen.has(idNo))throw Error(label+'repeated National ID.');
    seen.add(idNo);
    // Employers often put their own staff numbers here. Only our own references must match; otherwise the National ID decides.
    const typedRef=get('id'),own=!!typedRef&&!refs.has(typedRef)&&!/^emp_/i.test(typedRef),ref=own?'':typedRef;
    if(own)ownRefs++;
    const pos=ref?refs.get(ref):ids.get(idNo);
    if(ref&&pos===undefined)throw Error(label+'unknown employee reference. Download the latest file.');
    if(ids.has(idNo)&&ids.get(idNo)!==pos)throw Error(label+'National ID belongs to another employee.');
    if(pos!==undefined&&used.has(pos))throw Error(label+'repeated employee reference.');
    if(pos===undefined&&!canAdd)throw Error(label+'you cannot add employees.');
    const old=pos===undefined?undefined:rows[pos];
    if(pos!==undefined)used.add(pos);
    let salary=get('salary').replace(/^(kes|kshs?)\.?\s*/i,'');
    if(/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(salary))salary=salary.replace(/,/g,'');
    if(!/^\d{1,10}(?:\.\d+)?$/.test(salary)||Number(salary)<0.01)throw Error(label+(/^-/.test(salary)?'the net salary is below zero ('+salary+'). Correct it, or remove the row.':'enter a positive net salary in KES.'));
    // Excel keeps long decimals behind a rounded display. Two decimals also match the saved roster.
    salary=Number(salary).toFixed(2);
    const status=map.status===undefined?old?.status||'':get('status').toUpperCase();
    if(!['','ACTIVE','LEFT','SUSPENDED','DEACTIVATED','FIRED'].includes(status))throw Error(label+'use ACTIVE or LEFT for the status.');

    const phone=mobile(get('phone')),typed=get('account').replace(/[\s-]/g,''),bankName=get('bank');
    if(typed===TOO_LONG)throw Error(label+'Excel has rounded this account number. Format the column as text and type the number again.');
    const method=get('channel');
    const channel=method?methods[key(method)]:typed&&bankName?'BANK':old?.channel||'MPESA';
    if(!channel)throw Error(label+'use M-Pesa, Bank or Airtel for the payment method.');
    const same=old?.channel===channel;
    let account=same?old!.account:'',bank=same?old!.bank:'';
    if(channel==='BANK'){account=typed||account;bank=bankName||bank;}
    if(channel==='AIRTEL')account=typed?mobile(typed):account;
    if(channel==='MPESA'&&typed&&!same&&mobile(typed).replace(/^(\+?254|0)/,'')!==phone.replace(/^(\+?254|0)/,''))
      throw Error(label+'the M-Pesa account must match the phone number. For a bank account, put Bank as the payment method.');
    if(!status||status==='ACTIVE'){const n=phone.replace(/^(\+?254|0)/,'');phones.set(n,[...(phones.get(n)||[]),{line,active:!!status}]);}
    if(old)updated++;else added++;
    next[pos??next.length]={revision:old?.revision||'',id:old?.id||'',name:name||old?.name||'',idNo,phone,salary,email:map.email===undefined?old?.email||'':get('email'),status,channel,account,bank};
  }catch(e){problems.push((e as Error).message);}
  // One number for several people would send all their salaries to one phone.
  // Unmarked staff may be saved in a draft and corrected later, so for them it is a warning.
  for(const same of phones.values())if(same.length>1){
    const at=same.map(s=>s.line),text=(at.length>5?at.length+' employees (rows '+at.slice(0,3).join(', ')+'…)':'Rows '+at.join(', '))+' have the same M-Pesa number. Each employee needs their own.';
    if(same.filter(s=>s.active).length>1)problems.unshift(text);else warning+=' '+text;
  }
  if(problems.length)throw Error((problems.length>1?problems.length+' problems to fix in the file:\n':'')+problems.slice(0,10).join('\n')+(problems.length>10?'\nand '+(problems.length-10)+' more.':''));
  if(!added&&!updated)throw Error('No employees were found under the headings.');
  return {rows:next,added,updated,ownRefs,warning,salaryHeading:heading[map.salary!].trim()};
}
function score(cells:string[]){return cells.filter(c=>Object.values(headings).some(h=>h.includes(c))).length;}
