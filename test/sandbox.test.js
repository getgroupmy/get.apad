// The simulated portal: made-up results of the declared type, stable for the same input, and the
// special values that act out portal outcomes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {sandboxAdapter,sample,lookupCode,submissionCode} from '../src/sandbox.js';
import {validate} from '../src/portal/schema.js';

test('the sandbox offers the live types, or the fixture types when no adapter is enabled',()=>{
 const sb=sandboxAdapter(null);
 assert.deepEqual(Object.keys(sb.lookups).sort(),['fixture.evp_vehicle_check','fixture.record','fixture.vehicle']);assert.deepEqual(Object.keys(sb.submissions),['fixture.application','fixture.evp_registration']);
 const live={lookups:{'x.one':{description:'d',input:{id:{type:'string'}},output:{id:{type:'string'},n:{type:'integer',min:1,max:3}},run(){throw Error('never called');}}},submissions:{}};
 const s2=sandboxAdapter(live);assert.deepEqual(Object.keys(s2.lookups),['x.one']);assert.equal(s2.lookups['x.one'].run,undefined,'nothing that drives a portal is kept');
});

test('results match the output type, echo input fields and are stable',()=>{
 const {lookups,submissions}=sandboxAdapter(null),v=lookups['fixture.vehicle'];
 const a=sample(v.output,{input:{plate:'ABC123'},seed:'s1'}),b=sample(v.output,{input:{plate:'ABC123'},seed:'s1'});
 assert.deepEqual(a,b);assert.ok(validate(v.output,a).ok);assert.equal(a.plate,'ABC123');assert.equal(a.found,true);
 const nf=sample(v.output,{input:{plate:'SBX404'},seed:'s2',found:false});assert.deepEqual(nf,{found:false,plate:'SBX404',status:null,validUntil:null,vehicleType:null});
 const r=submissions['fixture.application'].receiptFor('0a1b2c3d-0000-4000-8000-000000000000');assert.ok(validate(submissions['fixture.application'].receipt,r).ok);
});

test('special values',()=>{
 assert.equal(lookupCode({plate:'SBX404'}),'not_found');assert.equal(lookupCode({reference:'sbx 401'}),'not_signed_in');
 assert.equal(lookupCode({plate:'SBX500'}),'portal_error');assert.equal(lookupCode({plate:'SBX408'}),'job_timeout');assert.equal(lookupCode({plate:'SBX4041'}),null);
 assert.equal(submissionCode({applicant:'Sbxreject Lee',vehicles:1}),'rejected');assert.equal(submissionCode({applicant:'Mr SBXUNCERTAIN'}),'uncertain_found');
 assert.equal(submissionCode({applicant:'sbxlost'}),'uncertain_lost');assert.equal(submissionCode({applicant:'Alice'}),null);assert.equal(submissionCode(null),null);
});
