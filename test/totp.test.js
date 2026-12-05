import test from 'node:test';import assert from 'node:assert/strict';import {codeAt,verify,base32Encode,base32Decode,stepAt,newSecret,otpauthUri} from '../src/totp.js';
// RFC 6238 appendix B, SHA-1 key "12345678901234567890"; six-digit codes are the last six digits.
const key=Buffer.from('12345678901234567890');
test('TOTP matches the RFC 6238 test vectors',()=>{for(const [t,code] of [[59,'287082'],[1111111109,'081804'],[1111111111,'050471'],[1234567890,'005924'],[2000000000,'279037']])assert.equal(codeAt(key,stepAt(t*1000)),code);});
test('base32 round-trips and secrets are 160-bit',()=>{assert.equal(base32Encode(key),'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');assert.deepEqual(base32Decode(base32Encode(key)),key);assert.equal(base32Decode(newSecret()).length,20);});
test('verify allows one step of drift, refuses reuse and malformed codes',()=>{const s=newSecret(),now=1_700_000_000_000,step=stepAt(now);
 assert.equal(verify(s,codeAt(s,step),{now}),step);assert.equal(verify(s,codeAt(s,step-1),{now}),step-1);assert.equal(verify(s,codeAt(s,step+1),{now}),step+1);
 assert.equal(verify(s,codeAt(s,step-2),{now}),null);assert.equal(verify(s,codeAt(s,step),{now,lastStep:step}),null,'same step twice');
 for(const bad of ['12345','1234567','abcdef',123456,undefined])assert.equal(verify(s,bad,{now}),null);
 assert.match(otpauthUri(s,'ops.aminah'),/^otpauth:\/\/totp\/GET%20APAD:ops.aminah\?secret=[A-Z2-7]{32}&issuer=GET%20APAD/);});
