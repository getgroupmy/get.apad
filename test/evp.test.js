// eVP fixture types (src/portal/evp.js): values kept in step with the findings, the class rules, and
// well-formed sandbox data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {vehicleInput,vehicleOutput} from '../src/portal/apad.js';
import {VEHICLE_CLASSES,ID_TYPES,classGroup,classesFor,vehicleCheck,registration,sandboxVehicle,sandboxReceipt} from '../src/portal/evp.js';
import {validate,describeSchema} from '../src/portal/schema.js';

test('dropdown values are exactly those recorded in the findings',()=>{
 const doc=readFileSync(new URL('../docs/ISPKP-EVP-FINDINGS.md',import.meta.url),'utf8');
 const listUnder=h=>{const part=doc.split('### '+h)[1].split('\n#')[0];return [...part.matchAll(/^- `([^`]+)`$/gm)].map(m=>m[1]);};
 assert.deepEqual(VEHICLE_CLASSES,listUnder('Type of Vehicle Class options'));
 assert.deepEqual(ID_TYPES,listUnder("Owner's Identity Type options"));
});

test('class group and the classes that fit',()=>{
 assert.equal(classGroup('MKR'),'MOTOKAR');assert.equal(classGroup('JIP'),'JIP_VAN');assert.equal(classGroup('LRY'),null);assert.equal(classGroup(null),null);
 assert.deepEqual(classesFor('MKR','individual'),['PERSENDIRIAN MOTOKAR INDIVIDU']);
 assert.deepEqual(classesFor('MKR','company'),['PSDN MOTOKAR SYARIKAT']);
 assert.deepEqual(classesFor('JIP','individual'),['PSDN JIP/VAN/ BAS/KVN INDIVIDU']);
 assert.deepEqual(classesFor('JIP','company'),['PSDN JIP/VAN/ BAS/KVN SYARIKAT']);
 assert.deepEqual(classesFor('LRY','individual'),[],'no guess for unmapped body types');
});

test('registration payload, rules and receipt',()=>{
 const ok={vehicleRegNo:'TST1001',vehicleClass:'PERSENDIRIAN MOTOKAR INDIVIDU',operationalState:'Selangor',ownerName:'ALICE TAN',ownerPhone:'+60123456789',applicationDate:'2026-12-01',ownerIdType:'NO KAD PENGENALAN',ownerIdNumber:'900101-14-5678',ownerIsDriver:true};
 assert.deepEqual(validate(registration.payload,ok),{ok:true,value:ok});assert.deepEqual(registration.check(ok),[]);
 const company={...ok,vehicleClass:'PSDN MOTOKAR SYARIKAT',ownerIdType:'SYARIKAT',ownerName:'SYARIKAT UJIAN SDN. BHD.',ownerIdNumber:'202001012345'};
 assert.ok(validate(registration.payload,company).ok);assert.deepEqual(registration.check(company),[]);
 assert.deepEqual(registration.check({...ok,ownerIdType:'SYARIKAT'}),['ownerIdType','vehicleClass']);
 assert.deepEqual(registration.check({...company,ownerIdType:'POLIS'}),['ownerIdType','vehicleClass']);
 assert.deepEqual(registration.check({...ok,ownerIsDriver:false}),['ownerIsDriver']);
 for(const [k,bad] of [['vehicleRegNo','tst 1001'],['vehicleClass','PRIVATE'],['ownerPhone','0123456789'],['ownerIdType','PASPORT'],['ownerIdNumber','x'],['applicationDate','01/12/2026'],['ownerName','<script>'],['operationalState','1']])
  assert.deepEqual(validate(registration.payload,{...ok,[k]:bad}).fields,[k],k);
 assert.deepEqual(validate(registration.payload,{...ok,ownerAddress:'x'}).fields,['ownerAddress'],'no extra fields');
 assert.ok(validate(registration.receipt,sandboxReceipt('0f3a9c2e-1111-4111-8111-111111111111')).ok);
 assert.ok(JSON.parse(JSON.stringify(describeSchema(registration.payload))).vehicleClass.values.length===4);
});

test('vehicle check output: sandbox records are well formed and hold no address, chassis or engine number',()=>{
 assert.deepEqual(vehicleCheck.input,vehicleInput,'the plate lookup convention: exactly {plate}');assert.deepEqual(Object.keys(vehicleCheck.output),[...Object.keys(vehicleOutput),'classGroup'],'the live parser\'s fields plus classGroup');
 for(const k of ['ownerAddress','chassisNo','engineNo','address'])assert.ok(!Object.hasOwn(vehicleCheck.output,k),k);
 for(const plate of ['TST1001','ABC1','WXY1234','Q9','LONGPLATE123']){
  const r=sandboxVehicle({plate},{seed:'fixture.evp_vehicle_check/'+plate});
  assert.ok(validate(vehicleCheck.output,r).ok,JSON.stringify(validate(vehicleCheck.output,r)));assert.equal(r.plate,plate);assert.equal(r.classGroup,classGroup(r.bodyType));
  assert.deepEqual(r,sandboxVehicle({plate},{seed:'fixture.evp_vehicle_check/'+plate}),'same input, same record');
  const none=sandboxVehicle({plate},{seed:'x',found:false});assert.ok(validate(vehicleCheck.output,none).ok);assert.equal(none.found,false);
 }
});
