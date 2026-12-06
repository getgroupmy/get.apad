// Alert text and notice bodies: written from current names, no stored text.
import test from 'node:test';
import assert from 'node:assert/strict';
import {describe,noticeBody,atLeast,thresholds} from '../src/alerts.js';

const ALL='00000000-0000-0000-0000-000000000000',A='11111111-1111-4111-8111-111111111111',X='22222222-2222-4222-8222-222222222222';
const names={accounts:{[A]:'Fleet A'},apps:{[X]:'Client X'}};

test('alert text uses current names and the scope of a quota',()=>{
 const q=(appId,accountId)=>describe({kind:'quota_near',subject:{kind:'lookup',appId,accountId,used:9,limit:10}},names);
 assert.equal(q(ALL,ALL),'9 of 10 lookup quota used this month for the organisation.');
 assert.equal(q(X,ALL),'9 of 10 lookup quota used this month for client "Client X".');
 assert.equal(q(ALL,A),'9 of 10 lookup quota used this month for account "Fleet A".');
 assert.equal(q(X,A),'9 of 10 lookup quota used this month for client "Client X" on account "Fleet A".');
 assert.match(describe({kind:'quota_reached',subject:{kind:'submission',appId:ALL,accountId:ALL,used:10,limit:10}},names),/new requests are refused/);
 assert.equal(describe({kind:'session_needs_reauth',subject:{accountId:'33333333-3333-4333-8333-333333333333'}},names),'The portal session for account "unknown" needs a new sign-in.');
 assert.equal(describe({kind:'worker_down',subject:{lastSeenAt:null}}),'No portal worker has run yet.');
});

test('durations of a resolved alert are measured to its resolution',()=>{
 const t0=Date.parse('2026-12-01T10:00:00Z');
 const a={kind:'worker_down',subject:{lastSeenAt:new Date(t0).toISOString()},resolved_at:new Date(t0+3*3600e3).toISOString()};
 assert.equal(describe(a),'No portal worker has been seen for 3 h.');
});

test('notice bodies',()=>{
 const alert={id:'a1',tenant_id:'t',kind:'batch_stopped',severity:'warning',subject:{},opened_at:'x',resolved_at:'y',resolution:'acknowledged'};
 assert.deepEqual(JSON.parse(noticeBody({id:'n',event:'alert.resolved'},alert,'Stopped.','chat')),{text:'GET.APAD Resolved (acknowledged): Stopped.'});
 assert.deepEqual(JSON.parse(noticeBody({id:'n',event:'alert.opened'},{...alert,resolved_at:null},'Stopped.','chat')),{text:'GET.APAD Warning: Stopped.'});
 const j=JSON.parse(noticeBody({id:'n',event:'alert.opened',created_at:'c'},{...alert,resolved_at:null,resolution:null},'Stopped.','json'));
 assert.equal(j.data.alert.status,'open');assert.equal(j.data.alert.message,'Stopped.');assert.equal(j.data.alert.scope,'organisation');
 assert.ok(atLeast('critical','warning'));assert.ok(!atLeast('info','warning'));
 assert.equal(thresholds({ALERT_QUEUE_MINUTES:'abc'}).queueMinutes,10);
});
