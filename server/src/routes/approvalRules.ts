import {Router} from 'express';
import {requireAuth,requirePortal,requireSubmodule} from '../middleware/auth.js';
import {getDb,newId,runInTx} from '../db/index.js';
import {nowNairobiISO} from '../domain/money.js';
import {ApprovalError,candidates,policy,scopes,trace,validateSteps} from '../domain/approvalRules.js';

export const approvalRules=Router();
approvalRules.use(requireAuth,requirePortal('ADMIN'),requireSubmodule('settings:approvals'),(req,res,next)=>{
  const a=req.auth!;
  if(a.access.roleCode!=='SUPER_ADMIN'||a.isPreview||a.profileUserId)return void res.status(403).json({error:'Only a signed-in Main Super Admin can configure approval rules.'});
  next();
});
function config(){
  const db=getDb();
  return {people:candidates(db),rules:Object.fromEntries(scopes.map(s=>[s,policy(db,s)]))};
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
