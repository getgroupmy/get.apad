import Fastify,{LogController} from 'fastify';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {randomUUID,randomBytes,createHash,timingSafeEqual} from 'node:crypto';
import {seal,unseal,currentKeyId} from './vault.js';
import {permits,scopes} from './policy.js';
import {registerAdminAuth} from './admin-auth.js';
import {sharedLimiter} from './rate-limit.js';
import {readdir} from 'node:fs/promises';
import {enqueue} from './jobs.js';
import {loadAdapter,describe,fixtureCatalog} from './portal/adapters.js';
import {filterState} from './portal/origins.js';
import {sessionContext,jobContext,submissionContext,receiptContext} from './portal/session.js';
import {validate,describeLookups,describeSubmissions,payloadHash,withholdPersonal} from './portal/schema.js';
import {apadAdapter} from './portal/apad.js';
import {allowed} from './admin-auth.js';
import {verifyAudit} from './audit.js';
import {PAUSED,parsePause,pauseAccount,resumeAccount,pauseOf,endPauses} from './account-pause.js';
import {AUTH_ADAPTERS,parseRecord,parseReason,listAuthorisations,recordAuthorisation,confirmAuthorisation,revokeAuthorisation,authorisationBlock} from './portal-authorisation.js';
import {parseRule,ruleOf,loosens,needsTwo,firstApproval,approvalsView,describeRule} from './two-person.js';
import {parseExpiry,writeGrant,expireGrants,MAX_DAYS as MAX_GRANT_DAYS} from './grant-expiry.js';
import {parseAuditQuery,searchAudit,exportAudit,auditFacets} from './audit-search.js';
import {webhookContext} from './sealed.js';
import {parseWebhookUrl,newSecret,sealSecret,startDispatcher} from './webhooks.js';
import {metrics,status} from './monitoring.js';
import {enforceConfig} from './config.js';
import {createLogger,errorInfo} from './log.js';
import {csvCell,csvLines} from './csv.js';
import {SEVERITIES,FORMATS,listAlerts,acknowledge,channelView,setChannel,removeChannel,startAlerts,evaluateAlerts} from './alerts.js';
import {FIELDS as RETENTION_FIELDS,LIMITS as RETENTION_LIMITS,policyFor,runRetention,eraseAccount} from './retention.js';
import {MAX_ITEMS as MAX_BATCH_ITEMS,MAX_RUNNING_PER_APP as MAX_RUNNING_BATCHES,createBatch,cancelBatch,itemCounts,batchView,batchItems} from './batches.js';
import {MAX_RANGES,clientAddress,recordRefusal,parseRanges,setRanges,allowlistView} from './allowlist.js';
import {errorCode,entryFor,insertEntry,parseFilters as requestFilters,listRequests} from './request-log.js';
import {recordReleases,parseFilters as releaseFilters,listReleases,exportReleases} from './personal-data-log.js';
import {parseSince,replayOne,replayFailed,listDeliveries,parseListQuery as deliveryQuery} from './webhook-replay.js';
import {sandboxAdapter,startSandbox,KEY_PREFIX as SANDBOX_KEY_PREFIX,sealEmptySession} from './sandbox.js';
import {ALL,KINDS,QuotaExceeded,countUsage,clientUsage,headroom,checkTimezone,currentPeriod,scopeOf,timezone} from './usage.js';
const log=createLogger('api');
// Refuses unsafe settings (always for weak secrets; with NODE_ENV=production for everything in scripts/preflight.js).
try{for(const w of enforceConfig(process.env,{role:'api'}))log.warn({check:'config'},w);}catch(e){log.fatal(e.message);process.exit(1);}
const {DATABASE_URL,ADMIN_TOKEN}=process.env;
currentKeyId(); // also checks VAULT_PREVIOUS_KEYS
const db=new pg.Pool({connectionString:DATABASE_URL});
// Portal adapter: 'disabled' unless configured. Loaded at startup so a bad setting fails fast.
const portal=loadAdapter();
// Sandbox organisations (db/012.sql, src/sandbox.js) get the same types, simulated; never a portal.
const sandbox=sandboxAdapter(portal),sandboxEnabled=()=>process.env.SANDBOX_ENABLED!=='false';
const adapterFor=isSandbox=>isSandbox?sandbox:portal;
// Whether an organisation is a sandbox. It can never change (db/012.sql), so it is cached.
const sandboxTenants=new Map();
async function isSandbox(tenantId){const k=String(tenantId).toLowerCase();if(!sandboxTenants.has(k)){const r=(await db.query('SELECT sandbox FROM tenants WHERE id=$1',[k])).rows[0];if(!r)return false;sandboxTenants.set(k,r.sandbox);}return sandboxTenants.get(k);}
const newAppKey=isSandbox=>(isSandbox?SANDBOX_KEY_PREFIX:'')+randomBytes(32).toString('hex');
// Apply db/*.sql in order. Every file is idempotent; the advisory lock stops two instances migrating at once.
{const dir=new URL('../db/',import.meta.url),c=await db.connect();try{await c.query('SELECT pg_advisory_lock(hashtext($1))',['getapad_migrate']);for(const f of (await readdir(dir)).filter(f=>f.endsWith('.sql')).sort())await c.query(await readFile(new URL(f,dir),'utf8'));}finally{await c.query('SELECT pg_advisory_unlock(hashtext($1))',['getapad_migrate']);c.release();}}
// Usage months follow USAGE_TIMEZONE (default UTC); an unknown zone stops start-up.
try{await checkTimezone(db);}catch{log.fatal({timezone:timezone()},'USAGE_TIMEZONE is not a time zone PostgreSQL knows');process.exit(1);}
// Behind a TLS proxy (compose profile "tls"), TRUST_PROXY makes request.ip the client's address, which
// the per-IP throttles depend on. Values: true (trust any), a hop count, or comma-separated proxy addresses.
const trustProxy=(v=>!v||v==='false'?false:v==='true'?true:/^\d+$/.test(v)?Number(v):v.split(',').map(x=>x.trim()))(process.env.TRUST_PROXY);
const hsts=String(process.env.PUBLIC_URL||'').startsWith('https://');
// Request ids: from the proxy if it sends a well-formed X-Request-Id, else new. Returned on every response.
const REQ_ID=/^[A-Za-z0-9._-]{8,64}$/;
const api=Fastify({loggerInstance:log,logController:new LogController({disableRequestLogging:true}),bodyLimit:65536,trustProxy,requestTimeout:30000,connectionTimeout:60000,
 requestIdHeader:false,genReqId:r=>{const h=r.headers['x-request-id'];return typeof h==='string'&&REQ_ID.test(h)?h:randomUUID();}});
// One line per request: route pattern, path without query string, status and time. Never headers or bodies.
api.addHook('onResponse',async(r,p)=>{const line={reqId:r.id,method:r.method,route:r.routeOptions?.url,path:r.url.split('?')[0].slice(0,200),status:p.statusCode,ms:Math.round(p.elapsedTime),ip:r.ip,actor:r.actor?.username};if(p.statusCode>=500)log.error(line,'request');else if(r.url!=='/health'&&r.url!=='/ready')log.info(line,'request');});
const hash=s=>createHash('sha256').update(s).digest('hex');
const token=r=>r.headers.authorization?.startsWith('Bearer ')?r.headers.authorization.slice(7):'';
const uuid=s=>typeof s==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const {authenticate:admin,owner,write}=await registerAdminAuth(api,db,ADMIN_TOKEN,{mfaRequired:process.env.MFA_REQUIRED!=='false'});
async function transaction(fn){const c=await db.connect();try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
const audit=(c,t,actor,a,target)=>c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[t,actor,a,target]);
// Client errors from Fastify (bad JSON, body too large, wrong content type) keep their 4xx status; a
// missing foreign key is not_found; anything else is logged (redacted) and answered with only a request id.
const CLIENT_ERROR={400:'invalid_request',413:'payload_too_large',415:'unsupported_media_type'};
api.setErrorHandler((e,r,p)=>{const s=e.statusCode;if(s>=400&&s<500&&s!==401&&s!==403)return p.code(s).send({error:CLIENT_ERROR[s]||'invalid_request'});if(e.code==='23503')return p.code(404).send({error:'not_found'});
 // A client's limit lowered while an assignment was being saved (db/016.sql trigger).
 if(e.code==='23514'&&/permission limit/.test(e.message))return p.code(409).send({error:'exceeds_client_limit'});
 log.error({reqId:r.id,route:r.routeOptions?.url,err:errorInfo(e)},'unhandled error');return p.code(500).send({error:'request_failed',requestId:r.id});});
api.setNotFoundHandler((r,p)=>p.code(404).send({error:'not_found'}));
api.addHook('onRequest',async(r,p)=>{if(hsts)p.header('Strict-Transport-Security','max-age=31536000; includeSubDomains');p.header('X-Request-Id',r.id).header('X-Frame-Options','DENY').header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');});
// App API limits, shared by all instances:
//  - every address: bursts of 120, 20 a second, whatever key it sends (a flood of made-up keys stays bounded);
//  - each API client, once its key resolves to an active client: bursts of 30, 2 a second;
//  - an address sending keys that match no active client: bursts of 30, 2 a second.
const ipLimit=sharedLimiter(db,{name:'app-ip',capacity:120,refillPerSecond:20}),appLimit=sharedLimiter(db,{name:'app',capacity:30,refillPerSecond:2}),badKeyLimit=sharedLimiter(db,{name:'app-badkey',capacity:30,refillPerSecond:2});
// A key matches its client's current key, or the old key during a rotation overlap (db/014.sql).
const MAX_OVERLAP_HOURS=168;
const KEY_MATCH=a=>`(${a}.key_hash=$1 OR (${a}.previous_key_hash=$1 AND ${a}.previous_key_until>now()))`;
const limited=(p,res)=>p.code(429).header('Retry-After',String(res.retryAfter)).send({error:'rate_limited'});
// Then the client's IP allowlist (src/allowlist.js): a key used from outside it is refused here, before any
// route runs, and recorded. Refusals count against the client's rate limit, which bounds how fast they
// can be recorded.
api.addHook('onRequest',async(r,p)=>{if(!r.url.startsWith('/v1/'))return;
 let res=await ipLimit(r.ip);if(!res.ok)return limited(p,res);
 const t=token(r),address=clientAddress(r.ip),app=t?(await db.query('SELECT id,tenant_id,cardinality(allowed_ips)=0 OR COALESCE($2::inet<<=ANY(allowed_ips),false) AS ip_ok,key_hash<>$1 AS old_key,previous_key_until,(CASE WHEN key_hash=$1 THEN key_last_used_at ELSE previous_key_last_used_at END)>now()-make_interval(mins=>1) AS used_recently FROM apps WHERE '+KEY_MATCH('apps')+' AND active',[hash(t),address])).rows[0]:null;
 // Requests from a known client are logged once answered (src/request-log.js).
 if(app)r.apiLog={tenantId:app.tenant_id,appId:app.id,oldKey:app.old_key,address};
 res=app?await appLimit(app.id):await badKeyLimit(r.ip);if(!res.ok)return limited(p,res);
 if(app&&!app.ip_ok){if(address)await transaction(async c=>{if(await recordRefusal(c,{tenantId:app.tenant_id,appId:app.id,address}))await audit(c,app.tenant_id,'system','app.ip_refused',app.id+' '+address);});
  return p.code(403).send({error:'ip_not_allowed'});}
 // Which key was used, to the minute; an old key's responses say when it stops working.
 if(app){if(!app.used_recently)await db.query(`UPDATE apps SET ${app.old_key?'previous_key_last_used_at':'key_last_used_at'}=now() WHERE id=$1 AND tenant_id=$2`,[app.id,app.tenant_id]);
  if(app.old_key)p.header('X-GetApad-Key-Expires',new Date(app.previous_key_until).toISOString());}});
const rateLimitedLogged=new Map();
api.addHook('onSend',async(r,p,payload)=>{if(r.apiLog&&p.statusCode>=400)r.apiLog.error=errorCode(payload);return payload;});
api.addHook('onResponse',async(r,p)=>{const e=entryFor(r,p,rateLimitedLogged);if(e)insertEntry(db,e).catch(err=>log.warn({reqId:r.id,err:errorInfo(err)},'request log write failed'));});
const assets=[['/console','admin.html','text/html; charset=utf-8'],['/console/admin.css','admin.css','text/css; charset=utf-8'],['/console/admin.js','admin.js','text/javascript; charset=utf-8']];
for(const [path,file,type] of assets)api.get(path,async(r,p)=>p.header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'").type(type).send(await readFile(new URL('./static/'+file,import.meta.url),'utf8')));
api.get('/',async(r,p)=>p.redirect('/console'));
api.get('/admin/snapshot',{preHandler:admin},async(r)=>{const queries={tenants:'SELECT id,name,sandbox,two_person,two_person_types,two_person_changed_by,two_person_changed_at FROM tenants ORDER BY name,id',accounts:'SELECT tenant_id,id,label,active,consent_by,consent_reference,consent_at,revoked_by,revoked_at,erased_at,erased_by,erasure_reference,paused_at,paused_by,pause_reason,paused_until FROM accounts ORDER BY label,id',apps:'SELECT tenant_id,id,name,active,key_issued_at,revoked_by,revoked_at,webhook_url,webhook_secret_issued_at,webhook_previous_until,cardinality(allowed_ips)::int AS allowed_ip_count,max_scopes,key_last_used_at,CASE WHEN previous_key_until>now() THEN previous_key_until END AS previous_key_until,CASE WHEN previous_key_until>now() THEN previous_key_last_used_at END AS previous_key_last_used_at FROM apps ORDER BY name,id',grants:'SELECT tenant_id,account_id,app_id,scopes,active,expires_at,expired_at FROM grants ORDER BY tenant_id,account_id,app_id',audit:'SELECT tenant_id,actor,action,target,created_at FROM audit ORDER BY id DESC LIMIT 200',sessions:'SELECT tenant_id,account_id,status,imported_by,imported_at,checked_at FROM browser_sessions ORDER BY imported_at',submissions:'SELECT tenant_id,id,account_id,app_id,type,payload_hash,status,attempts,requested_at,approved_by,approved_at,first_approved_by,first_approved_at,first_approved_attempt,error,created_at,updated_at,content_purged_at FROM submissions ORDER BY created_at DESC LIMIT 200',jobs:'SELECT tenant_id,id,account_id,app_id,kind,lookup,submission_id,status,requested_by,error,created_at,started_at,finished_at FROM jobs ORDER BY created_at DESC LIMIT 100'};const results=await Promise.all(Object.entries(queries).map(async([key,sql])=>{if(r.actor.role==='owner')return [key,(await db.query(sql)).rows];const col=key==='tenants'?'id':'tenant_id';const filtered=sql.replace(' ORDER BY ', ' WHERE '+col+'=$1 ORDER BY ');return [key,(await db.query(filtered,[r.actor.tenant_id])).rows];}));return Object.fromEntries(results);});
api.get('/health',async()=>({status:'ok',liveAutomation:false}));
// Readiness: process up and database reachable. Says nothing about the APAD portal (not connected).
api.get('/ready',async(r,p)=>{try{await db.query('SELECT 1');return {status:'ready',database:'ok',liveAutomation:false};}catch{return p.code(503).send({status:'not_ready',database:'unreachable',liveAutomation:false});}});
api.post('/admin/tenants',{preHandler:owner},async(r,p)=>{const {name,sandbox:sb=false}=r.body||{};if(typeof name!=='string'||!name.trim())return p.code(400).send({error:'invalid_name'});if(typeof sb!=='boolean')return p.code(400).send({error:'invalid_request'});if(sb&&!sandboxEnabled())return p.code(403).send({error:'sandbox_disabled'});const id=randomUUID();await transaction(async c=>{await c.query('INSERT INTO tenants(id,name,sandbox) VALUES($1,$2,$3)',[id,name,sb]);await audit(c,id,r.actor.username,'tenant.create',id+(sb?' sandbox':''));});return {id,sandbox:sb};});
// A sandbox account is a test account: a label only, no credentials and no account holder, with a
// simulated signed-in session.
async function createSandboxAccount(r,p){const {tenantId,label}=r.body;if(typeof label!=='string'||!label.trim()||label.length>200)return p.code(400).send({error:'invalid_account'});const id=randomUUID();
 await transaction(async c=>{await c.query("INSERT INTO accounts(tenant_id,id,label,credential_ciphertext,consent_by,consent_reference,consent_at) VALUES($1,$2,$3,'',$4,'Sandbox test account: no account holder',now())",[tenantId,id,label.trim(),r.actor.username]);
  await c.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,status,imported_by,checked_at) VALUES($1,$2,$3,'valid',$4,now())",[tenantId,id,sealEmptySession(tenantId,id),r.actor.username]);
  await audit(c,tenantId,r.actor.username,'account.create',id+' sandbox');});return {id,status:'sandbox'};}
api.post('/admin/accounts',{preHandler:write},async(r,p)=>{if(uuid(r.body?.tenantId)&&await isSandbox(r.body.tenantId))return createSandboxAccount(r,p);const {tenantId,label,username,password,consent,consentReference}=r.body||{};if(!uuid(tenantId)||![label,username,password].every(x=>typeof x==='string'&&x.length>0))return p.code(400).send({error:'invalid_account'});if(consent!==true||typeof consentReference!=='string'||!consentReference.trim()||consentReference.length>200)return p.code(400).send({error:'consent_required'});const id=randomUUID();await transaction(async c=>{await c.query('INSERT INTO accounts(tenant_id,id,label,credential_ciphertext,consent_by,consent_reference,consent_at) VALUES($1,$2,$3,$4,$5,$6,now())',[tenantId,id,label,seal(JSON.stringify({username,password}),tenantId+'/'+id),r.actor.username,consentReference.trim()]);await audit(c,tenantId,r.actor.username,'account.create',id);await audit(c,tenantId,r.actor.username,'account.consent',id);});return {id,status:'unverified'};});
api.post('/admin/apps',{preHandler:write},async(r,p)=>{const {tenantId,name,maxScopes=scopes}=r.body||{};if(!uuid(tenantId)||typeof name!=='string'||!name.trim())return p.code(400).send({error:'invalid_app'});const limit=scopeLimit(maxScopes);if(!limit)return p.code(400).send({error:'invalid_limit'});
 const id=randomUUID(),key=newAppKey(await isSandbox(tenantId));await transaction(async c=>{await c.query('INSERT INTO apps(tenant_id,id,name,key_hash,max_scopes) VALUES($1,$2,$3,$4,$5)',[tenantId,id,name,hash(key),limit]);await audit(c,tenantId,r.actor.username,'app.create',id+(limit.length<scopes.length?' limit='+limit.join(','):''));});return {id,key,maxScopes:limit};});
// Per-client permission limit (db/016.sql): at least one of lookup, prepare, submit, in that order, or null.
// Only with lookup: personal_data on its own would release nothing and only confuse.
const personalWithoutLookup=list=>list.includes('personal_data')&&!list.includes('lookup');
const scopeLimit=v=>Array.isArray(v)&&v.length&&v.every(x=>scopes.includes(x))&&new Set(v).size===v.length&&!personalWithoutLookup(v)?scopes.filter(x=>v.includes(x)):null;
// Lowering a limit reduces the client's existing assignments at once; an assignment left with nothing ends.
api.put('/admin/apps/:id/limits',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;const limit=scopeLimit(r.body?.maxScopes);if(!limit)return p.code(400).send({error:'invalid_limit'});
 const out=await transaction(async c=>{const app=await appRow(c,tenantId,r.params.id);if(!app||!app.active)return null;
  await c.query('UPDATE apps SET max_scopes=$3 WHERE tenant_id=$1 AND id=$2',[tenantId,app.id,limit]);
  const cut=(await c.query(`UPDATE grants SET scopes=ARRAY(SELECT x FROM unnest(scopes) x WHERE x=ANY($3)),active=active AND EXISTS(SELECT 1 FROM unnest(scopes) x WHERE x=ANY($3))
   WHERE tenant_id=$1 AND app_id=$2 AND NOT scopes<@$3 RETURNING account_id,active`,[tenantId,app.id,limit])).rows;
  await audit(c,tenantId,r.actor.username,'app.limit',`${app.id} ${limit.join(',')}`+(cut.length?` reduced=${cut.length} ended=${cut.filter(g=>!g.active).length}`:''));
  return {maxScopes:limit,reducedAssignments:cut.length,endedAssignments:cut.filter(g=>!g.active).length};});
 return out||p.code(404).send({error:'not_found'});});
// expiresAt (optional): an ISO time when the assignment ends, null for no end; left out keeps the current one.
api.put('/admin/grants',{preHandler:write},async(r,p)=>{const {tenantId,accountId,appId,permissions,active=true}=r.body||{};if(![tenantId,accountId,appId].every(uuid)||!Array.isArray(permissions)||!permissions.every(x=>scopes.includes(x))||typeof active!=='boolean')return p.code(400).send({error:'invalid_grant'});
 if(personalWithoutLookup(permissions))return p.code(400).send({error:'personal_data_needs_lookup'});
 const exp=parseExpiry(r.body.expiresAt);if(!exp.ok)return p.code(400).send({error:'invalid_expiry',maxDays:MAX_GRANT_DAYS});if(active){const live=await db.query('SELECT (SELECT active AND consent_at IS NOT NULL FROM accounts WHERE tenant_id=$1 AND id=$2) AS account,(SELECT active FROM apps WHERE tenant_id=$1 AND id=$3) AS app',[tenantId,accountId,appId]);if(!live.rows[0].account||!live.rows[0].app)return p.code(409).send({error:'not_active'});}
 const limit=(await db.query('SELECT max_scopes FROM apps WHERE tenant_id=$1 AND id=$2',[tenantId,appId])).rows[0]?.max_scopes;if(limit&&!permissions.every(x=>limit.includes(x)))return p.code(409).send({error:'exceeds_client_limit',appId,allowed:limit});
const until=await transaction(async c=>{const until=await writeGrant(c,{tenantId,accountId,appId,permissions,active,expiresAt:exp.value});await audit(c,tenantId,r.actor.username,'grant.update',accountId+'/'+appId+(until?' until='+new Date(until).toISOString():''));return until;});return {ok:true,expiresAt:until};});
// Revoking an account withdraws consent: credentials are wiped and it can never be served again.
api.post('/admin/accounts/:id/revoke',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});const ok=await transaction(async c=>{const q=await c.query("UPDATE accounts SET active=false,credential_ciphertext='',revoked_by=$3,revoked_at=now() WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING id",[tenantId,r.params.id,r.actor.username]);if(!q.rowCount)return false;await c.query('UPDATE grants SET active=false WHERE tenant_id=$1 AND account_id=$2',[tenantId,r.params.id]);await c.query('DELETE FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[tenantId,r.params.id]);await c.query("UPDATE jobs SET status='cancelled',finished_at=now(),error='account_revoked' WHERE tenant_id=$1 AND account_id=$2 AND status='queued'",[tenantId,r.params.id]);await c.query("UPDATE submissions SET status=CASE WHEN status='approved' THEN 'not_submitted' ELSE 'cancelled' END,error='account_revoked',updated_at=now() WHERE tenant_id=$1 AND account_id=$2 AND status IN ('draft','pending_approval','approved')",[tenantId,r.params.id]);await audit(c,tenantId,r.actor.username,'account.revoke',r.params.id);return true;});return ok?{ok:true}:p.code(404).send({error:'not_found'});});
// Rotation replaces the key at once: the old key stops working immediately.
// Rotation: a new key, returned once. With overlapHours (1 to 168) the current key keeps working that long
// as the old key; without, it stops at once. Either way an earlier old key ends now.
api.post('/admin/apps/:id/rotate',{preHandler:write},async(r,p)=>{const {tenantId,overlapHours=0}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 if(!Number.isInteger(overlapHours)||overlapHours<0||overlapHours>MAX_OVERLAP_HOURS)return p.code(400).send({error:'invalid_overlap',max:MAX_OVERLAP_HOURS});
 const key=newAppKey(await isSandbox(tenantId));
 const out=await transaction(async c=>{const q=await c.query(`UPDATE apps SET previous_key_hash=CASE WHEN $4>0 THEN key_hash END,previous_key_until=CASE WHEN $4>0 THEN now()+make_interval(hours=>$4) END,
   previous_key_last_used_at=CASE WHEN $4>0 THEN key_last_used_at END,key_hash=$3,key_issued_at=now(),key_last_used_at=NULL WHERE tenant_id=$1 AND id=$2 AND active RETURNING previous_key_until`,[tenantId,r.params.id,hash(key),overlapHours]);
  if(!q.rowCount)return null;await audit(c,tenantId,r.actor.username,'app.rotate_key',r.params.id+(overlapHours?` overlap=${overlapHours}h`:' immediate'));return q.rows[0];});
 return out?{key,previousKeyValidUntil:out.previous_key_until}:p.code(404).send({error:'not_found'});});
api.post('/admin/apps/:id/end-previous-key',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;
 const ok=await transaction(async c=>{const q=await c.query('UPDATE apps SET previous_key_hash=NULL,previous_key_until=NULL,previous_key_last_used_at=NULL WHERE tenant_id=$1 AND id=$2 AND previous_key_until>now() RETURNING id',[tenantId,r.params.id]);
  if(!q.rowCount)return false;await audit(c,tenantId,r.actor.username,'app.end_previous_key',r.params.id);return true;});
 return ok?{ok:true}:p.code(404).send({error:'not_found'});});
api.post('/admin/apps/:id/revoke',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});const ok=await transaction(async c=>{const q=await c.query('UPDATE apps SET active=false,revoked_by=$3,revoked_at=now(),previous_key_hash=NULL,previous_key_until=NULL WHERE tenant_id=$1 AND id=$2 AND active RETURNING id',[tenantId,r.params.id,r.actor.username]);if(!q.rowCount)return false;await audit(c,tenantId,r.actor.username,'app.revoke',r.params.id);return true;});return ok?{ok:true}:p.code(404).send({error:'not_found'});});
// Recomputes the audit hash chain. head is the latest hash: record it outside the database so that
// deleting the newest rows (which the chain alone cannot reveal) is detectable too.
api.get('/admin/audit/verify',{preHandler:owner},async()=>verifyAudit(db));
// ---- Audit log search and export (db/018.sql, src/audit-search.js). ----
// tenantId is an organisation the administrator may read, or "gateway" (owners only) for records that
// belong to no organisation, such as console user changes.
function auditScope(r,p){const t=r.query?.tenantId;
 if(t==='gateway'){if(r.actor.role!=='owner'){p.code(403).send({error:'forbidden'});return undefined;}return null;}
 return tenantQuery(r,p)??undefined;}
api.get('/admin/audit',{preHandler:admin},async(r,p)=>{const scope=auditScope(r,p);if(scope===undefined)return;
 const f=parseAuditQuery(r.query);if(!f)return p.code(400).send({error:'invalid_request'});return searchAudit(db,scope,f);});
api.get('/admin/audit/facets',{preHandler:admin},async(r,p)=>{const scope=auditScope(r,p);if(scope===undefined)return;return auditFacets(db,scope);});
// CSV, oldest first, with each record's hash and whether it still matches its content. The whole chain
// is checked too; the result is in X-GetApad-Audit-Chain (intact, or broken:<record id>).
api.get('/admin/audit.csv',{preHandler:admin},async(r,p)=>{const scope=auditScope(r,p);if(scope===undefined)return;
 const f=parseAuditQuery(r.query,{forExport:true});if(!f)return p.code(400).send({error:'invalid_request'});
 const out=await exportAudit(db,scope,f);if(out.error)return p.code(400).send(out);const chain=await verifyAudit(db);
 const filters=['actor','action','subject','text'].filter(k=>f[k]).map(k=>k+'='+f[k]).concat(f.from?['from='+f.from.toISOString()]:[],f.to?['to='+f.to.toISOString()]:[]).join(' ');
 await audit(db,scope,r.actor.username,'audit.export',`${out.rows.length} records${filters?' '+filters:''}`);
 const body=csvLines([['id','time','actor','action','target','prev_hash','hash','hash_ok'],...out.rows.map(x=>[String(x.id),new Date(x.created_at).toISOString(),x.actor,x.action,x.target,x.prev_hash,x.hash,x.hash_ok===null?'unchained':x.hash_ok?'yes':'no'])]);
 const name=`audit-${scope?'organisation':'gateway'}-${new Date().toISOString().slice(0,10)}.csv`;
 return p.header('Content-Type','text/csv; charset=utf-8').header('Content-Disposition',`attachment; filename="${name}"`).header('X-GetApad-Audit-Chain',chain.ok?'intact':'broken:'+chain.brokenAt)
  .header('X-GetApad-Audit-Records',String(out.rows.length)).header('X-GetApad-Audit-Mismatched',String(out.rows.filter(x=>x.hash_ok===false).length)).send(body);});
// Many-to-many editing: apply up to 500 account/app changes atomically. Empty permissions end the
// assignment. Every pair must belong to the tenant; new or widened access needs a live, consented account
// and an active client. All changes succeed or none do.
api.put('/admin/grants/batch',{preHandler:write},async(r,p)=>{const {tenantId,changes}=r.body||{};if(!uuid(tenantId)||!Array.isArray(changes)||!changes.length||changes.length>500)return p.code(400).send({error:'invalid_grant'});const seen=new Set();for(const c of changes){if(!c||!uuid(c.accountId)||!uuid(c.appId)||!Array.isArray(c.permissions)||!c.permissions.every(x=>scopes.includes(x))||new Set(c.permissions).size!==c.permissions.length)return p.code(400).send({error:'invalid_grant'});if(personalWithoutLookup(c.permissions))return p.code(400).send({error:'personal_data_needs_lookup',accountId:c.accountId,appId:c.appId});if(!parseExpiry(c.expiresAt).ok)return p.code(400).send({error:'invalid_expiry',maxDays:MAX_GRANT_DAYS});const k=c.accountId+'/'+c.appId;if(seen.has(k))return p.code(400).send({error:'invalid_grant'});seen.add(k);}
 const result=await transaction(async c=>{const live=await c.query('SELECT (SELECT array_agg(id::text) FROM accounts WHERE tenant_id=$1 AND active AND consent_at IS NOT NULL) AS accounts,(SELECT array_agg(id::text) FROM apps WHERE tenant_id=$1 AND active) AS apps,(SELECT array_agg(id::text) FROM accounts WHERE tenant_id=$1) AS all_accounts,(SELECT array_agg(id::text) FROM apps WHERE tenant_id=$1) AS all_apps,(SELECT jsonb_object_agg(id::text,max_scopes) FROM apps WHERE tenant_id=$1) AS limits',[tenantId]);const L=live.rows[0],has=(list,id)=>(list||[]).includes(id.toLowerCase());
  for(const ch of changes){if(!has(L.all_accounts,ch.accountId)||!has(L.all_apps,ch.appId))return 'not_found';if(ch.permissions.length&&(!has(L.accounts,ch.accountId)||!has(L.apps,ch.appId)))return 'not_active';
   const allowed=L.limits[ch.appId.toLowerCase()];if(!ch.permissions.every(x=>allowed.includes(x)))return {error:'exceeds_client_limit',appId:ch.appId,allowed};}
  for(const ch of changes){const active=ch.permissions.length>0;const until=await writeGrant(c,{tenantId,accountId:ch.accountId,appId:ch.appId,permissions:ch.permissions,active,expiresAt:parseExpiry(ch.expiresAt).value});await audit(c,tenantId,r.actor.username,active?'grant.update':'grant.revoke',ch.accountId+'/'+ch.appId+(active&&until?' until='+new Date(until).toISOString():''));}
  return 'ok';});
 if(result!=='ok'){if(typeof result==='object')return p.code(409).send(result);return p.code(result==='not_found'?404:409).send({error:result});}return {updated:changes.length};});
// ---- Pausing an account (db/021.sql, src/account-pause.js). Clients see when it ends, never the reason. ----
const pausedReply=(p,pz)=>{if(pz.until)p.header('Retry-After',String(Math.max(1,Math.ceil((new Date(pz.until)-Date.now())/1000))));return p.code(409).send({error:'account_paused',until:pz.until?new Date(pz.until).toISOString():null});};
api.post('/admin/accounts/:id/pause',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;const v=parsePause(r.body);if(v.error)return p.code(400).send(v);
 const out=await transaction(c=>pauseAccount(c,{tenantId,accountId:r.params.id,reason:v.reason,until:v.until,by:r.actor.username}));
 return out.error?p.code(out.error==='not_found'?404:409).send(out):out;});
api.post('/admin/accounts/:id/resume',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;
 const out=await transaction(c=>resumeAccount(c,{tenantId,accountId:r.params.id,by:r.actor.username}));
 return out.error?p.code(out.error==='not_found'?404:409).send(out):out;});
// ---- Portal sessions (milestone 3). No route returns session contents. ----
api.get('/admin/portal',{preHandler:admin},async()=>({...describe(portal),submissionsEnabled:process.env.SUBMISSIONS_ENABLED==='true',sandbox:{enabled:sandboxEnabled(),lookups:Object.keys(sandbox.lookups),submissions:Object.keys(sandbox.submissions)}}));
const liveAccount=async(c,tenantId,id)=>(await c.query('SELECT 1 FROM accounts WHERE tenant_id=$1 AND id=$2 AND active AND consent_at IS NOT NULL',[tenantId,id])).rowCount===1;
// Import a session captured by scripts/reauth.js after a person signed in to the portal themselves.
// Only cookies and storage for the adapter's approved origins are kept; the rest is discarded.
api.put('/admin/accounts/:id/session',{preHandler:write,bodyLimit:524288},async(r,p)=>{if(uuid(r.body?.tenantId)&&await isSandbox(r.body.tenantId))return p.code(409).send({error:'sandbox_account'});if(!portal)return p.code(503).send({error:'portal_adapter_not_enabled'});const {tenantId,storageState}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id)||!storageState||!Array.isArray(storageState.cookies)||(storageState.origins!==undefined&&!Array.isArray(storageState.origins)))return p.code(400).send({error:'invalid_session'});
 const state=filterState(storageState,portal.origins);if(!state.cookies.length)return p.code(400).send({error:'no_portal_cookies'});
 const ok=await transaction(async c=>{if(!(await liveAccount(c,tenantId,r.params.id)))return false;await c.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,status,imported_by) VALUES($1,$2,$3,'unchecked',$4) ON CONFLICT(tenant_id,account_id) DO UPDATE SET state_ciphertext=EXCLUDED.state_ciphertext,status='unchecked',imported_by=EXCLUDED.imported_by,imported_at=now(),checked_at=NULL",[tenantId,r.params.id,seal(JSON.stringify(state),sessionContext(tenantId,r.params.id)),r.actor.username]);await audit(c,tenantId,r.actor.username,'session.import',r.params.id);return true;});
 return ok?{cookies:state.cookies.length,status:'unchecked'}:p.code(409).send({error:'not_active'});});
api.post('/admin/accounts/:id/session/clear',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});const ok=await transaction(async c=>{const q=await c.query('DELETE FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[tenantId,r.params.id]);if(!q.rowCount)return false;await audit(c,tenantId,r.actor.username,'session.clear',r.params.id);return true;});return ok?{ok:true}:p.code(404).send({error:'not_found'});});
// Queue a check that the stored session is still signed in. One job runs per account at a time.
api.post('/admin/accounts/:id/session/check',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});if(!adapterFor(await isSandbox(tenantId)))return p.code(503).send({error:'portal_adapter_not_enabled'});
 const out=await transaction(async c=>{if(!(await liveAccount(c,tenantId,r.params.id)))return 'not_active';if(!(await c.query('SELECT 1 FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[tenantId,r.params.id])).rowCount)return 'no_session';const id=await enqueue(c,{tenantId,accountId:r.params.id,kind:'session_check',requestedBy:r.actor.username});if(!id)return 'queue_full';await audit(c,tenantId,r.actor.username,'session.check',r.params.id);return {jobId:id};});
 if(typeof out==='string')return p.code(out==='queue_full'?429:409).send({error:out});return p.code(202).send(out);});
api.get('/v1/accounts',async(r,p)=>{const result=await db.query('SELECT a.id,a.label,ARRAY(SELECT x FROM unnest(g.scopes) x WHERE x=ANY(s.max_scopes)) AS scopes,g.expires_at AS "expiresAt",'+PAUSED('a')+' AS paused,CASE WHEN '+PAUSED('a')+' THEN a.paused_until END AS "pausedUntil" FROM apps s JOIN grants g ON g.tenant_id=s.tenant_id AND g.app_id=s.id JOIN accounts a ON a.tenant_id=g.tenant_id AND a.id=g.account_id WHERE '+KEY_MATCH('s')+' AND s.active AND g.active AND (g.expires_at IS NULL OR g.expires_at>now()) AND a.active AND a.consent_at IS NOT NULL',[hash(token(r))]);if(!(await appFor(r)))return p.code(401).send({error:'unauthorized'});return result.rows;});
// API clients. Each call resolves the client from its key and rechecks tenant, client, account and scope.
const GRANT_SQL='SELECT g.*,(a.active AND a.consent_at IS NOT NULL) AS account_active,s.active AS app_active,s.max_scopes,(g.expires_at IS NULL OR g.expires_at>now()) AS unexpired FROM apps s JOIN grants g ON g.tenant_id=s.tenant_id AND g.app_id=s.id JOIN accounts a ON a.tenant_id=g.tenant_id AND a.id=g.account_id WHERE '+KEY_MATCH('s')+' AND a.id=$2';
// Also marks the request as a sandbox one: its responses then carry X-GetApad-Sandbox: true.
const appFor=async r=>{const a=(await db.query('SELECT s.id,s.tenant_id,t.sandbox FROM apps s JOIN tenants t ON t.id=s.tenant_id WHERE '+KEY_MATCH('s')+' AND s.active',[hash(token(r))])).rows[0];if(a?.sandbox)r.sandbox=true;return a;};
api.addHook('onSend',async(r,p,payload)=>{if(r.sandbox)p.header('X-GetApad-Sandbox','true');return payload;});
const grantFor=async(r,accountId)=>(await db.query(GRANT_SQL,[hash(token(r)),accountId])).rows[0];
// Personal data in results (db/024.sql): fields marked personal go only to clients whose assignment has
// personal_data, checked each time a result is released. The output schema comes from the adapter in use,
// or failing that from the known lookup types, so a result stored before an adapter change is still
// filtered; for a type known to neither, nothing is released.
const KNOWN_LOOKUPS={...fixtureCatalog().lookups,...apadAdapter().lookups};
const outputOf=(app,type)=>(adapterFor(app.sandbox)?.lookups?.[type]??KNOWN_LOOKUPS[type])?.output;
const release=(app,type,record,grant)=>withholdPersonal(outputOf(app,type),record,permits(grant,'personal_data'));
// Lookup types whose input is exactly {plate}: what the access log's plate search looks in.
const PLATE_LOOKUPS=[...new Set([KNOWN_LOOKUPS,portal?.lookups,sandbox?.lookups].flatMap(l=>Object.entries(l||{})).filter(([,d])=>Object.keys(d.input||{}).join()==='plate').map(([k])=>k))];
// Job errors an API client may see; anything else is reported as portal_error.
const CLIENT_ERRORS=new Set(['not_signed_in','no_session','navigation_blocked','invalid_result','invalid_input','unknown_lookup','input_expired','account_not_active','forbidden','lease_expired: outcome unknown','job_timeout','account_revoked']);
api.get('/v1/lookups',async(r,p)=>{const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});return describeLookups(adapterFor(app.sandbox));});
api.post('/v1/accounts/:id/lookup',async(r,p)=>{const {id}=r.params;if(!uuid(id))return p.code(400).send({error:'invalid_request'});
 const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});
 if(!permits(await grantFor(r,id),'lookup'))return p.code(403).send({error:'forbidden'});
 {const pz=await pauseOf(db,app.tenant_id,id);if(pz)return pausedReply(p,pz);}
 const ad=adapterFor(app.sandbox);if(!ad)return p.code(503).send({error:'portal_adapter_not_enabled'});
 const {type,input}=r.body||{};const lookup=typeof type==='string'&&Object.hasOwn(ad.lookups||{},type)?ad.lookups[type]:null;
 if(!lookup)return p.code(400).send({error:'unknown_lookup'});
 const v=validate(lookup.input,input);if(!v.ok)return p.code(400).send({error:'invalid_input',fields:v.fields});
 // A live adapter that needs APAD's authorisation runs only lookups a recorded authorisation covers.
 if(await authorisationBlock(db,ad,{tenantId:app.tenant_id,lookup:type}))return p.code(403).send({error:'not_authorised'});
 const out=await transaction(async c=>{if(!(await liveAccount(c,app.tenant_id,id)))return 'not_active';const sess=(await c.query('SELECT status FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[app.tenant_id,id])).rows[0];if(!sess)return 'no_session';if(sess.status==='needs_reauth')return 'needs_reauth';
  const jobId=await enqueue(c,{tenantId:app.tenant_id,accountId:id,appId:app.id,kind:'lookup',requestedBy:'app:'+app.id,lookup:type,input:v.value});if(!jobId)return 'queue_full';
  // The audit names the client, account and lookup type, never the input.
  await audit(c,app.tenant_id,'app:'+app.id,'lookup.request',id+' '+type);
  // Counted last: over quota, everything above rolls back.
  return {jobId,status:'queued',usage:await countUsage(c,{tenantId:app.tenant_id,appId:app.id,accountId:id.toLowerCase(),kind:'lookup'})};}).catch(e=>e instanceof QuotaExceeded?e:Promise.reject(e));
 if(out instanceof QuotaExceeded)return quotaRefused(p,app,id,out);
 if(typeof out==='string')return p.code(out==='queue_full'?429:409).send({error:out});quotaHeaders(p,out.usage);return p.code(202).send({jobId:out.jobId,status:out.status});});
api.get('/v1/jobs/:id',async(r,p)=>{if(!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});
 const job=(await db.query('SELECT id,tenant_id,account_id,kind,lookup,status,error,input_ciphertext,output_ciphertext,created_at,finished_at FROM jobs WHERE id=$1 AND tenant_id=$2 AND app_id=$3',[r.params.id,app.tenant_id,app.id])).rows[0];
 if(!job)return p.code(404).send({error:'not_found'});
 // Results are released only while the client still holds lookup access to that account.
 const grant=await grantFor(r,job.account_id);
 if(!permits(grant,'lookup'))return p.code(403).send({error:'forbidden'});
 const out=release(app,job.lookup,job.output_ciphertext?JSON.parse(unseal(job.output_ciphertext,jobContext(job.tenant_id,job.id))):null,grant);
 // Personal data sent is logged first (src/personal-data-log.js); if that fails, nothing is sent.
 if(out.released.length)await recordReleases(db,[{tenantId:app.tenant_id,appId:app.id,accountId:job.account_id,lookup:job.lookup,fields:out.released,via:'job',jobId:job.id,
  input:job.input_ciphertext?JSON.parse(unseal(job.input_ciphertext,jobContext(job.tenant_id,job.id))):null,requestId:r.id}]);
 return {id:job.id,accountId:job.account_id,type:job.lookup,status:job.status,error:job.error?(CLIENT_ERRORS.has(job.error)?job.error:'portal_error'):null,createdAt:job.created_at,finishedAt:job.finished_at,
  result:out.result,...(out.withheld.length?{withheld:out.withheld}:{}),resultExpired:job.status==='succeeded'&&!job.output_ciphertext};});
// OpenAPI description of /v1 (docs/openapi.json), with this gateway's address. No key needed.
const openapi=JSON.parse(await readFile(new URL('../docs/openapi.json',import.meta.url),'utf8'));
if(String(process.env.PUBLIC_URL||'').startsWith('https://'))openapi.servers=[{url:process.env.PUBLIC_URL.replace(/\/$/,'')}];
api.get('/v1/openapi.json',async(r,p)=>p.header('Cache-Control','public, max-age=300').send(openapi));
// ---- Usage and quotas (db/008.sql, src/usage.js). ----
// Headroom under the quotas that applied to an accepted request, when any did.
function quotaHeaders(p,u){if(u?.remaining!==null&&u?.remaining!==undefined)p.header('X-GetApad-Quota-Remaining',String(u.remaining)).header('X-GetApad-Quota-Reset',new Date(u.resetsAt).toISOString());}
// Over quota: nothing was queued or counted. The refusal is audited outside the rolled-back transaction.
async function quotaRefused(p,app,accountId,e){const {kind,scope,limit,resetsAt}=e.info;
 await audit(db,app.tenant_id,'app:'+app.id,kind+'.quota_exceeded',`${accountId} ${scope} ${limit}`).catch(err=>log.error({err:errorInfo(err)},'audit failed'));
 return p.code(429).header('Retry-After',String(Math.max(1,Math.ceil((new Date(resetsAt)-Date.now())/1000)))).send({error:'quota_exceeded',kind,scope,limit,resetsAt:new Date(resetsAt).toISOString()});}
api.get('/v1/usage',async(r,p)=>{const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});
 const accounts=(await db.query('SELECT g.account_id FROM grants g JOIN accounts a ON a.tenant_id=g.tenant_id AND a.id=g.account_id WHERE g.tenant_id=$1 AND g.app_id=$2 AND g.active AND (g.expires_at IS NULL OR g.expires_at>now()) AND a.active AND a.consent_at IS NOT NULL ORDER BY a.label,a.id',[app.tenant_id,app.id])).rows.map(x=>x.account_id);
 const u=await clientUsage(db,{tenantId:app.tenant_id,appId:app.id,accountIds:accounts});return {...u,resetsAt:new Date(u.resetsAt).toISOString()};});
const MONTH=/^(\d{4})-(0[1-9]|1[0-2])$/;
const tenantQuery=(r,p)=>{const t=r.query?.tenantId;if(!uuid(t)){p.code(400).send({error:'invalid_request'});return null;}if(!allowed(r.actor,t)){p.code(403).send({error:'forbidden'});return null;}return t;};
const quotaView=q=>({kind:q.kind,scope:scopeOf(q.app_id,q.account_id),appId:q.app_id===ALL?null:q.app_id,accountId:q.account_id===ALL?null:q.account_id,monthlyLimit:q.monthly_limit,updatedBy:q.updated_by,updatedAt:q.updated_at});
api.get('/admin/quotas',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;return (await db.query('SELECT * FROM quotas WHERE tenant_id=$1 ORDER BY kind,app_id,account_id',[t])).rows.map(quotaView);});
// Sets (monthlyLimit: whole number) or removes (monthlyLimit: null) one quota. appId and accountId are
// optional: leave out appId for all clients, accountId for all accounts, both for the whole organisation.
api.put('/admin/quotas',{preHandler:write},async(r,p)=>{const {tenantId,kind,appId=null,accountId=null,monthlyLimit}=r.body||{};
 if(!uuid(tenantId)||!KINDS.includes(kind)||(appId!==null&&!uuid(appId))||(accountId!==null&&!uuid(accountId))||!(monthlyLimit===null||(Number.isSafeInteger(monthlyLimit)&&monthlyLimit>=0&&monthlyLimit<=10000000)))return p.code(400).send({error:'invalid_quota'});
 const a=appId?appId.toLowerCase():ALL,b=accountId?accountId.toLowerCase():ALL;
 const out=await transaction(async c=>{
  if(appId&&!(await c.query('SELECT 1 FROM apps WHERE tenant_id=$1 AND id=$2',[tenantId,a])).rowCount)return null;
  if(accountId&&!(await c.query('SELECT 1 FROM accounts WHERE tenant_id=$1 AND id=$2',[tenantId,b])).rowCount)return null;
  const q=monthlyLimit===null?(await c.query('DELETE FROM quotas WHERE tenant_id=$1 AND kind=$2 AND app_id=$3 AND account_id=$4 RETURNING *',[tenantId,kind,a,b])).rows[0]
   :(await c.query('INSERT INTO quotas(tenant_id,kind,app_id,account_id,monthly_limit,updated_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id,kind,app_id,account_id) DO UPDATE SET monthly_limit=EXCLUDED.monthly_limit,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *',[tenantId,kind,a,b,monthlyLimit,r.actor.username])).rows[0];
  await audit(c,tenantId,r.actor.username,monthlyLimit===null?'quota.remove':'quota.set',`${kind} ${scopeOf(a,b)} app=${appId||'*'} account=${accountId||'*'} limit=${monthlyLimit??'none'}`);
  return {quota:q?quotaView(q):null};});
 if(!out)return p.code(404).send({error:'not_found'});return out;});
// Usage for one month (default: the current one): counts per client and account, totals, and quotas with what is used.
api.get('/admin/usage',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;
 const cur=await currentPeriod(db);const month=r.query.month??cur.period;if(!MONTH.test(month))return p.code(400).send({error:'invalid_request'});
 const rows=(await db.query("SELECT kind,app_id,account_id,count FROM usage_counts WHERE tenant_id=$1 AND period=to_date($2,'YYYY-MM') ORDER BY kind,app_id,account_id",[t,month])).rows;
 const at=(kind,a,b)=>rows.find(x=>x.kind===kind&&x.app_id===a&&x.account_id===b)?.count||0;
 const quotas=(await db.query('SELECT * FROM quotas WHERE tenant_id=$1 ORDER BY kind,app_id,account_id',[t])).rows.map(q=>({...quotaView(q),used:at(q.kind,q.app_id,q.account_id)}));
 return {month,timezone:timezone(),current:month===cur.period,resetsAt:month===cur.period?new Date(cur.resetsAt).toISOString():null,
  totals:Object.fromEntries(KINDS.map(k=>[k,at(k,ALL,ALL)])),
  rows:rows.filter(x=>x.app_id!==ALL&&x.account_id!==ALL).map(x=>({kind:x.kind,appId:x.app_id,accountId:x.account_id,count:x.count})),
  quotas:month===cur.period?quotas:[]};});
// CSV for billing and audits: one line per month, client, account and kind, with names as they are now.
api.get('/admin/usage.csv',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;
 const cur=(await currentPeriod(db)).period,from=r.query.from??cur,to=r.query.to??from;
 if(!MONTH.test(from)||!MONTH.test(to)||from>to)return p.code(400).send({error:'invalid_request'});
 const [fy,fm]=from.split('-').map(Number),[ty,tm]=to.split('-').map(Number);if((ty-fy)*12+tm-fm>=36)return p.code(400).send({error:'range_too_long'});
 const rows=(await db.query(`SELECT to_char(u.period,'YYYY-MM') AS month,te.name AS tenant,u.app_id,s.name AS app,u.account_id,a.label AS account,u.kind,u.count
  FROM usage_counts u JOIN tenants te ON te.id=u.tenant_id LEFT JOIN apps s ON s.tenant_id=u.tenant_id AND s.id=u.app_id LEFT JOIN accounts a ON a.tenant_id=u.tenant_id AND a.id=u.account_id
  WHERE u.tenant_id=$1 AND u.period BETWEEN to_date($2,'YYYY-MM') AND to_date($3,'YYYY-MM') AND u.app_id<>$4 AND u.account_id<>$4 ORDER BY u.period,s.name,u.app_id,a.label,u.account_id,u.kind`,[t,from,to,ALL])).rows;
 await audit(db,t,r.actor.username,'usage.export',`${from}..${to}`);
 const lines=[['month','organisation','client_id','client','account_id','account','kind','count'],...rows.map(x=>[x.month,x.tenant,x.app_id,x.app,x.account_id,x.account,x.kind,x.count])].map(l=>l.map(csvCell).join(','));
 return p.header('Content-Type','text/csv; charset=utf-8').header('Content-Disposition',`attachment; filename="usage-${from}-to-${to}.csv"`).send(lines.join('\r\n')+'\r\n');});
// ---- Data retention and erasure (db/010.sql, src/retention.js). ----
api.get('/admin/retention',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;return policyFor(db,t);});
// Sets any of the periods; null returns one to the gateway default. Shorter periods apply at the next purge.
api.put('/admin/retention',{preHandler:write},async(r,p)=>{const {tenantId,...rest}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 const keys=Object.keys(rest),bad=keys.filter(k=>!Object.hasOwn(RETENTION_FIELDS,k)||(rest[k]!==null&&!(Number.isInteger(rest[k])&&rest[k]>=RETENTION_LIMITS[k][0]&&rest[k]<=RETENTION_LIMITS[k][1])));
 if(!keys.length||bad.length)return p.code(400).send({error:'invalid_retention',fields:bad,limits:RETENTION_LIMITS});
 await transaction(async c=>{
  const cols=keys.map(k=>RETENTION_FIELDS[k]);
  await c.query(`INSERT INTO retention(tenant_id,${cols.join(',')},updated_by,updated_at) VALUES($1,${cols.map((_,i)=>'$'+(i+3)).join(',')},$2,now())
   ON CONFLICT(tenant_id) DO UPDATE SET ${cols.map(c=>c+'=EXCLUDED.'+c).join(',')},updated_by=EXCLUDED.updated_by,updated_at=now()`,[tenantId,r.actor.username,...keys.map(k=>rest[k])]);
  await audit(c,tenantId,r.actor.username,'retention.set',keys.map(k=>k+'='+(rest[k]??'default')).join(' '));});
 return policyFor(db,tenantId);});
// Runs the purge for one organisation now, and returns what it removed.
api.post('/admin/retention/run',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 const out=await runRetention(db,{tenantId,actor:r.actor.username,wait:true});return {purged:out[tenantId.toLowerCase()]};});
// Erases what is stored about a revoked account (see eraseAccount). Cannot be undone.
const ERASURE_REF=/^[\p{L}\p{N} .,:;#\/_()-]{1,100}$/u;
api.post('/admin/accounts/:id/erase',{preHandler:write},async(r,p)=>{const {tenantId,reference}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 if(typeof reference!=='string'||!ERASURE_REF.test(reference.trim()))return p.code(400).send({error:'invalid_reference'});
 const out=await transaction(c=>eraseAccount(c,{tenantId,accountId:r.params.id,by:r.actor.username,reference:reference.trim()}));
 if(out.error)return p.code(out.error==='not_found'?404:409).send({error:out.error});return {erased:true,counts:out.counts};});
// ---- Bulk lookups (db/009.sql, src/batches.js). ----
// A client sends up to MAX_ITEMS inputs for one lookup type on one account. Nothing is queued here: the
// worker queues the items a few at a time, rechecking access and quotas for each, so a batch cannot fill
// the account's queue or go over a quota.
const BATCH_ERRORS=new Set([...CLIENT_ERRORS,'batch_cancelled','quota_exceeded','needs_reauth']);
const clientBatch=async(r,p)=>{if(!uuid(r.params.id)){p.code(400).send({error:'invalid_request'});return null;}
 const app=await appFor(r);if(!app){p.code(401).send({error:'unauthorized'});return null;}
 const b=(await db.query('SELECT * FROM batches WHERE id=$1 AND tenant_id=$2 AND app_id=$3',[r.params.id,app.tenant_id,app.id])).rows[0];
 if(!b){p.code(404).send({error:'not_found'});return null;}
 // Like a job's result, a batch is released only while the client still holds lookup access to the account.
 const grant=await grantFor(r,b.account_id);
 if(!permits(grant,'lookup')){p.code(403).send({error:'forbidden'});return null;}
 return {app,b,grant};};
// A batch item as the client sees it: result filtered for personal data like a single lookup's.
// The personal data sent is logged (one row per item) before the response goes out.
const releaseItems=async(r,x,list,via)=>{const sent=[],items=list.map(i0=>{const i=clientItem(i0),out=release(x.app,x.b.lookup,i.result,x.grant);
  if(out.released.length)sent.push({tenantId:x.app.tenant_id,appId:x.app.id,accountId:x.b.account_id,lookup:x.b.lookup,fields:out.released,via,jobId:i.jobId,batchId:x.b.id,itemIndex:i.index,input:i.input,requestId:r.id});
  return {...i,result:out.result,...(out.withheld.length?{withheld:out.withheld}:{})};});
 await recordReleases(db,sent);return items;};
const clientBatchView=async b=>{const v=batchView(b,b.status==='running'?await itemCounts(db,b.id):null);return {...v,stopReason:v.stopReason&&(BATCH_ERRORS.has(v.stopReason)?v.stopReason:'portal_error')};};
const clientItem=i=>({...i,error:i.error?(BATCH_ERRORS.has(i.error)?i.error:'portal_error'):null});
api.post('/v1/accounts/:id/batches',{bodyLimit:262144},async(r,p)=>{const {id}=r.params;if(!uuid(id))return p.code(400).send({error:'invalid_request'});
 const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});
 if(!permits(await grantFor(r,id),'lookup'))return p.code(403).send({error:'forbidden'});
 {const pz=await pauseOf(db,app.tenant_id,id);if(pz)return pausedReply(p,pz);}
 const ad=adapterFor(app.sandbox);if(!ad)return p.code(503).send({error:'portal_adapter_not_enabled'});
 const {type,items,idempotencyKey}=r.body||{};const lookup=typeof type==='string'&&Object.hasOwn(ad.lookups||{},type)?ad.lookups[type]:null;
 if(!lookup)return p.code(400).send({error:'unknown_lookup'});
 if(!Array.isArray(items)||!items.length||items.length>MAX_BATCH_ITEMS)return p.code(400).send({error:'invalid_items',max:MAX_BATCH_ITEMS});
 if(await authorisationBlock(db,ad,{tenantId:app.tenant_id,lookup:type}))return p.code(403).send({error:'not_authorised'});
 if(idempotencyKey!==undefined&&(typeof idempotencyKey!=='string'||!IDEMPOTENCY.test(idempotencyKey)))return p.code(400).send({error:'invalid_idempotency_key'});
 const inputs=[];for(const [index,item] of items.entries()){const v=validate(lookup.input,item);if(!v.ok)return p.code(400).send({error:'invalid_input',index,fields:v.fields});inputs.push(v.value);}
 const accountId=id.toLowerCase(),requestHash=payloadHash({accountId,type,items:inputs});
 const out=await transaction(async c=>{
  if(idempotencyKey){
   await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[app.id+'/batch/'+idempotencyKey]);
   const old=(await c.query('SELECT * FROM batches WHERE tenant_id=$1 AND app_id=$2 AND idempotency_key=$3',[app.tenant_id,app.id,idempotencyKey])).rows[0];
   if(old)return old.request_hash===requestHash?{existing:old}:'idempotency_conflict';
  }
  if(!(await liveAccount(c,app.tenant_id,id)))return 'not_active';
  const sess=(await c.query('SELECT status FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[app.tenant_id,id])).rows[0];if(!sess)return 'no_session';if(sess.status==='needs_reauth')return 'needs_reauth';
  // One client's running batches are limited; the lock makes the count exact under concurrent requests.
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[app.id+'/batches']);
  if((await c.query("SELECT count(*)::int AS n FROM batches WHERE tenant_id=$1 AND app_id=$2 AND status='running'",[app.tenant_id,app.id])).rows[0].n>=MAX_RUNNING_BATCHES)return 'too_many_batches';
  // Refused whole if it cannot fit under the quotas now; items are still counted one by one as they are queued.
  const room=await headroom(c,{tenantId:app.tenant_id,appId:app.id,accountId,kind:'lookup'});
  if(room&&room.remaining<inputs.length)return new QuotaExceeded({kind:'lookup',scope:room.scope,limit:room.limit,resetsAt:room.resetsAt});
  const batchId=await createBatch(c,{tenantId:app.tenant_id,appId:app.id,accountId,lookup:type,inputs,idempotencyKey:idempotencyKey||null,requestHash});
  // The audit names the client, account, type and size, never the inputs.
  await audit(c,app.tenant_id,'app:'+app.id,'batch.create',`${batchId} ${accountId} ${type} ${inputs.length}`);
  return {created:(await c.query('SELECT * FROM batches WHERE id=$1',[batchId])).rows[0]};});
 if(out instanceof QuotaExceeded)return quotaRefused(p,app,id,out);
 if(typeof out==='string')return p.code(out==='too_many_batches'?429:409).send({error:out,...(out==='too_many_batches'?{max:MAX_RUNNING_BATCHES}:{})});
 return p.code(out.created?202:200).send(await clientBatchView(out.created||out.existing));});
api.get('/v1/batches',async(r,p)=>{const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});
 const st=r.query.status;if(st!==undefined&&!['running','finished','cancelled','stopped'].includes(st))return p.code(400).send({error:'invalid_request'});
 // Only batches on accounts the client may still look up.
 const rows=(await db.query(`SELECT b.* FROM batches b JOIN grants g ON g.tenant_id=b.tenant_id AND g.account_id=b.account_id AND g.app_id=b.app_id JOIN accounts a ON a.tenant_id=b.tenant_id AND a.id=b.account_id
  WHERE b.tenant_id=$1 AND b.app_id=$2 AND g.active AND (g.expires_at IS NULL OR g.expires_at>now()) AND 'lookup'=ANY(g.scopes) AND a.active AND a.consent_at IS NOT NULL AND ($3::text IS NULL OR b.status=$3) ORDER BY b.created_at DESC LIMIT 50`,[app.tenant_id,app.id,st??null])).rows;
 return Promise.all(rows.map(clientBatchView));});
api.get('/v1/batches/:id',async(r,p)=>{const x=await clientBatch(r,p);if(!x)return;return clientBatchView(x.b);});
api.get('/v1/batches/:id/items',async(r,p)=>{const x=await clientBatch(r,p);if(!x)return;
 const offset=r.query.offset===undefined?0:Number(r.query.offset),limit=r.query.limit===undefined?100:Number(r.query.limit);
 if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>MAX_BATCH_ITEMS)return p.code(400).send({error:'invalid_request'});
 return {batchId:x.b.id,total:x.b.total,offset,items:await releaseItems(r,x,await batchItems(db,x.b,{offset,limit}),'batch_items')};});
// Results as CSV: one line per item, in the order sent. Inputs and results are included while the
// jobs still hold them (JOB_RESULT_TTL_HOURS); field names are the lookup's own.
api.get('/v1/batches/:id/results.csv',async(r,p)=>{const x=await clientBatch(r,p);if(!x)return;
 const items=await releaseItems(r,x,await batchItems(db,x.b,{limit:MAX_BATCH_ITEMS}),'batch_csv'),keys=(f)=>[...new Set(items.flatMap(i=>Object.keys(i[f]||{})))];
 const inKeys=keys('input'),outKeys=keys('result');
 const lines=csvLines([['index','status','error',...inKeys.map(k=>'input.'+k),...outKeys],...items.map(i=>[i.index,i.status,i.error??(i.resultExpired?'result_expired':''),...inKeys.map(k=>i.input?.[k]),...outKeys.map(k=>i.result?.[k])])]);
 return p.header('Content-Type','text/csv; charset=utf-8').header('Content-Disposition',`attachment; filename="batch-${x.b.id}.csv"`).send(lines);});
api.post('/v1/batches/:id/cancel',async(r,p)=>{const x=await clientBatch(r,p);if(!x)return;
 const row=await transaction(c=>cancelBatch(c,{tenantId:x.app.tenant_id,batchId:x.b.id,by:'app:'+x.app.id}));
 if(!row)return p.code(409).send({error:'invalid_state',status:x.b.status});return clientBatchView(row);});
// Console: batches of one organisation (no inputs or results), and cancelling one.
api.get('/admin/batches',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;
 const rows=(await db.query('SELECT b.*,s.name AS app_name,a.label AS account_label FROM batches b JOIN apps s ON s.tenant_id=b.tenant_id AND s.id=b.app_id JOIN accounts a ON a.tenant_id=b.tenant_id AND a.id=b.account_id WHERE b.tenant_id=$1 ORDER BY b.created_at DESC LIMIT 100',[t])).rows;
 return Promise.all(rows.map(async b=>({...batchView(b,b.status==='running'?await itemCounts(db,b.id):null),appId:b.app_id,appName:b.app_name,accountLabel:b.account_label,cancelledBy:b.cancelled_by})));});
api.post('/admin/batches/:id/cancel',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 const row=await transaction(c=>cancelBatch(c,{tenantId,batchId:r.params.id,by:r.actor.username}));
 if(row)return batchView(row,null);
 const b=(await db.query('SELECT status FROM batches WHERE tenant_id=$1 AND id=$2',[tenantId,r.params.id])).rows[0];
 return b?p.code(409).send({error:'invalid_state',status:b.status}):p.code(404).send({error:'not_found'});});
// Submissions. An API client prepares a draft (prepare scope) and asks for it to be sent (submit scope);
// only a named console user can approve it, for the exact payload hash they saw. Nothing is ever
// resent automatically: see db/005.sql for the life cycle and src/worker.js for execution.
const submissionsEnabled=()=>process.env.SUBMISSIONS_ENABLED==='true';
const IDEMPOTENCY=/^[A-Za-z0-9._:-]{8,100}$/,HASH=/^[0-9a-f]{64}$/;
const SUB_ERRORS=new Set(['not_signed_in','no_session','navigation_blocked','job_timeout','portal_error','lease_expired','unreadable_response','not_found_on_portal','confirmed_by_reconciliation','integrity_check_failed','submissions_disabled','forbidden','account_not_active','account_revoked','worker_lost_before_submit','unknown_submission_type','payload_missing']);
const subView=(x,{payload=false,rule=null}={})=>({id:x.id,accountId:x.account_id,type:x.type,status:x.status,payloadHash:x.payload_hash,attempts:x.attempts,approvals:rule?approvalsView(x,rule):null,contentPurged:!!x.content_purged_at,error:x.error?(SUB_ERRORS.has(x.error)||/^[a-z_]{1,40}$/.test(x.error)?x.error:'portal_error'):null,createdAt:x.created_at,updatedAt:x.updated_at,
 receipt:x.receipt_ciphertext?JSON.parse(unseal(x.receipt_ciphertext,receiptContext(x.tenant_id,x.id))):null,...(payload?{payload:x.payload_ciphertext?JSON.parse(unseal(x.payload_ciphertext,submissionContext(x.tenant_id,x.id))):null}:{})});
// The organisation's two-person approval rule (db/022.sql).
const tenantRule=async(c,tenantId,lock=false)=>ruleOf((await c.query('SELECT two_person,two_person_types FROM tenants WHERE id=$1'+(lock?' FOR UPDATE':''),[tenantId])).rows[0]);
// The client's submission, if it still holds one of the scopes on its account.
async function clientSubmission(r,p,scopesNeeded){
 if(!uuid(r.params.id)){p.code(400).send({error:'invalid_request'});return null;}
 const app=await appFor(r);if(!app){p.code(401).send({error:'unauthorized'});return null;}
 const sub=(await db.query('SELECT * FROM submissions WHERE id=$1 AND tenant_id=$2 AND app_id=$3',[r.params.id,app.tenant_id,app.id])).rows[0];
 if(!sub){p.code(404).send({error:'not_found'});return null;}
 const grant=await grantFor(r,sub.account_id);if(!scopesNeeded.some(s=>permits(grant,s))){p.code(403).send({error:'forbidden'});return null;}
 return {app,sub};
}
api.get('/v1/submission-types',async(r,p)=>{const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});return describeSubmissions(adapterFor(app.sandbox));});
api.post('/v1/accounts/:id/submissions',async(r,p)=>{const {id}=r.params;if(!uuid(id))return p.code(400).send({error:'invalid_request'});
 const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});
 if(!permits(await grantFor(r,id),'prepare'))return p.code(403).send({error:'forbidden'});
 const ad=adapterFor(app.sandbox);if(!ad)return p.code(503).send({error:'portal_adapter_not_enabled'});
 const {type,idempotencyKey,payload}=r.body||{};const def=typeof type==='string'&&Object.hasOwn(ad.submissions||{},type)?ad.submissions[type]:null;
 if(!def)return p.code(400).send({error:'unknown_submission_type'});
 if(typeof idempotencyKey!=='string'||!IDEMPOTENCY.test(idempotencyKey))return p.code(400).send({error:'invalid_idempotency_key'});
 const v=validate(def.payload,payload);if(!v.ok)return p.code(400).send({error:'invalid_payload',fields:v.fields});
 // Rules across fields, where a type declares them (src/portal/evp.js).
 {const bad=def.check?.(v.value)||[];if(bad.length)return p.code(400).send({error:'invalid_payload',fields:bad});}
 const hash=payloadHash(v.value);
 const out=await transaction(async c=>{
  // Idempotency: the same key with the same payload returns the existing draft; with a different payload it is refused.
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[app.id+'/'+idempotencyKey]);
  const old=(await c.query('SELECT * FROM submissions WHERE tenant_id=$1 AND app_id=$2 AND idempotency_key=$3',[app.tenant_id,app.id,idempotencyKey])).rows[0];
  if(old)return old.payload_hash===hash&&old.account_id===id.toLowerCase()&&old.type===type?{existing:old}:'idempotency_conflict';
  if(!(await liveAccount(c,app.tenant_id,id)))return 'not_active';
  const sid=randomUUID();
  const row=(await c.query('INSERT INTO submissions(id,tenant_id,account_id,app_id,type,idempotency_key,payload_ciphertext,payload_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[sid,app.tenant_id,id,app.id,type,idempotencyKey,seal(JSON.stringify(v.value),submissionContext(app.tenant_id,sid)),hash])).rows[0];
  await audit(c,app.tenant_id,'app:'+app.id,'submission.create',sid+' '+type+' '+hash);return {created:row};});
 if(typeof out==='string')return p.code(409).send({error:out});
 return out.created?p.code(201).send(subView(out.created)):subView(out.existing);});
api.get('/v1/submissions/:id',async(r,p)=>{const x=await clientSubmission(r,p,['prepare','submit']);if(!x)return;return subView(x.sub,{rule:await tenantRule(db,x.app.tenant_id)});});
api.post('/v1/submissions/:id/request',async(r,p)=>{const x=await clientSubmission(r,p,['submit']);if(!x)return;
 const {payloadHash:h}=r.body||{};if(typeof h!=='string'||!HASH.test(h))return p.code(400).send({error:'invalid_request'});
 if(h!==x.sub.payload_hash)return p.code(409).send({error:'hash_mismatch'});
 {const pz=await pauseOf(db,x.app.tenant_id,x.sub.account_id);if(pz)return pausedReply(p,pz);}
 // A submission counts when it is requested (drafts are free); over quota it stays a draft.
 const out=await transaction(async c=>{const q=await c.query("UPDATE submissions SET status='pending_approval',requested_at=now(),updated_at=now() WHERE id=$1 AND status='draft' RETURNING *",[x.sub.id]);if(!q.rowCount)return null;await audit(c,x.app.tenant_id,'app:'+x.app.id,'submission.request',x.sub.id);
  return {row:q.rows[0],usage:await countUsage(c,{tenantId:x.app.tenant_id,appId:x.app.id,accountId:x.sub.account_id,kind:'submission'})};}).catch(e=>e instanceof QuotaExceeded?e:Promise.reject(e));
 if(out instanceof QuotaExceeded)return quotaRefused(p,x.app,x.sub.account_id,out);
 if(!out)return p.code(409).send({error:'invalid_state',status:x.sub.status});quotaHeaders(p,out.usage);return subView(out.row,{rule:await tenantRule(db,x.app.tenant_id)});});
api.post('/v1/submissions/:id/cancel',async(r,p)=>{const x=await clientSubmission(r,p,['prepare','submit']);if(!x)return;
 const row=await transaction(async c=>{const q=await c.query("UPDATE submissions SET status='cancelled',error='cancelled_by_client',updated_at=now() WHERE id=$1 AND status IN ('draft','pending_approval') RETURNING *",[x.sub.id]);if(q.rowCount)await audit(c,x.app.tenant_id,'app:'+x.app.id,'submission.cancel',x.sub.id);return q.rows[0];});
 return row?subView(row):p.code(409).send({error:'invalid_state',status:x.sub.status});});

// Console side. Viewing includes the decrypted payload, which a person must see to approve it.
api.get('/admin/submissions/:id',{preHandler:admin},async(r,p)=>{const tenantId=r.query?.tenantId;if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});if(!allowed(r.actor,tenantId))return p.code(403).send({error:'forbidden'});
 const sub=(await db.query('SELECT * FROM submissions WHERE tenant_id=$1 AND id=$2',[tenantId,r.params.id])).rows[0];if(!sub)return p.code(404).send({error:'not_found'});
 // The decrypted payload is shown only to people who could approve it (operators and owners), not viewers.
 const canApprove=allowed(r.actor,tenantId,true),first=firstApproval(sub),rule=await tenantRule(db,tenantId),view=subView(sub,{payload:canApprove,rule});
 return {...view,approvals:view.approvals&&{...view.approvals,firstBy:first&&view.approvals.required===2?first.by:null,firstAt:first&&view.approvals.required===2?first.at:null},payloadHidden:!canApprove,appId:sub.app_id,idempotencyKey:sub.idempotency_key,approvedBy:sub.approved_by,approvedAt:sub.approved_at,requestedAt:sub.requested_at};});
// Approval of the exact payload (by hash), in one transaction, queueing the submit job. Returns {jobId}
// or an error code. by is who approved: a named console user, or for a sandbox only, the sandbox client.
async function approveSubmission({tenantId,id,hash:h,by,oneStep=false}){
 return transaction(async c=>{
  const sub=(await c.query('SELECT * FROM submissions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id])).rows[0];if(!sub)return 'not_found';
  if(!['pending_approval','not_submitted'].includes(sub.status))return 'invalid_state';
  if(h!==sub.payload_hash)return 'hash_mismatch';
  // Removed by retention or erasure: there is nothing left to send.
  if(!sub.payload_ciphertext)return 'content_purged';
  const g=(await c.query('SELECT g.*,(a.active AND a.consent_at IS NOT NULL) AS account_active,s.active AS app_active,s.max_scopes,(g.expires_at IS NULL OR g.expires_at>now()) AS unexpired FROM grants g JOIN accounts a ON a.tenant_id=g.tenant_id AND a.id=g.account_id JOIN apps s ON s.tenant_id=g.tenant_id AND s.id=g.app_id WHERE g.tenant_id=$1 AND g.account_id=$2 AND g.app_id=$3',[tenantId,sub.account_id,sub.app_id])).rows[0];
  if(!permits(g,'submit'))return 'client_not_permitted';
  const sess=(await c.query('SELECT status FROM browser_sessions WHERE tenant_id=$1 AND account_id=$2',[tenantId,sub.account_id])).rows[0];
  if(!sess)return 'no_session';if(sess.status==='needs_reauth')return 'needs_reauth';
  // Two-person approval: the first approval is recorded and nothing is queued. A first approval counts
  // only while the person who gave it can still approve for this organisation.
  let first=null;
  if(!oneStep&&needsTwo(await tenantRule(c,tenantId),sub.type)){
   const f=firstApproval(sub);
   const valid=f&&(await c.query("SELECT 1 FROM console_users WHERE username=$1 AND active AND (role='owner' OR (role='operator' AND tenant_id=$2))",[f.by,tenantId])).rowCount===1;
   if(valid&&f.by===by)return 'same_approver';
   if(!valid){
    await c.query('UPDATE submissions SET first_approved_by=$3,first_approved_at=now(),first_approved_attempt=attempts,updated_at=now() WHERE tenant_id=$1 AND id=$2',[tenantId,sub.id,by]);
    await audit(c,tenantId,by,'submission.approve_first',sub.id+' '+h);return {firstApproval:true};
   }
   first=f.by;
  }
  await c.query("UPDATE submissions SET status='approved',approved_by=$3,approved_at=now(),approved_hash=$4,attempts=attempts+1,error=NULL,updated_at=now() WHERE tenant_id=$1 AND id=$2",[tenantId,sub.id,by,h]);
  const jobId=await enqueue(c,{tenantId,accountId:sub.account_id,appId:sub.app_id,kind:'submit',requestedBy:by,submissionId:sub.id});
  if(!jobId)throw Object.assign(Error('queue_full'),{queueFull:true});
  await audit(c,tenantId,by,'submission.approve',sub.id+' '+h+(first?' first='+first:''));return {jobId};
 }).catch(e=>{if(e.queueFull)return 'queue_full';throw e;});
}
const approved=(p,out)=>typeof out==='string'?p.code(out==='not_found'?404:out==='queue_full'?429:409).send({error:out}):out.firstApproval?p.code(200).send({approvals:{required:2,given:1}}):p.code(202).send(out);
api.post('/admin/submissions/:id/approve',{preHandler:write},async(r,p)=>{const {tenantId,payloadHash:h}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id)||typeof h!=='string'||!HASH.test(h))return p.code(400).send({error:'invalid_request'});
 // A named person, not the shared bootstrap token, approves.
 if(!r.actor.id)return p.code(403).send({error:'named_user_required'});
 // In a sandbox nothing is sent anywhere, so neither the adapter nor SUBMISSIONS_ENABLED is needed.
 if(!(await isSandbox(tenantId))){if(!portal)return p.code(503).send({error:'portal_adapter_not_enabled'});if(!submissionsEnabled())return p.code(503).send({error:'submissions_disabled'});}
 return approved(p,await approveSubmission({tenantId,id:r.params.id,hash:h,by:r.actor.username}));});
api.post('/admin/submissions/:id/decline',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 const ok=await transaction(async c=>{const q=await c.query("UPDATE submissions SET status='declined',error='declined',updated_at=now() WHERE tenant_id=$1 AND id=$2 AND status IN ('pending_approval','not_submitted') RETURNING id",[tenantId,r.params.id]);if(q.rowCount)await audit(c,tenantId,r.actor.username,'submission.decline',r.params.id);return q.rowCount===1;});
 return ok?{ok:true}:p.code(409).send({error:'invalid_state'});});
// The organisation's two-person approval rule. Operators may turn it on or widen it; narrowing it or
// turning it off needs a gateway owner (src/two-person.js).
api.put('/admin/approval-rule',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 const next=parseRule(r.body);if(next.error)return p.code(400).send(next);
 const out=await transaction(async c=>{if(!(await c.query('SELECT 1 FROM tenants WHERE id=$1',[tenantId])).rowCount)return 'not_found';const old=await tenantRule(c,tenantId,true);
  if(loosens(old,next)&&r.actor.role!=='owner')return 'owner_required';
  if(describeRule(old)===describeRule(next))return {rule:next,changed:false};
  await c.query('UPDATE tenants SET two_person=$2,two_person_types=$3,two_person_changed_by=$4,two_person_changed_at=now() WHERE id=$1',[tenantId,next.twoPerson,next.types,r.actor.username]);
  await audit(c,tenantId,r.actor.username,'tenant.approval_rule',describeRule(next));return {rule:next,changed:true};});
 if(out==='not_found')return p.code(404).send({error:out});if(out==='owner_required')return p.code(403).send({error:out});return {...out.rule,changed:out.changed};});
// Recorded APAD authorisation (src/portal-authorisation.js). A gateway owner records it; a second,
// different named person confirms it; anyone who manages the organisation may revoke it. Records are
// never edited.
api.get('/admin/portal-authorisations',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;return listAuthorisations(db,t);});
api.post('/admin/portal-authorisations',{preHandler:owner},async(r,p)=>{const {tenantId,adapter='apad'}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 if(!r.actor.id)return p.code(403).send({error:'named_user_required'});
 if(!AUTH_ADAPTERS.includes(adapter))return p.code(400).send({error:'invalid_authorisation',fields:['adapter']});
 const rec=parseRecord(r.body);if(rec.error)return p.code(400).send(rec);
 if(!rec.lookups.every(t=>t.startsWith(adapter+'.')))return p.code(400).send({error:'invalid_authorisation',fields:['lookups']});
 if(await isSandbox(tenantId))return p.code(409).send({error:'sandbox_organisation'});
 const out=await transaction(async c=>{if(!(await c.query('SELECT 1 FROM tenants WHERE id=$1',[tenantId])).rowCount)return null;
  const id=await recordAuthorisation(c,{tenantId,adapter,record:rec,by:r.actor.username});
  await audit(c,tenantId,r.actor.username,'portal_authorisation.record',`${id} ${adapter} ref=${rec.reference} lookups=${rec.lookups.join(',')} ${rec.validFrom}..${rec.validUntil}`);return id;});
 if(!out)return p.code(404).send({error:'not_found'});return p.code(201).send({id:out,status:'awaiting_confirmation'});});
api.post('/admin/portal-authorisations/:id/confirm',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 if(!r.actor.id)return p.code(403).send({error:'named_user_required'});
 const out=await transaction(async c=>{const v=await confirmAuthorisation(c,{tenantId,id:r.params.id,by:r.actor.username});if(typeof v!=='string')await audit(c,tenantId,r.actor.username,'portal_authorisation.confirm',`${v.id} ref=${v.reference}`);return v;});
 if(out==='not_found')return p.code(404).send({error:out});if(typeof out==='string')return p.code(409).send({error:out});return out;});
api.post('/admin/portal-authorisations/:id/revoke',{preHandler:write},async(r,p)=>{const {tenantId,reason}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 const why=parseReason(reason);if(!why)return p.code(400).send({error:'invalid_reason'});
 const out=await transaction(async c=>{const v=await revokeAuthorisation(c,{tenantId,id:r.params.id,by:r.actor.username,reason:why});if(typeof v!=='string')await audit(c,tenantId,r.actor.username,'portal_authorisation.revoke',`${v.id} ref=${v.reference}`);return v;});
 if(out==='not_found')return p.code(404).send({error:out});if(typeof out==='string')return p.code(409).send({error:out});return out;});
// Searches the portal for an uncertain submission (read-only). Never resends it.
api.post('/admin/submissions/:id/reconcile',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});if(!adapterFor(await isSandbox(tenantId)))return p.code(503).send({error:'portal_adapter_not_enabled'});
 const out=await transaction(async c=>{const sub=(await c.query('SELECT account_id,status FROM submissions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,r.params.id])).rows[0];if(!sub)return 'not_found';if(sub.status!=='uncertain')return 'invalid_state';
  if((await c.query("SELECT 1 FROM jobs WHERE submission_id=$1 AND status IN ('queued','running')",[r.params.id])).rowCount)return 'already_queued';
  const jobId=await enqueue(c,{tenantId,accountId:sub.account_id,kind:'reconcile',requestedBy:r.actor.username,submissionId:r.params.id});if(!jobId)return 'queue_full';
  await audit(c,tenantId,r.actor.username,'submission.reconcile',r.params.id);return {jobId};});
 if(typeof out==='string')return p.code(out==='not_found'?404:out==='queue_full'?429:409).send({error:out});return p.code(202).send(out);});

// ---- Sandbox-only shortcuts (src/sandbox.js). A live client gets 404: these routes do not exist for it. ----
// What a person does in a live organisation, done by the sandbox client itself so it can test end to end.
// Sign the account in again (after SBX401 or a cleared session).
async function sandboxSignIn(tenantId,accountId,by){return transaction(async c=>{if(!(await liveAccount(c,tenantId,accountId)))return false;
 await c.query("INSERT INTO browser_sessions(tenant_id,account_id,state_ciphertext,status,imported_by,checked_at) VALUES($1,$2,$3,'valid',$4,now()) ON CONFLICT(tenant_id,account_id) DO UPDATE SET status='valid',checked_at=now(),imported_by=EXCLUDED.imported_by,imported_at=now()",[tenantId,accountId,sealEmptySession(tenantId,accountId),by]);
 await audit(c,tenantId,by,'session.sandbox_sign_in',accountId);return true;});}
api.post('/v1/sandbox/accounts/:id/sign-in',async(r,p)=>{if(!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});if(!app.sandbox)return p.code(404).send({error:'not_found'});
 const g=await grantFor(r,r.params.id);if(!scopes.some(s=>permits(g,s)))return p.code(403).send({error:'forbidden'});
 return (await sandboxSignIn(app.tenant_id,r.params.id.toLowerCase(),'app:'+app.id))?{status:'valid'}:p.code(409).send({error:'not_active'});});
// Approve the client's own submission, as an operator would. Sandbox only: live submissions always need a named person.
api.post('/v1/sandbox/submissions/:id/approve',async(r,p)=>{const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});if(!app.sandbox)return p.code(404).send({error:'not_found'});
 const x=await clientSubmission(r,p,['submit']);if(!x)return;const {payloadHash:h}=r.body||{};if(typeof h!=='string'||!HASH.test(h))return p.code(400).send({error:'invalid_request'});
 return approved(p,await approveSubmission({tenantId:app.tenant_id,id:x.sub.id,hash:h,by:'app:'+app.id,oneStep:true}));});
api.post('/admin/accounts/:id/sandbox/sign-in',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});if(!(await isSandbox(tenantId)))return p.code(404).send({error:'not_found'});
 return (await sandboxSignIn(tenantId,r.params.id.toLowerCase(),r.actor.username))?{status:'valid'}:p.code(409).send({error:'not_active'});});

// ---- Webhooks (milestone 6). The secret is shown once, when issued or rotated. ----
const appRow=(c,tenantId,id)=>c.query('SELECT * FROM apps WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id]).then(q=>q.rows[0]);
const ids=(r,p)=>{const tenantId=r.body?.tenantId;if(!uuid(tenantId)||!uuid(r.params.id)){p.code(400).send({error:'invalid_request'});return null;}return tenantId;};
// ---- Status and alerts (db/011.sql, src/alerts.js). ----
// An organisation's alerts plus gateway-wide ones. status: open (default) | resolved | all.
api.get('/admin/alerts',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;const status=r.query.status||'open';
 if(!['open','resolved','all'].includes(status))return p.code(400).send({error:'invalid_request'});return listAlerts(db,{tenantId:t,status});});
// Event alerts close; others stay open until their problem clears. Gateway-wide alerts: owners only.
api.post('/admin/alerts/:id/acknowledge',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});
 const out=await transaction(c=>acknowledge(c,{tenantId,alertId:r.params.id,by:r.actor.username,owner:r.actor.role==='owner'}));
 if(out.error)return p.code(out.error==='not_found'?404:out.error==='forbidden'?403:409).send(out.status?{error:out.error,status:out.status}:{error:out.error});return out.alert;});
// Re-runs the checks now (one instance at a time) and returns the open alerts.
api.post('/admin/alerts/evaluate',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 await evaluateAlerts(db,{portalEnabled:!!portal,wait:true});return listAlerts(db,{tenantId,status:'open'});});
api.get('/admin/alert-channel',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;return {channel:await channelView(db,t)};});
// json: a signing secret is issued (and returned once) when there is none, or with rotateSecret. chat: no secret.
api.put('/admin/alert-channel',{preHandler:write},async(r,p)=>{const {tenantId,url,format='json',minSeverity='warning',rotateSecret=false}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 if(!FORMATS.includes(format)||!SEVERITIES.includes(minSeverity)||typeof rotateSecret!=='boolean')return p.code(400).send({error:'invalid_request'});
 // No url keeps the saved one (a chat address is not shown back, so the console cannot resend it).
 let href=null;if(url!==undefined&&url!==''){const u=parseWebhookUrl(url);if(!u)return p.code(400).send({error:'invalid_url'});href=u.href;}
 const out=await transaction(c=>setChannel(c,{tenantId,url:href,format,minSeverity,by:r.actor.username,rotateSecret}));
 if(out.error)return p.code(400).send({error:out.error});return {channel:await channelView(db,tenantId),...(out.secret?{secret:out.secret}:{})};});
api.post('/admin/alert-channel/remove',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 const out=await transaction(c=>removeChannel(c,{tenantId,by:r.actor.username}));return out.error?p.code(404).send(out):{ok:true};});
api.post('/admin/alert-channel/test',{preHandler:write},async(r,p)=>{const {tenantId}=r.body||{};if(!uuid(tenantId))return p.code(400).send({error:'invalid_request'});
 const id=await transaction(async c=>{const q=await c.query("INSERT INTO alert_notifications(tenant_id,event) SELECT tenant_id,'alert.test' FROM alert_channels WHERE tenant_id=$1 RETURNING id",[tenantId]);if(!q.rowCount)return null;
  await audit(c,tenantId,r.actor.username,'alert_channel.test','channel');return q.rows[0].id;});
 return id?p.code(202).send({notificationId:id}):p.code(404).send({error:'not_found'});});
api.get('/admin/apps/:id/webhook',{preHandler:admin},async(r,p)=>{const tenantId=r.query?.tenantId;if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});if(!allowed(r.actor,tenantId))return p.code(403).send({error:'forbidden'});
 const app=(await db.query('SELECT webhook_url,webhook_secret_issued_at,webhook_previous_until FROM apps WHERE tenant_id=$1 AND id=$2',[tenantId,r.params.id])).rows[0];if(!app)return p.code(404).send({error:'not_found'});
 const deliveries=(await db.query('SELECT id,event,status,attempts,last_status,last_error,created_at,delivered_at,next_attempt_at,replays,replayed_at FROM webhook_deliveries WHERE tenant_id=$1 AND app_id=$2 ORDER BY created_at DESC LIMIT 25',[tenantId,r.params.id])).rows;
 return {url:app.webhook_url,secretIssuedAt:app.webhook_secret_issued_at,previousSecretValidUntil:app.webhook_previous_until&&new Date(app.webhook_previous_until)>new Date()?app.webhook_previous_until:null,deliveries:deliveries.map(d=>({id:d.id,event:d.event,status:d.status,attempts:d.attempts,lastStatus:d.last_status,lastError:d.last_error,createdAt:d.created_at,deliveredAt:d.delivered_at,nextAttemptAt:d.status==='pending'?d.next_attempt_at:null,replays:d.replays,replayedAt:d.replayed_at}))};});
// Sets or changes the URL. A secret is issued (and returned once) only if the app has none yet.
api.put('/admin/apps/:id/webhook',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;const u=parseWebhookUrl(r.body?.url);if(!u)return p.code(400).send({error:'invalid_url'});
 const out=await transaction(async c=>{const app=await appRow(c,tenantId,r.params.id);if(!app||!app.active)return null;let secret=null;
  if(!app.webhook_secret_ciphertext){secret=newSecret();await c.query('UPDATE apps SET webhook_secret_ciphertext=$3,webhook_secret_issued_at=now(),webhook_previous_secret_ciphertext=NULL,webhook_previous_until=NULL WHERE tenant_id=$1 AND id=$2',[tenantId,app.id,sealSecret(secret,tenantId,app.id)]);}
  await c.query('UPDATE apps SET webhook_url=$3 WHERE tenant_id=$1 AND id=$2',[tenantId,app.id,u.href]);
  await audit(c,tenantId,r.actor.username,'webhook.set',app.id+' '+u.origin);return {url:u.href,...(secret?{secret}:{})};});
 return out||p.code(404).send({error:'not_found'});});
// New secret now; the old one keeps signing alongside it for 24 hours so the receiver can switch over.
api.post('/admin/apps/:id/webhook/rotate',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;
 const out=await transaction(async c=>{const app=await appRow(c,tenantId,r.params.id);if(!app||!app.active||!app.webhook_secret_ciphertext)return null;const secret=newSecret();
  const old=unseal(app.webhook_secret_ciphertext,webhookContext(tenantId,app.id));
  const q=await c.query("UPDATE apps SET webhook_secret_ciphertext=$3,webhook_previous_secret_ciphertext=$4,webhook_previous_until=now()+interval '24 hours',webhook_secret_issued_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING webhook_previous_until",[tenantId,app.id,sealSecret(secret,tenantId,app.id),sealSecret(old,tenantId,app.id,{previous:true})]);
  await audit(c,tenantId,r.actor.username,'webhook.rotate_secret',app.id);return {secret,previousSecretValidUntil:q.rows[0].webhook_previous_until};});
 return out||p.code(404).send({error:'not_found'});});
// Removes the webhook and both secrets; pending deliveries are failed.
api.post('/admin/apps/:id/webhook/remove',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;
 const ok=await transaction(async c=>{const q=await c.query('UPDATE apps SET webhook_url=NULL,webhook_secret_ciphertext=NULL,webhook_previous_secret_ciphertext=NULL,webhook_previous_until=NULL,webhook_secret_issued_at=NULL WHERE tenant_id=$1 AND id=$2 AND webhook_url IS NOT NULL RETURNING id',[tenantId,r.params.id]);if(!q.rowCount)return false;
  await c.query("UPDATE webhook_deliveries SET status='failed',last_error='webhook_removed' WHERE tenant_id=$1 AND app_id=$2 AND status='pending'",[tenantId,r.params.id]);
  await audit(c,tenantId,r.actor.username,'webhook.remove',r.params.id);return true;});
 return ok?{ok:true}:p.code(404).send({error:'not_found'});});
api.post('/admin/apps/:id/webhook/test',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;
 const id=await transaction(async c=>{const q=await c.query("INSERT INTO webhook_deliveries(tenant_id,app_id,event,payload) SELECT tenant_id,id,'webhook.test',jsonb_build_object('appId',id) FROM apps WHERE tenant_id=$1 AND id=$2 AND active AND webhook_url IS NOT NULL RETURNING id",[tenantId,r.params.id]);if(!q.rowCount)return null;await audit(c,tenantId,r.actor.username,'webhook.test',r.params.id);return q.rows[0].id;});
 return id?p.code(202).send({deliveryId:id}):p.code(404).send({error:'not_found'});});

// ---- Webhook replay (db/017.sql, src/webhook-replay.js): send a delivered or failed notice again. ----
const replayed=(p,out)=>out.error?p.code(out.error==='not_found'?404:409).send(out):out;
api.post('/admin/apps/:id/webhook/deliveries/:deliveryId/replay',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;
 return replayed(p,await transaction(async c=>{const out=await replayOne(c,{tenantId,appId:r.params.id,deliveryId:r.params.deliveryId,by:r.actor.username});
  if(!out.error)await audit(c,tenantId,r.actor.username,'webhook.replay',r.params.id+' '+out.deliveryId);return out;}));});
api.post('/admin/apps/:id/webhook/replay',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;const since=parseSince(r.body?.since);if(!since)return p.code(400).send({error:'invalid_since'});
 return replayed(p,await transaction(async c=>{const out=await replayFailed(c,{tenantId,appId:r.params.id,since,by:r.actor.username});
  if(!out.error)await audit(c,tenantId,r.actor.username,'webhook.replay_failed',`${r.params.id} since=${since.toISOString()} queued=${out.queued}`);return out;}));});
// Clients: their own notices, and replays limited to bursts of 10, one more every 30 seconds.
const replayLimit=sharedLimiter(db,{name:'webhook-replay',capacity:10,refillPerSecond:1/30});
api.get('/v1/webhook/deliveries',async(r,p)=>{const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});const q=deliveryQuery(r.query);if(!q)return p.code(400).send({error:'invalid_request'});
 return listDeliveries(db,{tenantId:app.tenant_id,appId:app.id,...q});});
async function clientReplay(r,p,fn){const app=await appFor(r);if(!app){p.code(401).send({error:'unauthorized'});return null;}
 const res=await replayLimit(app.id);if(!res.ok){p.code(429).header('Retry-After',String(res.retryAfter)).send({error:'rate_limited'});return null;}return fn(app);}
api.post('/v1/webhook/deliveries/:id/replay',async(r,p)=>clientReplay(r,p,async app=>replayed(p,await transaction(async c=>{const out=await replayOne(c,{tenantId:app.tenant_id,appId:app.id,deliveryId:r.params.id,by:'app:'+app.id});
 if(!out.error)await audit(c,app.tenant_id,'app:'+app.id,'webhook.replay',app.id+' '+out.deliveryId);return out;}))));
api.post('/v1/webhook/replay',async(r,p)=>{const since=parseSince(r.body?.since);
 return clientReplay(r,p,async app=>{if(!since)return p.code(400).send({error:'invalid_since'});return replayed(p,await transaction(async c=>{const out=await replayFailed(c,{tenantId:app.tenant_id,appId:app.id,since,by:'app:'+app.id});
  if(!out.error)await audit(c,app.tenant_id,'app:'+app.id,'webhook.replay_failed',`${app.id} since=${since.toISOString()} queued=${out.queued}`);return out;}));});});

// ---- API request log (db/015.sql, src/request-log.js) ----
api.get('/admin/requests',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;const f=requestFilters(r.query,{withApp:true});if(f.invalid)return p.code(400).send({error:'invalid_request'});return listRequests(db,t,f);});
api.get('/v1/requests',async(r,p)=>{const app=await appFor(r);if(!app)return p.code(401).send({error:'unauthorized'});const f=requestFilters(r.query);if(f.invalid)return p.code(400).send({error:'invalid_request'});
 return listRequests(db,app.tenant_id,{...f,appId:app.id},{withApp:false});});

// ---- Personal data access log (db/025.sql, src/personal-data-log.js) ----
// Listing by client, account or job: every console user of the organisation. Searching by plate and
// exporting: operators and owners, audited (without the plate).
api.get('/admin/personal-data-log',{preHandler:admin},async(r,p)=>{const t=tenantQuery(r,p);if(!t)return;const {plate,...q}=r.query||{};if(plate!==undefined)return p.code(400).send({error:'invalid_request'});
 const f=releaseFilters(q);if(f.invalid)return p.code(400).send({error:'invalid_request'});return listReleases(db,t,f);});
const releaseSearch=(r,p,opts)=>{const {tenantId,...q}=r.body||{};if(!uuid(tenantId)){p.code(400).send({error:'invalid_request'});return null;}
 const f=releaseFilters(q,{plateLookups:PLATE_LOOKUPS,...opts});if(f.invalid){p.code(400).send({error:f.error||'invalid_request'});return null;}return {tenantId,f};};
const searchNote=f=>['appId','accountId','jobId'].filter(k=>f[k]).map(k=>k+'='+f[k]).concat(f.plate?['by plate']:[]).join(' ')||'all';
api.post('/admin/personal-data-log/search',{preHandler:write},async(r,p)=>{const s=releaseSearch(r,p);if(!s)return;
 if(s.f.plate)await audit(db,s.tenantId,r.actor.username,'personal_data_log.search',searchNote(s.f));return listReleases(db,s.tenantId,s.f);});
api.post('/admin/personal-data-log/export',{preHandler:write},async(r,p)=>{const s=releaseSearch(r,p,{forExport:true});if(!s)return;
 const names=async(sql)=>Object.fromEntries((await db.query(sql,[s.tenantId])).rows.map(x=>[x.id,x.name]));
 const out=await exportReleases(db,s.tenantId,s.f,{apps:await names('SELECT id,name FROM apps WHERE tenant_id=$1'),accounts:await names('SELECT id,label AS name FROM accounts WHERE tenant_id=$1')});
 await audit(db,s.tenantId,r.actor.username,'personal_data_log.export',`${searchNote(s.f)} rows=${out.count}${out.truncated?' truncated':''}`);
 return p.header('Content-Type','text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="personal-data-log.csv"').header('X-Truncated',String(out.truncated)).send(out.csv);});

// ---- IP allowlists (db/013.sql, src/allowlist.js). An empty list lets the key be used from any address. ----
api.get('/admin/apps/:id/ip-allowlist',{preHandler:admin},async(r,p)=>{const tenantId=r.query?.tenantId;if(!uuid(tenantId)||!uuid(r.params.id))return p.code(400).send({error:'invalid_request'});if(!allowed(r.actor,tenantId))return p.code(403).send({error:'forbidden'});
 const v=await allowlistView(db,{tenantId,appId:r.params.id});return v?{...v,maxRanges:MAX_RANGES}:p.code(404).send({error:'not_found'});});
api.put('/admin/apps/:id/ip-allowlist',{preHandler:write},async(r,p)=>{const tenantId=ids(r,p);if(!tenantId)return;const parsed=parseRanges(r.body?.ranges);if(parsed.error)return p.code(400).send(parsed);
 const ranges=await transaction(async c=>{const out=await setRanges(c,{tenantId,appId:r.params.id,ranges:parsed.ranges});if(!out)return null;
  await audit(c,tenantId,r.actor.username,'app.ip_allowlist',r.params.id+' '+(out.length?out.join(','):'any address'));return out;});
 return ranges?{ranges}:p.code(404).send({error:'not_found'});});

// ---- Monitoring (milestone 6) ----
// Prometheus text format. Disabled (404) unless METRICS_TOKEN is set; counts only, no identifiers.
api.get('/metrics',async(r,p)=>{const t=process.env.METRICS_TOKEN;if(!t||t.length<32)return p.code(404).send({error:'not_found'});
 const a=Buffer.from(hash(token(r))),b=Buffer.from(hash(t));if(!timingSafeEqual(a,b))return p.code(401).send({error:'unauthorized'});
 return p.type('text/plain; version=0.0.4').send(await metrics(db));});
// Operational summary for the console. Owners see everything; others see their tenant's counts.
api.get('/admin/status',{preHandler:admin},async r=>status(db,r.actor.role==='owner'?null:r.actor.tenant_id));

const dispatcher=process.env.WEBHOOKS_ENABLED==='false'?null:startDispatcher(db);
const alerter=process.env.ALERTS_ENABLED==='false'?null:startAlerts(db,{portalEnabled:!!portal,log});
const sandboxRunner=sandboxEnabled()?startSandbox(db,{adapter:sandbox,log}):null;
// Housekeeping, safe to run on every instance: expired sign-in state, idle rate-limit buckets, workers
// gone for a day, and the retention purge (src/retention.js; one instance at a time).
async function housekeeping(){
 const q=async(sql,args)=>(await db.query(sql,args)).rowCount;
 return {sessions:await q('DELETE FROM console_sessions WHERE expires_at<=now()'),challenges:await q('DELETE FROM console_mfa_challenges WHERE expires_at<=now()'),
  rateLimits:await q("DELETE FROM rate_limits WHERE at<now()-interval '1 hour'"),
  expiredGrants:await expireGrants(db),
  endedPauses:await endPauses(db),
  previousKeys:await q("UPDATE apps SET previous_key_hash=NULL,previous_key_until=NULL,previous_key_last_used_at=NULL WHERE previous_key_until<=now()"),
  ipRefusals:await q("DELETE FROM app_ip_refusals WHERE last_at<now()-interval '30 days'"),
  heartbeats:await q("DELETE FROM worker_heartbeats WHERE seen_at<now()-interval '1 day'"),
  retention:await runRetention(db)};
}
const housekeeper=setInterval(()=>housekeeping().then(n=>log.debug({counts:n},'housekeeping'),e=>log.warn({err:errorInfo(e)},'housekeeping failed')),Number(process.env.HOUSEKEEPING_MS||600000));housekeeper.unref();
for(const sig of ['SIGINT','SIGTERM'])process.once(sig,async()=>{log.info({signal:sig},'shutting down');clearInterval(housekeeper);dispatcher?.stop();alerter?.stop();sandboxRunner?.stop();await api.close().catch(()=>{});await db.end().catch(()=>{});process.exit(0);});
await api.listen({host:'0.0.0.0',port:Number(process.env.PORT||3000)});
log.info({port:Number(process.env.PORT||3000),adapter:portal?.name||'disabled',vaultKey:currentKeyId()},'api started');
