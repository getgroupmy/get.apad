import test from 'node:test';
import assert from 'node:assert/strict';
import {parseAuditQuery} from '../src/audit-search.js';

test('audit search filters',()=>{
 assert.deepEqual(parseAuditQuery({}),{actor:null,action:null,actionPrefix:false,subject:null,text:null,from:null,to:null,limit:50,before:null});
 const f=parseAuditQuery({actor:'app:x',action:'webhook.',subject:'0B6C1D2E-3F40-4A5B-8C6D-7E8F90A1B2C3',text:'50%',from:'2026-12-01',to:'2026-12-07',limit:'10',before:'123'});
 assert.equal(f.actionPrefix,true);assert.equal(f.subject,'0b6c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3');assert.equal(f.limit,10);assert.equal(f.before,'123');
 assert.equal(f.from.toISOString(),'2026-12-01T00:00:00.000Z');assert.equal(f.to.toISOString(),'2026-12-08T00:00:00.000Z','a date includes the whole day');
 assert.equal(parseAuditQuery({to:'2026-12-07T10:00:00Z'}).to.toISOString(),'2026-12-07T10:00:00.000Z');
 assert.equal(parseAuditQuery({action:'webhook.replay'}).actionPrefix,false);
 assert.deepEqual(parseAuditQuery({actor:'',action:'',text:''}),parseAuditQuery({}),'empty means no filter');
 for(const bad of [{action:'Webhook'},{action:'a..b'},{action:"x' OR 1=1"},{subject:'nope'},{text:'x'.repeat(201)},{actor:'a\nb'},{from:'yesterday'},{from:'2026-12-07T10:00:00'},
  {from:'2026-12-08',to:'2026-12-01'},{limit:'0'},{limit:'201'},{limit:'2.5'},{before:'0'},{before:'abc'},{before:'1'.repeat(19)}])
  assert.equal(parseAuditQuery(bad),null,JSON.stringify(bad));
 assert.equal(parseAuditQuery({limit:'0',before:'x'},{forExport:true}).limit,50,'export ignores paging');
});
