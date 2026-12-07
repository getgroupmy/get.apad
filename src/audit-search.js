// Audit log search and export (db/018.sql). Read-only: records are append-only and hash-chained
// (db/002.sql). Every search is within one organisation, or the gateway-wide records (owners only).
export const MAX_EXPORT=100000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const TIME=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/;

// A date (the whole day, UTC) or an ISO time with a zone. `end` makes a bare date mean the end of that day.
function instant(v,end){
 if(typeof v!=='string')return null;
 if(DATE.test(v)){const t=Date.parse(v+'T00:00:00Z');return Number.isFinite(t)?new Date(t+(end?86400e3:0)):null;}
 if(!TIME.test(v))return null;const t=Date.parse(v);return Number.isFinite(t)?new Date(t):null;
}

/** Parses search filters, or returns null if any is invalid. `forExport` ignores paging. */
export function parseAuditQuery(q={},{forExport=false}={}){
 const out={actor:null,action:null,actionPrefix:false,subject:null,text:null,from:null,to:null,limit:50,before:null};
 const str=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max&&!/[\u0000-\u001f]/.test(v);
 if(q.actor!==undefined&&q.actor!==''){if(!str(q.actor,200))return null;out.actor=q.actor;}
 if(q.action!==undefined&&q.action!==''){if(!/^[a-z_]+(\.[a-z_]+)*\.?$/.test(q.action)||q.action.length>80)return null;out.actionPrefix=q.action.endsWith('.');out.action=q.action;}
 if(q.subject!==undefined&&q.subject!==''){if(!UUID.test(q.subject))return null;out.subject=q.subject.toLowerCase();}
 if(q.text!==undefined&&q.text!==''){if(!str(q.text,200))return null;out.text=q.text;}
 if(q.from!==undefined&&q.from!==''){out.from=instant(q.from,false);if(!out.from)return null;}
 if(q.to!==undefined&&q.to!==''){out.to=instant(q.to,true);if(!out.to)return null;}
 if(out.from&&out.to&&out.from>=out.to)return null;
 if(!forExport){
  if(q.limit!==undefined){const n=Number(q.limit);if(!Number.isInteger(n)||n<1||n>200)return null;out.limit=n;}
  if(q.before!==undefined&&q.before!==''){if(!/^[1-9]\d{0,17}$/.test(String(q.before)))return null;out.before=String(q.before);}
 }
 return out;
}

const like=s=>'%'+s.replace(/[\\%_]/g,m=>'\\'+m)+'%';
// WHERE clause and parameters. scope is a tenant id, or null for the gateway-wide records.
function where(scope,f){
 const p=[scope],w=[scope?'tenant_id=$1':'tenant_id IS NULL AND $1::uuid IS NULL'];
 const add=(sql,v)=>{p.push(v);w.push(sql.replace('?','$'+p.length));};
 if(f.actor)add('actor=?',f.actor);
 if(f.action)f.actionPrefix?add("action LIKE ? ESCAPE '\\'",f.action.replace(/[\\%_]/g,m=>'\\'+m)+'%'):add('action=?',f.action);
 if(f.subject)add("target ILIKE ? ESCAPE '\\'",like(f.subject));
 if(f.text)add("(target ILIKE ? ESCAPE '\\' OR actor ILIKE $"+(p.length+1)+" ESCAPE '\\' OR action ILIKE $"+(p.length+1)+" ESCAPE '\\')",like(f.text));
 if(f.from)add('created_at>=?',f.from);
 if(f.to)add('created_at<?',f.to);
 return {w,p};
}

const entry=x=>({id:String(x.id),at:x.created_at,actor:x.actor,action:x.action,target:x.target});

/** One page, newest first: {entries, next}. Pass next as before for older records. */
export async function searchAudit(db,scope,f){
 const {w,p}=where(scope,f);
 if(f.before){p.push(f.before);w.push('id<$'+p.length);}
 p.push(f.limit+1);
 const rows=(await db.query(`SELECT id,created_at,actor,action,target FROM audit WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT $${p.length}`,p)).rows;
 const page=rows.slice(0,f.limit);
 return {entries:page.map(entry),next:rows.length>f.limit?String(page.at(-1).id):null};
}

/** Every matching record, oldest first, with each record's hash and whether it still matches its content
 * (hash_ok: true, false, or null for records from before chaining). */
export async function exportAudit(db,scope,f){
 const {w,p}=where(scope,f);p.push(MAX_EXPORT+1);
 const rows=(await db.query(`SELECT id,created_at,actor,action,target,prev_hash,hash,
   CASE WHEN hash IS NULL THEN NULL ELSE hash=audit_row_hash(prev_hash,id,tenant_id,actor,action,target,created_at) END AS hash_ok
   FROM audit WHERE ${w.join(' AND ')} ORDER BY id LIMIT $${p.length}`,p)).rows;
 if(rows.length>MAX_EXPORT)return {error:'too_many_records',max:MAX_EXPORT};
 return {rows};
}

/** Actors and actions seen in a scope, for the search form. */
export async function auditFacets(db,scope){
 const q=sql=>db.query(sql+(scope?' WHERE tenant_id=$1':' WHERE tenant_id IS NULL AND $1::uuid IS NULL')+' ORDER BY 1 LIMIT 500',[scope]).then(r=>r.rows.map(x=>x.v));
 return {actors:await q('SELECT DISTINCT actor AS v FROM audit'),actions:await q('SELECT DISTINCT action AS v FROM audit')};
}
