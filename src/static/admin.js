const $=id=>document.getElementById(id);
let token='', state={tenants:[],accounts:[],apps:[],grants:[],audit:[]}, generation=0;
let me=null;
let batches=[];
const tabs=['overview','accounts','clients','assignments','submissions','try','usage','activity','admins'];
const errorText={invalid_plate:'Enter a plate of 2 to 12 letters and digits.',personal_data_needs_lookup:'Personal data can only be given together with Lookup.',wrong_password:'Your current password is not right.',same_password:'Choose a new password different from the current one.',invalid_password:'Use a password of 12 to 256 characters.',same_approver:'You gave the first approval. A different operator or owner must give the second.',owner_required:'Only a gateway owner can narrow or turn off the two-person rule.',invalid_rule:'Choose at least one submission type, or every type.',account_paused:'This account is paused by an administrator. Resume it on the APAD accounts tab first.',not_paused:'The account is not paused.',content_purged:'The payload was removed under the data retention policy, so this cannot be sent. Ask the client to prepare it again.',not_revoked:'Revoke the account before erasing its data.',already_erased:'This account has already been erased.',work_in_progress:'This account still has work queued, running or awaiting a portal check. Try again when it has finished.',invalid_reference:'Enter a request reference of up to 100 letters, numbers and simple punctuation.',invalid_retention:'Enter whole numbers within the limits shown.',quota_exceeded:'The monthly quota for this is used up.',invalid_quota:'Enter a whole number from 0 to 10,000,000.',range_too_long:'Export at most 36 months at a time.',invalid_url:'Use an https:// address on the public internet (no private, loopback or internal addresses).',too_many_ranges:'Enter at most 50 addresses or ranges.',invalid_overlap:'Choose an overlap of up to 7 days.',exceeds_client_limit:'This would give an API client more than its permission limit allows. Raise the limit on the API clients tab first.',invalid_limit:'Choose at least one permission. Personal data needs Lookup too.',unauthorized:'Sign-in failed or your session has ended. Sign in again.',forbidden:'Your role does not allow this action.',not_found:'That item no longer exists. Refresh and try again.',try_again_later:'Too many sign-in attempts. Wait a minute and try again.',username_exists:'That username is already taken.',invalid_user:'Check the username (3–64 lowercase letters, digits, dot, dash or underscore), the 12+ character password and the role.',invalid_name:'Enter an organisation name.',invalid_account:'Fill in the account label, APAD username and APAD password.',invalid_app:'Enter an app name.',invalid_grant:'Choose a valid account, API client and permissions.',invalid_target:'That user cannot be revoked.',invalid_request:'The request was not valid. Check the form and try again.',consent_required:'Confirm the account holder has authorised this gateway and give an evidence reference.',no_session:'This account has no stored portal session. Use Sign in again first.',queue_full:'This account already has several jobs waiting. Wait for them to finish.',portal_adapter_not_enabled:'The portal adapter is not enabled on this gateway.',no_portal_cookies:'The uploaded session has nothing for the approved portal addresses.',hash_mismatch:'The submission changed since you opened it. Review it again.',named_user_required:'This needs a named console user, not the bootstrap token.',invalid_authorisation:'Check the authorisation: a reference, at least one lookup, and a last day on or after the first, at most 5 years later.',same_person:'You recorded this authorisation. A different person must confirm it.',already_confirmed:'Someone has already confirmed this authorisation.',already_revoked:'This authorisation is already revoked.',revoked:'This authorisation has been revoked.',invalid_reason:'Give a reason of up to 300 characters.',sandbox_organisation:'Sandbox organisations never use the portal, so they need no authorisation.',submissions_disabled:'Submissions are switched off on this gateway (SUBMISSIONS_ENABLED).',client_not_permitted:'The API client no longer has the request submission permission for this account.',needs_reauth:'A person must sign in to the portal again for this account first (APAD accounts).',invalid_state:'This submission is no longer waiting for that action. Refresh.',already_queued:'A portal check for this submission is already queued.',not_active:'That account or API client has been revoked or has no consent record, so it cannot be assigned.',rate_limited:'Too many requests with this API key. Wait a few seconds and try again.',invalid_code:'That code is not right, has expired or was already used. Wait for the next code and try again.',mfa_enrollment_required:'Set up two-step sign-in before continuing.',mfa_already_enabled:'Two-step sign-in is already on for this user.',mfa_setup_required:'Start the setup again to get a new QR code.',mfa_not_available:'The bootstrap token cannot use two-step sign-in. Sign in as a named user.',request_failed:'The server could not complete the request. Try again.'};
// One status line for the whole console: kind is 'ok' or 'error'; an empty text hides it.
// Success notes fade after a few seconds; errors stay until the next action.
let msgTimer;
function msg(t,kind='ok'){const m=$('message');clearTimeout(msgTimer);m.textContent=t;m.className=t?kind:'';if(t&&kind==='ok')msgTimer=setTimeout(()=>msg(''),6000);}
function showTab(tab){msg('');if(tab==='usage')loadUsage().catch(e=>msg(errorText[e.message]||e.message,'error'));for(const t of tabs)$(t).classList.toggle('hide',t!==tab);for(const b of $('nav').children)b.classList.toggle('on',b.dataset.tab===tab);}
function clearKey(){$('key').textContent='';$('keyfor').textContent='';$('keyresult').classList.add('hide');}
function showKey(name,key){$('keyfor').textContent='Key for '+name+':';$('key').textContent=key;$('keyresult').classList.remove('hide');$('keyresult').scrollIntoView({block:'center'});}
function logout(){generation++;clearChanSecret();token='';me=null;$('whoami').textContent='';$('userrows').replaceChildren();$('usertenant').replaceChildren();state={tenants:[],accounts:[],apps:[],grants:[],audit:[]};batches=[];edits.clear();updateBar();clearTimeout(jobTimer);forgetTry();reviewing=null;$('subreview').classList.add('hide');closeHook();closeIps();closeRotate();closeLimit();closeEnd();closePause();reqEntries=[];reqNext=null;resetAudit();ops=null;portalInfo={adapter:'disabled',origins:[]};$('reauthhelp').classList.add('hide');$('health').textContent='Portal automation disabled';clearKey();for(const f of document.querySelectorAll('form'))f.reset();for(const id of ['usagerows','quotarows','usagestats','usagenote','quotaapp','quotaaccount','stats','accountrows','approws','grantrows','auditrows','tenant','matrixhead','matrixrows','attention','jobrows','batchrows','retentionlast','alerts','alertsresolved','chaninfo','chanactions','reqrows','reqapp','subrows','subdetail','subpayload','tryresult','signinrows'])$(id).replaceChildren();loginStep(false);hideSetup();$('verifyresult').classList.add('hide');$('verifyresult').textContent='';$('workspace').classList.add('hide');$('nav').classList.add('hide');$('logout').classList.add('hide');$('login').classList.remove('hide');}
async function request(path,method='GET',body,auth=token){const r=await fetch(path,{method,cache:'no-store',headers:{Authorization:'Bearer '+auth,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok){if(r.status===401&&auth&&auth===token)logout();throw Object.assign(Error(data.error||'Request failed'),{data});}return data;}
function node(tag,text,cls){const e=document.createElement(tag);e.textContent=text??'';if(cls)e.className=cls;return e;}
// Each cell carries its column heading so the phone layout can show rows as labelled cards.
function label(tbody){const heads=[...tbody.closest('table').querySelectorAll('th')].map(t=>t.textContent);for(const tr of tbody.children)[...tr.children].forEach((td,i)=>td.dataset.label=heads[i]||'');}
function cell(x){if(!(x instanceof Node))return node('td',x);const td=node('td');td.append(x);return td;}
function rows(id,data,emptyText){if(!data.length&&emptyText){const td=node('td',emptyText,'empty mute');td.colSpan=$(id).closest('table').querySelectorAll('th').length;const tr=node('tr');tr.append(td);$(id).replaceChildren(tr);return;}$(id).replaceChildren(...data.map(values=>{const tr=node('tr');tr.append(...values.map(cell));return tr;}));label($(id));}
const day=d=>d?new Date(d).toLocaleDateString():'';
const canWrite=()=>!!me&&me.role!=='viewer';
// Buttons for row actions; confirm() guards the ones that cannot be undone.
function actions(list){const d=node('div','','acts');if(!canWrite())return d;for(const [text,cls,question,fn] of list){const b=node('button',text,'btn '+cls);b.type='button';b.onclick=task(async()=>{if(question&&!confirm(question))return;await fn();});d.append(b);}return d;}
function options(id,data,label){const prev=$(id).value;$(id).replaceChildren(...data.map(x=>{const o=node('option',x[label]);o.value=x.id;return o;}));if(data.some(x=>x.id===prev))$(id).value=prev;}
const tenant=()=>$('tenant').value;
// Status shown as a coloured label plus optional detail text. Kinds map to the palette in admin.css.
function status(text,kind,detail){const d=node('span','','status');d.append(node('span',text,'pill '+kind));if(detail)d.append(node('span',detail,'mute'));return d;}
const DAY=86400000,KEY_MAX_DAYS=90;
const keyAge=x=>Math.floor((Date.now()-new Date(x.key_issued_at))/DAY);
// A pause in force (db/021.sql): set, and its end (if any) still ahead.
const pausedNow=x=>!!x.paused_at&&(!x.paused_until||new Date(x.paused_until)>Date.now());
function accountStatus(x){if(x.erased_at)return status('Erased','skipped',`${day(x.erased_at)} by ${x.erased_by}${x.erasure_reference?' · ref '+x.erasure_reference:''}`);if(x.revoked_at)return status('Revoked','fail',`${day(x.revoked_at)} by ${x.revoked_by}`);if(!x.consent_at)return status('Blocked','review','no consent record');if(pausedNow(x))return status('Paused','review',`${x.pause_reason} · by ${x.paused_by} ${ago(x.paused_at)} · ${x.paused_until?'resumes '+new Date(x.paused_until).toLocaleString():'no end set'}`);return isSandbox(x.tenant_id)?status('Test account','created','sandbox'):status('Unverified','created','APAD login not checked');}
function appStatus(x){if(x.revoked_at)return status('Revoked','fail',`${day(x.revoked_at)} by ${x.revoked_by}`);if(x.previous_key_until)return status('Rotating','review',`old key works until ${new Date(x.previous_key_until).toLocaleString()} · ${x.previous_key_last_used_at?'last used '+ago(x.previous_key_last_used_at):'not used since rotation'}`);if(keyAge(x)>KEY_MAX_DAYS)return status('Active','pass',`key ${keyAge(x)} days old: rotate`);return status('Active','pass');}
// personal_data: owner names and other fields marked personal in lookup results; needs lookup too.
const SCOPES=[['lookup','Lookup'],['prepare','Prepare'],['submit','Request submission'],['personal_data','Personal data']];
const scopeText=list=>SCOPES.filter(([v])=>list.includes(v)).map(([,l])=>l).join(', ');
// Unsaved grid edits: "accountId/appId" -> scopes. Cleared on save, discard, organisation change and sign-out.
let edits=new Map(),lastTenant='';
// An assignment works while active and before its end time (db/019.sql); housekeeping marks it ended later.
const liveGrant=x=>x.active&&(!x.expires_at||new Date(x.expires_at)>Date.now());
const endsSoon=x=>x.expires_at&&new Date(x.expires_at)-Date.now()<7*DAY;
const grantFind=(t,acc,app)=>state.grants.find(x=>x.tenant_id===t&&x.account_id===acc&&x.app_id===app);
const saved=(t,acc,app)=>{const g=grantFind(t,acc,app);return g&&liveGrant(g)?g.scopes:[];};
const same=(x,y)=>[...x].sort().join()===[...y].sort().join();
function updateBar(){const n=edits.size;$('matrixbar').classList.toggle('hide',!n);$('matrixcount').textContent=`${n} unsaved change${n===1?'':'s'}`;}
function renderMatrix(t,a,b){
 const accs=a.filter(x=>x.active&&x.consent_at),apps=b.filter(x=>x.active),write=canWrite();
 for(const k of [...edits.keys()]){const [acc,app]=k.split('/');if(!accs.some(x=>x.id===acc)||!apps.some(x=>x.id===app))edits.delete(k);}
 const empty=!accs.length?'Register an APAD account with consent to start assigning.':!apps.length?'Create an API client to start assigning.':'';
 $('matrixempty').textContent=empty;$('matrixempty').classList.toggle('hide',!empty);$('matrixhead').closest('table').classList.toggle('hide',!!empty);
 const hidden=[a.length-accs.length&&`${a.length-accs.length} APAD account${a.length-accs.length===1?'':'s'} (revoked or without consent)`,b.length-apps.length&&`${b.length-apps.length} revoked API client${b.length-apps.length===1?'':'s'}`].filter(Boolean);
 $('matrixhidden').textContent=hidden.length?'Not shown because they cannot be assigned: '+hidden.join(' and ')+'.':'';
 const head=node('tr');head.append(node('th','APAD account'),...apps.map(x=>node('th',x.name)));$('matrixhead').replaceChildren(head);
 $('matrixrows').replaceChildren(...accs.map(acc=>{const tr=node('tr');tr.append(node('th',acc.label));
  for(const app of apps){const k=acc.id+'/'+app.id,base=saved(t,acc.id,app.id),now=edits.get(k)||base,td=node('td','',edits.has(k)?'changed':'');
   const group=node('div','','scopes');group.setAttribute('role','group');group.setAttribute('aria-label',`${app.name} access to ${acc.label}`);
   for(const [value,text] of SCOPES){const over=!(app.max_scopes||[]).includes(value),l=node('label',null,over?'over':'');const c=node('input');c.type='checkbox';c.value=value;c.checked=now.includes(value);c.disabled=!write||over;if(over)l.title=`Not allowed for ${app.name} (its permission limit)`;
    c.onchange=()=>{const next=[...group.querySelectorAll('input:checked')].map(x=>x.value);if(same(next,base))edits.delete(k);else edits.set(k,next);td.classList.toggle('changed',edits.has(k));updateBar();};
    l.append(c,node('span',text));group.append(l);}
   td.append(group);{const g=grantFind(t,acc.id,app.id);if(g&&liveGrant(g)&&g.expires_at)td.append(node('span','until '+new Date(g.expires_at).toLocaleDateString(),endsSoon(g)?'until soon':'until'));}tr.append(td);}
  return tr;}));
 label($('matrixrows'));updateBar();}
// Sandbox organisations: a banner, and test accounts registered with a label only.
function renderSandbox(){const sb=isSandbox();$('sandboxbanner').classList.toggle('hide',!sb);$('workspace').classList.toggle('sandboxmode',sb);
 $('newaccounttitle').textContent=sb?'New test account':'New APAD account';$('newaccountgo').textContent=sb?'Create test account':'Register account';
 $('newaccountnote').textContent=sb?'A test account for the sandbox: a label only. It has no credentials and no account holder, and its sign-in is simulated.':'Use test credentials only. Registration stores encrypted credentials but does not log in to APAD.';
 for(const id of ['username','password','consent','consentref']){const el=$(id);el.required=!sb;(id==='username'||id==='password'?el.parentElement:el.closest('fieldset')).classList.toggle('hide',sb);}}
let portalInfo={adapter:'disabled',origins:[]};
const portalOn=()=>portalInfo.adapter!=='disabled';
// A sandbox organisation's work runs against the simulated portal, whatever the adapter.
const isSandbox=(t=tenant())=>!!state.tenants.find(x=>x.id===t)?.sandbox;
const workOn=()=>portalOn()||isSandbox();
const tenantLabel=x=>({...x,name:x.sandbox?x.name+' (sandbox)':x.name});
const sessionOf=(t,id)=>state.sessions?.find(x=>x.tenant_id===t&&x.account_id===id);
function sessionStatus(x,sess){if(!workOn())return status('Portal off','skipped');if(!sess)return status('No session','skipped');
 if(sess.status==='valid')return status(isSandbox()?'Signed in (simulated)':'Signed in','pass','checked '+new Date(sess.checked_at).toLocaleString());
 if(sess.status==='needs_reauth')return status('Sign-in needed','review',sess.checked_at?'since '+new Date(sess.checked_at).toLocaleString():'');
 return status('Not checked','created','saved '+day(sess.imported_at)+' by '+sess.imported_by);}
const JOB_ERROR={not_signed_in:'The portal asked for sign-in. A person must sign in again.',no_session:'No stored session.',account_not_active:'Account no longer active; job not run.',forbidden:'Not permitted at run time; job not run.','lease_expired: outcome unknown':'Worker stopped mid-job; outcome unknown. Not retried.',job_timeout:'Timed out.',invalid_result:'The portal page did not match the expected format, so nothing was returned. The adapter may need updating.',navigation_blocked:'The portal tried to send the browser to an address that is not approved. Stopped.',invalid_input:'The lookup input was not valid.',unknown_lookup:'This lookup is no longer available.',input_expired:'The input was deleted before the job ran.',account_revoked:'Account revoked; job cancelled.',portal_error:'The portal could not be reached or behaved unexpectedly.',rejected:'The portal refused it.',unreadable_response:'The portal answered in a way the adapter could not read.',integrity_check_failed:'The payload no longer matched what was approved. Not sent.',submissions_disabled:'Submissions are switched off. Not sent.',invalid_state:'Nothing to do: the submission had already moved on.'};
const JOB_TEXT={session_check:'Session check'},JOB_KIND={queued:['Queued','created'],running:['Running','created'],succeeded:['Succeeded','pass'],needs_reauth:['Sign-in needed','review'],failed:['Failed','fail'],cancelled:['Cancelled','skipped']};
function showReauth(t,x){$('reauthlabel').textContent=x.label;$('reauthcmd').textContent=`GATEWAY_URL=${location.origin} npm run reauth -- --tenant ${t} --account ${x.id}`;$('reauthhelp').classList.remove('hide');$('reauthhelp').scrollIntoView({block:'start'});}
// While portal jobs are queued or running, refresh every 2 seconds so results appear without reloading.
let jobTimer;function watchJobs(){clearTimeout(jobTimer);const gen=generation;if(batches.some(b=>b.status==='running')||state.jobs?.some(j=>j.tenant_id===tenant()&&['queued','running'].includes(j.status))||state.submissions?.some(x=>x.tenant_id===tenant()&&['approved','submitting'].includes(x.status)))jobTimer=setTimeout(()=>{if(gen===generation&&token)refresh().catch(()=>{});},2000);}
// Submissions. Approving needs a named user (the server refuses the bootstrap token) and sends the
// payload hash shown on screen, so an approval can only ever apply to what the person reviewed.
const SUB_KIND={draft:['Draft','skipped'],pending_approval:['Waiting for approval','review'],approved:['Approved, queued','created'],submitting:['Sending','created'],submitted:['Submitted','pass'],rejected:['Refused by portal','fail'],not_submitted:['Not sent','review'],uncertain:['Uncertain: checking portal','fail'],declined:['Declined','skipped'],cancelled:['Withdrawn','skipped']};
const SUB_ERROR={not_found_on_portal:'The portal has no record of it, so it was not sent.',confirmed_by_reconciliation:'Confirmed on the portal after an uncertain result.',not_signed_in:'The portal session had ended before sending. Nothing was sent.',worker_lost_before_submit:'The worker stopped before sending. Nothing was sent.',lease_expired:'The worker stopped while sending.',job_timeout:'The portal did not answer in time.',integrity_check_failed:'The stored payload did not match the approved hash. Nothing was sent.',cancelled_by_client:'Withdrawn by the API client.',account_revoked:'The APAD account was revoked.',declined:'Declined in the console.'};
let reviewing=null;
// A first approval waiting for its second (db/022.sql): it belongs to the current attempt only.
const firstOf=x=>x.first_approved_by&&x.first_approved_attempt===x.attempts&&['pending_approval','not_submitted'].includes(x.status)?x.first_approved_by:null;
function subStatus(x){const f=firstOf(x)||x.approvals?.firstBy;if(f)return status('Waiting for 2nd approval','review','1st by '+f+' '+ago(x.first_approved_at||x.approvals.firstAt));const [txt,kind]=SUB_KIND[x.status]||[x.status,'skipped'];return status(txt,kind,x.error?SUB_ERROR[x.error]||JOB_ERROR[x.error]||(x.status==='rejected'?'Portal reason: '+x.error:x.error):x.attempts>1?'attempt '+x.attempts:'');}
function renderSubmissions(t,a,b){
 const list=(state.submissions||[]).filter(x=>x.tenant_id===t);
 // Review is reading, so it is offered to every role (actions() hides buttons from viewers).
 rows('subrows',list.map(x=>{const btn=node('button','Review','btn');btn.type='button';btn.onclick=task(()=>openReview(t,x.id));return [new Date(x.created_at).toLocaleString(),a.find(y=>y.id===x.account_id)?.label||x.account_id,b.find(y=>y.id===x.app_id)?.name||x.app_id,x.type,subStatus(x),btn];}),portalOn()?'No submissions yet.':'The portal adapter is disabled, so API clients cannot prepare submissions.');
 if(reviewing&&reviewing.t===t)openReview(t,reviewing.id,false).catch(()=>{});
 renderRule(t);
}
// Two-person approval rule. Operators can turn it on or widen it; narrowing or turning it off needs an owner.
const ruleOf=x=>({twoPerson:!!x?.two_person,types:x?.two_person?[...(x.two_person_types||[])]:[]});
function ruleText(r){return r.twoPerson?(r.types.length?`Two people must approve ${r.types.join(', ')} submissions. Other types need one.`:'Two different people must approve every submission.'):'One person approves each submission.';}
function renderRule(t){
 const x=state.tenants.find(y=>y.id===t),r=ruleOf(x);
 $('ruleinfo').textContent=ruleText(r)+(x?.two_person_changed_by?` Last changed by ${x.two_person_changed_by} ${ago(x.two_person_changed_at)}.`:'');
 const known=[...new Set([...(isSandbox(t)?portalInfo.sandbox?.submissions:portalInfo.submissions)||[],...r.types])].sort();
 $('ruleon').checked=r.twoPerson;
 for(const i of document.querySelectorAll('input[name=rulescope]'))i.checked=i.value===(r.types.length?'some':'all');
 $('ruletypelist').replaceChildren(...known.map(k=>{const l=node('label'),i=node('input');i.type='checkbox';i.value=k;i.checked=r.types.includes(k);l.append(i,node('span',k));return l;}));
 if(!known.length)for(const i of document.querySelectorAll('input[name=rulescope]'))i.disabled=i.value==='some';
 ruleControls();
 $('ruleform').classList.toggle('hide',!canWrite());
 $('rulehelp').textContent=me?.role==='owner'?'':'You can turn the rule on or widen it. Narrowing it or turning it off needs a gateway owner.';
}
function ruleControls(){const on=$('ruleon').checked,some=document.querySelector('input[name=rulescope]:checked')?.value==='some';$('ruletypes').classList.toggle('hide',!on);$('ruletypelist').style.display=some?'':'none';}
$('ruleon').onchange=ruleControls;for(const i of document.querySelectorAll('input[name=rulescope]'))i.onchange=ruleControls;
$('ruleform').onsubmit=task(async e=>{e.preventDefault();const t=tenant(),on=$('ruleon').checked,some=document.querySelector('input[name=rulescope]:checked')?.value==='some';
 const types=on&&some?[...$('ruletypelist').querySelectorAll('input:checked')].map(i=>i.value):[];
 if(on&&some&&!types.length)throw Error('invalid_rule');
 const next={twoPerson:on,types},old=ruleOf(state.tenants.find(y=>y.id===t));
 if(old.twoPerson&&!on&&!confirm('Turn off two-person approval? One person will be able to approve and send submissions, including those already waiting for a second approval.'))return;
 const r=await request('/admin/approval-rule','PUT',{tenantId:t,...next});await refresh();msg(r.changed?'Approval rule saved: '+ruleText(r):'No change: the rule was already set like this.');});
// Recorded APAD authorisation (docs/LIVE.md): shown when the portal adapter needs one.
let auths={today:'',authorisations:[]};
const AUTH_STATUS={in_force:['In force','ok'],awaiting_confirmation:['Needs 2nd person','review'],not_started:['Not started','review'],ended:['Ended','skipped'],revoked:['Revoked','fail']};
function authStatus(x){const [text,kind]=AUTH_STATUS[x.status]||[x.status,'skipped'];
 const detail=x.status==='revoked'?`${day(x.revokedAt)} by ${x.revokedBy}: ${x.revokeReason}`:x.confirmedBy?`confirmed by ${x.confirmedBy} ${day(x.confirmedAt)}`:'';return status(text,kind,detail);}
function renderAuths(t){
 const show=!!portalInfo.needsAuthorisation&&!isSandbox(t);$('authcard').classList.toggle('hide',!show);if(!show)return;
 const list=auths.authorisations,live=list.filter(x=>x.status==='in_force');
 $('authinfo').textContent=(live.length?`Lookups covered: ${[...new Set(live.flatMap(x=>x.lookups))].join(', ')}.`:'No authorisation is in force: every APAD lookup for this organisation is refused.')+` Dates are Malaysia time (today ${auths.today}).`;
 rows('authrows',list.map(x=>{const acts=[];
   if(x.status==='awaiting_confirmation'&&me?.mfaAvailable&&x.recordedBy!==me.username)acts.push(['Confirm','primary',`Confirm APAD authorisation ${x.reference}? Lookups it covers will run for this organisation from ${x.validFrom} to ${x.validUntil}.`,async()=>{await request(`/admin/portal-authorisations/${x.id}/confirm`,'POST',{tenantId:t});await loadAuths();msg('Authorisation confirmed.');}]);
   if(x.status!=='revoked'&&x.status!=='ended')acts.push(['Revoke','danger',null,async()=>{const reason=prompt(`Why is authorisation ${x.reference} being revoked? Lookups it covers stop at once, including queued ones.`);if(reason===null)return;await request(`/admin/portal-authorisations/${x.id}/revoke`,'POST',{tenantId:t,reason});await loadAuths();msg('Authorisation revoked.');}]);
   const recorded=node('span',`${x.recordedBy} ${day(x.recordedAt)}`);if(x.note){recorded.append(node('br'),node('span',x.note,'mute'));}
   return [x.reference,x.lookups.join(', '),`${x.validFrom} to ${x.validUntil}`,recorded,authStatus(x),actions(acts)];}),'No authorisation recorded yet.');
 const canRecord=me?.role==='owner'&&!!me?.mfaAvailable;$('authnew').classList.toggle('hide',!canRecord);
 const types=portalInfo.lookups||[];$('authlookups').replaceChildren(...types.map(k=>{const l=node('label'),i=node('input');i.type='checkbox';i.value=k;i.checked=types.length===1;l.append(i,node('span',k));return l;}));
}
async function loadAuths(){const current=generation,t=tenant();if(!t||!portalInfo.needsAuthorisation||isSandbox(t)){renderAuths(t);return;}
 const x=await request('/admin/portal-authorisations?tenantId='+encodeURIComponent(t));if(current!==generation||!token||t!==tenant())return;auths=x;renderAuths(t);}
$('authform').onsubmit=task(async e=>{e.preventDefault();const t=tenant(),lookups=[...$('authlookups').querySelectorAll('input:checked')].map(i=>i.value);
 const body={tenantId:t,adapter:portalInfo.adapter,reference:$('authref').value.trim(),lookups,validFrom:$('authfrom').value,validUntil:$('authuntil').value};
 if($('authnote').value.trim())body.note=$('authnote').value.trim();
 await request('/admin/portal-authorisations','POST',body);$('authform').reset();$('authnew').open=false;await loadAuths();msg('Authorisation recorded. A second person must confirm it before lookups run.');});
async function openReview(t,id,scroll=true){
 const gen=generation,x=await request(`/admin/submissions/${id}?tenantId=${encodeURIComponent(t)}`);if(gen!==generation||!token)return;
 reviewing={t,id};const acc=state.accounts.find(y=>y.id===x.accountId),app=state.apps.find(y=>y.id===x.appId);
 $('subtitle').textContent='Review submission: '+x.type;
 const kv=[['Status',subStatus(x)],['APAD account',acc?.label||x.accountId],['API client',app?.name||x.appId],['Client reference',x.idempotencyKey],['Payload hash',x.payloadHash],['Created',new Date(x.createdAt).toLocaleString()],...(x.requestedAt?[['Requested',new Date(x.requestedAt).toLocaleString()]]:[]),...(x.approvals?.required===2?[['Approvals',x.approvals.firstBy?`1 of 2: ${x.approvals.firstBy}, ${new Date(x.approvals.firstAt).toLocaleString()}`:'0 of 2: two different people must approve']]:[]),...(x.approvedBy?[['Last approved by',x.approvedBy+', '+new Date(x.approvedAt).toLocaleString()]]:[]),['Attempts',String(x.attempts)],...(x.receipt?[['Portal receipt',Object.values(x.receipt).join(', ')]]:[])];
 $('subdetail').replaceChildren(...kv.flatMap(([k,v])=>{const dd=node('dd');if(v instanceof Node)dd.append(v);else dd.textContent=v;return [node('dt',k),dd];}));
 $('subpayloadtitle').textContent=({submitted:'Payload sent',submitting:'Payload being sent',uncertain:'Payload (whether the portal received it is being checked)',approved:'Payload approved for sending',rejected:'Payload refused by the portal'})[x.status]||'Payload to be sent';
 $('subpayload').textContent=x.payloadHidden?'(shown to operators and owners only)':x.payload?JSON.stringify(x.payload,null,2):x.contentPurged?'(removed under the data retention policy or an erasure request)':'(payload deleted)';
 const approvable=['pending_approval','not_submitted'].includes(x.status)&&!x.contentPurged,acts=[];let note='';
 if(approvable&&canWrite()){
  if(!me.mfaAvailable)note='Approval needs a named console user. The bootstrap token cannot approve.';
  else if(!portalInfo.submissionsEnabled&&!isSandbox())note='Submissions are switched off on this gateway (SUBMISSIONS_ENABLED is not true).';
  else if(x.approvals?.firstBy===me.username)note='You gave the first approval. A different operator or owner must give the second before it is sent.';
  else if(x.approvals?.required===2&&!x.approvals.firstBy)acts.push(['Give first approval','primary',`Approve this ${x.type} for "${acc?.label||'this account'}"?\n\n${JSON.stringify(x.payload,null,1)}\n\nPayload hash ${x.payloadHash.slice(0,16)}…\nNothing is sent until a different person gives the second approval.`,async()=>{await request('/admin/submissions/'+id+'/approve','POST',{tenantId:t,payloadHash:x.payloadHash});await refresh();msg('First approval recorded. A different person must give the second before it is sent.');}]);
  else acts.push([x.approvals?.firstBy?'Give second approval and send':x.status==='not_submitted'?'Approve again':'Approve and send','primary',`Send this ${x.type} for "${acc?.label||'this account'}" to the portal?\n\n${JSON.stringify(x.payload,null,1)}\n\nPayload hash ${x.payloadHash.slice(0,16)}…${x.approvals?.firstBy?`\nFirst approved by ${x.approvals.firstBy}.`:''}\nThis cannot be undone.`,async()=>{await request('/admin/submissions/'+id+'/approve','POST',{tenantId:t,payloadHash:x.payloadHash});await refresh();msg(isSandbox()?'Approved. The sandbox will act out sending it; nothing reaches the portal.':'Approved. The portal worker will send it.');}]);
  acts.push(['Decline','danger','Decline this submission? The API client will see it as declined.',async()=>{await request('/admin/submissions/'+id+'/decline','POST',{tenantId:t});await refresh();msg('Submission declined');}]);
 }
 if(x.status==='not_submitted'&&!note)note='Not sent. It is never resent automatically: approve again only if it should still be sent.';
 if(x.status==='uncertain'){note='The gateway could not confirm whether the portal received this, so it will not send it again. It searches the portal for it instead. Do not resend it by other means until this is resolved.';if(canWrite())acts.push(['Search portal again','',null,async()=>{await request('/admin/submissions/'+id+'/reconcile','POST',{tenantId:t});await refresh();msg('Portal search queued');}]);}
 if(!canWrite()&&approvable)note='Your role can view but not approve submissions.';
 $('subnote').textContent=note;
 const bar=actions(acts),close=node('button','Close','btn');close.type='button';close.onclick=()=>{reviewing=null;$('subreview').classList.add('hide');};bar.append(close);
 $('subactions').replaceChildren(...bar.childNodes);
 $('subreview').classList.remove('hide');if(scroll)$('subreview').scrollIntoView({block:'start'});
}
function attention(a,b,g){const live=g.filter(x=>x.active),items=[];
 const add=(text,tab,kind='review')=>items.push([text,tab,kind]);
 const plural=(n,one,many)=>n===1?one:many;
 const noConsent=a.filter(x=>!x.revoked_at&&!x.consent_at).length;if(noConsent)add(`${noConsent} APAD ${plural(noConsent,'account has','accounts have')} no consent record, so API clients cannot use ${plural(noConsent,'it','them')}. Register again with consent.`,'accounts');
 const old=b.filter(x=>x.active&&keyAge(x)>KEY_MAX_DAYS).length;if(old)add(`${old} API ${plural(old,'key is','keys are')} more than ${KEY_MAX_DAYS} days old. Rotate ${plural(old,'it','them')}.`,'clients');
 const idleAcc=a.filter(x=>x.active&&x.consent_at&&!live.some(y=>y.account_id===x.id)).length;if(idleAcc)add(`${idleAcc} APAD ${plural(idleAcc,'account is','accounts are')} not assigned to any API client.`,'assignments','created');
 const idleApp=b.filter(x=>x.active&&!live.some(y=>y.app_id===x.id)).length;if(idleApp)add(`${idleApp} API ${plural(idleApp,'client has','clients have')} no APAD accounts assigned.`,'assignments','created');
 const reauth=a.filter(x=>x.active&&sessionOf(x.tenant_id,x.id)?.status==='needs_reauth').length;if(workOn()&&reauth)add(`${reauth} APAD ${plural(reauth,'account needs','accounts need')} a person to sign in to the portal again.`,'accounts');
 const subs=(state.submissions||[]).filter(x=>x.tenant_id===tenant()),waiting=subs.filter(x=>x.status==='pending_approval').length,unsure=subs.filter(x=>x.status==='uncertain').length;
 if(waiting)add(`${waiting} ${plural(waiting,'submission is','submissions are')} waiting for approval.`,'submissions');
 if(unsure)add(`${unsure} ${plural(unsure,'submission has','submissions have')} an uncertain result. The gateway is checking the portal; do not send again by other means until it is resolved.`,'submissions','fail');
 const submit=live.filter(x=>x.scopes.includes('submit')).length;if(submit)add(`${submit} ${plural(submit,'assignment allows','assignments allow')} requesting submission. Check these are intended.`,'assignments','created');
 $('attention').replaceChildren(...(items.length?items.map(([text,tab,kind])=>{const li=node('li','',kind);li.append(node('span',text));const btn=node('button','Open','btn');btn.type='button';btn.onclick=()=>showTab(tab);li.append(btn);return li;}):[node('li','Nothing needs attention.','ok')]));}
let ready=null;
// ---- Webhooks. The signing secret is shown once, when issued or rotated. ----
let hookApp=null;
function hookStatus(x){if(!x.webhook_url)return status('None','created');let host='';try{host=new URL(x.webhook_url).host;}catch{}return status('On','pass',host+(x.webhook_previous_until&&new Date(x.webhook_previous_until)>new Date()?' · rotating secret':''));}
function closeHook(){hookApp=null;$('hookcard').classList.add('hide');clearHookSecret();}
function clearHookSecret(){$('hooksecret').textContent='';$('hooksecretbox').classList.add('hide');}
function showHookSecret(text,value){$('hooksecretnote').textContent=text;$('hooksecret').textContent=value;$('hooksecretbox').classList.remove('hide');}
const HOOK_EVENTS={'submission.updated':'Submission status','lookup.finished':'Lookup finished','batch.finished':'Bulk lookup ended','webhook.test':'Test'};
const HOOK_STATUS={pending:['Retrying','review'],delivered:['Delivered','pass'],failed:['Failed','fail']};
async function openHook(x,{scroll=true}={}){const current=generation,t=tenant();const w=await request('/admin/apps/'+x.id+'/webhook?tenantId='+encodeURIComponent(t));if(current!==generation||tenant()!==t)return;
 if(hookApp?.id!==x.id)clearHookSecret();hookApp=x;$('hookname').textContent=x.name;$('hookurl').value=w.url||'';$('hookform').classList.toggle('hide',!canWrite()||!x.active);
 const info=[['Status',w.url?'Sending notices':'Not set up'],['Secret issued',w.secretIssuedAt?new Date(w.secretIssuedAt).toLocaleString():'—']];if(w.previousSecretValidUntil)info.push(['Previous secret',`Also signs until ${new Date(w.previousSecretValidUntil).toLocaleString()}`]);
 $('hookinfo').replaceChildren(...info.flatMap(([k,v])=>[node('dt',k),node('dd',v)]));
 const reopen=()=>openHook(hookApp,{scroll:false});
 $('hookactions').replaceChildren(w.url&&x.active?actions([
  ['Send test','',null,async()=>{await request('/admin/apps/'+x.id+'/webhook/test','POST',{tenantId:t});msg('Test notice queued');setTimeout(()=>{if(hookApp?.id===x.id)reopen().catch(()=>{});},1500);}],
  ['Rotate secret','',`Issue a new signing secret for "${x.name}"? For 24 hours notices carry signatures with both the old and new secret, so the client can switch over.`,async()=>{const r=await request('/admin/apps/'+x.id+'/webhook/rotate','POST',{tenantId:t});showHookSecret('New signing secret. Copy it now to the client; it will not be shown again. The old secret keeps working until '+new Date(r.previousSecretValidUntil).toLocaleString()+'.',r.secret);await refresh();await reopen();msg('Signing secret rotated');}],
  ...(w.deliveries.some(d=>d.status==='failed')?[['Re-send failed (7 days)','',`Send again every notice to "${x.name}" that failed in the last 7 days? Each gets a fresh set of attempts.`,async()=>{const r=await request('/admin/apps/'+x.id+'/webhook/replay','POST',{tenantId:t,since:new Date(Date.now()-7*86400e3).toISOString()});await reopen();setTimeout(()=>{if(hookApp?.id===x.id)reopen().catch(()=>{});},1500);msg(r.queued?`${r.queued} notice${r.queued===1?'':'s'} queued again${r.more?' (more remain: press again)':''}`:'No failed notices in the last 7 days');}]]:[]),
  ['Remove','danger',`Stop sending notices to "${x.name}"? Pending notices are dropped and both secrets are deleted.`,async()=>{await request('/admin/apps/'+x.id+'/webhook/remove','POST',{tenantId:t});clearHookSecret();await refresh();await reopen();msg('Webhook removed');}]]):node('span'));
 rows('hookrows',w.deliveries.map(d=>{const [txt,kind]=d.status==='pending'&&d.replays&&!d.attempts?['Queued again','review']:HOOK_STATUS[d.status]||[d.status,'created'];return [new Date(d.createdAt).toLocaleString(),HOOK_EVENTS[d.event]||d.event,status(txt,kind),d.replays?(()=>{const e=node('span','','status');e.append(node('span',String(d.attempts)),node('span','re-sent '+d.replays+'×','mute'));return e;})():String(d.attempts),d.status==='delivered'?'HTTP '+d.lastStatus:d.lastError?(d.lastError.startsWith('http_')?'HTTP '+d.lastError.slice(5):d.lastError.replace(/_/g,' '))+(d.nextAttemptAt?' · next try '+new Date(d.nextAttemptAt).toLocaleTimeString():''):'Waiting',w.url&&x.active&&d.status!=='pending'?actions([['Re-send','',null,async()=>{await request('/admin/apps/'+x.id+'/webhook/deliveries/'+d.id+'/replay','POST',{tenantId:t});msg('Notice queued again');await reopen();setTimeout(()=>{if(hookApp?.id===x.id)reopen().catch(()=>{});},1500);}]]):''];}),'No notices sent yet.');
 $('hookcard').classList.remove('hide');if(scroll)$('hookcard').scrollIntoView({block:'start'});}

// ---- Audit log search: filters, pages of 50 with "Older records", CSV export with the chain check. ----
let audEntries=[],audNext=null,audFacets={actors:[],actions:[]};
const audGateway=()=>me?.role==='owner'&&$('auditscope').value==='gateway';
function audParams(){const q=new URLSearchParams({tenantId:audGateway()?'gateway':tenant()});
 for(const [k,id] of [['actor','auditactor'],['action','auditaction'],['subject','auditsubject'],['text','audittext'],['from','auditfrom'],['to','auditto']]){const v=$(id).value.trim();if(v)q.set(k,v);}return q;}
// Names in place of ids: clients, accounts and organisations as they are named now.
function audNames(){const m={};for(const x of state.apps)m[x.id]=x.name;for(const x of state.accounts)m[x.id]=x.label;for(const x of state.tenants)m[x.id]=x.name;return m;}
const UUIDS=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
function audWho(a,names){if(a.startsWith('app:')){const n=names[a.slice(4)];return n?'Client '+n:'Client '+a.slice(4,12)+'…';}return a;}
function audTarget(text,names){const e=node('span','','status');e.append(node('span',text.replace(UUIDS,id=>names[id.toLowerCase()]?'“'+names[id.toLowerCase()]+'”':id.slice(0,8)+'…')));e.title=text;return e;}
function audFilters(){const keep=id=>$(id).value,t=tenant();
 const sel=(id,first,items)=>{const v=keep(id);const el=$(id);el.replaceChildren(node('option',first));el.firstChild.value='';for(const [value,label] of items){const o=node('option',label);o.value=value;el.append(o);}if([...el.options].some(o=>o.value===v))el.value=v;};
 const names=audNames();
 sel('auditactor','Anyone',audFacets.actors.map(a=>[a,audWho(a,names)]));
 const groups=[...new Set(audFacets.actions.map(a=>a.split('.')[0]))].filter(g=>audFacets.actions.filter(a=>a.startsWith(g+'.')).length>1);
 sel('auditaction','Any action',[...groups.map(g=>[g+'.','All '+g+' actions']),...audFacets.actions.map(a=>[a,a])]);
 sel('auditsubject','Anything',audGateway()?[]:[...state.apps.filter(x=>x.tenant_id===t).map(x=>[x.id,'Client: '+x.name]),...state.accounts.filter(x=>x.tenant_id===t).map(x=>[x.id,'Account: '+x.label])]);}
function renderAudit(){const names=audNames(),filtered=[...audParams().keys()].length>1;
 rows('auditrows',audEntries.map(e=>[new Date(e.at).toLocaleString(),audWho(e.actor,names),e.action,audTarget(e.target,names)]),filtered?'No records match these filters.':'No records yet.');
 $('auditmore').classList.toggle('hide',!audNext);$('auditnote').textContent=audEntries.length?`Showing ${audEntries.length} record${audEntries.length===1?'':'s'}${audNext?'; more are older':''}.`:'';}
async function loadAudit({more=false,facets=false}={}){const current=generation,t=tenant();if(!t&&!audGateway())return;
 $('auditscopebox').classList.toggle('hide',me?.role!=='owner');
 if(facets||!more){const scope=audGateway()?'gateway':t;const f=await request('/admin/audit/facets?tenantId='+encodeURIComponent(scope));if(current!==generation||tenant()!==t)return;audFacets=f;audFilters();}
 const q=audParams();q.set('limit','50');if(more&&audNext)q.set('before',audNext);
 const r=await request('/admin/audit?'+q);if(current!==generation||tenant()!==t)return;
 audEntries=more?audEntries.concat(r.entries):r.entries;audNext=r.next;renderAudit();}
function resetAudit(){audEntries=[];audNext=null;audFacets={actors:[],actions:[]};$('auditrows').replaceChildren();$('auditnote').textContent='';$('auditmore').classList.add('hide');$('auditform').reset();}
// The export needs the session token in a header, so it is fetched and saved from memory, never put in a URL.
async function downloadAudit(){const q=audParams();
 const r=await fetch('/admin/audit.csv?'+q,{cache:'no-store',headers:{Authorization:'Bearer '+token}});
 if(!r.ok){const d=await r.json().catch(()=>({}));if(r.status===401)logout();if(d.error==='too_many_records')throw Error(`More than ${d.max.toLocaleString()} records match. Narrow the dates or filters and download again.`);throw Error(d.error||'Request failed');}
 const n=Number(r.headers.get('x-getapad-audit-records')),bad=Number(r.headers.get('x-getapad-audit-mismatched')),chain=r.headers.get('x-getapad-audit-chain')||'';
 const name=(/filename="([^"]+)"/.exec(r.headers.get('content-disposition')||'')||[])[1]||'audit.csv';
 const url=URL.createObjectURL(await r.blob()),link=node('a');link.href=url;link.download=name;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);
 const what=`${n.toLocaleString()} record${n===1?'':'s'} exported`;
 if(chain==='intact'&&!bad)msg(what+'. Hash chain intact.');else msg(what+'. '+(bad?`${bad} record${bad===1?' does':'s do'} not match ${bad===1?'its':'their'} hash. `:'')+(chain.startsWith('broken')?`The hash chain is broken at record ${chain.slice(7)}. `:'')+'Tell the gateway owner.','error');
 loadAudit().catch(()=>{});}

// ---- Personal data access log: who was sent personal data, paged with "Older entries". ----
let pdEntries=[],pdNext=null,pdQuery=null;
const PD_VIA={job:'Single lookup',batch_items:'Bulk lookup',batch_csv:'Bulk lookup CSV'};
const FIELD_NAMES={ownerName:"Owner's name",'*':'Whole result'};
function renderReleases(){const apps=Object.fromEntries(state.apps.map(x=>[x.id,x.name])),accs=Object.fromEntries(state.accounts.map(x=>[x.id,x.label]));
 rows('pdrows',pdEntries.map(e=>{const how=node('span','','status');how.append(node('span',PD_VIA[e.via]||e.via));if(e.itemIndex!==null&&e.itemIndex!==undefined)how.append(node('span','item '+(e.itemIndex+1),'mute'));
  return [new Date(e.at).toLocaleString(),apps[e.appId]||e.appId,accs[e.accountId]||e.accountId,e.type,e.fields.map(f=>FIELD_NAMES[f]||f).join(', '),how,node('span',e.jobId||'','mute')];}),
  pdQuery?.plate?'No client has been sent personal data for this plate.':'No personal data has been sent to API clients.');
 $('pdmore').classList.toggle('hide',!pdNext);}
const pdFilters=()=>{const q={};if($('pdapp').value)q.appId=$('pdapp').value;if($('pdaccount').value)q.accountId=$('pdaccount').value;const plate=$('pdplate').value.trim();if(plate&&canWrite())q.plate=plate;return q;};
async function loadReleases({more=false}={}){const current=generation,t=tenant();if(!t)return;
 if(!more){options('pdapp',[{id:'',name:'All clients'},...state.apps.filter(x=>x.tenant_id===t)],'name');options('pdaccount',[{id:'',label:'All accounts'},...state.accounts.filter(x=>x.tenant_id===t)],'label');
  // Searching by plate and exporting are for operators and owners.
  $('pdplatepair').classList.toggle('hide',!canWrite());$('pdexport').classList.toggle('hide',!canWrite());pdQuery=pdFilters();}
 const q={...pdQuery,limit:50,...(more&&pdNext?{before:pdNext}:{})};
 // A plate goes in the body of a POST, never in a URL.
 const r=q.plate?await request('/admin/personal-data-log/search','POST',{tenantId:t,...q}):await request('/admin/personal-data-log?'+new URLSearchParams({tenantId:t,...q}));
 if(current!==generation||tenant()!==t)return;
 pdEntries=more?pdEntries.concat(r.releases):r.releases;pdNext=r.next;
 $('pdfilter').textContent=pdQuery.plate?`Showing entries for plate ${pdQuery.plate.toUpperCase().replace(/[\s-]/g,'')}.`:'';$('pdfilter').classList.toggle('hide',!pdQuery.plate);renderReleases();}
// ---- API request log: one organisation's entries, newest first, paged with "Older requests". ----
let reqEntries=[],reqNext=null;
const REQ_ERRORS={ip_not_allowed:'address not allowed',rate_limited:'rate limited',quota_exceeded:'quota used up',forbidden:'no permission',unauthorized:'key not valid',not_found:'not found',invalid_request:'invalid request',portal_adapter_not_enabled:'portal not connected'};
function renderRequests(){const names=Object.fromEntries(state.apps.map(x=>[x.id,x.name]));
 rows('reqrows',reqEntries.map(e=>{const kind=e.status>=500?'fail':e.status>=400?'review':'pass',req=node('span','','status');req.append(node('span',e.method+' '+e.route));if(e.resourceId)req.append(node('span',e.resourceId,'mute'));
  return [new Date(e.at).toLocaleString(),names[e.appId]||e.appId,req,status(String(e.status),kind,e.error?(REQ_ERRORS[e.error]||e.error.replace(/_/g,' ')):''),e.address||'',e.key==='previous'?status('Old key','review'):'Current',e.durationMs+' ms'];}),
  $('reqoutcome').value==='errors'?'No failed requests in the log.':'No requests in the log yet.');
 $('reqmore').classList.toggle('hide',!reqNext);}
async function loadRequests({more=false}={}){const current=generation,t=tenant();if(!t)return;
 if(!more){options('reqapp',[{id:'',name:'All clients'},...state.apps.filter(x=>x.tenant_id===t)],'name');}
 const q=new URLSearchParams({tenantId:t,outcome:$('reqoutcome').value,limit:'50'});if($('reqapp').value)q.set('appId',$('reqapp').value);if(more&&reqNext)q.set('before',reqNext);
 const r=await request('/admin/requests?'+q);if(current!==generation||tenant()!==t)return;
 reqEntries=more?reqEntries.concat(r.requests):r.requests;reqNext=r.next;renderRequests();}

// ---- Per-client permission limit. Lowering it reduces the client's assignments at once. ----
let limApp=null;
const limitText=x=>{const m=x.max_scopes||[];return m.length===SCOPES.length?status('No limit','created'):status(scopeText(m)+' only','pass');};
// ---- Pausing an account (db/021.sql). ----
let pauseAcc=null;
function closePause(){pauseAcc=null;$('pausecard').classList.add('hide');}
function openPause(x){pauseAcc=x;$('pausename').textContent=x.label;const on=pausedNow(x);
 $('pauseinfo').replaceChildren(...(on?[['Paused',`${new Date(x.paused_at).toLocaleString()} by ${x.paused_by}`],['Resumes',x.paused_until?new Date(x.paused_until).toLocaleString():'By hand']]:[]).flatMap(([k,v])=>[node('dt',k),node('dd',v)]));
 $('pausereason').value=on?x.pause_reason:'';$('pauseuntil').value=on&&x.paused_until?localInput(x.paused_until):'';$('pauseuntil').min=localInput(Date.now()+10*60e3);
 $('pausego').textContent=on?'Save changes':'Pause account';
 $('pausecard').classList.remove('hide');$('pausecard').scrollIntoView({block:'start'});$('pausereason').focus();}
// ---- Assignment end dates (db/019.sql). ----
let endGrant=null;
function closeEnd(){endGrant=null;$('endcard').classList.add('hide');}
const localInput=d=>{const x=new Date(d);x.setMinutes(x.getMinutes()-x.getTimezoneOffset());return x.toISOString().slice(0,16);};
function openEnd(x,names){endGrant=x;$('endname').textContent=names;
 $('endinfo').replaceChildren(...[['Permissions',scopeText(x.scopes)],['Ends',x.expires_at?new Date(x.expires_at).toLocaleString():'No end date']].flatMap(([k,v])=>[node('dt',k),node('dd',v)]));
 $('endat').value=localInput(x.expires_at||Date.now()+30*DAY);$('endat').min=localInput(Date.now()+5*60e3);$('endclear').classList.toggle('hide',!x.expires_at);
 for(const el of $('endform').querySelectorAll('input,button.primary,#endclear'))el.disabled=!canWrite();
 $('endcard').classList.remove('hide');$('endcard').scrollIntoView({block:'start'});}
async function saveEnd(expiresAt){const x=endGrant;if(!x)return;
 try{await request('/admin/grants','PUT',{tenantId:x.tenant_id,accountId:x.account_id,appId:x.app_id,permissions:x.scopes,active:true,expiresAt});}
 catch(e){if(e.message==='invalid_expiry')throw Error('Choose a time at least a few minutes from now and no more than 3 years ahead.');throw e;}
 closeEnd();await refresh();msg(expiresAt?'Assignment ends '+new Date(expiresAt).toLocaleString():'End date removed: the assignment has no end');}
function closeLimit(){limApp=null;$('limcard').classList.add('hide');}
function openLimit(x){limApp=x;$('limname').textContent=x.name;for(const c of $('limscopes').querySelectorAll('input')){c.checked=(x.max_scopes||[]).includes(c.value);c.disabled=!canWrite();}
 $('limform').querySelector('button.primary').classList.toggle('hide',!canWrite());$('limcard').classList.remove('hide');$('limcard').scrollIntoView({block:'start'});}
const checkedIn=id=>[...$(id).querySelectorAll('input:checked')].map(c=>c.value);

// ---- Key rotation, optionally with an overlap during which the old key keeps working. ----
let rotApp=null;
const keyUse=x=>{const d=node('span','','status');d.append(node('span',day(x.key_issued_at)));if(x.active)d.append(node('span',x.key_last_used_at?'used '+ago(x.key_last_used_at):'not used yet','mute'));return d;};
function closeRotate(){rotApp=null;$('rotcard').classList.add('hide');}
function openRotate(x){rotApp=x;$('rotname').textContent=x.name;$('rotoverlap').value='24';$('rotcard').classList.remove('hide');$('rotcard').scrollIntoView({block:'start'});}

// ---- IP allowlists. An empty list lets the key be used from any address. ----
let ipApp=null;
function ipStatus(x){const n=x.allowed_ip_count||0;return n?status(n+' allowed','pass'):status('Any','created');}
function closeIps(){ipApp=null;$('ipcard').classList.add('hide');$('ipranges').value='';}
async function openIps(x,{scroll=true}={}){const current=generation,t=tenant();const w=await request('/admin/apps/'+x.id+'/ip-allowlist?tenantId='+encodeURIComponent(t));if(current!==generation||tenant()!==t)return;
 ipApp={...x,ranges:w.ranges};$('ipname').textContent=x.name;$('ipranges').value=w.ranges.map(r=>/\/(32|128)$/.test(r)?r.replace(/\/(32|128)$/,''):r).join('\n');$('ipform').classList.toggle('hide',!canWrite()||!x.active);
 $('ipinfo').replaceChildren(node('dt','Key works from'),node('dd',w.ranges.length?w.ranges.length+(w.ranges.length===1?' address or range':' addresses or ranges'):'Any address (no restriction)'));
 rows('iprows',w.refusals.map(f=>[f.address,new Date(f.lastAt).toLocaleString(),new Date(f.firstAt).toLocaleString(),String(f.count)]),'None refused.');
 $('ipcard').classList.remove('hide');if(scroll)$('ipcard').scrollIntoView({block:'start'});}

let ops=null;
const ago=d=>{const s=Math.round((Date.now()-new Date(d))/1000);return s<10?'just now':s<60?s+' s ago':s<3600?Math.round(s/60)+' min ago':Math.round(s/3600)+' h ago';};
function renderSystem(){const rows=[['Database',ready===null?'Checking…':ready?'Connected':'Not reachable'],['APAD portal',portalInfo.adapter==='disabled'?'Not connected (portal adapter disabled)':portalInfo.adapter==='fixture'?'Test fixture portal only ('+portalInfo.origins.join(', ')+')':portalInfo.adapter],['Signed in as',me?`${me.username} (${me.role})`:'']];
 if(ops){const live=ops.workers.filter(w=>w.live);rows.splice(2,0,['Portal worker',live.length?`${live.length} running · seen ${ago(live[0].seenAt)}`:ops.workers.length?`Not seen since ${ago(ops.workers[0].seenAt)}`:portalOn()?'Not running':'Not needed (adapter disabled)'],['Job queue',`${ops.queue.queued} waiting, ${ops.queue.running} running`+(ops.queue.oldestQueuedSeconds>60?` · oldest ${Math.round(ops.queue.oldestQueuedSeconds/60)} min`:'')],['Webhook notices',`${ops.webhooks.pending} retrying · ${ops.webhooks.failed24h} failed in 24 h`]);
  if(ops.vault)rows.push(['Vault key',ops.vault.currentKeyId+(ops.vault.valuesOnOldKeys?` · ${ops.vault.valuesOnOldKeys} values still on an old key: run npm run rotate-vault-key`:' · all values current')]);}$('system').replaceChildren(...rows.flatMap(([k,v])=>[node('dt',k),node('dd',v)]));}
function render(){options('tenant',state.tenants.map(tenantLabel),'name');options('usertenant',state.tenants.map(tenantLabel),'name');const t=tenant(),a=state.accounts.filter(x=>x.tenant_id===t),b=state.apps.filter(x=>x.tenant_id===t),g=state.grants.filter(x=>x.tenant_id===t);lastTenant=t;
renderSandbox();
rows('accountrows',a.map(x=>{const sess=sessionOf(t,x.id),usable=workOn()&&x.active&&x.consent_at;return [x.label,x.id,x.consent_at?`${x.consent_reference??'Reference erased'} (${x.consent_by}, ${day(x.consent_at)})`:'Not recorded',accountStatus(x),x.revoked_at?'':sessionStatus(x,sess),x.revoked_at?(x.erased_at?'':actions([['Erase data','danger',null,async()=>eraseAccount(t,x)]])):actions([...(usable&&sess?[['Check session','',null,async()=>{await request('/admin/accounts/'+x.id+'/session/check','POST',{tenantId:t});await refresh();msg('Session check queued');}]]:[]),...(usable?[['Sign in again','',null,async()=>{if(!isSandbox())return showReauth(t,x);await request('/admin/accounts/'+x.id+'/sandbox/sign-in','POST',{tenantId:t});await refresh();msg('Test account signed in (simulated)');}]]:[]),...(sess?[['Clear session','',`Delete the stored portal session for "${x.label}"? A person will need to sign in again before it can be used.`,async()=>{await request('/admin/accounts/'+x.id+'/session/clear','POST',{tenantId:t});await refresh();msg('Portal session deleted');}]]:[]),...(x.active&&x.consent_at?(pausedNow(x)?[['Change pause','',null,async()=>openPause(x)],['Resume','',`Resume "${x.label}"? Clients can use it again and waiting jobs start.`,async()=>{await request('/admin/accounts/'+x.id+'/resume','POST',{tenantId:t});await refresh();msg('Account resumed: waiting jobs will start');}]]:[['Pause','',null,async()=>openPause(x)]]):[]),['Revoke','danger',`Revoke "${x.label}"? Its stored APAD credentials are deleted and every assignment ends. This cannot be undone.`,async()=>{await request('/admin/accounts/'+x.id+'/revoke','POST',{tenantId:t});await refresh();msg('Account revoked and credentials deleted');}]])];}),'No APAD accounts yet.');
rows('jobrows',(state.jobs||[]).filter(j=>j.tenant_id===t).map(j=>{const [txt,kind]=JOB_KIND[j.status]||[j.status,'skipped'];return [new Date(j.created_at).toLocaleString(),a.find(x=>x.id===j.account_id)?.label||j.account_id,j.kind==='lookup'?'Lookup ('+j.lookup+') by '+(b.find(x=>x.id===j.app_id)?.name||'API client'):j.kind==='submit'?'Submission':j.kind==='reconcile'?'Search portal for uncertain submission':JOB_TEXT[j.kind]||j.kind,status(txt,kind),(j.error?JOB_ERROR[j.error]||JOB_ERROR[j.error.split(':')[0]]||'Error: '+j.error:'')||(j.finished_at?'Finished '+new Date(j.finished_at).toLocaleTimeString():'')];}),portalOn()?'No portal jobs yet.':'The portal adapter is disabled, so no portal jobs run.');
rows('approws',b.map(x=>[x.name,x.id,keyUse(x),appStatus(x),x.active?limitText(x):'',hookStatus(x),x.active?ipStatus(x):'',x.active?actions([['Webhook','',null,async()=>openHook(x)],['Addresses','',null,async()=>openIps(x)],['Rotate key','',null,async()=>openRotate(x)],['Limit','',null,async()=>openLimit(x)],...(x.previous_key_until?[['End old key','danger',`End the old key of "${x.name}" now? ${x.previous_key_last_used_at?'It was last used '+ago(x.previous_key_last_used_at)+'. ':''}Requests with it are refused from now on.`,async()=>{await request('/admin/apps/'+x.id+'/end-previous-key','POST',{tenantId:t});await refresh();msg('Old key ended; only the new key works');}]]:[]),['Revoke','danger',`Revoke "${x.name}"? Its key stops working and it cannot be re-enabled.`,async()=>{await request('/admin/apps/'+x.id+'/revoke','POST',{tenantId:t});await refresh();msg('API client revoked');}]]):'']),'No API clients yet.');
rows('grantrows',g.map(x=>{const live=liveGrant(x),acc=a.find(y=>y.id===x.account_id),app=b.find(y=>y.id===x.app_id),names=`${acc?.label||x.account_id} → ${app?.name||x.app_id}`;
 const st=live?(x.expires_at?status(endsSoon(x)?'Ends soon':'Active',endsSoon(x)?'review':'pass','until '+new Date(x.expires_at).toLocaleString()):status('Active','pass')):x.expires_at&&(x.expired_at||new Date(x.expires_at)<=Date.now())?status('Ended','skipped','end date '+new Date(x.expires_at).toLocaleString()):status('Ended','skipped');
 return [acc?.label||x.account_id,app?.name||x.app_id,live?scopeText(x.scopes):'',st,live&&acc?.active&&app?.active?actions([['End date','',null,async()=>openEnd(x,names)]]):''];}),'No assignments yet.');

const live=g.filter(x=>x.active);
$('stats').replaceChildren(...[['APAD accounts in use',a.filter(x=>x.active&&x.consent_at).length],['Active API clients',b.filter(x=>x.active).length],['Active assignments',live.length]].map(([label,n])=>{const d=node('div','','stat');d.append(node('b',n),node('span',label,'mute'));return d;}));
renderSubmissions(t,a,b);renderMatrix(t,a,b);attention(a,b,g);renderSystem();watchJobs();}
// Bulk lookups: progress only, never inputs or results.
const BATCH_KIND={running:['Running','created'],finished:['Finished','pass'],cancelled:['Cancelled','skipped'],stopped:['Stopped','review']};
const STOP_TEXT={quota_exceeded:'a monthly quota ran out',forbidden:'the client lost lookup access',account_not_active:'the account is no longer active',needs_reauth:'the portal session needs a new sign-in',no_session:'no stored portal session',unknown_lookup:'the lookup is no longer available'};
// Running: how far it has got. Ended: what happened to its items.
function batchProgress(b){const c=b.counts||{},parts=[['succeeded','succeeded'],['failed','failed'],['needs_reauth','needed sign-in'],['cancelled','cancelled'],['skipped','skipped']].filter(([k])=>c[k]).map(([k,t])=>`${num(c[k])} ${t}`);
 if(b.status!=='running')return parts.join(' · ')||'No items ran';
 const done=['succeeded','failed','needs_reauth','cancelled','skipped'].reduce((n,k)=>n+(c[k]||0),0);return [`${num(done)} of ${num(b.total)} done`,...parts.slice(1)].join(' · ');}
async function loadBatches(){const current=generation,t=tenant();if(!t)return;const list=await request('/admin/batches?tenantId='+encodeURIComponent(t));if(current!==generation||!token||t!==tenant())return;batches=list;
 rows('batchrows',batches.map(b=>{const [txt,kind]=BATCH_KIND[b.status]||[b.status,'skipped'];
  const detail=b.status==='stopped'?'because '+(STOP_TEXT[b.stopReason]||b.stopReason):b.status==='cancelled'?'by '+(b.cancelledBy?.startsWith('app:')?'the API client':b.cancelledBy):b.finishedAt?new Date(b.finishedAt).toLocaleString():'';
  return [new Date(b.createdAt).toLocaleString(),b.accountLabel,b.appName,b.type,batchProgress(b),status(txt,kind,detail),b.status==='running'?actions([['Cancel','danger',`Cancel this bulk lookup of ${b.total} items? Items not yet started will not run.`,async()=>{await request('/admin/batches/'+b.id+'/cancel','POST',{tenantId:t});await loadBatches();msg('Bulk lookup cancelled');}]]):''];}),'No bulk lookups yet.');
 watchJobs();}
// Data retention: this organisation's periods (blank = gateway default) and the last purge.
const RETENTION=[['jobDataHours','Lookup inputs and results','hours'],['submissionContentDays','Submission payloads and receipts','days'],['batchDays','Ended bulk lookups','days'],['webhookDays','Webhook delivery records','days'],['requestLogDays','API request log','days'],['personalDataLogDays','Personal data access log','days']];
const PURGED={jobData:'lookup results',submissionContent:'submission payloads',batches:'bulk lookups',webhookDeliveries:'webhook records',requestLog:'request log entries',personalDataLog:'personal data access log entries'};
async function loadRetention(){const current=generation,t=tenant();if(!t)return;const r=await request('/admin/retention?tenantId='+encodeURIComponent(t));if(current!==generation||!token||t!==tenant())return;
 for(const [k,,unit] of RETENTION){const i=$('ret-'+k);i.value=r.overrides[k]??'';i.placeholder=`Default: ${r.defaults[k]} ${unit}`;i.disabled=!canWrite();}
 $('retentionactions').classList.toggle('hide',!canWrite());
 const last=r.lastPurge?Object.entries(PURGED).filter(([k])=>r.lastPurge[k]).map(([k,t])=>`${num(r.lastPurge[k])} ${t}`).join(', '):'';
 $('retentionlast').textContent=(r.updatedBy?`Changed by ${r.updatedBy}, ${new Date(r.updatedAt).toLocaleString()}. `:'Using the gateway defaults. ')+(r.lastPurgeAt?`Last removal ${new Date(r.lastPurgeAt).toLocaleString()}: ${last}.`:'Nothing has been removed yet.');}
async function eraseAccount(t,x){
 const ref=prompt(`Erase the data stored for "${x.label}"?\n\nThis removes its lookup inputs and results, submission payloads and receipts, bulk lookups and portal session, and replaces its name. Records of what was done (statuses, hashes, approvals, usage and the audit log) stay. It cannot be undone.\n\nEnter the erasure request's reference (for example a ticket number; no personal data):`);
 if(ref===null)return;const r=await request('/admin/accounts/'+x.id+'/erase','POST',{tenantId:t,reference:ref});await refresh();
 msg(`Account data erased: ${Object.entries({jobData:'lookup results',submissionContent:'submission payloads',batches:'bulk lookups',portalSession:'portal session'}).map(([k,s])=>`${num(r.counts[k])} ${s}`).join(', ')}.`);}
// ---- Alerts (checked by the gateway every minute) and where their notices go. ----
const SEVERITY={critical:['Critical','fail'],warning:['Warning','review'],info:['Info','created']};
const TAB_NAME={accounts:'APAD accounts',submissions:'Submissions',activity:'Activity',clients:'API clients',assignments:'Assignments',usage:'Usage',overview:'Overview'};
const EVENT_ALERTS=['batch_stopped'];
function alertItem(a,t){const [txt,kind]=SEVERITY[a.severity]||[a.severity,'created'],li=node('li','',a.status==='open'?kind:'ok'),m=node('span','','msg');
 const head=node('span','','status');head.append(node('span',a.status==='open'?txt:'Resolved','pill '+(a.status==='open'?kind:'pass')));if(a.scope==='gateway')head.append(node('span','Whole gateway','mute'));m.append(head,node('span',a.message));
 const when=a.status==='open'?`Since ${new Date(a.openedAt).toLocaleString()}`+(a.acknowledgedBy&&!EVENT_ALERTS.includes(a.kind)?` · seen by ${a.acknowledgedBy}`:''):
  `${new Date(a.openedAt).toLocaleString()} – ${new Date(a.resolvedAt).toDateString()===new Date(a.openedAt).toDateString()?new Date(a.resolvedAt).toLocaleTimeString():new Date(a.resolvedAt).toLocaleString()}`+(a.resolution==='acknowledged'?` · acknowledged by ${a.acknowledgedBy}`:' · cleared');
 m.append(node('span',when,'mute'));li.append(m);if(a.status!=='open')return li;
 const acts=node('div','','acts');if(a.tab!=='overview'){const b=node('button','Open '+TAB_NAME[a.tab],'btn');b.type='button';b.onclick=()=>showTab(a.tab);acts.append(b);}
 const mayAck=canWrite()&&(a.scope!=='gateway'||me?.role==='owner')&&(EVENT_ALERTS.includes(a.kind)||!a.acknowledgedBy);
 if(mayAck){const b=node('button',EVENT_ALERTS.includes(a.kind)?'Acknowledge':'Mark as seen','btn');b.type='button';b.onclick=task(async()=>{await request('/admin/alerts/'+a.id+'/acknowledge','POST',{tenantId:t});await loadAlerts();msg(EVENT_ALERTS.includes(a.kind)?'Alert acknowledged':'Marked as seen. The alert closes when the problem clears.');});acts.append(b);}
 li.append(acts);return li;}
async function loadAlerts(){const current=generation,t=tenant();if(!t)return;const [open,done]=await Promise.all([request('/admin/alerts?tenantId='+encodeURIComponent(t)),request('/admin/alerts?tenantId='+encodeURIComponent(t)+'&status=resolved')]);
 if(current!==generation||!token||t!==tenant())return;
 $('alerts').replaceChildren(...(open.length?open.map(a=>alertItem(a,t)):[node('li','No open alerts.','ok')]));
 const recent=done.slice(0,20);$('alertsresolved').replaceChildren(...(recent.length?recent.map(a=>alertItem(a,t)):[node('li','Nothing resolved yet.','ok')]));
 $('alertcheck').classList.toggle('hide',!canWrite());}
function clearChanSecret(){$('chansecret').textContent='';$('chansecretbox').classList.add('hide');}
const NOTICE_ERRORS={address_not_allowed:'the address is not public',connection_failed:'could not connect',timeout:'no answer in time',invalid_url:'the address is not valid',channel_changed:'the address changed',channel_removed:'removed'};
async function loadChannel(){const current=generation,t=tenant();if(!t)return;const {channel:c}=await request('/admin/alert-channel?tenantId='+encodeURIComponent(t));if(current!==generation||!token||t!==tenant())return;
 $('chanform').classList.toggle('hide',!canWrite());$('chanformat').value=c?.format||'json';$('chanmin').value=c?.minSeverity||'warning';
 // A chat address is its own secret and is not shown back: leave the field empty to keep it.
 $('chanurl').value=c&&c.format==='json'?c.url:'';$('chanurl').required=!c;$('chanurl').placeholder=c&&c.format==='chat'?`Saved (${c.url}). Leave blank to keep it.`:'https://hooks.example.com/…';
 const info=$('chaninfo');info.replaceChildren();
 const row=(k,v)=>{info.append(node('dt',k));const dd=node('dd');dd.append(v);info.append(dd);};
 if(!c){row('Status',status('Not set up','created','alerts are shown here only'));$('chanactions').replaceChildren();return;}
 row('Status',status('On','pass',(c.format==='json'?'signed JSON':'chat message')+' · '+{critical:'critical only',warning:'warning and critical',info:'everything'}[c.minSeverity]));
 row('Last notice',c.last?status(c.last.status==='delivered'?'Delivered':'Failed',c.last.status==='delivered'?'pass':'fail',new Date(c.last.at).toLocaleString()+(c.last.status==='delivered'?'':' · '+(NOTICE_ERRORS[c.last.error]||(c.last.httpStatus?'HTTP '+c.last.httpStatus:c.last.error)))):document.createTextNode('None sent yet'));
 if(c.pending)row('Waiting to send',document.createTextNode(num(c.pending)));
 row('Changed',document.createTextNode(`${c.updatedBy}, ${new Date(c.updatedAt).toLocaleString()}`));
 $('chanactions').replaceChildren(actions([['Send test','',null,async()=>{await request('/admin/alert-channel/test','POST',{tenantId:t});msg('Test notice queued');setTimeout(()=>loadChannel().catch(()=>{}),3000);}],
  ...(c.format==='json'?[['New secret','','Issue a new signing secret? Notices are signed with the new one at once, so update the receiver straight away.',async()=>{const r=await request('/admin/alert-channel','PUT',{tenantId:t,format:'json',minSeverity:c.minSeverity,rotateSecret:true});showChanSecret(r.secret);await loadChannel();msg('New signing secret issued');}]]:[]),
  ['Remove','danger','Stop sending alert notices for this organisation? Alerts still show here.',async()=>{await request('/admin/alert-channel/remove','POST',{tenantId:t});clearChanSecret();await loadChannel();msg('Alert notices turned off');}]]));}
function showChanSecret(v){$('chansecret').textContent=v;$('chansecretbox').classList.remove('hide');}
async function refresh(){const current=generation;const data=await request('/admin/snapshot');if(current!==generation||!token)return;state=data;render();loadBatches().catch(()=>{});loadRetention().catch(()=>{});loadRequests().catch(()=>{});loadReleases().catch(()=>{});loadAudit().catch(()=>{});loadAlerts().catch(()=>{});loadAuths().catch(()=>{});loadChannel().catch(()=>{});fetch('/ready',{cache:'no-store'}).then(r=>r.ok,()=>false).then(ok=>{ready=ok;renderSystem();});request('/admin/status').then(x=>{if(current===generation&&token){ops=x;renderSystem();}},()=>{});if(hookApp){const x=state.apps.find(a=>a.id===hookApp.id&&a.tenant_id===tenant());if(x)openHook(x,{scroll:false}).catch(()=>{});else closeHook();}if(!$('usage').classList.contains('hide'))loadUsage().catch(()=>{});if(me?.role==='owner')await loadUsers();}
function task(fn){return async e=>{e?.preventDefault();try{msg('');await fn(e);}catch(err){msg(errorText[err.message]||err.message,'error');}};}
let challenge='';
function loginStep(mfa){$('loginform').classList.toggle('hide',mfa);$('mfaform').classList.toggle('hide',!mfa);$('loginform').closest('section').querySelector('details').classList.toggle('hide',mfa);if(mfa)$('mfacode').focus();else{challenge='';$('mfaform').reset();}}
// Enrolment screen. required=true when the server will not allow anything else until it is done.
async function showSetup(required){const s=await request('/admin/session/mfa/setup','POST');$('mfasecret').textContent=s.secret.match(/.{1,4}/g).join(' ');
 const svg=new DOMParser().parseFromString(s.svg,'image/svg+xml').documentElement;$('mfaqr').replaceChildren(document.importNode(svg,true));
 $('mfacancel').classList.toggle('hide',required);$('mfaintro').classList.toggle('hide',!required);$('login').classList.add('hide');$('workspace').classList.add('hide');$('nav').classList.add('hide');$('logout').classList.remove('hide');$('mfasetup').classList.remove('hide');$('mfaenablecode').focus();}
function hideSetup(){$('mfasetup').classList.add('hide');$('mfaqr').replaceChildren();$('mfasecret').textContent='';$('mfaenable').reset();}
async function enter(){try{me=await request('/admin/session/me');if(me.mfaRequired){$('whoami').textContent=me.username+' · '+me.role;await showSetup(true);return;}portalInfo=await request('/admin/portal');$('health').textContent=portalOn()?'Portal: '+(portalInfo.adapter==='fixture'?'test fixture only':portalInfo.adapter):'Portal automation disabled';await refresh();}catch(e){logout();throw e;}if(!token||!me)return;hideSetup();
$('mfacard').classList.toggle('hide',!me.mfaAvailable);$('signincard').classList.toggle('hide',!me.mfaAvailable);$('pwuser').value=me.username;if(me.mfaAvailable)loadSignins().catch(()=>{});$('mfastatus').textContent=me.mfaEnabled?'On. You sign in with your password and a code from your authenticator app.':'Off. Add a code from an authenticator app to your sign-in.';$('mfastart').classList.toggle('hide',me.mfaEnabled);$('whoami').textContent=me.username+' · '+me.role;$('login').classList.add('hide');for(const id of ['workspace','nav','logout'])$(id).classList.remove('hide');document.querySelector('[data-tab=admins]').classList.toggle('hide',me.role!=='owner');$('newtenant').closest('.card').classList.toggle('hide',me.role!=='owner');$('auditcard').classList.toggle('hide',me.role!=='owner');for(const id of ['newaccount','newapp'])$(id).closest('.card').classList.toggle('hide',me.role==='viewer');showTab('overview');}
$('loginform').onsubmit=task(async()=>{const username=$('loginuser').value,password=$('loginpass').value;$('loginpass').value='';let r;try{r=await request('/admin/session/login','POST',{username,password},'');}catch(e){throw Error(e.message==='unauthorized'?'Wrong username or password, or the user has been revoked.':e.message);}if(r.mfaRequired){challenge=r.challenge;loginStep(true);return;}token=r.token;await enter();});
$('mfaform').onsubmit=task(async()=>{const code=$('mfacode').value;$('mfacode').value='';let r;try{r=await request('/admin/session/mfa','POST',{challenge,code},'');}catch(e){if(e.message==='unauthorized'){loginStep(false);throw Error('The sign-in attempt expired or had too many wrong codes. Sign in again.');}throw e;}loginStep(false);token=r.token;await enter();});
$('mfaback').onclick=()=>{loginStep(false);msg('');};
$('mfaenable').onsubmit=task(async()=>{const code=$('mfaenablecode').value;$('mfaenablecode').value='';await request('/admin/session/mfa/enable','POST',{code});await enter();msg('Two-step sign-in is on. Other sessions for your user have been signed out.');});
$('mfastart').onclick=task(()=>showSetup(false));
// Your sign-ins (src/console-sessions.js): end one, all others, or change the password (which ends the others).
async function loadSignins(){const gen=generation,r=await request('/admin/session/list');if(gen!==generation||!token)return;
 rows('signinrows',r.sessions.map(x=>{const end=x.current?node('span','This session','mute'):actions([['End','danger',`End the session on ${x.device} (${x.ip||'unknown address'})? It is signed out at once.`,async()=>{await request('/admin/session/end','POST',{sessionId:x.id});await loadSignins();msg('Session ended');}]]);
  return [x.device,x.ip||'Unknown',new Date(x.createdAt).toLocaleString(),x.current?'Now':ago(x.lastSeenAt),x.twoStep?'Yes':'No',end];}),'No sessions.');
 $('endothers').disabled=r.sessions.length<2;}
$('endothers').onclick=task(async()=>{if(!confirm('Sign out every other session of your user? This one stays signed in.'))return;const r=await request('/admin/session/end-others','POST');await loadSignins();msg(r.ended?`${r.ended} other session${r.ended===1?'':'s'} signed out`:'No other sessions were signed in');});
$('pwform').onsubmit=task(async e=>{e.preventDefault();const cur=$('pwcurrent').value,next=$('pwnew').value,again=$('pwrepeat').value;
 try{if(next!==again)throw Error('The new passwords do not match.');const r=await request('/admin/session/password','POST',{currentPassword:cur,newPassword:next});e.target.reset();$('pwuser').value=me.username;$('pwdetails').open=false;await loadSignins();msg('Password changed'+(r.ended?`. ${r.ended} other session${r.ended===1?' was':'s were'} signed out.`:'.'));}
 finally{for(const id of ['pwcurrent','pwnew','pwrepeat'])$(id).value='';}});
$('mfacancel').onclick=task(async()=>{await enter();});
$('bootstrapform').onsubmit=task(async()=>{token=$('token').value;$('token').value='';await enter();});
$('logout').onclick=task(async()=>{const old=token;logout();try{await request('/admin/session/logout','POST',undefined,old);}finally{msg('Signed out locally');}});$('refresh').onclick=task(refresh);$('retentionform').onsubmit=task(async()=>{const t=tenant(),body={tenantId:t};for(const [k] of RETENTION){const v=$('ret-'+k).value.trim();body[k]=v===''?null:Number(v);}
 await request('/admin/retention','PUT',body);await loadRetention();msg('Retention periods saved. They apply at the next removal, within 10 minutes.');});
$('retentionrun').onclick=task(async()=>{if(!confirm('Remove now everything past its retention period for this organisation?'))return;const r=await request('/admin/retention/run','POST',{tenantId:tenant()});await loadRetention();
 const done=Object.entries(PURGED).filter(([k])=>r.purged[k]).map(([k,s])=>`${num(r.purged[k])} ${s}`);msg(done.length?'Removed '+done.join(', ')+'.':'Nothing was due for removal.');});
$('alertcheck').onclick=task(async()=>{await request('/admin/alerts/evaluate','POST',{tenantId:tenant()});await loadAlerts();msg('Checked');});
$('chansecretclear').onclick=clearChanSecret;
$('chanform').onsubmit=task(async()=>{const t=tenant(),url=$('chanurl').value.trim(),body={tenantId:t,format:$('chanformat').value,minSeverity:$('chanmin').value};if(url)body.url=url;
 const r=await request('/admin/alert-channel','PUT',body);if(r.secret)showChanSecret(r.secret);else clearChanSecret();await loadChannel();msg('Alert notices saved'+(r.secret?'. Copy the signing secret now: it will not be shown again.':''));});
$('tenant').onchange=()=>{if(edits.size&&!confirm('Discard unsaved assignment changes?')){$('tenant').value=lastTenant;return;}edits.clear();clearKey();closeHook();closeIps();closeRotate();closeLimit();closeEnd();closePause();reqEntries=[];reqNext=null;$('reqrows').replaceChildren();$('reqapp').value='';pdEntries=[];pdNext=null;$('pdrows').replaceChildren();$('pdform').reset();$('pdfilter').classList.add('hide');loadReleases().catch(()=>{});msg('');loadRequests().catch(()=>{});resetAudit();loadAudit().catch(()=>{});$('usagemonth').value='';batches=[];$('batchrows').replaceChildren();clearChanSecret();$('alerts').replaceChildren();auths={today:'',authorisations:[]};render();loadRetention().catch(()=>{});loadAlerts().catch(()=>{});loadAuths().catch(()=>{});loadChannel().catch(()=>{});loadBatches().catch(e=>msg(errorText[e.message]||e.message,'error'));if(!$('usage').classList.contains('hide'))loadUsage().catch(e=>msg(errorText[e.message]||e.message,'error'));};$('nav').onclick=e=>{if(tabs.includes(e.target.dataset.tab)&&(e.target.dataset.tab!=='admins'||me?.role==='owner'))showTab(e.target.dataset.tab);};
function requireTenant(){if(!tenant())throw Error('Create an organisation first');return tenant();}
$('newtenant').onsubmit=task(async e=>{const r=await request('/admin/tenants','POST',{name:$('tenantname').value,sandbox:$('tenantsandbox').checked});e.target.reset();await refresh();$('tenant').value=r.id;render();msg('Organisation created');});
$('newaccount').onsubmit=task(async e=>{const sb=isSandbox(),data=Object.fromEntries(new FormData(e.target));try{await request('/admin/accounts','POST',sb?{label:data.label,tenantId:requireTenant()}:{...data,consent:$('consent').checked,tenantId:requireTenant()});}finally{$('password').value='';}e.target.reset();await refresh();msg(sb?'Test account created':'Account registered, not verified');});
$('newapp').onsubmit=task(async e=>{const current=generation,t= requireTenant();clearKey();const maxScopes=checkedIn('newlimit');if(!maxScopes.length)throw Error('Choose at least one thing this client may do.');const r=await request('/admin/apps','POST',{name:e.target.elements.name.value,maxScopes,tenantId:t});if(current!==generation||!token||tenant()!==t)return;const name=e.target.elements.name.value;e.target.reset();showKey(name,r.key);await refresh();msg('API client created');});
$('clearKey').onclick=clearKey;$('hooksecretclear').onclick=clearHookSecret;
$('rotcancel').onclick=closeRotate;
$('limcancel').onclick=closeLimit;
$('pausecancel').onclick=closePause;
$('pauseform').onsubmit=task(async e=>{e.preventDefault();const x=pauseAcc;if(!x)return;const t=tenant(),v=$('pauseuntil').value,until=v?new Date(v).toISOString():null;
 try{await request('/admin/accounts/'+x.id+'/pause','POST',{tenantId:t,reason:$('pausereason').value.trim(),until});}
 catch(err){if(err.message==='invalid_until')throw Error('Choose a resume time at least 5 minutes from now and no more than 30 days ahead, or leave it empty.');if(err.message==='invalid_reason')throw Error('Give a reason of up to 200 characters.');throw err;}
 const was=pausedNow(x);closePause();await refresh();msg(was?'Pause updated':until?'Account paused until '+new Date(until).toLocaleString():'Account paused until you resume it');});
$('endcancel').onclick=closeEnd;$('endform').onsubmit=task(async e=>{e.preventDefault();const v=new Date($('endat').value);if(!Number.isFinite(v.getTime()))throw Error('Enter a date and time.');await saveEnd(v.toISOString());});$('endclear').onclick=task(async()=>{if(confirm('Remove the end date? The assignment then lasts until someone ends it.'))await saveEnd(null);});
$('limform').onsubmit=task(async e=>{e.preventDefault();if(!limApp)return;const x=limApp,t=tenant(),maxScopes=checkedIn('limscopes');if(!maxScopes.length)throw Error('Choose at least one permission. To stop a client completely, revoke it.');
 const removed=(x.max_scopes||[]).filter(v=>!maxScopes.includes(v));
 if(removed.length&&!confirm(`Take "${scopeText(removed)}" away from "${x.name}"? Every assignment of this client loses it now, and work it already queued that needs it is refused.`))return;
 const r=await request('/admin/apps/'+x.id+'/limits','PUT',{tenantId:t,maxScopes});closeLimit();await refresh();
 msg('Limit saved'+(r.reducedAssignments?`: ${r.reducedAssignments} assignment${r.reducedAssignments===1?'':'s'} reduced${r.endedAssignments?`, ${r.endedAssignments} ended`:''}`:''));});
$('reqapp').onchange=$('reqoutcome').onchange=$('reqrefresh').onclick=task(()=>loadRequests());
$('pdform').onsubmit=task(()=>loadReleases());$('pdrefresh').onclick=task(()=>loadReleases());$('pdmore').onclick=task(()=>loadReleases({more:true}));
$('pdclear').onclick=task(async()=>{$('pdform').reset();await loadReleases();});
// The export needs the session token in a header, so it is fetched and saved from memory, never put in a URL.
$('pdexport').onclick=task(async()=>{const t=requireTenant(),q=pdFilters();
 const r=await fetch('/admin/personal-data-log/export',{method:'POST',cache:'no-store',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({tenantId:t,...q})});
 if(!r.ok){const d=await r.json().catch(()=>({}));if(r.status===401)logout();throw Error(errorText[d.error]||d.error||'Request failed');}
 const truncated=r.headers.get('X-Truncated')==='true',url=URL.createObjectURL(await r.blob()),link=node('a');link.href=url;link.download='personal-data-access.csv';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);
 msg(truncated?'Exported the newest 50,000 entries. Narrow the search to export the rest.':'Personal data access log exported');});
$('auditform').onsubmit=task(async e=>{e.preventDefault();await loadAudit();});$('auditrefresh').onclick=task(()=>loadAudit());$('auditmore').onclick=task(()=>loadAudit({more:true}));$('auditcsv').onclick=task(downloadAudit);
$('auditscope').onchange=task(()=>{$('auditactor').value=$('auditaction').value=$('auditsubject').value='';return loadAudit({facets:true});});$('auditclear').onclick=task(async()=>{const sc=$('auditscope').value;$('auditform').reset();$('auditscope').value=sc;await loadAudit();});$('reqmore').onclick=task(()=>loadRequests({more:true}));
$('rotform').onsubmit=task(async e=>{e.preventDefault();if(!rotApp)return;const x=rotApp,t=tenant(),overlapHours=Number($('rotoverlap').value);
 if(!overlapHours&&!confirm(`Issue a new key for "${x.name}"? The current key stops working immediately.`))return;
 if(x.previous_key_until&&!confirm(`"${x.name}" still has an old key from the last rotation. It stops working now. Continue?`))return;
 const r=await request('/admin/apps/'+x.id+'/rotate','POST',{tenantId:t,overlapHours});closeRotate();showKey(x.name,r.key);await refresh();
 msg(r.previousKeyValidUntil?'New key issued; the old key works until '+new Date(r.previousKeyValidUntil).toLocaleString():'New key issued; the old key no longer works');});
$('ipform').onsubmit=task(async e=>{e.preventDefault();if(!ipApp)return;const x=ipApp,t=tenant(),ranges=$('ipranges').value.split(/[\s,]+/).filter(Boolean);
 if(ranges.length&&!x.ranges.length&&!confirm(`Only these addresses will be able to use the key of "${x.name}". Requests from anywhere else are refused from the next request. Continue?`))return;
 if(!ranges.length&&x.ranges.length&&!confirm(`Allow the key of "${x.name}" to be used from any address?`))return;
 try{await request('/admin/apps/'+x.id+'/ip-allowlist','PUT',{tenantId:t,ranges});}catch(err){if(err.message==='invalid_range')throw Error(`"${err.data.entry}" is not an address or range. Use forms like 203.0.113.7, 198.51.100.0/24 or 2001:db8::/48.`);throw err;}
 await refresh();await openIps(x,{scroll:false});msg(ranges.length?'Allowed addresses saved':'Restriction removed: the key works from any address');});
$('hookform').onsubmit=task(async e=>{e.preventDefault();if(!hookApp)return;const x=hookApp,t=tenant();const r=await request('/admin/apps/'+x.id+'/webhook','PUT',{tenantId:t,url:$('hookurl').value.trim()});if(r.secret)showHookSecret('Signing secret for '+x.name+'. Copy it now to the client; it will not be shown again. Use it to check the X-GetApad-Signature header.',r.secret);await refresh();msg('Webhook saved');});
$('reauthclose').onclick=()=>$('reauthhelp').classList.add('hide');
$('verify').onclick=task(async()=>{const v=await request('/admin/audit/verify');const out=$('verifyresult');out.textContent=(v.ok?'Chain intact':'CHAIN BROKEN at record '+v.brokenAt)+`\nRecords checked: ${v.checked}\nRecords from before chaining: ${v.unchained}\nLatest hash: ${v.head||'none'}`;out.classList.remove('hide');v.ok?msg('Audit log verified'):msg('Audit log has been altered: chain broken at record '+v.brokenAt,'error');});
$('tryform').onsubmit=task(async()=>{const key=$('appkey').value;$('appkey').value='';$('tryresult').textContent='';forgetTry();const current=generation;let r;try{r=await request('/v1/accounts','GET',undefined,key);}catch(e){throw Error(e.message==='unauthorized'?'That API key is not valid or the client is inactive.':e.message);}if(current===generation&&token){$('tryresult').textContent=JSON.stringify(r,null,2);msg(r.length?`Key works: ${r.length} assigned account${r.length===1?'':'s'}.`:'Key works, but no accounts are assigned to this client.');await offerLookup(key,r,current);}});
// Lookups as the API client. The key stays in memory only until Forget key, sign-out or a new key.
let tryKey='',lookupTypes=[];
function forgetTry(){tryKey='';lookupTypes=[];$('lookupform').classList.add('hide');for(const id of ['lookupaccount','lookuptype','lookupfields','lookupresult'])$(id).replaceChildren();}
async function offerLookup(key,accounts,current){
 const usable=accounts.filter(x=>x.scopes.includes('lookup'));if((!portalOn()&&!key.startsWith('sbx_'))||!usable.length)return;
 const types=await request('/v1/lookups','GET',undefined,key);if(current!==generation||!token||!types.length)return;
 tryKey=key;lookupTypes=types;
 $('lookupaccount').replaceChildren(...usable.map(x=>{const o=node('option',x.label);o.value=x.id;return o;}));
 $('lookuptype').replaceChildren(...types.map(x=>{const o=node('option',x.type);o.value=x.type;return o;}));
 renderLookupFields();$('lookupform').classList.remove('hide');
}
function renderLookupFields(){
 const l=lookupTypes.find(x=>x.type===$('lookuptype').value);$('lookupfields').replaceChildren();if(!l)return;
 for(const [name,f] of Object.entries(l.input)){
  const id='lookupin-'+name,label=node('label',f.description||name);label.htmlFor=id;
  let input;if(f.type==='enum'){input=node('select');input.append(...f.values.map(v=>{const o=node('option',v);o.value=v;return o;}));}
  else if(f.type==='boolean'){input=node('select');input.append(...['true','false'].map(v=>{const o=node('option',v);o.value=v;return o;}));}
  else{input=node('input');input.type=f.type==='date'?'date':f.type==='integer'?'number':'text';if(f.pattern)input.pattern=f.pattern;if(f.maxLength)input.maxLength=f.maxLength;input.autocomplete='off';}
  input.id=id;input.dataset.field=name;input.dataset.type=f.type;input.required=!f.nullable;$('lookupfields').append(label,input);
 }
}
$('lookuptype').onchange=renderLookupFields;
$('lookupforget').onclick=()=>{forgetTry();msg('API key forgotten');};
$('lookupform').onsubmit=task(async()=>{
 if(!tryKey)throw Error('Enter the API key again.');const key=tryKey,current=generation,input={};
 for(const el of $('lookupfields').querySelectorAll('[data-field]')){const v=el.value;input[el.dataset.field]=v===''?null:el.dataset.type==='integer'?Number(v):el.dataset.type==='boolean'?v==='true':v;}
 $('lookupresult').textContent='';$('lookupgo').disabled=true;
 try{
  let job;try{job=await request('/v1/accounts/'+$('lookupaccount').value+'/lookup','POST',{type:$('lookuptype').value,input},key);}
  catch(e){throw Error({invalid_input:'Check the lookup fields.',needs_reauth:'This account needs a person to sign in to the portal again (APAD accounts).',no_session:'This account has no stored portal session yet (APAD accounts).',forbidden:'This client may not run lookups on that account.'}[e.message]||e.message);}
  msg('Lookup queued. Waiting for the portal worker…');
  for(let i=0;i<90&&current===generation&&token;i++){await new Promise(r=>setTimeout(r,1000));const j=await request('/v1/jobs/'+job.jobId,'GET',undefined,key);
   if(!['queued','running'].includes(j.status)){if(current!==generation||!token)return;$('lookupresult').textContent=JSON.stringify(j,null,2);if(j.status==='succeeded')msg(j.result?.found===false?'Lookup finished: no record found.':'Lookup finished.');else msg(JOB_ERROR[j.error]||'Lookup did not finish: '+j.error,'error');await refresh();return;}}
  if(current===generation&&token)msg('Still waiting. See Activity for the job status.','error');
 }finally{$('lookupgo').disabled=false;}
});

async function loadUsers(){const current=generation;const users=await request('/admin/users');if(current!==generation||!token)return;$('userrows').replaceChildren(...users.map(u=>{const tr=node('tr');tr.append(...[u.username,u.role,state.tenants.find(t=>t.id===u.tenant_id)?.name||'All',u.mfa_enabled?'On':'Not set up',u.sessions?`${u.sessions} · active ${ago(u.last_seen_at)}`:'None',u.active?'Active':'Revoked'].map(x=>node('td',x)));const td=node('td');if(u.active&&u.username!==me?.username){const list=[];if(u.sessions)list.push(['End sessions','',`Sign out ${u.username} everywhere (${u.sessions} session${u.sessions===1?'':'s'})? They stay active and can sign in again. To stop them signing in, revoke them instead.`,async()=>{const r=await request('/admin/users/'+u.id+'/sessions/end','POST');await loadUsers();msg(`${r.ended} session${r.ended===1?'':'s'} ended for ${u.username}`);}]);if(u.mfa_enabled)list.push(['Reset two-step','',`Reset two-step sign-in for ${u.username}? Their sessions end and they set it up again at next sign-in.`,async()=>{await request('/admin/users/'+u.id+'/mfa/reset','POST');await loadUsers();msg('Two-step sign-in reset');}]);list.push(['Revoke','danger',`Revoke ${u.username}? Their sessions end and they can no longer sign in.`,async()=>{await request('/admin/users/'+u.id+'/revoke','POST');await loadUsers();msg('User revoked');}]);td.append(actions(list));}tr.append(td);return tr;}));label($('userrows'));}
$('newrole').onchange=()=>{$('usertenant').disabled=$('newrole').value==='owner';};
$('newuser').onsubmit=task(async e=>{const d=Object.fromEntries(new FormData(e.target));try{await request('/admin/users','POST',{...d,tenantId:d.role==='owner'?null:$('usertenant').value});}finally{$('newpassword').value='';}e.target.reset();$('usertenant').disabled=false;await loadUsers();msg('Administrator created');});
// Grid save: one batch, all or nothing. Granting "Request submission" or "Personal data" asks for confirmation first.
$('matrixsave').onclick=task(async()=>{const t=requireTenant(),changes=[...edits].map(([k,permissions])=>{const [accountId,appId]=k.split('/');return {accountId,appId,permissions:SCOPES.map(([v])=>v).filter(v=>permissions.includes(v))};});
 const submit=changes.filter(c=>c.permissions.includes('submit')&&!saved(t,c.accountId,c.appId).includes('submit')).length;
 if(submit&&!confirm(`${submit} change${submit===1?'':'s'} will allow requesting submission to APAD. Every submission still needs a person to approve it. Continue?`))return;
 const personal=changes.filter(c=>c.permissions.includes('personal_data')&&!saved(t,c.accountId,c.appId).includes('personal_data')).length;
 if(personal&&!confirm(`${personal} change${personal===1?'':'s'} will release personal data, such as vehicle owners' names, to the API client. Continue?`))return;
 const r=await request('/admin/grants/batch','PUT',{tenantId:t,changes});edits.clear();await refresh();msg(`Saved ${r.updated} assignment change${r.updated===1?'':'s'}`);});
$('matrixdiscard').onclick=()=>{edits.clear();render();msg('Changes discarded');};

// ---- Usage and quotas ----
const KIND_TEXT={lookup:'Lookups',submission:'Submission requests'};
function statBox([label,n]){const d=node('div','','stat');d.append(node('b',n),node('span',label,'mute'));return d;}
const num=n=>Number(n).toLocaleString();
// A meter plus "used of limit". A limit of 0 blocks requests outright, so it reads as Blocked.
function quotaMeter(used,limit){if(limit===0)return status('Blocked','fail',used?`${num(used)} before it was set`:'');
 const d=node('div','','status'),m=document.createElement('meter');m.min=0;m.max=limit;m.value=Math.min(used,limit);m.low=limit*0.8;m.high=limit*0.95;m.optimum=0;
 d.append(m,node('span',`${num(used)} of ${num(limit)}`+(used>=limit?' · used up':''),'mute'));return d;}
async function loadUsage(){
 const t=tenant();if(!t||!token)return;const current=generation,month=$('usagemonth').value;
 const u=await request(`/admin/usage?tenantId=${encodeURIComponent(t)}${month?'&month='+encodeURIComponent(month):''}`);
 if(current!==generation||t!==tenant())return;
 if(!month)$('usagemonth').value=u.month;if(!$('csvfrom').value)$('csvfrom').value=u.month;
 const a=state.accounts.filter(x=>x.tenant_id===t),b=state.apps.filter(x=>x.tenant_id===t);
 const appName=id=>b.find(x=>x.id===id)?.name||id,accName=id=>a.find(x=>x.id===id)?.label||id;
 $('usagenote').textContent=u.current?`So far this month (${u.timezone} time). Counts start again ${new Date(u.resetsAt).toLocaleString()}.`:`${u.month} (${u.timezone} time).`;
 $('usagestats').replaceChildren(...[['Lookups',num(u.totals.lookup)],['Submission requests',num(u.totals.submission)]].map(statBox));
 const m=new Map();for(const r of u.rows){const k=r.appId+'/'+r.accountId;if(!m.has(k))m.set(k,{appId:r.appId,accountId:r.accountId,lookup:0,submission:0});m.get(k)[r.kind]=r.count;}
 rows('usagerows',[...m.values()].map(x=>[appName(x.appId),accName(x.accountId),num(x.lookup),num(x.submission)]),'Nothing was counted this month.');
 const applies=q=>({tenant:'Whole organisation',app:`${appName(q.appId)}, all accounts`,account:`${accName(q.accountId)}, all clients`,grant:`${appName(q.appId)} on ${accName(q.accountId)}`})[q.scope];
 rows('quotarows',u.quotas.map(q=>[applies(q),KIND_TEXT[q.kind],quotaMeter(q.used,q.monthlyLimit),`${q.updatedBy}, ${day(q.updatedAt)}`,actions([['Remove','',`Remove the ${KIND_TEXT[q.kind].toLowerCase()} quota for ${applies(q)}?`,async()=>{await request('/admin/quotas','PUT',{tenantId:t,kind:q.kind,appId:q.appId,accountId:q.accountId,monthlyLimit:null});await loadUsage();msg('Quota removed');}]])]),u.current?'No quotas set: only rate limits apply.':'Quotas are shown for the current month.');
 options('quotaapp',[{id:'',name:'All API clients'},...b.filter(x=>x.active)],'name');options('quotaaccount',[{id:'',label:'All APAD accounts'},...a.filter(x=>x.active)],'label');
 $('quotaform').classList.toggle('hide',!canWrite());
}
$('usageform').onsubmit=task(loadUsage);
$('quotaform').onsubmit=task(async e=>{const t=tenant(),n=Number($('quotalimit').value);if(!Number.isSafeInteger(n)||n<0)throw Error('invalid_quota');
 await request('/admin/quotas','PUT',{tenantId:t,kind:$('quotakind').value,appId:$('quotaapp').value||null,accountId:$('quotaaccount').value||null,monthlyLimit:n});$('quotalimit').value='';await loadUsage();msg('Quota saved');});
// The export needs the session token in a header, so it is fetched and saved from memory, never put in a URL.
$('usagecsv').onsubmit=task(async()=>{const t=tenant(),from=$('csvfrom').value,to=$('csvto').value||from;
 const r=await fetch(`/admin/usage.csv?tenantId=${encodeURIComponent(t)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,{cache:'no-store',headers:{Authorization:'Bearer '+token}});
 if(!r.ok){const d=await r.json().catch(()=>({}));if(r.status===401)logout();throw Error(d.error||'Request failed');}
 const url=URL.createObjectURL(await r.blob()),link=node('a');link.href=url;link.download=`usage-${from}-to-${to}.csv`;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),5000);msg('Usage exported');});
