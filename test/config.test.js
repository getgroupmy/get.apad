import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {checkConfig,enforceConfig} from '../src/config.js';
import {redact,errorInfo} from '../src/log.js';

const good={NODE_ENV:'production',DATABASE_URL:'postgres://getapad:'+randomBytes(12).toString('hex')+'@db:5432/getapad',ADMIN_TOKEN:randomBytes(32).toString('hex'),VAULT_KEY:randomBytes(32).toString('base64'),PUBLIC_URL:'https://gateway.example.org',TRUST_PROXY:'172.18.0.0/16',PORTAL_ADAPTER:'disabled'};

test('a sound production configuration passes',()=>{
 const r=checkConfig(good);assert.deepEqual(r.errors,[]);assert.deepEqual(r.warnings,[]);assert.deepEqual(enforceConfig(good),[]);
});

test('production refuses unsafe settings; development only warns',()=>{
 const bad={...good,TRUST_PROXY:'true',MFA_REQUIRED:'false',PUBLIC_URL:'http://gateway.example.org',WEBHOOK_ALLOW_INSECURE_LOOPBACK:'true',PORTAL_ADAPTER:'fixture',DATABASE_URL:'postgres://u:p@db.internal.example/x'};
 const r=checkConfig(bad);
 for(const s of ['TRUST_PROXY','MFA_REQUIRED','PUBLIC_URL','WEBHOOK_ALLOW_INSECURE_LOOPBACK','fixture','sslmode'])assert.ok(r.errors.some(e=>e.includes(s)),s);
 assert.throws(()=>enforceConfig(bad),/not safe to start/);
 const dev=checkConfig({...bad,NODE_ENV:'development'});assert.deepEqual(dev.errors,[]);assert.ok(dev.warnings.length>=5);
 assert.deepEqual(checkConfig({...good,DATABASE_URL:'postgres://u:p@db.internal.example/x?sslmode=verify-full'}).errors,[]);
});

test('weak or reused secrets are refused everywhere',()=>{
 for(const [k,v,msg] of [['ADMIN_TOKEN','short','ADMIN_TOKEN'],['ADMIN_TOKEN','REPLACE_WITH_RANDOM_SECRET_REPLACE_WITH_RANDOM','placeholder'],['VAULT_KEY','abc','VAULT_KEY'],['METRICS_TOKEN','short','METRICS_TOKEN'],['DATABASE_URL','postgres://getapad:CHANGE_ME@db/getapad','example password'],['LOG_LEVEL','loud','LOG_LEVEL']]){
  const r=checkConfig({...good,NODE_ENV:'development',[k]:v});assert.ok(r.errors.some(e=>e.includes(msg)),k+'='+v);
 }
 assert.ok(checkConfig({...good,METRICS_TOKEN:good.ADMIN_TOKEN}).errors.some(e=>e.includes('METRICS_TOKEN')));
 // The worker needs no admin token.
 assert.deepEqual(checkConfig({...good,ADMIN_TOKEN:''},{role:'worker'}).errors,[]);
});

test('findings never contain the secret values',()=>{
 const env={...good,ADMIN_TOKEN:'x'.repeat(10),METRICS_TOKEN:'m'.repeat(10)};const text=JSON.stringify(checkConfig(env));
 assert.ok(!text.includes(good.VAULT_KEY)&&!text.includes('xxxxxxxxxx')&&!text.includes('mmmmmmmmmm'));
});

test('redact removes tokens, credentials in URLs and bearer values',()=>{
 const key=randomBytes(32).toString('hex');
 assert.equal(redact('bad key '+key),'bad key [redacted]');
 assert.equal(redact('connect postgres://getapad:s3cret@db/x failed'),'connect postgres://[redacted]@db/x failed');
 assert.equal(redact('Authorization: Bearer abc.def'),'Authorization: Bearer [redacted]');
 assert.ok(redact('x'.repeat(1000)).length<=300);
 assert.deepEqual(errorInfo(Object.assign(Error('token '+key),{code:'E1'})),{type:'Error',code:'E1',message:'token [redacted]'});
});
