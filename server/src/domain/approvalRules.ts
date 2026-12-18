import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {AuthContext} from '../middleware/auth.js';
import {newId} from '../db/index.js';
import {nowNairobiISO} from './money.js';
import {resolveUserAccess} from './rbac.js';

export const scopes=['MONTHLY','LATE','QUEUE'] as const;
export type Scope=typeof scopes[number];
export class ApprovalError extends Error {}
type Candidate={id:string;name:string;department:string;payroll:boolean;queue:boolean};
export function candidates(db:DatabaseSync):Candidate[]{
  const users=db.prepare("SELECT id,full_name,department,portal,role,role_id FROM users WHERE portal='ADMIN' AND status='ACTIVE' ORDER BY full_name,id").all();
  return users.flatMap(row=>{
    const access=resolveUserAccess(db,row as {id:string;role:string;role_id:string|null;portal:string});
    if(!access.capabilities.canApprove||!access.capabilities.canView)return [];
    const payroll=access.allowedSubmodules.includes('payroll:rosters'),queue=access.allowedSubmodules.includes('operations:approvals');
    return payroll||queue?[{id:String(row.id),name:String(row.full_name),department:String(row.department||'').trim(),payroll,queue}]:[];
  });
}
export function policy(db:DatabaseSync,scope:Scope){
  const row=db.prepare('SELECT * FROM approval_policies WHERE scope=? ORDER BY rowid DESC LIMIT 1').get(scope);
  return {id:String(row?.id||'default'),steps:row?JSON.parse(String(row.steps)) as string[]:['any'],changedAt:row?.changed_at};
}
const matches=(c:Candidate,scope:Scope,step:string)=>(scope==='QUEUE'?c.queue:c.payroll)&&
  (step==='any'||step==='user:'+c.id||!!c.department&&step==='dept:'+c.department);
export function validateSteps(pool:Candidate[],scope:Scope,steps:string[]){
  if(!Array.isArray(steps)||!steps.length||steps.length>pool.length||!steps.every(s=>typeof s==='string'))
    throw new ApprovalError('Choose at least one step and no more steps than distinct eligible approvers.');
  // Match each required step to a different eligible person, including overlapping department and named steps.
  const assigned=new Map<string,number>();
  function assign(i:number,seen:Set<string>):boolean{
    for(const c of pool){
      if(!matches(c,scope,steps[i])||seen.has(c.id))continue;
      seen.add(c.id);
      if(!assigned.has(c.id)||assign(assigned.get(c.id)!,seen)){assigned.set(c.id,i);return true;}
    }
    return false;
  }
  if(!steps.every((_,i)=>assign(i,new Set())))throw new ApprovalError('Each step needs a different active approver with permission for this workflow.');
}

export function trace(db:DatabaseSync,a:AuthContext,scope:Scope,kind:string,source:string,details:object){
  db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,sme_id,action,entity_type,entity_id,after_json,reason,created_at)
    VALUES(?,?,?,?,'ADMIN',NULL,?,'APPROVAL',?,?,?,?)`).run(newId('aud'),source,a.userId,a.role,kind,source,JSON.stringify(details),scope+' approval control',nowNairobiISO());
}

export function reviewState(db:DatabaseSync,scope:Scope,kind:string,source:string,record:unknown,proposal:object={},current=policy(db,scope)){
  const fingerprint=createHash('sha256').update(JSON.stringify([scope,current.id,kind,source,record,proposal])).digest('hex');
  const votes=db.prepare(`SELECT v.actor,u.full_name name,v.voted_at FROM approval_votes v JOIN users u ON u.id=v.actor
    WHERE fingerprint=? ORDER BY step`).all(fingerprint);
  const pool=candidates(db);
  const title=(step:string)=>step==='any'?'Any eligible approver':step.startsWith('dept:')?step.slice(5):
    pool.find(c=>'user:'+c.id===step)?.name||'Unavailable approver';
  return {fingerprint,votes,pool,current,steps:current.steps.map(title),next:title(current.steps[votes.length]||'')};
}

export function authorizeStep(db:DatabaseSync,a:AuthContext,scope:Scope,kind:string,source:string,maker:string,
    record:unknown,proposal:object={}){
  const state=reviewState(db,scope,kind,source,record,proposal);
  const {votes,current,pool,fingerprint}=state;
  if(!maker||maker===a.userId||maker===a.fullName||a.isPreview||a.profileUserId||a.portal!=='ADMIN')
    throw new ApprovalError('An independent Main approver is required.');
  if(votes.some(v=>v.actor===a.userId))throw new ApprovalError('You already signed this revision. Another approver must continue.');
  if(votes.some((v,i)=>!pool.some(c=>c.id===v.actor&&matches(c,scope,current.steps[i]))))
    throw new ApprovalError('An earlier approver is no longer eligible. Ask the system administrator to renew this rule.');
  const step=votes.length;
  if(!pool.some(c=>c.id===a.userId&&matches(c,scope,current.steps[step])))
    throw new ApprovalError('Next approval required from '+state.next+'.');
  const remaining=current.steps.slice(step+1);
  if(remaining.length)validateSteps(pool.filter(c=>c.id!==a.userId&&c.id!==maker&&c.name!==maker&&!votes.some(v=>v.actor===c.id)),scope,remaining);
  const commit=()=>{
    db.prepare('INSERT INTO approval_votes VALUES(?,?,?,?,?,?,?,?,?,?)').run(newId('vote'),scope,current.id,kind,source,
      fingerprint,step+1,a.userId,JSON.stringify(proposal),nowNairobiISO());
    trace(db,a,scope,'APPROVAL_SIGNED',source,{kind,policy:current.id,step:step+1,total:current.steps.length,fingerprint});
  };
  return {commit,fingerprint,final:!remaining.length,message:'Approval '+(step+1)+' of '+current.steps.length+' recorded. Next: '+state.steps[step+1]+'.'};
}
