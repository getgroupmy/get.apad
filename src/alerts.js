// Status and alerts (db/011.sql).
//
// Every API instance runs the evaluation every ALERTS_INTERVAL_MS (default 60 s), one instance at a time.
// Each check returns the problems that exist now; an alert opens when its problem appears, is updated
// while it lasts and resolves by itself when it clears. Event alerts (a bulk lookup stopped) open once
// and stay open until a person acknowledges them. Alerts hold identifiers and numbers only; their text is
// written from the current names when they are read or sent.
//
// Operators are told through one channel per organisation (alert_channels): a signed JSON notice, or a
// chat message for Slack or Google Chat incoming webhooks. Notices are sent and retried
// like client webhooks, with the same address checks (src/webhooks.js).
import {PAUSED} from './account-pause.js';
import {post,sign,newSecret} from './webhooks.js';
import {seal,unseal} from './vault.js';
import {alertChannelContext} from './sealed.js';
import {ALL,timezone} from './usage.js';
import {EXPIRING_SQL,UNCONFIRMED_SQL} from './portal-authorisation.js';

export const SEVERITIES=['info','warning','critical'];
export const FORMATS=['json','chat'];
const RANK=Object.fromEntries(SEVERITIES.map((s,i)=>[s,i]));
export const atLeast=(severity,min)=>RANK[severity]>=RANK[min];
// Kinds that open once per event and close only when acknowledged.
export const EVENT_KINDS=['batch_stopped'];
// Where an alert's subject points in the console.
export const KINDS={session_needs_reauth:'accounts',lookup_failures:'accounts',batch_stopped:'activity',submission_uncertain:'submissions',
 approvals_waiting:'submissions',queue_stalled:'activity',worker_down:'overview',webhook_failing:'clients',key_ip_refused:'clients',old_key_in_use:'clients',grant_expiring:'assignments',account_paused:'accounts',quota_near:'usage',quota_reached:'usage',authorisation_expiring:'accounts',authorisation_unconfirmed:'accounts'};
const MAX_ATTEMPTS=8;

const pos=(v,d)=>{const n=Number(v);return Number.isFinite(n)&&n>0?n:d;};
/** Thresholds, from the environment. */
export const thresholds=(env=process.env)=>({
 lookupFailureMin:pos(env.ALERT_LOOKUP_FAILURE_MIN,5),lookupFailureRate:Math.min(1,pos(env.ALERT_LOOKUP_FAILURE_RATE,0.5)),
 uncertainMinutes:pos(env.ALERT_UNCERTAIN_MINUTES,15),approvalHours:pos(env.ALERT_APPROVAL_HOURS,4),queueMinutes:pos(env.ALERT_QUEUE_MINUTES,10),
 workerSeconds:pos(env.ALERT_WORKER_SECONDS,120),webhookFailures:pos(env.ALERT_WEBHOOK_FAILURES,3),quotaPercent:Math.min(99,pos(env.ALERT_QUOTA_PERCENT,90)),
 grantDays:pos(env.ALERT_GRANT_EXPIRY_DAYS,7),authorisationDays:pos(env.ALERT_AUTHORISATION_DAYS,30),batchHours:24,retentionDays:pos(env.ALERT_RETENTION_DAYS,90)});

// Each check returns [{tenant_id, key, kind, severity, subject}] for the problems that exist now.
async function conditions(c,{portalEnabled,t}){
 const q=async(sql,args=[])=>(await c.query(sql,args)).rows;
 const out=[];
 const add=(rows,kind,severity,keyOf,subjectOf)=>{for(const r of rows)out.push({tenant_id:r.tenant_id,key:kind+':'+keyOf(r),kind,severity:typeof severity==='function'?severity(r):severity,subject:subjectOf(r)});};
 // Accounts that still work (not revoked) whose stored portal session must be signed in again.
 add(await q(`SELECT s.tenant_id,s.account_id,s.checked_at FROM browser_sessions s JOIN accounts a ON a.tenant_id=s.tenant_id AND a.id=s.account_id
  WHERE s.status='needs_reauth' AND a.revoked_at IS NULL`),'session_needs_reauth','warning',r=>r.account_id,r=>({accountId:r.account_id,checkedAt:r.checked_at}));
 add(await q(`SELECT tenant_id,account_id,count(*)::int AS finished,count(*) FILTER (WHERE status IN ('failed','needs_reauth'))::int AS failed FROM jobs
  WHERE kind='lookup' AND finished_at>now()-interval '1 hour' AND status<>'cancelled' GROUP BY 1,2
  HAVING count(*)>=$1 AND count(*) FILTER (WHERE status IN ('failed','needs_reauth'))>=$2::float8*count(*)`,[t.lookupFailureMin,t.lookupFailureRate]),
  'lookup_failures','warning',r=>r.account_id,r=>({accountId:r.account_id,finished:r.finished,failed:r.failed}));
 add(await q(`SELECT tenant_id,id,account_id,app_id,updated_at FROM submissions WHERE status='uncertain' AND updated_at<now()-make_interval(mins=>$1)`,[t.uncertainMinutes]),
  'submission_uncertain','critical',r=>r.id,r=>({submissionId:r.id,accountId:r.account_id,appId:r.app_id,since:r.updated_at}));
 add(await q(`SELECT tenant_id,count(*)::int AS n,count(*) FILTER (WHERE first_approved_by IS NOT NULL AND first_approved_attempt=attempts)::int AS second,min(COALESCE(requested_at,updated_at)) AS oldest FROM submissions WHERE status='pending_approval' GROUP BY 1
  HAVING min(COALESCE(requested_at,updated_at))<now()-make_interval(hours=>$1)`,[t.approvalHours]),'approvals_waiting','warning',()=>'tenant',r=>({count:r.n,awaitingSecond:r.second,oldestSince:r.oldest}));
 // Jobs waiting while nothing finishes: a long queue that is moving is not a problem. Jobs of a paused
 // account are meant to wait (db/021.sql).
 add(await q(`SELECT j.tenant_id,count(*)::int AS n,min(j.created_at) AS oldest FROM jobs j WHERE j.status='queued'
  AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.tenant_id=j.tenant_id AND a.id=j.account_id AND ${PAUSED('a')}) GROUP BY 1
  HAVING min(j.created_at)<now()-make_interval(mins=>$1) AND NOT EXISTS (SELECT 1 FROM jobs x WHERE x.tenant_id=j.tenant_id AND x.finished_at>now()-make_interval(mins=>$1))`,[t.queueMinutes]),
  'queue_stalled','critical',()=>'tenant',r=>({queued:r.n,oldestSince:r.oldest}));
 if(portalEnabled){
  const w=(await q(`SELECT max(seen_at) AS last FROM worker_heartbeats`))[0];
  if(!w.last||Date.now()-new Date(w.last).getTime()>t.workerSeconds*1000)out.push({tenant_id:null,key:'worker_down',kind:'worker_down',severity:'critical',subject:{lastSeenAt:w.last}});
 }
 // Failing deliveries with no successful one since the last failure.
 add(await q(`SELECT d.tenant_id,d.app_id,count(*)::int AS n FROM webhook_deliveries d WHERE d.status='failed' AND d.created_at>now()-interval '24 hours' GROUP BY 1,2
  HAVING count(*)>=$1 AND NOT EXISTS (SELECT 1 FROM webhook_deliveries x WHERE x.tenant_id=d.tenant_id AND x.app_id=d.app_id AND x.status='delivered' AND x.created_at>max(d.created_at))`,[t.webhookFailures]),
  'webhook_failing','warning',r=>r.app_id,r=>({appId:r.app_id,failed:r.n}));
 // A key used from outside its client's IP allowlist in the last 24 hours (src/allowlist.js): either the
 // key has leaked or the client's servers moved. Only clients that still work.
 add(await q(`SELECT f.tenant_id,f.app_id,count(*)::int AS addresses,max(f.last_at) AS last_at,(array_agg(host(f.address) ORDER BY f.last_at DESC))[1] AS latest
  FROM app_ip_refusals f JOIN apps s ON s.tenant_id=f.tenant_id AND s.id=f.app_id WHERE s.active AND f.last_at>now()-interval '24 hours' GROUP BY 1,2`),
  'key_ip_refused','warning',r=>r.app_id,r=>({appId:r.app_id,addresses:r.addresses,latest:r.latest,lastAt:r.last_at}));
 // A rotation overlap ending within 24 hours while the old key was still used in the last hour: the client
 // has not switched to its new key and will stop working when the old one ends (db/014.sql).
 add(await q(`SELECT tenant_id,id AS app_id,previous_key_until,previous_key_last_used_at FROM apps WHERE active AND previous_key_until>now()
  AND previous_key_until<now()+interval '24 hours' AND previous_key_last_used_at>now()-interval '1 hour'`),
  'old_key_in_use','warning',r=>r.app_id,r=>({appId:r.app_id,until:r.previous_key_until,lastUsedAt:r.previous_key_last_used_at}));
 // Assignments that end within grantDays (db/019.sql), on an account and client that still work. Once
 // extended, cleared or ended, the alert resolves.
 add(await q(`SELECT g.tenant_id,g.account_id,g.app_id,g.expires_at FROM grants g JOIN accounts a ON a.tenant_id=g.tenant_id AND a.id=g.account_id
  JOIN apps s ON s.tenant_id=g.tenant_id AND s.id=g.app_id WHERE g.active AND g.expires_at>now() AND g.expires_at<now()+make_interval(days=>$1)
  AND a.active AND a.consent_at IS NOT NULL AND s.active`,[t.grantDays]),
  'grant_expiring','warning',r=>`${r.account_id}:${r.app_id}`,r=>({accountId:r.account_id,appId:r.app_id,until:r.expires_at}));
 // A paused account (db/021.sql), so nobody forgets to resume it. Resolves on resume.
 add(await q(`SELECT a.tenant_id,a.id,a.paused_at,a.paused_by,a.paused_until,(SELECT count(*)::int FROM jobs j WHERE j.tenant_id=a.tenant_id AND j.account_id=a.id AND j.status='queued') AS queued
  FROM accounts a WHERE a.active AND ${PAUSED('a')}`),'account_paused','info',r=>r.id,r=>({accountId:r.id,since:r.paused_at,by:r.paused_by,until:r.paused_until,queued:r.queued}));
 // Quotas: usage is counted at every level a quota can apply to (src/usage.js), so each quota's count
 // this month is the usage row with the same client and account.
 add(await q(`SELECT q.tenant_id,q.kind,q.app_id,q.account_id,q.monthly_limit AS lim,COALESCE(u.count,0)::int AS used FROM quotas q
  LEFT JOIN usage_counts u ON u.tenant_id=q.tenant_id AND u.kind=q.kind AND u.app_id=q.app_id AND u.account_id=q.account_id
   AND u.period=(date_trunc('month', now() AT TIME ZONE $2))::date
  WHERE q.monthly_limit>0 AND COALESCE(u.count,0)*100>=q.monthly_limit*$1`,[t.quotaPercent,timezone()]),
  'quota_near','warning',r=>`${r.kind}:${r.app_id}:${r.account_id}`,r=>({kind:r.kind,appId:r.app_id,accountId:r.account_id,used:r.used,limit:r.lim}));
 // Recorded APAD authorisation (db/023.sql): one in force that ends soon with nothing confirmed to follow
 // it, and one recorded but still waiting for its second person.
 add(await q(EXPIRING_SQL,[t.authorisationDays]),'authorisation_expiring','warning',r=>r.id,r=>({authorisationId:r.id,reference:r.reference,until:r.valid_until}));
 add(await q(UNCONFIRMED_SQL),'authorisation_unconfirmed','info',r=>r.id,r=>({authorisationId:r.id,reference:r.reference,recordedBy:r.recorded_by,since:r.recorded_at}));
 for(const a of out)if(a.kind==='quota_near'&&a.subject.used>=a.subject.limit){a.kind='quota_reached';a.severity='critical';a.key='quota_reached'+a.key.slice('quota_near'.length);}
 return out;
}

// Event alerts: opened once per key, ever.
async function events(c,{t}){
 return (await c.query(`SELECT tenant_id,id,account_id,app_id,stop_reason,total FROM batches WHERE status='stopped' AND finished_at>now()-make_interval(hours=>$1)`,[t.batchHours])).rows
  .map(r=>({tenant_id:r.tenant_id,key:'batch_stopped:'+r.id,kind:'batch_stopped',severity:'warning',subject:{batchId:r.id,accountId:r.account_id,appId:r.app_id,reason:r.stop_reason,total:r.total}}));
}

const tkey=(tenant,key)=>(tenant||'-')+'|'+key;

// Queues a notice for every organisation that should hear about the alert.
async function notify(c,alert,event){
 const chans=(await c.query(`SELECT tenant_id,min_severity FROM alert_channels WHERE ($1::uuid IS NULL OR tenant_id=$1)`,[alert.tenant_id])).rows;
 for(const ch of chans)if(atLeast(alert.severity,ch.min_severity))
  await c.query('INSERT INTO alert_notifications(tenant_id,alert_id,event) VALUES($1,$2,$3)',[ch.tenant_id,alert.id,event]);
}

/**
 * One evaluation, in one transaction. With wait=false, returns null at once if another instance is
 * evaluating. Returns {opened, updated, resolved} counts.
 */
export async function evaluateAlerts(db,{portalEnabled=false,wait=false,env=process.env}={}){
 const t=thresholds(env),c=await db.connect();
 try{
  await c.query('BEGIN');
  const locked=(await c.query(`SELECT ${wait?'pg_advisory_xact_lock':'pg_try_advisory_xact_lock'}(hashtext('getapad_alerts')) AS ok`)).rows[0].ok;
  if(!wait&&!locked){await c.query('ROLLBACK');return null;}
  const now=await conditions(c,{portalEnabled,t}),seen=new Set(),counts={opened:0,updated:0,resolved:0};
  const open=new Map((await c.query('SELECT * FROM alerts WHERE resolved_at IS NULL FOR UPDATE')).rows.map(a=>[tkey(a.tenant_id,a.key),a]));
  for(const p of now){
   const k=tkey(p.tenant_id,p.key);seen.add(k);const a=open.get(k);
   if(a){await c.query('UPDATE alerts SET last_seen_at=now(),subject=$2,severity=$3 WHERE id=$1',[a.id,p.subject,p.severity]);counts.updated++;continue;}
   const n=(await c.query('INSERT INTO alerts(tenant_id,key,kind,severity,subject) VALUES($1,$2,$3,$4,$5) RETURNING *',[p.tenant_id,p.key,p.kind,p.severity,p.subject])).rows[0];
   await notify(c,n,'alert.opened');counts.opened++;
  }
  for(const [k,a] of open){
   if(seen.has(k)||EVENT_KINDS.includes(a.kind))continue;
   const r=(await c.query(`UPDATE alerts SET resolved_at=now(),resolution='auto' WHERE id=$1 RETURNING *`,[a.id])).rows[0];
   await notify(c,r,'alert.resolved');counts.resolved++;
  }
  for(const e of await events(c,{t})){
   const r=(await c.query(`INSERT INTO alerts(tenant_id,key,kind,severity,subject) SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE tenant_id=$1 AND key=$2) RETURNING *`,
    [e.tenant_id,e.key,e.kind,e.severity,e.subject])).rows[0];
   if(r){await notify(c,r,'alert.opened');counts.opened++;}
  }
  // Clean-up: resolved alerts (their notices go with them) and old notices.
  await c.query(`DELETE FROM alerts WHERE resolved_at<now()-make_interval(days=>$1)`,[t.retentionDays]);
  await c.query(`DELETE FROM alert_notifications WHERE status<>'pending' AND created_at<now()-interval '30 days'`);
  await c.query('COMMIT');return counts;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}

// Current names for the ids alerts refer to, for one organisation (or none: gateway-wide alerts only).
async function names(c,tenantId,alerts){
 const acc=[...new Set(alerts.map(a=>a.subject?.accountId).filter(x=>x&&x!==ALL))],apps=[...new Set(alerts.map(a=>a.subject?.appId).filter(x=>x&&x!==ALL))];
 const out={accounts:{},apps:{}};if(!tenantId)return out;
 if(acc.length)for(const r of (await c.query('SELECT id,label FROM accounts WHERE tenant_id=$1 AND id=ANY($2)',[tenantId,acc])).rows)out.accounts[r.id]=r.label;
 if(apps.length)for(const r of (await c.query('SELECT id,name FROM apps WHERE tenant_id=$1 AND id=ANY($2)',[tenantId,apps])).rows)out.apps[r.id]=r.name;
 return out;
}

const agoAt=(since,now)=>{const m=Math.max(0,Math.round((now-new Date(since).getTime())/60000));return m<60?`${m} min`:m<2880?`${Math.round(m/60)} h`:`${Math.round(m/1440)} days`;};
const REASONS={quota_exceeded:'the monthly quota was reached',forbidden:'the client lost access to the account',account_not_active:'the account is no longer active',
 needs_reauth:'the portal session needs a new sign-in',not_authorised:'no recorded APAD authorisation covers it',no_session:'there is no portal session',unknown_lookup:'the lookup type is not available'};

/** The alert's text, from current names. */
export function describe(a,n={accounts:{},apps:{}},at=a.resolved_at?new Date(a.resolved_at).getTime():Date.now()){
 const ago=since=>agoAt(since,at);
 const s=a.subject||{},acct=`account "${n.accounts[s.accountId]??'unknown'}"`,app=`client "${n.apps[s.appId]??'unknown'}"`;
 switch(a.kind){
  case 'session_needs_reauth':return `The portal session for ${acct} needs a new sign-in.`;
  case 'lookup_failures':return `${s.failed} of ${s.finished} lookups for ${acct} failed in the last hour.`;
  case 'batch_stopped':return `A bulk lookup of ${s.total} plates for ${acct} stopped: ${REASONS[s.reason]||s.reason||'unknown reason'}.`;
  case 'submission_uncertain':return `A submission for ${acct} has had an uncertain outcome for ${ago(s.since)}. Check the portal and record the outcome.`;
  case 'approvals_waiting':return `${s.count} submission${s.count===1?'':'s'} waiting for approval${!s.awaitingSecond?'':s.count===1?', with one of two approvals':s.awaitingSecond===s.count?', all with one of two approvals':`, ${s.awaitingSecond} with one of two approvals`}, the oldest for ${ago(s.oldestSince)}.`;
  case 'queue_stalled':return `${s.queued} portal job${s.queued===1?'':'s'} queued, the oldest for ${ago(s.oldestSince)}, and none finished recently.`;
  case 'worker_down':return s.lastSeenAt?`No portal worker has been seen for ${ago(s.lastSeenAt)}.`:'No portal worker has run yet.';
  case 'webhook_failing':return `Webhook deliveries to ${app} are failing (${s.failed} failed in the last 24 hours).`;
  case 'key_ip_refused':return `The key of ${app} was used from ${s.addresses===1?'an address':s.addresses+' addresses'} outside its IP allowlist in the last 24 hours (latest ${s.latest}, ${ago(s.lastAt)==='0 min'?'just now':ago(s.lastAt)+' ago'}). If its servers have not moved, rotate the key.`;
  case 'old_key_in_use':{const mins=Math.max(0,Math.ceil((new Date(s.until).getTime()-at)/60000)),h=Math.floor(mins/60),m=mins%60;
   return `The ${app} still uses its old key, which stops working in ${[h&&h+' h',(m||!h)&&m+' min'].filter(Boolean).join(' ')}. Give the client its new key, or rotate again with a longer overlap.`;}
  case 'grant_expiring':{const mins=Math.max(0,Math.ceil((new Date(s.until).getTime()-at)/60000)),d=Math.floor(mins/1440),h=Math.floor(mins%1440/60);
   return `The assignment of ${acct} to ${app} ends in ${d?d+' day'+(d===1?'':'s'):h?h+' h':mins+' min'}. Extend it if the client still needs the account.`;}
  case 'account_paused':return `${acct[0].toUpperCase()+acct.slice(1)} has been paused for ${ago(s.since)} by ${s.by}${s.until?`, until ${new Date(s.until).toISOString().slice(0,16).replace('T',' ')} UTC`:' with no end set'}. ${s.queued?`${s.queued} job${s.queued===1?' is':'s are'} waiting. `:''}Clients' new requests for it are refused.`;
  case 'quota_near':case 'quota_reached':{
   const scope=s.appId===ALL?(s.accountId===ALL?'the organisation':acct):(s.accountId===ALL?app:`${app} on ${acct}`);
   return `${s.used} of ${s.limit} ${s.kind} quota used this month for ${scope}${a.kind==='quota_reached'?': new requests are refused':''}.`;}
  case 'authorisation_expiring':return `APAD authorisation ${s.reference} ends on ${s.until} (Malaysia time) and no confirmed authorisation follows it. After that day, APAD lookups for this organisation are refused.`;
  case 'authorisation_unconfirmed':return `APAD authorisation ${s.reference}, recorded by ${s.recordedBy} ${ago(s.since)} ago, needs a second person to confirm it before lookups can use it.`;
  default:return a.kind;
 }
}

const view=(a,n)=>({id:a.id,kind:a.kind,severity:a.severity,scope:a.tenant_id?'organisation':'gateway',status:a.resolved_at?'resolved':'open',
 message:describe(a,n),subject:a.subject,tab:KINDS[a.kind]||'overview',openedAt:a.opened_at,lastSeenAt:a.last_seen_at,resolvedAt:a.resolved_at,
 resolution:a.resolution,acknowledgedBy:a.acknowledged_by,acknowledgedAt:a.acknowledged_at});

/** An organisation's alerts and the gateway-wide ones. status: open | resolved | all. */
export async function listAlerts(db,{tenantId,status='open',limit=100}){
 const cond=status==='open'?'AND resolved_at IS NULL':status==='resolved'?'AND resolved_at IS NOT NULL':'';
 const rows=(await db.query(`SELECT * FROM alerts WHERE (tenant_id=$1 OR tenant_id IS NULL) ${cond}
  ORDER BY resolved_at IS NULL DESC,CASE WHEN resolved_at IS NOT NULL THEN 0 WHEN severity='critical' THEN 1 WHEN severity='warning' THEN 2 ELSE 3 END,COALESCE(resolved_at,opened_at) DESC LIMIT $2`,[tenantId,limit])).rows;
 const n=await names(db,tenantId,rows);
 return rows.map(a=>view(a,n));
}

/**
 * Acknowledges an alert inside the caller's transaction. An event alert is closed; any other stays open
 * until its problem clears, marked as seen. Returns {error} or {alert}.
 */
export async function acknowledge(c,{tenantId,alertId,by,owner}){
 const a=(await c.query('SELECT * FROM alerts WHERE id=$1 AND (tenant_id=$2 OR tenant_id IS NULL) FOR UPDATE',[alertId,tenantId])).rows[0];
 if(!a)return {error:'not_found'};if(!a.tenant_id&&!owner)return {error:'forbidden'};
 if(a.resolved_at)return {error:'invalid_state',status:'resolved'};
 if(a.acknowledged_at&&!EVENT_KINDS.includes(a.kind))return {error:'invalid_state',status:'acknowledged'};
 const r=(await c.query(`UPDATE alerts SET acknowledged_by=$2,acknowledged_at=now()${EVENT_KINDS.includes(a.kind)?",resolved_at=now(),resolution='acknowledged'":''} WHERE id=$1 RETURNING *`,[a.id,by])).rows[0];
 await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[tenantId,by,'alert.acknowledge',`${a.id} ${a.kind}`]);
 return {alert:view(r,await names(c,tenantId,[r]))};
}

// ---- Channel ----
export const sealChannelSecret=(secret,tenantId)=>seal(secret,alertChannelContext(tenantId));

export async function channelView(db,tenantId){
 const r=(await db.query('SELECT * FROM alert_channels WHERE tenant_id=$1',[tenantId])).rows[0];
 if(!r)return null;
 const last=(await db.query(`SELECT status,last_status,last_error,created_at,delivered_at FROM alert_notifications WHERE tenant_id=$1 AND status<>'pending' ORDER BY created_at DESC LIMIT 1`,[tenantId])).rows[0];
 const pending=(await db.query(`SELECT count(*)::int AS n FROM alert_notifications WHERE tenant_id=$1 AND status='pending'`,[tenantId])).rows[0].n;
 // The URL of a chat channel is its secret: only its host is shown.
 return {url:r.format==='chat'?new URL(r.url).origin+'/…':r.url,format:r.format,minSeverity:r.min_severity,signed:!!r.secret_ciphertext,updatedBy:r.updated_by,updatedAt:r.updated_at,
  pending,last:last?{status:last.status,httpStatus:last.last_status,error:last.last_error,at:last.delivered_at||last.created_at}:null};
}

/**
 * Sets the channel inside the caller's transaction; url null keeps the saved address. Returns {secret}
 * when a new signing secret was issued, or {error}.
 */
export async function setChannel(c,{tenantId,url:given,format,minSeverity,by,rotateSecret=false}){
 const old=(await c.query('SELECT * FROM alert_channels WHERE tenant_id=$1 FOR UPDATE',[tenantId])).rows[0];
 const url=given??old?.url;if(!url)return {error:'invalid_url'};
 let secret=null,sealed=null;
 if(format==='json'){if(old?.secret_ciphertext&&!rotateSecret)sealed=old.secret_ciphertext;else{secret=newSecret();sealed=sealChannelSecret(secret,tenantId);}}
 await c.query(`INSERT INTO alert_channels(tenant_id,url,format,min_severity,secret_ciphertext,updated_by) VALUES($1,$2,$3,$4,$5,$6)
  ON CONFLICT(tenant_id) DO UPDATE SET url=$2,format=$3,min_severity=$4,secret_ciphertext=$5,updated_by=$6,updated_at=now()`,[tenantId,url,format,minSeverity,sealed,by]);
 // Pending notices for the old address are not sent to the new one.
 if(old&&old.url!==url)await c.query(`UPDATE alert_notifications SET status='failed',last_error='channel_changed' WHERE tenant_id=$1 AND status='pending'`,[tenantId]);
 await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[tenantId,by,old?'alert_channel.update':'alert_channel.create',`${format} ${minSeverity}${secret?' secret_issued':''}`]);
 return {secret};
}

export async function removeChannel(c,{tenantId,by}){
 const r=await c.query('DELETE FROM alert_channels WHERE tenant_id=$1',[tenantId]);
 if(!r.rowCount)return {error:'not_found'};
 await c.query(`UPDATE alert_notifications SET status='failed',last_error='channel_removed' WHERE tenant_id=$1 AND status='pending'`,[tenantId]);
 await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[tenantId,by,'alert_channel.remove','channel']);
 return {};
}

// ---- Sending ----
const retryDelay=attempts=>Number(process.env.WEBHOOK_RETRY_BASE_MS||30000)*2**Math.max(0,attempts-1);
const TITLE={critical:'Critical',warning:'Warning',info:'Info'};

/** The request body for a notice. */
export function noticeBody(note,alert,message,format){
 if(note.event==='alert.test'){
  if(format==='chat')return JSON.stringify({text:'GET.APAD: test notice. Alerts for this organisation will be posted here.'});
  return JSON.stringify({id:note.id,event:note.event,createdAt:note.created_at,data:{}});
 }
 if(format==='chat'){
  const head=note.event==='alert.resolved'?`Resolved (${alert.resolution==='acknowledged'?'acknowledged':'cleared'})`:TITLE[alert.severity];
  return JSON.stringify({text:`GET.APAD ${head}: ${message}`});
 }
 return JSON.stringify({id:note.id,event:note.event,createdAt:note.created_at,data:{alert:{id:alert.id,kind:alert.kind,severity:alert.severity,
  scope:alert.tenant_id?'organisation':'gateway',status:alert.resolved_at?'resolved':'open',message,subject:alert.subject,openedAt:alert.opened_at,resolvedAt:alert.resolved_at,resolution:alert.resolution}}});
}

async function deliver(db,n){
 const attempts=n.attempts+1,fail=(error)=>db.query(`UPDATE alert_notifications SET status='failed',attempts=$2,last_error=$3 WHERE id=$1 AND status='pending'`,[n.id,attempts,error]);
 const ch=(await db.query('SELECT * FROM alert_channels WHERE tenant_id=$1',[n.tenant_id])).rows[0];
 if(!ch)return fail('channel_removed');
 const alert=n.alert_id?(await db.query('SELECT * FROM alerts WHERE id=$1',[n.alert_id])).rows[0]:null;
 if(n.alert_id&&!alert)return fail('alert_removed');
 const message=alert?describe(alert,await names(db,alert.tenant_id?n.tenant_id:null,[alert])):'';
 const body=noticeBody(n,alert,message,ch.format),headers={'X-GetApad-Event':n.event,'X-GetApad-Delivery':n.id};
 let res;
 try{if(ch.format==='json')headers['X-GetApad-Signature']=sign(body,[unseal(ch.secret_ciphertext,alertChannelContext(n.tenant_id))]);res=await post(ch.url,body,headers);}
 catch{res={error:'secret_unavailable'};}
 if(res.status>=200&&res.status<300)
  return db.query(`UPDATE alert_notifications SET status='delivered',attempts=$2,last_status=$3,last_error=NULL,delivered_at=now() WHERE id=$1 AND status='pending'`,[n.id,attempts,res.status]);
 const error=res.error||'http_'+res.status,final=attempts>=MAX_ATTEMPTS;
 return db.query(`UPDATE alert_notifications SET status=$2,attempts=$3,last_status=$4,last_error=$5,next_attempt_at=now()+($6::text||' milliseconds')::interval WHERE id=$1 AND status='pending'`,
  [n.id,final?'failed':'pending',attempts,res.status||null,error,String(retryDelay(attempts))]);
}

/** Claims due notices (SKIP LOCKED) and sends them. Returns how many were claimed. */
export async function sendNotices(db,{limit=20}={}){
 const c=await db.connect();let rows;
 try{
  await c.query('BEGIN');
  rows=(await c.query(`SELECT * FROM alert_notifications WHERE status='pending' AND next_attempt_at<=now() ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED`,[limit])).rows;
  if(rows.length)await c.query(`UPDATE alert_notifications SET next_attempt_at=now()+interval '60 seconds' WHERE id=ANY($1)`,[rows.map(r=>r.id)]);
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 await Promise.allSettled(rows.map(n=>deliver(db,n)));
 return rows.length;
}

/** Open alerts by severity, for the metrics endpoint. */
export async function openCounts(db){
 const r=(await db.query(`SELECT severity,count(*)::int AS n FROM alerts WHERE resolved_at IS NULL GROUP BY 1`)).rows;
 return SEVERITIES.map(s=>({labels:{severity:s},value:r.find(x=>x.severity===s)?.n||0}));
}

/** Runs evaluation and sending until stop(). Errors are logged and retried on the next tick. */
export function startAlerts(db,{portalEnabled,log,intervalMs=Number(process.env.ALERTS_INTERVAL_MS||60000),pollMs=Number(process.env.WEBHOOK_POLL_MS||1000)}={}){
 let stopped=false,evalTimer,sendTimer;
 const evaluate=async()=>{if(stopped)return;try{await evaluateAlerts(db,{portalEnabled});}catch(e){log?.error({err:e.message},'alert evaluation failed');}if(!stopped)evalTimer=setTimeout(evaluate,intervalMs);};
 const send=async()=>{if(stopped)return;try{while(!stopped&&await sendNotices(db));}catch{}if(!stopped)sendTimer=setTimeout(send,pollMs);};
 evalTimer=setTimeout(evaluate,Math.min(intervalMs,5000));sendTimer=setTimeout(send,pollMs);
 return {stop(){stopped=true;clearTimeout(evalTimer);clearTimeout(sendTimer);}};
}
