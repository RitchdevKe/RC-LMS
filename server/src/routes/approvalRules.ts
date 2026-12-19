import {Router} from 'express';
import {requireAuth,requirePortal,requireSubmodule} from '../middleware/auth.js';
import {getDb,newId,runInTx} from '../db/index.js';
import {nowNairobiISO} from '../domain/money.js';
import {ApprovalError,candidates,policy,scopes,trace,validateSteps} from '../domain/approvalRules.js';
import {APPROVAL_ACTIONS,MAX_APPROVERS,approvalControl,listApprovalControls} from '../domain/approvalControls.js';

export const approvalRules=Router();
approvalRules.use(requireAuth,requirePortal('ADMIN'),requireSubmodule('settings:approvals'),(req,res,next)=>{
  const a=req.auth!;
  if(a.access.roleCode!=='SUPER_ADMIN'||a.isPreview||a.profileUserId)return void res.status(403).json({error:'Only a signed-in Main Super Admin can configure approval rules.'});
  next();
});
function config(){
  const db=getDb();
  return {people:candidates(db),rules:Object.fromEntries(scopes.map(s=>[s,policy(db,s)])),controls:listApprovalControls(db),maxApprovers:MAX_APPROVERS};
}
approvalRules.get('/',(_req,res)=>{res.json(config());});
approvalRules.put('/',(req,res)=>{
  const db=getDb(),a=req.auth!,updates=req.body?.rules;
  if(!Array.isArray(updates)||!updates.length||updates.length>scopes.length)return void res.status(400).json({error:'Select a workflow.'});
  try{
    runInTx(db,()=>{
      const pool=candidates(db);
      for(const rule of updates){
        if(!scopes.includes(rule?.scope))throw new ApprovalError('Invalid workflow.');
        const previous=policy(db,rule.scope);
        if(previous.id!==rule.id)throw new ApprovalError('Approval settings changed. Reload before saving.');
        validateSteps(pool,rule.scope,rule.steps);
        const id=newId('policy');
        db.prepare('INSERT INTO approval_policies VALUES(?,?,?,?,?)').run(id,rule.scope,JSON.stringify(rule.steps),a.userId,nowNairobiISO());
        trace(db,a,rule.scope,'APPROVAL_RULE_CHANGED',id,{previous,steps:rule.steps});
      }
    });
    res.json(config());
  }catch(e){if(e instanceof ApprovalError)return void res.status(409).json({error:e.message});throw e;}
});

// Per-action approval controls: how many different approvers each action needs, and whether a lone approver may be the initiator.
approvalRules.put('/controls',(req,res)=>{
  const db=getDb(),a=req.auth!,updates=req.body?.controls;
  if(!Array.isArray(updates)||!updates.length||updates.length>APPROVAL_ACTIONS.length)return void res.status(400).json({error:'Send the approval controls to change.'});
  const keys=new Set<string>(APPROVAL_ACTIONS.map(x=>x.key));
  for(const u of updates){
    if(!u||!keys.has(u.key))return void res.status(400).json({error:'Unknown approval action.'});
    if(!Number.isInteger(u.approvers)||u.approvers<1||u.approvers>MAX_APPROVERS)return void res.status(400).json({error:`Approvers must be a whole number from 1 to ${MAX_APPROVERS}.`});
    if(typeof u.allowInitiator!=='boolean')return void res.status(400).json({error:'Choose whether the initiator may approve.'});
    if(u.allowInitiator&&u.approvers!==1)return void res.status(400).json({error:'The initiator may only approve when a single approver is required.'});
  }

  const now=nowNairobiISO();
  runInTx(db,()=>{
    for(const u of updates){
      const before=approvalControl(db,u.key);
      if(before.approvers===u.approvers&&before.allowInitiator===u.allowInitiator)continue;
      db.prepare(`INSERT INTO approval_controls(action_key,approvers,allow_initiator,changed_by,changed_by_name,changed_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(action_key) DO UPDATE SET approvers=excluded.approvers,allow_initiator=excluded.allow_initiator,changed_by=excluded.changed_by,changed_by_name=excluded.changed_by_name,changed_at=excluded.changed_at`)
        .run(u.key,u.approvers,u.allowInitiator?1:0,a.userId,a.fullName,now);
      db.prepare(`INSERT INTO audit_events(id,correlation_id,actor_user_id,actor_role,portal,action,entity_type,entity_id,before_json,after_json,reason,created_at)
        VALUES(?,?,?,?,'ADMIN','APPROVAL_CONTROL_CHANGED','APPROVAL_CONTROL',?,?,?,?,?)`).run(newId('aud'),u.key,a.userId,a.role,u.key,
        JSON.stringify({approvers:before.approvers,allowInitiator:before.allowInitiator}),JSON.stringify({approvers:u.approvers,allowInitiator:u.allowInitiator}),
        'Approval rule for '+(APPROVAL_ACTIONS.find(x=>x.key===u.key)?.label||u.key),now);
    }
  });
  res.json(config());
});
