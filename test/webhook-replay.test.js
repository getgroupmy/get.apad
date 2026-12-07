import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSince,parseListQuery,MAX_SINCE_DAYS} from '../src/webhook-replay.js';

test('replay window start: an ISO time, not in the future, at most 30 days ago',()=>{
 const now=Date.parse('2026-12-07T12:00:00Z');
 assert.equal(parseSince('2026-12-07T11:00:00Z',now).toISOString(),'2026-12-07T11:00:00.000Z');
 assert.equal(parseSince('2026-12-01',now).toISOString(),'2026-12-01T00:00:00.000Z');
 assert.equal(parseSince('2026-12-07T13:00:00+02:00',now).toISOString(),'2026-12-07T11:00:00.000Z');
 assert.ok(parseSince(new Date(now-MAX_SINCE_DAYS*86400e3+1000).toISOString(),now));
 for(const bad of [undefined,null,'',123,'yesterday','2026-12-07T13:00:00Z','2026-11-01T00:00:00Z','2026-13-01','2026-12-07 11:00',{}])
  assert.equal(parseSince(bad,now),null,String(bad));
});

test('delivery list filters and cursor',()=>{
 assert.deepEqual(parseListQuery({}),{status:null,limit:50,before:null});
 assert.deepEqual(parseListQuery({status:'failed',limit:'10'}),{status:'failed',limit:10,before:null});
 const id='0b6c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3';
 assert.deepEqual(parseListQuery({before:'2026-12-07T11:00:00.123Z_'+id.toUpperCase()}).before,{at:'2026-12-07T11:00:00.123Z',id});
 for(const bad of [{status:'done'},{limit:'0'},{limit:'201'},{limit:'1.5'},{limit:'x'},{before:'x'},{before:'2026-12-07T11:00:00Z_'+id},{before:'2026-12-07T11:00:00.123Z_nope'}])
  assert.equal(parseListQuery(bad),null,JSON.stringify(bad));
});
