// Console sign-in sessions. A named user sees where and when they are signed in and can end any of their
// sessions, or all but the current one. An owner can end every session of another user (a lost laptop),
// without revoking them. Changing one's password ends one's other sessions. No route returns a token.
// Every sign-in, sign-out and ending is audited (admin.sign_in, admin.sign_out, admin.session_end,
// admin.session_end_others, admin.sessions_end, admin.password_change).
import {hash,bearer,uuid,passwordValid,passwordHash,passwordMatches} from './admin-auth.js';

// "Firefox on Windows" from a User-Agent header: enough to recognise a device, nothing more.
export function describeAgent(ua){
 if(typeof ua!=='string'||!ua.trim())return 'Unknown device';
 const browser=/Edg(e|A|iOS)?\//.test(ua)?'Edge':/OPR\/|Opera/.test(ua)?'Opera':/Firefox\/|FxiOS\//.test(ua)?'Firefox':/Chrome\/|CriOS\//.test(ua)?'Chrome':/Version\/[\d.]+.*Safari\//.test(ua)?'Safari':/^curl\//.test(ua)?'curl':/^(node|undici)/i.test(ua)?'Script':null;
 const os=/Windows/.test(ua)?'Windows':/Android/.test(ua)?'Android':/iPhone|iPad|iPod/.test(ua)?'iOS':/Mac OS X|Macintosh/.test(ua)?'macOS':/CrOS/.test(ua)?'ChromeOS':/Linux/.test(ua)?'Linux':null;
 return browser&&os?`${browser} on ${os}`:browser||os||'Unknown device';
}
const view=(x,currentId)=>({id:x.id,current:x.id===currentId,createdAt:x.created_at,lastSeenAt:x.last_seen_at,expiresAt:x.expires_at,ip:x.ip,device:describeAgent(x.user_agent),twoStep:x.mfa});
const LIST='SELECT id,created_at,last_seen_at,expires_at,ip,user_agent,mfa FROM console_sessions WHERE user_id=$1 AND expires_at>now() ORDER BY last_seen_at DESC,created_at DESC';
const named=(r,p)=>{if(r.actor.id)return true;p.code(400).send({error:'named_user_required'});return false;};

export function registerConsoleSessions(api,db,{authenticate,owner,throttle,perUser,dummy}){
 async function tx(fn){const c=await db.connect();try{await c.query('BEGIN');const out=await fn(c);await c.query('COMMIT');return out;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 const audit=(c,actor,action,target)=>c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[actor.tenant_id,actor.username,action,target]);

 api.get('/admin/session/list',{preHandler:authenticate},async(r,p)=>{if(!named(r,p))return;return {sessions:(await db.query(LIST,[r.actor.id])).rows.map(x=>view(x,r.actor.session_id))};});
 // Ends one of the user's own sessions (the current one too: that is signing out).
 api.post('/admin/session/end',{preHandler:authenticate},async(r,p)=>{if(!named(r,p))return;const {sessionId}=r.body||{};if(!uuid(sessionId))return p.code(400).send({error:'invalid_request'});
  const ok=await tx(async c=>{const q=await c.query('DELETE FROM console_sessions WHERE id=$1 AND user_id=$2 RETURNING id',[sessionId,r.actor.id]);if(!q.rowCount)return false;await audit(c,r.actor,'admin.session_end',`${r.actor.id} session=${sessionId}`);return true;});
  return ok?{ok:true,current:sessionId===r.actor.session_id}:p.code(404).send({error:'not_found'});});
 api.post('/admin/session/end-others',{preHandler:authenticate},async(r,p)=>{if(!named(r,p))return;
  const ended=await tx(async c=>{const n=(await c.query('DELETE FROM console_sessions WHERE user_id=$1 AND id<>$2',[r.actor.id,r.actor.session_id])).rowCount;await c.query('DELETE FROM console_mfa_challenges WHERE user_id=$1',[r.actor.id]);if(n)await audit(c,r.actor,'admin.session_end_others',`${r.actor.id} count=${n}`);return n;});
  return {ended};});
 // Owners: another user's sessions, and ending them all. The user stays active and can sign in again.
 api.get('/admin/users/:id/sessions',{preHandler:owner},async(r,p)=>{if(!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});if(!(await db.query('SELECT 1 FROM console_users WHERE id=$1',[r.params.id])).rowCount)return p.code(404).send({error:'not_found'});
  return {sessions:(await db.query(LIST,[r.params.id])).rows.map(x=>view(x,r.actor.session_id))};});
 api.post('/admin/users/:id/sessions/end',{preHandler:owner},async(r,p)=>{if(!uuid(r.params.id)||r.actor.id===r.params.id)return p.code(400).send({error:'invalid_target'});
  const out=await tx(async c=>{const u=(await c.query('SELECT tenant_id FROM console_users WHERE id=$1',[r.params.id])).rows[0];if(!u)return null;
   const n=(await c.query('DELETE FROM console_sessions WHERE user_id=$1',[r.params.id])).rowCount;await c.query('DELETE FROM console_mfa_challenges WHERE user_id=$1',[r.params.id]);
   await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[u.tenant_id,r.actor.username,'admin.sessions_end',`${r.params.id} count=${n}`]);return {ended:n};});
  return out||p.code(404).send({error:'not_found'});});
 // Changing one's own password: the current one is checked (throttled like sign-in) and every other session ends.
 api.post('/admin/session/password',{preHandler:authenticate},async(r,p)=>{if(!named(r,p))return;const {currentPassword,newPassword}=r.body||{};
  if(!(await throttle(r.ip))||!(await perUser(r.actor.username)).ok)return p.code(429).send({error:'try_again_later'});
  if(!passwordValid(newPassword))return p.code(400).send({error:'invalid_password'});
  const u=(await db.query('SELECT password_hash FROM console_users WHERE id=$1',[r.actor.id])).rows[0];
  if(!(await passwordMatches(typeof currentPassword==='string'?currentPassword:'',u?.password_hash||dummy)))return p.code(403).send({error:'wrong_password'});
  if(newPassword===currentPassword)return p.code(400).send({error:'same_password'});
  const ph=await passwordHash(newPassword);
  const ended=await tx(async c=>{await c.query('UPDATE console_users SET password_hash=$2,password_changed_at=now() WHERE id=$1',[r.actor.id,ph]);
   const n=(await c.query('DELETE FROM console_sessions WHERE user_id=$1 AND token_hash<>$2',[r.actor.id,hash(bearer(r))])).rowCount;await c.query('DELETE FROM console_mfa_challenges WHERE user_id=$1',[r.actor.id]);
   await audit(c,r.actor,'admin.password_change',`${r.actor.id} ended=${n}`);return n;});
  return {ended};});
}
