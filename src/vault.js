import {randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
function key(){const k=Buffer.from(process.env.VAULT_KEY || '', 'base64');if(k.length!==32)throw Error('VAULT_KEY must be 32 bytes');return k;}
export function seal(value,context){const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',key(),iv);c.setAAD(Buffer.from(context));const data=Buffer.concat([c.update(value,'utf8'),c.final()]);return [iv,c.getAuthTag(),data].map(x=>x.toString('base64')).join('.');}
export function unseal(value,context){const [iv,tag,data]=value.split('.').map(x=>Buffer.from(x,'base64'));const d=createDecipheriv('aes-256-gcm',key(),iv);d.setAAD(Buffer.from(context));d.setAuthTag(tag);return Buffer.concat([d.update(data),d.final()]).toString('utf8');}
