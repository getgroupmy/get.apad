import test from 'node:test';
import assert from 'node:assert/strict';
import {describe} from '../src/alerts.js';

test('alert text for an old key still in use',()=>{
 const at=Date.parse('2026-12-07T10:00:00Z');
 const a={kind:'old_key_in_use',subject:{appId:'a',until:'2026-12-07T12:30:00Z',lastUsedAt:'2026-12-07T09:55:00Z'}};
 assert.equal(describe(a,{accounts:{},apps:{a:'GET.RIDE'}},at),'The client "GET.RIDE" still uses its old key, which stops working in 2 h 30 min. Give the client its new key, or rotate again with a longer overlap.');
 assert.match(describe({...a,subject:{...a.subject,until:'2026-12-07T10:00:40Z'}},{accounts:{},apps:{}},at),/stops working in 1 min\./);
 assert.match(describe({...a,subject:{...a.subject,until:'2026-12-07T15:00:00Z'}},{accounts:{},apps:{}},at),/stops working in 5 h\./);
});
