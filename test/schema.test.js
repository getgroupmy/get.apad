import test from 'node:test';
import assert from 'node:assert/strict';
import {validate,describeSchema,describeLookups,personalFields,withholdPersonal} from '../src/portal/schema.js';
import {vehicleOutput} from '../src/portal/apad.js';
import {loadAdapter} from '../src/portal/adapters.js';

const S={ref:{type:'string',pattern:/^[A-Z]{1,3}$/,maxLength:3},n:{type:'integer',min:1,max:9},on:{type:'boolean'},when:{type:'date',nullable:true},kind:{type:'enum',values:['a','b']}};
const good={ref:'AB',n:3,on:false,when:'2027-02-28',kind:'a'};

test('valid input passes and only declared fields come back',()=>{
 assert.deepEqual(validate(S,good),{ok:true,value:good});
 assert.deepEqual(validate(S,{...good,when:null}).ok,true);
});
test('every field is required and unknown fields are rejected',()=>{
 const {ref,...missing}=good;assert.deepEqual(validate(S,missing),{ok:false,fields:['ref']});
 assert.deepEqual(validate(S,{...good,extra:1}),{ok:false,fields:['extra']});
 for(const bad of [null,[],'x',1])assert.deepEqual(validate(S,bad),{ok:false,fields:['(object)']});
});
test('types, patterns, ranges, dates and enums are enforced',()=>{
 const bad={ref:'abcd',n:10,on:'true',when:'2027-02-30',kind:'c'};
 assert.deepEqual(validate(S,bad),{ok:false,fields:['kind','n','on','ref','when']});
 assert.equal(validate(S,{...good,n:1.5}).ok,false);
 assert.equal(validate(S,{...good,ref:null}).ok,false,'null only where nullable');
 assert.equal(validate(S,{...good,when:'31/01/2027'}).ok,false);
 assert.equal(validate({s:{type:'string'}},{s:'x'.repeat(201)}).ok,false,'strings default to 200 characters');
});
test('schemas are described without RegExp objects',()=>{
 assert.deepEqual(describeSchema(S).ref,{type:'string',pattern:'^[A-Z]{1,3}$',maxLength:3});
 assert.deepEqual(JSON.parse(JSON.stringify(describeSchema(S))),describeSchema(S));
 assert.deepEqual(describeLookups(null),[]);
 const l=describeLookups(loadAdapter('fixture',{baseUrl:'http://127.0.0.1:9'}));
 assert.deepEqual(l.map(x=>x.type),['fixture.record','fixture.evp_vehicle_check']);assert.deepEqual(Object.keys(l[0].output),['found','reference','status','validUntil']);
});

test('personal fields are withheld without the permission',()=>{
 assert.deepEqual(personalFields(vehicleOutput),['ownerName']);assert.equal(describeSchema(vehicleOutput).ownerName.personal,true);assert.equal(describeSchema(vehicleOutput).plate.personal,undefined);
 const rec={found:true,plate:'WXY1234',ownerName:'ALICE TAN'};
 assert.deepEqual(withholdPersonal(vehicleOutput,rec,true),{result:rec,withheld:[],released:['ownerName']});
 assert.deepEqual(withholdPersonal(vehicleOutput,rec,false),{result:{found:true,plate:'WXY1234',ownerName:null},withheld:['ownerName'],released:[]});
 assert.equal(rec.ownerName,'ALICE TAN','the stored record is not changed');
 assert.deepEqual(withholdPersonal(vehicleOutput,{found:false,plate:'X1',ownerName:null},false).withheld,[],'nothing to withhold when already null');
 assert.deepEqual(withholdPersonal(vehicleOutput,null,false),{result:null,withheld:[],released:[]});
 assert.deepEqual(withholdPersonal(vehicleOutput,{found:false,plate:'X1',ownerName:null},true).released,[],'nothing sent, nothing to log');
 assert.deepEqual(withholdPersonal(undefined,rec,false),{result:null,withheld:['*'],released:[]},'an unknown type releases nothing');
 assert.deepEqual(withholdPersonal(undefined,rec,true),{result:rec,withheld:[],released:['*']},'all of it counts as personal');
});
