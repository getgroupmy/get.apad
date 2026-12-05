// Sealing context for a stored portal session: binds the ciphertext to one tenant and account,
// so a session copied onto another account's row fails to decrypt.
export const sessionContext=(tenantId,accountId)=>'portal-session/'+tenantId+'/'+accountId;
