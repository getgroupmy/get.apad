// Prometheus metrics and the console's status summary. Counts and ages only: no identifiers, inputs or
// results, so the metrics endpoint is safe to scrape from a monitoring system.
import {currentKeyId} from './vault.js';
import {SEALED} from './sealed.js';
import {openCounts} from './alerts.js';

const esc=v=>String(v).replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/\n/g,'\\n');
function gauge(out,name,help,rows){
 out.push(`# HELP ${name} ${help}`,`# TYPE ${name} gauge`);
 for(const {labels={},value} of rows){const l=Object.entries(labels).map(([k,v])=>`${k}="${esc(v)}"`).join(',');out.push(`${name}${l?'{'+l+'}':''} ${Number(value)||0}`);}
}

export async function metrics(db){
 const out=[];
 let up=1;try{await db.query('SELECT 1');}catch{up=0;}
 gauge(out,'getapad_database_up','1 if the database answered.',[{value:up}]);
 if(!up)return out.join('\n')+'\n';
 const q=async sql=>(await db.query(sql)).rows;
 gauge(out,'getapad_jobs','Portal jobs by kind and status (finished jobs from the last 24 hours).',(await q("SELECT kind,status,count(*)::int AS n FROM jobs WHERE status IN ('queued','running') OR finished_at>now()-interval '24 hours' GROUP BY 1,2 ORDER BY 1,2")).map(r=>({labels:{kind:r.kind,status:r.status},value:r.n})));
 const oldest=(await q("SELECT COALESCE(EXTRACT(EPOCH FROM now()-min(created_at)),0)::float AS s FROM jobs WHERE status='queued'"))[0].s;
 gauge(out,'getapad_jobs_oldest_queued_seconds','Age of the oldest queued job.',[{value:Math.round(oldest)}]);
 gauge(out,'getapad_browser_sessions','Stored portal sessions by status.',(await q('SELECT status,count(*)::int AS n FROM browser_sessions GROUP BY 1 ORDER BY 1')).map(r=>({labels:{status:r.status},value:r.n})));
 gauge(out,'getapad_submissions','Submissions by status.',(await q('SELECT status,count(*)::int AS n FROM submissions GROUP BY 1 ORDER BY 1')).map(r=>({labels:{status:r.status},value:r.n})));
 gauge(out,'getapad_webhook_deliveries','Webhook deliveries by status (last 24 hours, plus all pending).',(await q("SELECT status,count(*)::int AS n FROM webhook_deliveries WHERE status='pending' OR created_at>now()-interval '24 hours' GROUP BY 1 ORDER BY 1")).map(r=>({labels:{status:r.status},value:r.n})));
 const w=await q("SELECT count(*) FILTER (WHERE seen_at>now()-interval '60 seconds')::int AS live,COALESCE(EXTRACT(EPOCH FROM now()-max(seen_at)),-1)::float AS age FROM worker_heartbeats");
 gauge(out,'getapad_workers_live','Workers seen in the last 60 seconds.',[{value:w[0].live}]);
 gauge(out,'getapad_worker_last_seen_seconds','Seconds since any worker was last seen (-1 if never).',[{value:Math.round(w[0].age)}]);
 gauge(out,'getapad_alerts_open','Open alerts by severity.',await openCounts(db));
 return out.join('\n')+'\n';
}

// Counts values still sealed with an old key (during VAULT_KEY rotation).
async function oldKeyValues(db){
 const kid=currentKeyId();let n=0;
 for(const s of SEALED){
  const exists=(await db.query('SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2',[s.table,s.column])).rowCount;
  if(exists)n+=(await db.query(`SELECT count(*)::int AS n FROM ${s.table} WHERE ${s.column} IS NOT NULL AND ${s.column}<>'' AND ${s.column} NOT LIKE $1`,['k1.'+kid+'.%'])).rows[0].n;
 }
 return n;
}

// tenantId null = everything (owner). Worker liveness is not tenant data and is always shown.
export async function status(db,tenantId){
 const t=tenantId?' AND tenant_id=$1':'',args=tenantId?[tenantId]:[];
 const one=async(sql)=>(await db.query(sql,args)).rows[0];
 const workers=(await db.query("SELECT worker,adapter,running,started_at,seen_at,seen_at>now()-interval '60 seconds' AS live FROM worker_heartbeats WHERE seen_at>now()-interval '1 day' ORDER BY seen_at DESC LIMIT 20")).rows;
 const queue=await one(`SELECT count(*) FILTER (WHERE status='queued')::int AS queued,count(*) FILTER (WHERE status='running')::int AS running,COALESCE(EXTRACT(EPOCH FROM now()-min(created_at) FILTER (WHERE status='queued')),0)::int AS oldest_queued_seconds FROM jobs WHERE status IN ('queued','running')${t}`);
 const subs=await one(`SELECT count(*) FILTER (WHERE status='uncertain')::int AS uncertain,count(*) FILTER (WHERE status='pending_approval')::int AS pending_approval FROM submissions WHERE status IN ('uncertain','pending_approval')${t}`);
 const hooks=await one(`SELECT count(*) FILTER (WHERE status='pending')::int AS pending,count(*) FILTER (WHERE status='failed' AND created_at>now()-interval '24 hours')::int AS failed_24h FROM webhook_deliveries WHERE (status='pending' OR created_at>now()-interval '24 hours')${t}`);
 return {
  workers:workers.map(w=>({worker:w.worker,adapter:w.adapter,running:w.running,startedAt:w.started_at,seenAt:w.seen_at,live:w.live})),
  queue:{queued:queue.queued,running:queue.running,oldestQueuedSeconds:queue.oldest_queued_seconds},
  submissions:{uncertain:subs.uncertain,pendingApproval:subs.pending_approval},
  webhooks:{pending:hooks.pending,failed24h:hooks.failed_24h},
  ...(tenantId?{}:{vault:{currentKeyId:currentKeyId(),valuesOnOldKeys:await oldKeyValues(db)}}),
 };
}
