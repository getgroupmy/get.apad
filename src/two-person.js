// Two-person approval (db/022.sql). With the rule on, a submission needs approvals from two different
// named console users with write access to the organisation. The first is recorded and nothing is
// queued; the second sends it. The rule is checked when each approval is given, so a change to the
// rule applies to submissions already waiting.
//
// Operators may turn the rule on or widen it. Narrowing it or turning it off needs a gateway owner,
// so one operator cannot switch it off and then approve alone.
export const MAX_TYPES=50;
const TYPE=/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

// {twoPerson, types} from a request body, or {error:'invalid_rule'}. Types are only checked for form:
// the portal adapter may be switched off while the rule is set. With twoPerson false types are dropped.
export function parseRule(body){
 const {twoPerson,types=[]}=body||{};
 if(typeof twoPerson!=='boolean'||!Array.isArray(types)||types.length>MAX_TYPES||!types.every(t=>typeof t==='string'&&TYPE.test(t)))return {error:'invalid_rule'};
 if(new Set(types).size!==types.length)return {error:'invalid_rule'};
 return {twoPerson,types:twoPerson?[...types].sort():[]};
}
export const ruleOf=t=>({twoPerson:!!t?.two_person,types:t?.two_person?[...(t.two_person_types||[])]:[]});
// Does the new rule require two people for fewer submissions than the old one?
export function loosens(old,next){
 if(!old.twoPerson)return false;
 if(!next.twoPerson)return true;
 if(!next.types.length)return false;
 if(!old.types.length)return true;
 return old.types.some(t=>!next.types.includes(t));
}
export const needsTwo=(rule,type)=>!!rule.twoPerson&&(!rule.types.length||rule.types.includes(type));
// The first approval of the submission's current attempt, if one is waiting for its second.
export const firstApproval=s=>s.first_approved_by&&s.first_approved_attempt===s.attempts&&['pending_approval','not_submitted'].includes(s.status)?{by:s.first_approved_by,at:s.first_approved_at}:null;
// What an API client sees while a submission waits for approval; null otherwise. No names.
export function approvalsView(s,rule){
 if(!['pending_approval','not_submitted'].includes(s.status))return null;
 const required=needsTwo(rule,s.type)?2:1;
 return {required,given:required===2&&firstApproval(s)?1:0};
}
export const describeRule=r=>r.twoPerson?'two_person=on types='+(r.types.length?r.types.join(','):'all'):'two_person=off';
