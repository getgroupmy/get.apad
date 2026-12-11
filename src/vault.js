// AES-256-GCM sealing with key versions, so VAULT_KEY can be rotated.
//
//   VAULT_KEY            current key (base64, 32 bytes). New values are always sealed with it.
//   VAULT_PREVIOUS_KEYS  optional comma-separated old keys, accepted for reading only. Keep them only
//                        until `npm run rotate-vault-key` has re-sealed everything, then remove them.
//
// Format: k1.<key id>.<iv>.<tag>.<data>. The key id is the first 8 hex characters of SHA-256(key), so
// it identifies the key without revealing it. Values sealed before key versions (<iv>.<tag>.<data>)
// are read with each configured key in turn. `context` is bound as additional authenticated data:
// a value moved to another row or column fails to decrypt.
import {randomBytes,createCipheriv,createDecipheriv,createHash,createHmac} from 'node:crypto';

const parse=b64=>{const k=Buffer.from(String(b64||'').trim(),'base64');if(k.length!==32)throw Error('Vault keys must be 32 bytes, base64');return k;};
export const keyId=key=>createHash('sha256').update(key).digest('hex').slice(0,8);
function keys(){
 const current=parse(process.env.VAULT_KEY);
 const previous=String(process.env.VAULT_PREVIOUS_KEYS||'').split(',').map(s=>s.trim()).filter(Boolean).map(parse);
 const all=[current,...previous];
 return {current,currentId:keyId(current),byId:new Map(all.map(k=>[keyId(k),k])),all};
}
export const currentKeyId=()=>keys().currentId;

export function seal(value,context){
 const {current,currentId}=keys(),iv=randomBytes(12),c=createCipheriv('aes-256-gcm',current,iv);
 c.setAAD(Buffer.from(context));
 const data=Buffer.concat([c.update(value,'utf8'),c.final()]);
 return ['k1',currentId,...[iv,c.getAuthTag(),data].map(x=>x.toString('base64'))].join('.');
}

function open(key,iv,tag,data,context){const d=createDecipheriv('aes-256-gcm',key,iv);d.setAAD(Buffer.from(context));d.setAuthTag(tag);return Buffer.concat([d.update(data),d.final()]).toString('utf8');}

export function unseal(value,context){
 const parts=String(value).split('.'),k=keys();
 if(parts[0]==='k1'&&parts.length===5){
  const key=k.byId.get(parts[1]);
  if(!key)throw Error('vault_key_unavailable: sealed with key '+parts[1]+', which is not configured');
  const [iv,tag,data]=parts.slice(2).map(x=>Buffer.from(x,'base64'));
  return open(key,iv,tag,data,context);
 }
 if(parts.length!==3)throw Error('vault_format');
 const [iv,tag,data]=parts.map(x=>Buffer.from(x,'base64'));
 for(const key of k.all){try{return open(key,iv,tag,data,context);}catch{}}
 throw Error('vault_key_unavailable: no configured key opens this value');
}

// Keyed hashes for finding a value without storing it (the personal data access log's plate search).
// The hash key is derived from the vault key, so it changes with a key rotation; searches use every
// configured key, so entries stay findable while the previous key is still configured.
const hashKey=key=>createHmac('sha256',key).update('getapad subject hash v1').digest();
const subjectHashWith=(key,value)=>'s1.'+createHmac('sha256',hashKey(key)).update(String(value)).digest('base64url');
/** The keyed hash of value under the current key. */
export const subjectHash=value=>subjectHashWith(keys().current,value);
/** Its hashes under every configured key, for searching. */
export const subjectHashes=value=>keys().all.map(k=>subjectHashWith(k,value));

// True if value is sealed with the current key in the current format.
export const isCurrent=value=>String(value).startsWith('k1.'+currentKeyId()+'.');
