// Client IP allowlists (db/013.sql). An API client with a non-empty list may use its key only from
// those addresses; anywhere else the request is refused, recorded and (at most once an hour per
// client) audited, and an alert opens (src/alerts.js, key_ip_refused).
import net from 'node:net';

export const MAX_RANGES=50;
// Distinct refused addresses kept per client. Past this, refusals from new addresses are still refused
// but not recorded, so a key tried from a very large number of addresses cannot grow the table without
// bound. Existing rows keep counting.
export const MAX_REFUSAL_ROWS=1000;

// The address a request came from, as PostgreSQL inet text, or null. request.ip already follows
// TRUST_PROXY. An IPv4 client reached over an IPv6 socket appears as ::ffff:a.b.c.d; it is compared as
// IPv4 so that IPv4 ranges match it.
export function clientAddress(ip){
 if(typeof ip!=='string')return null;
 const m=/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip),v=m?m[1]:ip;
 return net.isIP(v)?v:null;
}

// Checks a list of ranges written by a person: "203.0.113.7", "203.0.113.0/24", "2001:db8::/48".
// Returns {ranges} (trimmed, still to be normalised by PostgreSQL to their network address) or
// {error, entry}. An empty list removes the restriction.
export function parseRanges(list){
 if(!Array.isArray(list))return {error:'invalid_ranges'};
 if(list.length>MAX_RANGES)return {error:'too_many_ranges'};
 const ranges=[];
 for(const raw of list){
  if(typeof raw!=='string')return {error:'invalid_range',entry:String(raw)};
  const entry=raw.trim();
  const m=/^([^/\s]+)(?:\/(\d{1,3}))?$/.exec(entry);
  const family=m?net.isIP(m[1]):0;
  if(!family)return {error:'invalid_range',entry};
  // An IPv4 client is always compared in IPv4 form (clientAddress), so a mapped range would never match.
  if(family===6&&/^::ffff:\d/i.test(m[1]))return {error:'invalid_range',entry};
  if(m[2]!==undefined){const len=Number(m[2]),max=family===4?32:128;
   if(len>max)return {error:'invalid_range',entry};
   // /0 is every address: the same as no list, but easy to mistake for a restriction.
   if(len===0)return {error:'invalid_range',entry};}
  ranges.push(entry);
 }
 return {ranges};
}

// Stores the ranges (normalised: host bits cleared, duplicates removed, sorted) and returns them.
export async function setRanges(c,{tenantId,appId,ranges}){
 const q=await c.query(`UPDATE apps SET allowed_ips=ARRAY(SELECT DISTINCT network(x::inet)::cidr FROM unnest($3::text[]) x ORDER BY 1)
  WHERE tenant_id=$1 AND id=$2 AND active RETURNING allowed_ips::text[] AS ranges`,[tenantId,appId,ranges]);
 return q.rows[0]?.ranges??null;
}

// Records a refused use. Returns true when it should be audited: the first refusal for this client in
// the last hour.
export async function recordRefusal(c,{tenantId,appId,address}){
 const prior=(await c.query('SELECT max(audited_at) AS at FROM app_ip_refusals WHERE tenant_id=$1 AND app_id=$2',[tenantId,appId])).rows[0].at;
 const audit=!prior||Date.now()-new Date(prior).getTime()>=3600_000;
 const set=audit?',audited_at=now()':'';
 const u=await c.query(`UPDATE app_ip_refusals SET last_at=now(),count=count+1${set} WHERE tenant_id=$1 AND app_id=$2 AND address=$3`,[tenantId,appId,address]);
 if(u.rowCount)return audit;
 const i=await c.query(`INSERT INTO app_ip_refusals(tenant_id,app_id,address,audited_at)
  SELECT $1,$2,$3,${audit?'now()':'NULL'} WHERE (SELECT count(*) FROM app_ip_refusals WHERE tenant_id=$1 AND app_id=$2)<$4
  ON CONFLICT (tenant_id,app_id,address) DO UPDATE SET last_at=now(),count=app_ip_refusals.count+1`,[tenantId,appId,address,MAX_REFUSAL_ROWS]);
 // Full: the audit is still marked (on the latest row) so that it stays once an hour.
 if(!i.rowCount&&audit)await c.query(`UPDATE app_ip_refusals SET audited_at=now() WHERE tenant_id=$1 AND app_id=$2
  AND address=(SELECT address FROM app_ip_refusals WHERE tenant_id=$1 AND app_id=$2 ORDER BY last_at DESC LIMIT 1)`,[tenantId,appId]);
 return audit;
}

export async function allowlistView(db,{tenantId,appId}){
 const app=(await db.query('SELECT allowed_ips::text[] AS ranges FROM apps WHERE tenant_id=$1 AND id=$2',[tenantId,appId])).rows[0];
 if(!app)return null;
 const refusals=(await db.query(`SELECT host(address) AS address,first_at,last_at,count FROM app_ip_refusals WHERE tenant_id=$1 AND app_id=$2
  ORDER BY last_at DESC LIMIT 25`,[tenantId,appId])).rows;
 return {ranges:app.ranges,refusals:refusals.map(x=>({address:x.address,firstAt:x.first_at,lastAt:x.last_at,count:Number(x.count)}))};
}
