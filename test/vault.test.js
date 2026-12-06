import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createCipheriv} from 'node:crypto';

const k=()=>randomBytes(32).toString('base64');
const {seal,unseal,keyId,currentKeyId,isCurrent}=await import('../src/vault.js');
function withKeys(current,previous,fn){const a=process.env.VAULT_KEY,b=process.env.VAULT_PREVIOUS_KEYS;process.env.VAULT_KEY=current;process.env.VAULT_PREVIOUS_KEYS=previous||'';try{return fn();}finally{process.env.VAULT_KEY=a;if(b===undefined)delete process.env.VAULT_PREVIOUS_KEYS;else process.env.VAULT_PREVIOUS_KEYS=b;}}

test('values carry the key id and open only with the same context',()=>{
 const key=k();withKeys(key,'',()=>{
  const v=seal('secret value','ctx/1');
  assert.match(v,/^k1\.[0-9a-f]{8}\./);assert.equal(v.split('.')[1],keyId(Buffer.from(key,'base64')));assert.equal(v.split('.')[1],currentKeyId());
  assert.ok(!v.includes('secret'));assert.equal(unseal(v,'ctx/1'),'secret value');assert.ok(isCurrent(v));
  assert.throws(()=>unseal(v,'ctx/2'));
 });
});

test('rotation: old values open with VAULT_PREVIOUS_KEYS, and not without it',()=>{
 const oldKey=k(),newKey=k();
 const v=withKeys(oldKey,'',()=>seal('x','c'));
 withKeys(newKey,oldKey,()=>{assert.equal(unseal(v,'c'),'x');assert.ok(!isCurrent(v));assert.ok(isCurrent(seal('x','c')));});
 withKeys(newKey,'',()=>assert.throws(()=>unseal(v,'c'),/vault_key_unavailable/));
});

test('values sealed before key versions are still read',()=>{
 const key=k(),iv=randomBytes(12),c=createCipheriv('aes-256-gcm',Buffer.from(key,'base64'),iv);c.setAAD(Buffer.from('ctx'));
 const data=Buffer.concat([c.update('legacy','utf8'),c.final()]),legacy=[iv,c.getAuthTag(),data].map(x=>x.toString('base64')).join('.');
 withKeys(key,'',()=>assert.equal(unseal(legacy,'ctx'),'legacy'));
 withKeys(k(),key,()=>assert.equal(unseal(legacy,'ctx'),'legacy'));
 withKeys(k(),'',()=>assert.throws(()=>unseal(legacy,'ctx'),/vault_key_unavailable/));
});

test('bad keys and bad values are refused',()=>{
 withKeys(k(),'not-a-key',()=>assert.throws(()=>currentKeyId(),/32 bytes/));
 withKeys(k(),'',()=>assert.throws(()=>unseal('garbage','c'),/vault_format/));
});
