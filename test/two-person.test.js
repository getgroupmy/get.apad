// The two-person approval rule: parsing, what counts as loosening it, and what a client sees.
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRule,loosens,needsTwo,firstApproval,approvalsView,describeRule,ruleOf,MAX_TYPES} from '../src/two-person.js';

test('parseRule',()=>{
 assert.deepEqual(parseRule({twoPerson:true}),{twoPerson:true,types:[]});
 assert.deepEqual(parseRule({twoPerson:true,types:['b.x','a_y']}),{twoPerson:true,types:['a_y','b.x']});
 assert.deepEqual(parseRule({twoPerson:false,types:['a']}),{twoPerson:false,types:[]});
 for(const bad of [undefined,{},{twoPerson:'yes'},{twoPerson:true,types:'a'},{twoPerson:true,types:['a','a']},{twoPerson:true,types:['']},{twoPerson:true,types:['1a']},{twoPerson:true,types:['a b']},{twoPerson:true,types:[3]},{twoPerson:true,types:Array.from({length:MAX_TYPES+1},(_,i)=>'t'+i)}])
  assert.deepEqual(parseRule(bad),{error:'invalid_rule'},JSON.stringify(bad));
});

test('loosens',()=>{
 const off={twoPerson:false,types:[]},all={twoPerson:true,types:[]},ab={twoPerson:true,types:['a','b']},a={twoPerson:true,types:['a']},c={twoPerson:true,types:['c']};
 for(const [o,n] of [[off,off],[off,all],[off,a],[all,all],[a,ab],[a,all],[ab,ab]])assert.equal(loosens(o,n),false,JSON.stringify([o,n]));
 for(const [o,n] of [[all,off],[a,off],[all,a],[ab,a],[a,c]])assert.equal(loosens(o,n),true,JSON.stringify([o,n]));
});

test('needsTwo, firstApproval and the client view',()=>{
 const all={twoPerson:true,types:[]},some={twoPerson:true,types:['x']},off={twoPerson:false,types:[]};
 assert.equal(needsTwo(all,'y'),true);assert.equal(needsTwo(some,'y'),false);assert.equal(needsTwo(some,'x'),true);assert.equal(needsTwo(off,'x'),false);
 const s={type:'x',status:'pending_approval',attempts:0,first_approved_by:'ann',first_approved_at:'t',first_approved_attempt:0};
 assert.deepEqual(firstApproval(s),{by:'ann',at:'t'});
 assert.equal(firstApproval({...s,attempts:1,status:'not_submitted'}),null,'an earlier attempt does not count');
 assert.equal(firstApproval({...s,status:'declined'}),null);
 assert.deepEqual(approvalsView(s,all),{required:2,given:1});
 assert.deepEqual(approvalsView({...s,first_approved_by:null},all),{required:2,given:0});
 assert.deepEqual(approvalsView(s,off),{required:1,given:0},'turned off, one approval sends it');
 assert.equal(approvalsView({...s,status:'submitted'},all),null);
 assert.equal(describeRule(some),'two_person=on types=x');assert.equal(describeRule(all),'two_person=on types=all');assert.equal(describeRule(off),'two_person=off');
 assert.deepEqual(ruleOf({two_person:false,two_person_types:['x']}),off);assert.deepEqual(ruleOf(undefined),off);
});
