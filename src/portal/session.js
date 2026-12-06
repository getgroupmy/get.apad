// Sealing context for a stored portal session: binds the ciphertext to one tenant and account,
// so a session copied onto another account's row fails to decrypt.
export const sessionContext=(tenantId,accountId)=>'portal-session/'+tenantId+'/'+accountId;
// Sealing context for a job's lookup input and result: bound to the tenant and the job.
export const jobContext=(tenantId,jobId)=>'job/'+tenantId+'/'+jobId;
// Sealing contexts for a submission's payload and its portal receipt.
export const submissionContext=(tenantId,id)=>'submission/'+tenantId+'/'+id;
// Sealing context for a bulk lookup item's input until it is queued.
export const batchItemContext=(tenantId,batchId,idx)=>'batch-item/'+tenantId+'/'+batchId+'/'+idx;
export const receiptContext=(tenantId,id)=>'submission-receipt/'+tenantId+'/'+id;
