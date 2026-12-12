// Personal data access log (db/025.sql). Each time an API client is sent a lookup result that holds
// personal data (fields marked personal: the vehicle owner's name), one row per result records which
// client, account, job or batch item, which fields, and by which route. Never the values. The lookup
// input is kept only as a keyed hash (src/vault.js), so an operator can ask "who was sent the owner of
// this plate" without the log holding plates.
//
// The row is written before the response is sent. If it cannot be written, the result is not sent.
import {subjectHash,subjectHashes} from './vault.js';
import {csvLines} from './csv.js';

export const MAX_PAGE=200,MAX_EXPORT=50000;
export const VIA=['job','batch_items','batch_csv'];
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLATE=/^[A-Z0-9]{2,12}$/;

/** What is hashed for a lookup input: the type and the input with its keys in order. */
export const subjectOf=(lookup,input)=>input&&typeof input==='object'?lookup+'\n'+JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a],[b])=>a<b?-1:1))):null;
/** A plate as people type it ("wxy 1234", "WXY-1234") in the form lookups use, or null. */
export const normalisePlate=v=>{const s=typeof v==='string'?v.toUpperCase().replace(/[\s-]/g,''):'';return PLATE.test(s)?s:null;};

/**
 * Records releases in one statement. Each entry: {tenantId, appId, accountId, lookup, fields, via,
 * jobId?, batchId?, itemIndex?, input?, requestId}. Entries without fields are skipped.
 */
export async function recordReleases(db,entries){
 const list=entries.filter(e=>e.fields?.length);if(!list.length)return 0;
 const cols=['tenant_id','app_id','account_id','lookup','fields','via','job_id','batch_id','item_index','subject_hash','request_id'];
 const values=[],args=[];
 for(const e of list){const s=subjectOf(e.lookup,e.input);
  const row=[e.tenantId,e.appId,e.accountId,e.lookup,e.fields,e.via,e.jobId??null,e.batchId??null,e.itemIndex??null,s?subjectHash(s):null,String(e.requestId)];
  values.push('('+row.map((_,i)=>'$'+(args.length+i+1)).join(',')+')');args.push(...row);}
 await db.query(`INSERT INTO personal_data_releases(${cols.join(',')}) VALUES ${values.join(',')}`,args);
 return list.length;
}

/**
 * Parses filters: {limit, before, appId, accountId, jobId, plate, lookup} or {invalid:true}. plate is
 * normalised; with it, lookup names the plate lookup to search (default: any of plateLookups).
 */
export function parseFilters(q={},{plateLookups=[],forExport=false}={}){
 const limit=q.limit===undefined?50:Number(q.limit),before=q.before===undefined||q.before===null||q.before===''?null:String(q.before);
 const pick=k=>q[k]===undefined||q[k]===null||q[k]===''?null:String(q[k]);
 const appId=pick('appId'),accountId=pick('accountId'),jobId=pick('jobId'),rawPlate=pick('plate');
 if(!forExport&&(!Number.isInteger(limit)||limit<1||limit>MAX_PAGE))return {invalid:true};
 if(before!==null&&!/^[1-9]\d{0,17}$/.test(before))return {invalid:true};
 for(const v of [appId,accountId,jobId])if(v!==null&&!UUID.test(v))return {invalid:true};
 const plate=rawPlate===null?null:normalisePlate(rawPlate);if(rawPlate!==null&&!plate)return {invalid:true,error:'invalid_plate'};
 return {limit:forExport?MAX_EXPORT:limit,before,appId:appId?.toLowerCase()??null,accountId:accountId?.toLowerCase()??null,jobId:jobId?.toLowerCase()??null,plate,
  subjects:plate?plateLookups.flatMap(l=>subjectHashes(subjectOf(l,{plate}))):null};
}

const SELECT=`SELECT id,at,app_id,account_id,lookup,fields,via,job_id,batch_id,item_index,request_id FROM personal_data_releases
 WHERE tenant_id=$1 AND ($2::uuid IS NULL OR app_id=$2) AND ($3::uuid IS NULL OR account_id=$3) AND ($4::uuid IS NULL OR job_id=$4)
 AND ($5::text[] IS NULL OR subject_hash=ANY($5)) AND ($6::bigint IS NULL OR id<$6) ORDER BY id DESC LIMIT $7`;
const args=(tenantId,f,limit)=>[tenantId,f.appId,f.accountId,f.jobId,f.subjects,f.before,limit];
const view=x=>({id:String(x.id),at:x.at,appId:x.app_id,accountId:x.account_id,type:x.lookup,fields:x.fields,via:x.via,jobId:x.job_id,
 batchId:x.batch_id,itemIndex:x.item_index,requestId:x.request_id});

/** One organisation's releases, newest first: {releases, next}. */
export async function listReleases(db,tenantId,f){
 const rows=(await db.query(SELECT,args(tenantId,f,f.limit+1))).rows,more=rows.length>f.limit,page=rows.slice(0,f.limit);
 return {releases:page.map(view),next:more?String(page.at(-1).id):null};
}

/** The same as CSV, with client and account names: {csv, count, truncated}. */
export async function exportReleases(db,tenantId,f,{apps={},accounts={}}={}){
 const rows=(await db.query(SELECT,args(tenantId,f,MAX_EXPORT+1))).rows,truncated=rows.length>MAX_EXPORT,list=rows.slice(0,MAX_EXPORT).map(view);
 const head=['time','client','client_id','account','account_id','type','fields','via','job_id','batch_id','item_index','request_id'];
 const lines=list.map(x=>[new Date(x.at).toISOString(),apps[x.appId]??'',x.appId,accounts[x.accountId]??'',x.accountId,x.type,x.fields.join(' '),x.via,x.jobId,x.batchId,x.itemIndex,x.requestId]);
 return {csv:csvLines([head,...lines]),count:list.length,truncated};
}
