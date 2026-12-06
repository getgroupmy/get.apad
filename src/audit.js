// Recomputes the audit hash chain (db/002.sql). Shared by the console route and the restore check.
export async function verifyAudit(db){
 const q=await db.query(`WITH c AS (SELECT id,prev_hash,hash,audit_row_hash(prev_hash,id,tenant_id,actor,action,target,created_at) AS calc,coalesce(lag(hash) OVER (ORDER BY id),'') AS expected_prev FROM audit WHERE hash IS NOT NULL) SELECT count(*)::int AS checked,min(id) FILTER (WHERE hash<>calc OR prev_hash<>expected_prev) AS broken_at,(SELECT hash FROM c ORDER BY id DESC LIMIT 1) AS head,(SELECT count(*)::int FROM audit WHERE hash IS NULL) AS unchained FROM c`);
 const v=q.rows[0];
 return {ok:v.broken_at===null,checked:v.checked,unchained:v.unchained,brokenAt:v.broken_at===null?null:String(v.broken_at),head:v.head};
}
