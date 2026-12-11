import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {normalisePlate,subjectOf,parseFilters} from '../src/personal-data-log.js';
import {subjectHash,subjectHashes} from '../src/vault.js';

test('plates are normalised and the subject does not depend on key order',()=>{
 assert.equal(normalisePlate('wxy 1234'),'WXY1234');assert.equal(normalisePlate('WXY-1234'),'WXY1234');
 for(const bad of ['W','', 'WXY_1234','A'.repeat(13),null,42])assert.equal(normalisePlate(bad),null);
 assert.equal(subjectOf('t',{b:1,a:2}),subjectOf('t',{a:2,b:1}));assert.notEqual(subjectOf('t',{plate:'A1'}),subjectOf('u',{plate:'A1'}));
 assert.equal(subjectOf('t',null),null);
});

test('subject hashes are keyed and searchable across a key rotation',()=>{
 const old=randomBytes(32).toString('base64'),next=randomBytes(32).toString('base64'),saved={...process.env};
 try{process.env.VAULT_KEY=old;delete process.env.VAULT_PREVIOUS_KEYS;const before=subjectHash('t\n{"plate":"WXY1234"}');
  assert.match(before,/^s1\.[A-Za-z0-9_-]{43}$/);assert.ok(!before.includes('WXY'));
  process.env.VAULT_KEY=next;process.env.VAULT_PREVIOUS_KEYS=old;
  const now=subjectHashes('t\n{"plate":"WXY1234"}');assert.equal(now.length,2);assert.notEqual(now[0],before);assert.equal(now[1],before,'found with the previous key');
 }finally{process.env.VAULT_KEY=saved.VAULT_KEY;process.env.VAULT_PREVIOUS_KEYS=saved.VAULT_PREVIOUS_KEYS;if(saved.VAULT_KEY===undefined)delete process.env.VAULT_KEY;if(saved.VAULT_PREVIOUS_KEYS===undefined)delete process.env.VAULT_PREVIOUS_KEYS;}
});

test('filters',()=>{
 process.env.VAULT_KEY??=randomBytes(32).toString('base64');
 assert.equal(parseFilters({}).limit,50);assert.equal(parseFilters({limit:'0'}).invalid,true);assert.equal(parseFilters({limit:'201'}).invalid,true);
 assert.equal(parseFilters({before:'x'}).invalid,true);assert.equal(parseFilters({jobId:'not-a-uuid'}).invalid,true);
 assert.deepEqual(parseFilters({plate:'W'}),{invalid:true,error:'invalid_plate'});
 const f=parseFilters({plate:'wxy 1234'},{plateLookups:['a','b']});assert.equal(f.plate,'WXY1234');assert.equal(f.subjects.length,2);
 assert.equal(parseFilters({},{forExport:true}).limit,50000);
});
