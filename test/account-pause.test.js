import test from 'node:test';
import assert from 'node:assert/strict';
import {parsePause,MAX_PAUSE_DAYS} from '../src/account-pause.js';

test('pause requests',()=>{
 const now=Date.parse('2026-12-07T12:00:00Z');
 assert.deepEqual(parsePause({reason:'  Portal maintenance '},now),{reason:'Portal maintenance',until:null});
 assert.equal(parsePause({reason:'x',until:'2026-12-07T14:00:00Z'},now).until.toISOString(),'2026-12-07T14:00:00.000Z');
 assert.equal(parsePause({reason:'x',until:null},now).until,null);
 assert.ok(parsePause({reason:'x',until:new Date(now+MAX_PAUSE_DAYS*86400e3).toISOString()},now).until);
 for(const bad of [{},{reason:''},{reason:'   '},{reason:'x'.repeat(201)},{reason:'a\nb'},{reason:5}])assert.deepEqual(parsePause(bad,now),{error:'invalid_reason'},JSON.stringify(bad));
 for(const until of ['2026-12-07T12:04:00Z','2026-12-01T00:00:00Z',new Date(now+(MAX_PAUSE_DAYS+1)*86400e3).toISOString(),'2026-12-08','tomorrow',3])
  assert.deepEqual(parsePause({reason:'x',until},now),{error:'invalid_until',maxDays:MAX_PAUSE_DAYS},String(until));
});
