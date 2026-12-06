// Usage counts and monthly quotas (db/008.sql).
export const ALL='00000000-0000-0000-0000-000000000000';
export const KINDS=['lookup','submission'];
export const timezone=()=>process.env.USAGE_TIMEZONE||'UTC';
// The four levels a quota can apply to, most specific first. Counters are always updated in this order,
// so concurrent requests take row locks in the same order and cannot deadlock.
const levels=(appId,accountId)=>[['grant',appId,accountId],['app',appId,ALL],['account',ALL,accountId],['tenant',ALL,ALL]];
export const scopeOf=(appId,accountId)=>appId===ALL?(accountId===ALL?'tenant':'account'):(accountId===ALL?'app':'grant');

export class QuotaExceeded extends Error{
 constructor(info){super('quota_exceeded');this.info=info;}
}

// Period helpers in SQL, so every instance agrees on the month whatever its own clock zone.
const PERIOD="(date_trunc('month', now() AT TIME ZONE $1))::date";
const RESETS="((date_trunc('month', now() AT TIME ZONE $1) + interval '1 month') AT TIME ZONE $1)";
export async function currentPeriod(c,tz=timezone()){const r=(await c.query(`SELECT to_char(${PERIOD},'YYYY-MM') AS period,${RESETS} AS resets_at`,[tz])).rows[0];return {period:r.period,resetsAt:r.resets_at};}
// Fails if the time zone is unknown to PostgreSQL.
export async function checkTimezone(db,tz=timezone()){await db.query('SELECT now() AT TIME ZONE $1',[tz]);}

/**
 * Counts one event inside the caller's transaction and checks every quota that applies.
 * Throws QuotaExceeded (the caller's transaction then rolls back, so nothing is counted) if any count
 * would go over its limit. Returns {period, resetsAt, remaining}: remaining is the smallest headroom
 * left under the applicable quotas, or null when none applies.
 */
export async function countUsage(c,{tenantId,appId,accountId,kind},tz=timezone()){
 const lv=levels(appId,accountId),counts=new Map();
 for(const [scope,a,b] of lv){
  const r=(await c.query(`INSERT INTO usage_counts(tenant_id,period,kind,app_id,account_id,count) VALUES($2,${PERIOD},$3,$4,$5,1)
   ON CONFLICT (tenant_id,period,kind,app_id,account_id) DO UPDATE SET count=usage_counts.count+1 RETURNING count`,[tz,tenantId,kind,a,b])).rows[0];
  counts.set(scope,r.count);
 }
 const quotas=(await c.query(`SELECT app_id,account_id,monthly_limit FROM quotas WHERE tenant_id=$1 AND kind=$2 AND (app_id,account_id) IN (($3::uuid,$4::uuid),($3::uuid,$5::uuid),($5::uuid,$4::uuid),($5::uuid,$5::uuid))`,[tenantId,kind,appId,accountId,ALL])).rows;
 const {period,resetsAt}=await currentPeriod(c,tz);
 let remaining=null;
 for(const [scope,a,b] of lv){
  const q=quotas.find(x=>x.app_id===a&&x.account_id===b);if(!q)continue;
  const used=counts.get(scope);
  if(used>q.monthly_limit)throw new QuotaExceeded({kind,scope,limit:q.monthly_limit,resetsAt});
  remaining=Math.min(remaining??Infinity,q.monthly_limit-used);
 }
 return {period,resetsAt,remaining};
}

// What an API client may know about its own usage this month: its own counts, and the headroom left
// under every quota that applies to it (including account and organisation quotas shared with others).
export async function clientUsage(db,{tenantId,appId,accountIds},tz=timezone()){
 const {period,resetsAt}=await currentPeriod(db,tz);
 const rows=(await db.query(`SELECT kind,app_id,account_id,count FROM usage_counts WHERE tenant_id=$2 AND period=${PERIOD}`,[tz,tenantId])).rows;
 const quotas=(await db.query('SELECT kind,app_id,account_id,monthly_limit FROM quotas WHERE tenant_id=$1',[tenantId])).rows;
 const count=(kind,a,b)=>rows.find(r=>r.kind===kind&&r.app_id===a&&r.account_id===b)?.count||0;
 const headroom=(kind,pairs)=>{let left=null;for(const [a,b] of pairs){const q=quotas.find(x=>x.kind===kind&&x.app_id===a&&x.account_id===b);if(q)left=Math.min(left??Infinity,Math.max(0,q.monthly_limit-count(kind,a,b)));}return left;};
 const summary=(accountId)=>Object.fromEntries(KINDS.map(kind=>[kind,accountId
  ?{used:count(kind,appId,accountId),remaining:headroom(kind,levels(appId,accountId).map(([,a,b])=>[a,b]))}
  :{used:count(kind,appId,ALL),remaining:headroom(kind,[[appId,ALL],[ALL,ALL]])}]));
 return {period,timezone:tz,resetsAt,...summary(null),accounts:accountIds.map(id=>({accountId:id,...summary(id)}))};
}

/**
 * The tightest quota that applies to the next `kind` event, without counting anything:
 * {kind, scope, limit, remaining, resetsAt}, or null when no quota applies. Used to refuse a bulk
 * request that cannot fit before any of it is queued; each item is still counted with countUsage.
 */
export async function headroom(c,{tenantId,appId,accountId,kind},tz=timezone()){
 const rows=(await c.query(`SELECT q.app_id,q.account_id,q.monthly_limit,coalesce(u.count,0) AS used FROM quotas q
  LEFT JOIN usage_counts u ON u.tenant_id=q.tenant_id AND u.kind=q.kind AND u.app_id=q.app_id AND u.account_id=q.account_id AND u.period=${PERIOD}
  WHERE q.tenant_id=$2 AND q.kind=$3 AND (q.app_id,q.account_id) IN (($4::uuid,$5::uuid),($4::uuid,$6::uuid),($6::uuid,$5::uuid),($6::uuid,$6::uuid))`,[tz,tenantId,kind,appId,accountId,ALL])).rows;
 if(!rows.length)return null;
 const {resetsAt}=await currentPeriod(c,tz);let best=null;
 for(const [scope,a,b] of levels(appId,accountId)){const q=rows.find(x=>x.app_id===a&&x.account_id===b);if(!q)continue;const left=Math.max(0,q.monthly_limit-Number(q.used));if(!best||left<best.remaining)best={kind,scope,limit:q.monthly_limit,remaining:left,resetsAt};}
 return best;
}
