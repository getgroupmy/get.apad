import test from 'node:test';
import assert from 'node:assert/strict';
import {parseExpiry,MAX_DAYS} from '../src/grant-expiry.js';

test('assignment end times',()=>{
 const now=Date.parse('2026-12-07T12:00:00Z');
 assert.deepEqual(parseExpiry(undefined,now),{ok:true,value:undefined},'left out: keep');
 assert.deepEqual(parseExpiry(null,now),{ok:true,value:null},'null: no end');
 assert.equal(parseExpiry('2026-12-14T12:00:00Z',now).value.toISOString(),'2026-12-14T12:00:00.000Z');
 assert.equal(parseExpiry('2026-12-14T13:00+01:00',now).value.toISOString(),'2026-12-14T12:00:00.000Z');
 assert.ok(parseExpiry(new Date(now+MAX_DAYS*86400e3).toISOString(),now).ok);
 for(const bad of ['2026-12-07T12:00:30Z','2026-12-01T00:00:00Z',new Date(now+(MAX_DAYS+1)*86400e3).toISOString(),'2026-12-14','2026-12-14T12:00:00','tomorrow',0,true,{}])
  assert.equal(parseExpiry(bad,now).ok,false,String(bad));
});
