// Every sealed column in the database and how its context is built. Used by key rotation and by the
// restore check. A new sealed column must be added here.
import {sessionContext,jobContext,submissionContext,receiptContext,batchItemContext} from './portal/session.js';

export const SEALED=[
 {table:'accounts',column:'credential_ciphertext',key:['tenant_id','id'],context:r=>r.tenant_id+'/'+r.id},
 {table:'console_users',column:'mfa_secret_ciphertext',key:['id'],context:r=>'console-mfa/'+r.id},
 {table:'console_users',column:'mfa_pending_ciphertext',key:['id'],context:r=>'console-mfa/'+r.id},
 {table:'browser_sessions',column:'state_ciphertext',key:['tenant_id','account_id'],context:r=>sessionContext(r.tenant_id,r.account_id)},
 {table:'jobs',column:'input_ciphertext',key:['id'],context:r=>jobContext(r.tenant_id,r.id),extra:['tenant_id']},
 {table:'jobs',column:'output_ciphertext',key:['id'],context:r=>jobContext(r.tenant_id,r.id),extra:['tenant_id']},
 {table:'submissions',column:'payload_ciphertext',key:['id'],context:r=>submissionContext(r.tenant_id,r.id),extra:['tenant_id']},
 {table:'submissions',column:'receipt_ciphertext',key:['id'],context:r=>receiptContext(r.tenant_id,r.id),extra:['tenant_id']},
 {table:'batch_items',column:'input_ciphertext',key:['batch_id','idx'],context:r=>batchItemContext(r.tenant_id,r.batch_id,r.idx),extra:['tenant_id']},
 {table:'apps',column:'webhook_secret_ciphertext',key:['tenant_id','id'],context:r=>webhookContext(r.tenant_id,r.id)},
 {table:'apps',column:'webhook_previous_secret_ciphertext',key:['tenant_id','id'],context:r=>webhookContext(r.tenant_id,r.id)+'/previous'},
 {table:'alert_channels',column:'secret_ciphertext',key:['tenant_id'],context:r=>alertChannelContext(r.tenant_id)},
];
export const alertChannelContext=tenantId=>'alert-channel-secret/'+tenantId;
export const webhookContext=(tenantId,appId)=>'webhook-secret/'+tenantId+'/'+appId;
const cols=s=>[...new Set([...s.key,...(s.extra||[])])].join(',');
// Rows whose column holds a sealed value (revoked accounts hold '').
export const sealedRows=(db,s,{limit=500,afterSql=''}={})=>db.query(`SELECT ${cols(s)},${s.column} AS sealed FROM ${s.table} WHERE ${s.column} IS NOT NULL AND ${s.column}<>'' ${afterSql} LIMIT ${Number(limit)}`);
