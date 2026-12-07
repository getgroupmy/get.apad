// Signed webhook delivery. Events are queued by database triggers (db/006.sql); this module sends them.
//
// Each request carries:
//   X-GetApad-Event: submission.updated | lookup.finished | batch.finished | webhook.test
//   X-GetApad-Delivery: <delivery id>   (the same on every retry: use it to ignore duplicates)
//   X-GetApad-Replay: <n>               (only on a notice sent again on request, db/017.sql)
//   X-GetApad-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">[,v1=<previous secret>]
// While a secret is being rotated a second v1 is sent, signed with the previous secret.
//
// Only https URLs on public addresses are accepted. The address is checked after DNS resolution and
// connected to directly, so a name that resolves to a private or loopback address is refused. Redirects
// are not followed. WEBHOOK_ALLOW_INSECURE_LOOPBACK=true allows http://127.0.0.1 for tests only.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {seal,unseal} from './vault.js';
import {webhookContext} from './sealed.js';

export const EVENTS=['submission.updated','lookup.finished','batch.finished','webhook.test'];
export const MAX_ATTEMPTS=8;
const TIMEOUT_MS=10000;
const insecureLoopback=()=>process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK==='true';

const blocked=new net.BlockList();
for(const [a,p] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])blocked.addSubnet(a,p,'ipv4');
for(const [a,p] of [['2001::',32],['2001:db8::',32],['2001:10::',28],['2001:20::',28],['2002::',16],['3fff::',20]])blocked.addSubnet(a,p,'ipv6');
const globalUnicast=new net.BlockList();globalUnicast.addSubnet('2000::',3,'ipv6');
const isLoopback=ip=>ip==='127.0.0.1'||ip==='::1';
// IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:xxxx) is checked as the IPv4 address it maps to.
function mappedV4(ip){const m=/^::ffff:(.+)$/i.exec(ip);if(!m)return null;if(net.isIPv4(m[1]))return m[1];const h=/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(m[1]);if(!h)return null;const a=parseInt(h[1],16),b=parseInt(h[2],16);return [a>>8,a&255,b>>8,b&255].join('.');}
export function addressAllowed(ip){
 const family=net.isIP(ip);if(!family)return false;
 const v4=family===6?mappedV4(ip):null;if(v4)return addressAllowed(v4);
 // IPv6: global unicast (2000::/3) only, which excludes loopback, unique-local, link- and site-local,
 // multicast, IPv4-compatible and NAT64 (64:ff9b::/96 and 64:ff9b:1::/48); the tunnel prefixes inside
 // 2000::/3 (Teredo, 6to4) and documentation are blocked below.
 if(family===6&&!globalUnicast.check(ip,'ipv6'))return false;
 if(insecureLoopback()&&isLoopback(ip))return true;
 return !blocked.check(ip,family===4?'ipv4':'ipv6');
}

// Checks the URL's shape. Returns the URL object or null.
export function parseWebhookUrl(value){
 if(typeof value!=='string'||value.length>2000)return null;
 let u;try{u=new URL(value);}catch{return null;}
 if(u.username||u.password||u.hash)return null;
 const host=u.hostname.replace(/^\[|\]$/g,'');
 if(u.protocol==='https:'){if(net.isIP(host)&&!addressAllowed(host))return null;if(!net.isIP(host)&&(host==='localhost'||host.endsWith('.localhost')||!host.includes('.')))return null;return u;}
 if(u.protocol==='http:'&&insecureLoopback()&&host==='127.0.0.1')return u;
 return null;
}

export const newSecret=()=>'whsec_'+randomBytes(32).toString('hex');
export const sealSecret=(secret,tenantId,appId,{previous=false}={})=>seal(secret,webhookContext(tenantId,appId)+(previous?'/previous':''));

export function sign(body,secrets,t=Math.floor(Date.now()/1000)){
 return 't='+t+secrets.map(s=>',v1='+createHmac('sha256',s).update(t+'.'+body).digest('hex')).join('');
}
// For receivers (and tests): true if any v1 matches and the timestamp is within toleranceSec.
export function verifySignature(header,body,secret,{toleranceSec=300,now=Date.now()}={}){
 const parts=String(header||'').split(','),t=Number(parts.find(p=>p.startsWith('t='))?.slice(2));
 if(!Number.isInteger(t)||Math.abs(now/1000-t)>toleranceSec)return false;
 const want=Buffer.from(createHmac('sha256',secret).update(t+'.'+body).digest('hex'));
 return parts.filter(p=>p.startsWith('v1=')).some(p=>{const got=Buffer.from(p.slice(3));return got.length===want.length&&timingSafeEqual(got,want);});
}

// Resolves the name and refuses private addresses at connection time (no DNS rebinding window).
function safeLookup(hostname,options,callback){
 dns.lookup(hostname,{all:true},(err,addresses)=>{
  if(err)return callback(err);
  const ok=addresses.filter(a=>addressAllowed(a.address));
  if(!ok.length||ok.length!==addresses.length)return callback(Object.assign(Error('address_not_allowed'),{code:'ADDRESS_NOT_ALLOWED'}));
  if(options&&options.all)return callback(null,ok);
  callback(null,ok[0].address,ok[0].family);
 });
}

// Sends one request. Resolves {status} or {error}; never throws, never follows redirects.
export function post(url,body,headers){
 return new Promise(resolve=>{
  const u=parseWebhookUrl(url);if(!u)return resolve({error:'invalid_url'});
  const host=u.hostname.replace(/^\[|\]$/g,'');
  if(net.isIP(host)&&!addressAllowed(host))return resolve({error:'address_not_allowed'});
  const lib=u.protocol==='https:'?https:http;
  // One hard deadline for the whole exchange (a receiver that trickles bytes cannot hold a dispatcher).
  // The status line is all we need: the response body is never read, the socket is closed at once.
  let done=false;const settle=v=>{if(done)return;done=true;clearTimeout(deadline);resolve(v);};
  const req=lib.request(u,{method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'User-Agent':'get-apad-webhooks/1',...headers},lookup:safeLookup,timeout:TIMEOUT_MS,agent:false},res=>{settle({status:res.statusCode});res.destroy();req.destroy();});
  const deadline=setTimeout(()=>{settle({error:'timeout'});req.destroy();},Number(process.env.WEBHOOK_TIMEOUT_MS||TIMEOUT_MS));
  req.on('timeout',()=>{settle({error:'timeout'});req.destroy();});
  req.on('error',e=>settle({error:e.code==='ADDRESS_NOT_ALLOWED'?'address_not_allowed':'connection_failed'}));
  req.end(body);
 });
}

const retryDelay=attempts=>Number(process.env.WEBHOOK_RETRY_BASE_MS||30000)*2**Math.max(0,attempts-1);

// Secrets an app currently signs with: the current one, plus the previous one during rotation.
export function secretsFor(app){
 const out=[unseal(app.webhook_secret_ciphertext,webhookContext(app.tenant_id,app.id))];
 if(app.webhook_previous_secret_ciphertext&&app.webhook_previous_until&&new Date(app.webhook_previous_until)>new Date())out.push(unseal(app.webhook_previous_secret_ciphertext,webhookContext(app.tenant_id,app.id)+'/previous'));
 return out;
}

// Claims due deliveries (SKIP LOCKED, so several gateway instances can share the work), sends them
// and records the outcome. A delivery whose app is gone, inactive or has no webhook now is failed.
export async function dispatchOnce(db,{limit=20}={}){
 const c=await db.connect();let rows;
 try{
  await c.query('BEGIN');
  rows=(await c.query(`SELECT d.id,d.tenant_id,d.app_id,d.event,d.payload,d.attempts,d.created_at,d.replays FROM webhook_deliveries d WHERE d.status='pending' AND d.next_attempt_at<=now() ORDER BY d.next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED`,[limit])).rows;
  // Push them back while they are in flight so another dispatcher does not pick them up.
  if(rows.length)await c.query(`UPDATE webhook_deliveries SET next_attempt_at=now()+interval '60 seconds' WHERE id=ANY($1)`,[rows.map(r=>r.id)]);
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
 // allSettled: one failing delivery (or a database error recording it) never holds up the others.
 await Promise.allSettled(rows.map(d=>deliver(db,d)));
 return rows.length;
}

// Outcomes are written only while the delivery is still pending: if the webhook was removed (which
// fails pending deliveries) while this attempt was in flight, the removal stands.
async function deliver(db,d){
 const app=(await db.query('SELECT tenant_id,id,active,webhook_url,webhook_secret_ciphertext,webhook_previous_secret_ciphertext,webhook_previous_until FROM apps WHERE tenant_id=$1 AND id=$2',[d.tenant_id,d.app_id])).rows[0];
 const attempts=d.attempts+1;
 if(!app?.active||!app.webhook_url||!app.webhook_secret_ciphertext)
  return db.query(`UPDATE webhook_deliveries SET status='failed',attempts=$2,last_error='webhook_removed',last_status=NULL WHERE id=$1 AND status='pending'`,[d.id,attempts]);
 const body=JSON.stringify({id:d.id,event:d.event,createdAt:d.created_at,data:d.payload});
 let res;
 try{res=await post(app.webhook_url,body,{'X-GetApad-Event':d.event,'X-GetApad-Delivery':d.id,...(d.replays?{'X-GetApad-Replay':String(d.replays)}:{}),'X-GetApad-Signature':sign(body,secretsFor(app))});}
 catch{res={error:'secret_unavailable'};}
 if(res.status>=200&&res.status<300)
  return db.query(`UPDATE webhook_deliveries SET status='delivered',attempts=$2,last_status=$3,last_error=NULL,delivered_at=now() WHERE id=$1 AND status='pending'`,[d.id,attempts,res.status]);
 const error=res.error||'http_'+res.status,final=attempts>=MAX_ATTEMPTS;
 return db.query(`UPDATE webhook_deliveries SET status=$2,attempts=$3,last_status=$4,last_error=$5,next_attempt_at=now()+($6::text||' milliseconds')::interval WHERE id=$1 AND status='pending'`,[d.id,final?'failed':'pending',attempts,res.status||null,error,String(retryDelay(attempts))]);
}

// Runs the dispatcher until stop() is called. Errors are swallowed and retried on the next tick.
export function startDispatcher(db,{intervalMs=Number(process.env.WEBHOOK_POLL_MS||1000)}={}){
 let stopped=false,timer;
 const tick=async()=>{if(stopped)return;try{while(!stopped&&await dispatchOnce(db));}catch{}if(!stopped)timer=setTimeout(tick,intervalMs);};
 timer=setTimeout(tick,intervalMs);
 return {stop(){stopped=true;clearTimeout(timer);}};
}
