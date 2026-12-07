import test from 'node:test';
import assert from 'node:assert/strict';
import {clientAddress,parseRanges,MAX_RANGES} from '../src/allowlist.js';
import {describe} from '../src/alerts.js';

test('client address: IPv4-mapped IPv6 compares as IPv4; anything else must be an address',()=>{
 assert.equal(clientAddress('203.0.113.7'),'203.0.113.7');
 assert.equal(clientAddress('::ffff:203.0.113.7'),'203.0.113.7');
 assert.equal(clientAddress('::FFFF:10.0.0.1'),'10.0.0.1');
 assert.equal(clientAddress('2001:db8::1'),'2001:db8::1');
 for(const bad of [undefined,null,'','unknown','203.0.113.7, 10.0.0.1','999.1.1.1'])assert.equal(clientAddress(bad),null,String(bad));
});

test('ranges: addresses and CIDR ranges, trimmed; bad entries named',()=>{
 assert.deepEqual(parseRanges([' 203.0.113.7 ','198.51.100.0/24','2001:db8::/48','10.0.0.5/32']),{ranges:['203.0.113.7','198.51.100.0/24','2001:db8::/48','10.0.0.5/32']});
 assert.deepEqual(parseRanges([]),{ranges:[]},'empty removes the restriction');
 for(const entry of ['example.com','203.0.113.0/33','2001:db8::/129','203.0.113.0/','0.0.0.0/0','::/0','::ffff:203.0.113.7','203.0.113.0/24 extra','10.0.0.0/8/8',''])
  assert.deepEqual(parseRanges([entry]),{error:'invalid_range',entry:entry.trim()},entry);
 assert.deepEqual(parseRanges([7]),{error:'invalid_range',entry:'7'});
 assert.deepEqual(parseRanges('203.0.113.7'),{error:'invalid_ranges'});
 assert.equal(parseRanges(Array(MAX_RANGES+1).fill('203.0.113.7')).error,'too_many_ranges');
 assert.equal(parseRanges(Array(MAX_RANGES).fill('203.0.113.7')).ranges.length,MAX_RANGES);
});

test('alert text for refused key uses',()=>{
 const a={kind:'key_ip_refused',subject:{appId:'a',addresses:2,latest:'198.51.100.9',lastAt:new Date(Date.now()-5*60000).toISOString()}};
 assert.equal(describe(a,{accounts:{},apps:{a:'GET.RIDE'}}),'The key of client "GET.RIDE" was used from 2 addresses outside its IP allowlist in the last 24 hours (latest 198.51.100.9, 5 min ago). If its servers have not moved, rotate the key.');
 assert.match(describe({...a,subject:{...a.subject,addresses:1,lastAt:new Date().toISOString()}},{accounts:{},apps:{}}),/client "unknown" was used from an address outside .*\(latest 198\.51\.100\.9, just now\)/);
});
