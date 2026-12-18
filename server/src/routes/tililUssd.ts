import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { getDb } from '../db/index.js';
import { pendingPayrollMessage, registrationHint, registeredCaller, reviewMenu, services, welcomeScreen, type MenuReply } from '../domain/ussdServices.js';
import { withProvenanceActor } from '../db/provenance.js';
import { limited } from '../domain/loginMfa.js';
import { validateKenyanPhone } from '../domain/money.js';
import { financeMenu } from '../domain/ussdFinancing.js';
import { advanceMenu } from './employee.js';

type Session = {
  pending?: Promise<MenuReply>; expires: number; caller: string; identity?: string; user?: string;
  sessionId?: string; quoteId?: string; sequence: string; last: string; reply: MenuReply;
};
// One application process serves all four ports. Restarting requires a fresh dial.
const sessions = new Map<string, Session>();
const expired = 'END Session expired. Please dial again.';
const denied = 'END Unable to verify your identity. Please dial again.';

const reviewKey=randomBytes(32).toString('hex');

// Main's Nginx replaces X-Real-IP with the connection peer. Do not
// trust any forwarded address on direct connections to the Node ports.
const gateways = new Map([
  ['185.240.51.122', 'tilil-1'],
  ['185.240.51.50', 'tilil-2'],
  ['197.248.122.31', 'tilil-3'],
]);
export function tililGateway(peer?: string, realIp?: string) {
  if (peer !== '127.0.0.1' && peer !== '::ffff:127.0.0.1' && peer !== '::1') return;
  return gateways.get(realIp ?? '');
}

export const tililUssd: RequestHandler = async (req,res) => {
  res.type('text/plain').set('Cache-Control','no-store');
  // All portals share the API router. Only Main receives Tilil callbacks.
  if (req.hostname?.toLowerCase() !== 'app.mkash.co.ke') {
    res.status(404).send('END Service unavailable.');
    return;
  }
  if (process.env.NODE_ENV === 'production' || process.env.ENABLE_PORTAL_PORTS === 'true') {
    const gateway = tililGateway(req.socket.remoteAddress, req.get('X-Real-IP'));
    // Hidden by Nginx and recorded only as a label in the private callback log.
    res.set('X-Mkash-Gateway', gateway ?? 'blocked');
    if (!gateway) {
      res.status(403).send('END Service unavailable.');
      return;
    }
  }
  const began=performance.now();
  // No phone, ID, network input or provider tokens in timing logs.
  res.once('finish',()=>{if(process.env.NODE_ENV==='production')
    console.info('USSD response',res.statusCode,Math.round((performance.now()-began)*100)/100,'ms');});
  const {SESSIONID, USSDCODE, NETWORK, MSISDN, INPUT: raw} = req.query;
  const shared = USSDCODE === '*658#';
  const phone = typeof MSISDN==='string' && validateKenyanPhone(MSISDN);
  if (req.method!=='GET' || (!shared && USSDCODE!=='*658*3#') || !phone ||
      typeof SESSIONID!=='string' || !/^[\w.:-]{1,128}$/.test(SESSIONID) ||
      typeof NETWORK!=='string' || !/^[\w-]{1,32}$/.test(NETWORK) ||
      typeof raw!=='string' || !/^[a-zA-Z\d.@_+%*-]{0,300}$/.test(raw)) {
    res.status(400).send('END Invalid request.');
    return;
  }
  // Tilil sends the shared root and service selection separately.
  const start = shared ? raw === '3' : raw === '';
  const mode = process.env.TILIL_USSD_INPUT;
  const reviewOnly = process.env.TILIL_USSD_REVIEW_ONLY==='true';
  if (reviewOnly && (mode!=='cumulative' || !tililGateway(req.socket.remoteAddress,req.get('X-Real-IP')))) {
    res.status(403).send('END Service unavailable.');
    return;
  }
  // Live requests must stay in Main's manual queue while payouts are paused.
  if (process.env.NODE_ENV==='production' && !reviewOnly) {
    res.status(503).send('END Service unavailable.');
    return;
  }
  const token = reviewOnly ? reviewKey : process.env.TILIL_USSD_TOKEN;
  if (!token || token.trim().length < 32 || !['single','cumulative'].includes(mode || '') ||
      (!reviewOnly && (process.env.TILIL_USSD_ENABLED !== 'true' || process.env.TILIL_USSD_RESPONSE !== 'plain'))) {
    res.status(503).send('END Service unavailable.');
    return;
  }
  if (!reviewOnly) {
    const auth = Buffer.from(req.get('authorization') || '');
    const expected = Buffer.from('Bearer '+token);
    if (auth.length!==expected.length || !timingSafeEqual(auth,expected)) {
      res.status(401).send('END Unauthorized.');
      return;
    }
  }
  if (shared && mode==='cumulative' && !start && !/^3\*[0-9]/.test(raw)) {
    res.send(expired);
    return;
  }
  const INPUT = start ? '' : shared && mode==='cumulative' && raw.startsWith('3*') ? raw.slice(2) : raw;
  const hash = (v:string) => createHmac('sha256',token).update(v).digest('hex');
  const key = hash('session:'+USSDCODE+':'+SESSIONID);
  const caller = hash(NETWORK+':'+phone);
  const last = hash('input:'+INPUT);
  const now = Date.now();
  const render = (r:MenuReply) => r.type+' '+r.screen;
  try {
    for (const [id,s] of sessions) if (s.expires<=now) sessions.delete(id);
    const s = sessions.get(key);
    const db = getDb();
    if (!s) {
      if (!start || sessions.size>=5000 || limited(db,'ussd:'+phone,10,300000)) {
        res.send(expired);
        return;
      }
      const reply = welcomeScreen();
      sessions.set(key,{expires:now+300000,caller,sequence:'',last,reply});
      res.send(render(reply));
      return;
    }
    if (s.caller!==caller) { res.send(expired); return; }
    if(s.pending){res.send(s.last===last?render(await s.pending):expired);return;}
    if (s.reply.type==='END') { res.send(s.last===last ? render(s.reply) : expired); return; }
    const stop = (message:string) => { sessions.delete(key); res.send(message); };
    if (!s.sessionId && INPUT==='0') return stop('END Session ended.');
    if (s.last===last && !s.sessionId) { res.send(render(s.reply)); return; }
    // Resolve the current registration again on every step. Retain only a keyed fingerprint.
    const first=!s.sessionId;
    const entered=mode==='cumulative'?INPUT.split('*')[0]:first?INPUT:undefined;
    if (entered!==undefined && !/^\d{1,20}$/.test(entered)) return stop(denied);
    if (first && INPUT.includes('*')) return stop(expired);
    const row=registeredCaller(db,phone,entered,entered===undefined?s.user:undefined);
    if (!row) {
      const hint=first && entered ? registrationHint(db,phone,entered) : undefined;
      return stop(hint?'END '+hint:denied);
    }
    const identity=hash(JSON.stringify([row.portal,row.owner,row.user,row.role,row.sme,row.source,row.national_id]));
    if (first) {
      s.identity=identity;
      s.user=row.user;
    } else {
      if (identity!==s.identity) return stop(denied);
      if (s.last===last && !(mode==='single' && ['1','1*1','1*1*1'].includes(s.sequence) && INPUT==='1')) {
        res.send(render(s.reply));return;
      }
      let input=INPUT;
      if (mode==='cumulative') {
        const previous=row.national_id+(s.sequence?'*'+s.sequence:'')+'*';
        if (!INPUT.startsWith(previous)) return stop(expired);
        input=INPUT.slice(previous.length);
      }
      if (!input || input.includes('*')) return stop(expired);
      s.sequence=s.sequence?s.sequence+'*'+input:input;
    }
    if(reviewOnly && /^[23](?:\*|$)/.test(s.sequence)){
      s.last=last;
      s.pending=withProvenanceActor(row.user,()=>financeMenu(db,row,s.sequence,phone,key,s.sessionId!,s.quoteId));
    }
    const reply=s.pending?await s.pending:withProvenanceActor(row.user,():MenuReply=>{
      if(row.internal) {
        if(first) return services(row.name,randomUUID());
        if(s.sequence==='0')return {type:'END',screen:'Thank you for using MKASH.'};
        if(s.sequence==='1')return {type:'END',screen:pendingPayrollMessage(db,row.sme)};
        if(reviewOnly)return reviewMenu(db,row,s.sessionId!,s.sequence,s.quoteId);
        return {type:'END',screen:'Contact MKASH Customer Care on 0722 592 592.'};
      }
      if (row.portal==='EMPLOYEE') {
        return advanceMenu(row.owner,row.user,{inputSequence:s.sequence,nationalId:first?row.national_id:undefined,
          sessionId:s.sessionId,quoteId:s.quoteId,
          handsetSession:reviewOnly?createHash('sha256').update(JSON.stringify([SESSIONID,NETWORK,row.owner])).digest('hex'):undefined},db,true,(reviewOnly||row.user.startsWith('ROSTER:'))?row:undefined);
      }
      if (first) return services(row.name,randomUUID());
      if (s.sequence==='0') return {type:'END',screen:'Thank you for using MKASH.'};
      if (s.sequence==='1') return {type:'END',screen:'Salary advances require an active employee on a confirmed payroll roster.'};
      return reviewMenu(db,row,s.sessionId!,s.sequence,s.quoteId);
    });
    delete s.pending;
    if (reply.status || reply.screen.startsWith('Declined:')) return stop('END Request unavailable. Contact support.');
    s.sessionId=reply.sessionId || s.sessionId;
    s.quoteId=reply.quoteId || s.quoteId;
    s.last=last;
    s.reply=reply;
    if(reply.type==='END') s.sequence='';
    res.send(render(reply));
  } catch {
    sessions.delete(key);
    res.status(503).send('END Service unavailable. Check history before retrying.');
  }
};
