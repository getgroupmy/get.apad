// The APAD building blocks: response parsing only. No portal is contacted. Sample values are invented
// but follow the shape observed on the portal (docs/ISPKP-EVP-FINDINGS.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseVehicleResponse,vehicleInput,vehicleOutput,JPJ_FOUND,JPJ_NOT_FOUND} from '../src/portal/apad.js';
import {validate} from '../src/portal/schema.js';
import {loadAdapter} from '../src/portal/adapters.js';

const found={Response_code:JPJ_FOUND,Veh_reg_no:'ABC1234',STK_no:null,Owner_name:'TEST OWNER A/L EXAMPLE',Owner_address:'1 JALAN CONTOH 50000 KUALA LUMPUR ',
 Vehicle_make:'PRO',Vehicle_model:'X70 1.8 TGDI PREMIUM X 2WD',Chassis_no:'TESTCHASSIS0000001',Engine_no:'TESTENGINE01',Year_made:'2020',Reg_date:'2020-10-07',
 Veh_status:'C',Engine_displacement:'1799',Usage_type:'AD',Body_type:'JIP',Overall_length:'0',Seating_capacity:'5',BG1:'0',Inspection_date:null,Colour:'KEL'};

test('a found vehicle parses into the declared type, without address, chassis or engine numbers',()=>{
 const rec=parseVehicleResponse(JSON.stringify(found),'ABC1234'),v=validate(vehicleOutput,rec);
 assert.ok(v.ok,JSON.stringify(v));
 assert.deepEqual(v.value,{found:true,plate:'ABC1234',make:'PRO',model:'X70 1.8 TGDI PREMIUM X 2WD',yearMade:2020,registeredOn:'2020-10-07',status:'C',engineCc:1799,usageType:'AD',bodyType:'JIP',seats:5,colour:'KEL',ownerName:'TEST OWNER A/L EXAMPLE'});
 for(const leak of ['JALAN','TESTCHASSIS','TESTENGINE'])assert.ok(!JSON.stringify(rec).includes(leak),leak);
});

test('JPJ not-found parses as found:false',()=>{
 const body=Object.fromEntries(Object.keys(found).map(k=>[k,null]));
 const rec=parseVehicleResponse({...body,Response_code:JPJ_NOT_FOUND,Veh_reg_no:'ZQZ00000'},'ZQZ00000');
 assert.equal(rec.found,false);assert.ok(validate(vehicleOutput,rec).ok);
});

test('anything unrecognised is refused, never guessed',()=>{
 assert.throws(()=>parseVehicleResponse({...found,Response_code:'XXX999999E'},'ABC1234'),/unrecognised_response/);
 assert.throws(()=>parseVehicleResponse(found,'OTHER1'),/plate_mismatch/);
 assert.throws(()=>parseVehicleResponse('null','ABC1234'),/unrecognised_response/);
 assert.throws(()=>parseVehicleResponse('<html>','ABC1234'));
 // A date in another format fails the type and so would never be returned.
 assert.equal(validate(vehicleOutput,parseVehicleResponse({...found,Reg_date:'07/10/2020'},'ABC1234')).ok,false);
});

test('plate input follows the adapter convention and there is still no live adapter',()=>{
 assert.deepEqual(Object.keys(vehicleInput),['plate']);
 for(const bad of ['abc1234','ABC 1234','A','A'.repeat(13)])assert.equal(validate(vehicleInput,{plate:bad}).ok,false,bad);
 assert.throws(()=>loadAdapter('apad'),/No adapter for the live APAD portal/);
});
