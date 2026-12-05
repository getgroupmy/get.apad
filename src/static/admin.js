const $=id=>document.getElementById(id);
let token='', state={tenants:[],accounts:[],apps:[],grants:[],audit:[]}, generation=0;
let me=null;
const tabs=['overview','accounts','clients','assignments','try','activity','admins'];
const errorText={unauthorized:'Sign-in failed or your session has ended. Sign in again.',forbidden:'Your role does not allow this action.',not_found:'That item no longer exists. Refresh and try again.',try_again_later:'Too many sign-in attempts. Wait a minute and try again.',username_exists:'That username is already taken.',invalid_user:'Check the username (3–64 lowercase letters, digits, dot, dash or underscore), the 12+ character password and the role.',invalid_name:'Enter an organisation name.',invalid_account:'Fill in the account label, APAD username and APAD password.',invalid_app:'Enter an app name.',invalid_grant:'Choose a valid account, API client and permissions.',invalid_target:'That user cannot be revoked.',invalid_request:'The request was not valid. Check the form and try again.',consent_required:'Confirm the account holder has authorised this gateway and give an evidence reference.',not_active:'That account or API client has been revoked or has no consent record, so it cannot be assigned.',rate_limited:'Too many requests with this API key. Wait a few seconds and try again.',invalid_code:'That code is not right, has expired or was already used. Wait for the next code and try again.',mfa_enrollment_required:'Set up two-step sign-in before continuing.',mfa_already_enabled:'Two-step sign-in is already on for this user.',mfa_setup_required:'Start the setup again to get a new QR code.',mfa_not_available:'The bootstrap token cannot use two-step sign-in. Sign in as a named user.',request_failed:'The server could not complete the request. Try again.'};
// One status line for the whole console: kind is 'ok' or 'error'; an empty text hides it.
// Success notes fade after a few seconds; errors stay until the next action.
let msgTimer;
function msg(t,kind='ok'){const m=$('message');clearTimeout(msgTimer);m.textContent=t;m.className=t?kind:'';if(t&&kind==='ok')msgTimer=setTimeout(()=>msg(''),6000);}
function showTab(tab){msg('');for(const t of tabs)$(t).classList.toggle('hide',t!==tab);for(const b of $('nav').children)b.classList.toggle('on',b.dataset.tab===tab);}
function clearKey(){$('key').textContent='';$('keyfor').textContent='';$('keyresult').classList.add('hide');}
function showKey(name,key){$('keyfor').textContent='Key for '+name+':';$('key').textContent=key;$('keyresult').classList.remove('hide');$('keyresult').scrollIntoView({block:'center'});}
function logout(){generation++;token='';me=null;$('whoami').textContent='';$('userrows').replaceChildren();$('usertenant').replaceChildren();state={tenants:[],accounts:[],apps:[],grants:[],audit:[]};edits.clear();updateBar();clearKey();for(const f of document.querySelectorAll('form'))f.reset();for(const id of ['stats','accountrows','approws','grantrows','auditrows','tenant','matrixhead','matrixrows','attention','tryresult'])$(id).replaceChildren();loginStep(false);hideSetup();$('verifyresult').classList.add('hide');$('verifyresult').textContent='';$('workspace').classList.add('hide');$('nav').classList.add('hide');$('logout').classList.add('hide');$('login').classList.remove('hide');}
async function request(path,method='GET',body,auth=token){const r=await fetch(path,{method,cache:'no-store',headers:{Authorization:'Bearer '+auth,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok){if(r.status===401&&auth&&auth===token)logout();throw Error(data.error||'Request failed');}return data;}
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
function accountStatus(x){if(x.revoked_at)return status('Revoked','fail',`${day(x.revoked_at)} by ${x.revoked_by}`);if(!x.consent_at)return status('Blocked','review','no consent record');return status('Unverified','created','APAD login not checked');}
function appStatus(x){if(x.revoked_at)return status('Revoked','fail',`${day(x.revoked_at)} by ${x.revoked_by}`);if(keyAge(x)>KEY_MAX_DAYS)return status('Active','pass',`key ${keyAge(x)} days old: rotate`);return status('Active','pass');}
const SCOPES=[['lookup','Lookup'],['prepare','Prepare'],['submit','Request submission']];
const scopeText=list=>SCOPES.filter(([v])=>list.includes(v)).map(([,l])=>l).join(', ');
// Unsaved grid edits: "accountId/appId" -> scopes. Cleared on save, discard, organisation change and sign-out.
let edits=new Map(),lastTenant='';
const saved=(t,acc,app)=>state.grants.find(x=>x.tenant_id===t&&x.account_id===acc&&x.app_id===app&&x.active)?.scopes||[];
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
   for(const [value,text] of SCOPES){const l=node('label');const c=node('input');c.type='checkbox';c.value=value;c.checked=now.includes(value);c.disabled=!write;
    c.onchange=()=>{const next=[...group.querySelectorAll('input:checked')].map(x=>x.value);if(same(next,base))edits.delete(k);else edits.set(k,next);td.classList.toggle('changed',edits.has(k));updateBar();};
    l.append(c,node('span',text));group.append(l);}
   td.append(group);tr.append(td);}
  return tr;}));
 label($('matrixrows'));updateBar();}
function attention(a,b,g){const live=g.filter(x=>x.active),items=[];
 const add=(text,tab,kind='review')=>items.push([text,tab,kind]);
 const plural=(n,one,many)=>n===1?one:many;
 const noConsent=a.filter(x=>!x.revoked_at&&!x.consent_at).length;if(noConsent)add(`${noConsent} APAD ${plural(noConsent,'account has','accounts have')} no consent record, so API clients cannot use ${plural(noConsent,'it','them')}. Register again with consent.`,'accounts');
 const old=b.filter(x=>x.active&&keyAge(x)>KEY_MAX_DAYS).length;if(old)add(`${old} API ${plural(old,'key is','keys are')} more than ${KEY_MAX_DAYS} days old. Rotate ${plural(old,'it','them')}.`,'clients');
 const idleAcc=a.filter(x=>x.active&&x.consent_at&&!live.some(y=>y.account_id===x.id)).length;if(idleAcc)add(`${idleAcc} APAD ${plural(idleAcc,'account is','accounts are')} not assigned to any API client.`,'assignments','created');
 const idleApp=b.filter(x=>x.active&&!live.some(y=>y.app_id===x.id)).length;if(idleApp)add(`${idleApp} API ${plural(idleApp,'client has','clients have')} no APAD accounts assigned.`,'assignments','created');
 const submit=live.filter(x=>x.scopes.includes('submit')).length;if(submit)add(`${submit} ${plural(submit,'assignment allows','assignments allow')} requesting submission. Check these are intended.`,'assignments','created');
 $('attention').replaceChildren(...(items.length?items.map(([text,tab,kind])=>{const li=node('li','',kind);li.append(node('span',text));const btn=node('button','Open','btn');btn.type='button';btn.onclick=()=>showTab(tab);li.append(btn);return li;}):[node('li','Nothing needs attention.','ok')]));}
let ready=null;
function renderSystem(){const rows=[['Database',ready===null?'Checking…':ready?'Connected':'Not reachable'],['APAD portal','Not connected (portal adapter disabled)'],['Signed in as',me?`${me.username} (${me.role})`:'']];$('system').replaceChildren(...rows.flatMap(([k,v])=>[node('dt',k),node('dd',v)]));}
function render(){options('tenant',state.tenants,'name');options('usertenant',state.tenants,'name');const t=tenant(),a=state.accounts.filter(x=>x.tenant_id===t),b=state.apps.filter(x=>x.tenant_id===t),g=state.grants.filter(x=>x.tenant_id===t);lastTenant=t;
rows('accountrows',a.map(x=>[x.label,x.id,x.consent_at?`${x.consent_reference} (${x.consent_by}, ${day(x.consent_at)})`:'Not recorded',accountStatus(x),x.revoked_at?'':actions([['Revoke','danger',`Revoke "${x.label}"? Its stored APAD credentials are deleted and every assignment ends. This cannot be undone.`,async()=>{await request('/admin/accounts/'+x.id+'/revoke','POST',{tenantId:t});await refresh();msg('Account revoked and credentials deleted');}]])]),'No APAD accounts yet.');
rows('approws',b.map(x=>[x.name,x.id,day(x.key_issued_at),appStatus(x),x.active?actions([['Rotate key','',`Issue a new key for "${x.name}"? The current key stops working immediately.`,async()=>{const r=await request('/admin/apps/'+x.id+'/rotate','POST',{tenantId:t});showKey(x.name,r.key);await refresh();msg('New key issued; the old key no longer works');}],['Revoke','danger',`Revoke "${x.name}"? Its key stops working and it cannot be re-enabled.`,async()=>{await request('/admin/apps/'+x.id+'/revoke','POST',{tenantId:t});await refresh();msg('API client revoked');}]]):'']),'No API clients yet.');
rows('grantrows',g.map(x=>[a.find(y=>y.id===x.account_id)?.label||x.account_id,b.find(y=>y.id===x.app_id)?.name||x.app_id,x.active?scopeText(x.scopes):'',x.active?status('Active','pass'):status('Ended','skipped')]),'No assignments yet.');
rows('auditrows',state.audit.filter(x=>x.tenant_id===t).map(x=>[new Date(x.created_at).toLocaleString(),x.actor,x.action,x.target]),'No activity yet.');
const live=g.filter(x=>x.active);
$('stats').replaceChildren(...[['APAD accounts in use',a.filter(x=>x.active&&x.consent_at).length],['Active API clients',b.filter(x=>x.active).length],['Active assignments',live.length]].map(([label,n])=>{const d=node('div','','stat');d.append(node('b',n),node('span',label,'mute'));return d;}));
renderMatrix(t,a,b);attention(a,b,g);renderSystem();}
async function refresh(){const current=generation;const data=await request('/admin/snapshot');if(current!==generation||!token)return;state=data;render();fetch('/ready',{cache:'no-store'}).then(r=>r.ok,()=>false).then(ok=>{ready=ok;renderSystem();});if(me?.role==='owner')await loadUsers();}
function task(fn){return async e=>{e?.preventDefault();try{msg('');await fn(e);}catch(err){msg(errorText[err.message]||err.message,'error');}};}
let challenge='';
function loginStep(mfa){$('loginform').classList.toggle('hide',mfa);$('mfaform').classList.toggle('hide',!mfa);$('loginform').closest('section').querySelector('details').classList.toggle('hide',mfa);if(mfa)$('mfacode').focus();else{challenge='';$('mfaform').reset();}}
// Enrolment screen. required=true when the server will not allow anything else until it is done.
async function showSetup(required){const s=await request('/admin/session/mfa/setup','POST');$('mfasecret').textContent=s.secret.match(/.{1,4}/g).join(' ');
 const svg=new DOMParser().parseFromString(s.svg,'image/svg+xml').documentElement;$('mfaqr').replaceChildren(document.importNode(svg,true));
 $('mfacancel').classList.toggle('hide',required);$('mfaintro').classList.toggle('hide',!required);$('login').classList.add('hide');$('workspace').classList.add('hide');$('nav').classList.add('hide');$('logout').classList.remove('hide');$('mfasetup').classList.remove('hide');$('mfaenablecode').focus();}
function hideSetup(){$('mfasetup').classList.add('hide');$('mfaqr').replaceChildren();$('mfasecret').textContent='';$('mfaenable').reset();}
async function enter(){try{me=await request('/admin/session/me');if(me.mfaRequired){$('whoami').textContent=me.username+' · '+me.role;await showSetup(true);return;}await refresh();}catch(e){logout();throw e;}if(!token||!me)return;hideSetup();
$('mfacard').classList.toggle('hide',!me.mfaAvailable);$('mfastatus').textContent=me.mfaEnabled?'On. You sign in with your password and a code from your authenticator app.':'Off. Add a code from an authenticator app to your sign-in.';$('mfastart').classList.toggle('hide',me.mfaEnabled);$('whoami').textContent=me.username+' · '+me.role;$('login').classList.add('hide');for(const id of ['workspace','nav','logout'])$(id).classList.remove('hide');document.querySelector('[data-tab=admins]').classList.toggle('hide',me.role!=='owner');$('newtenant').closest('.card').classList.toggle('hide',me.role!=='owner');$('auditcard').classList.toggle('hide',me.role!=='owner');for(const id of ['newaccount','newapp'])$(id).closest('.card').classList.toggle('hide',me.role==='viewer');showTab('overview');}
$('loginform').onsubmit=task(async()=>{const username=$('loginuser').value,password=$('loginpass').value;$('loginpass').value='';let r;try{r=await request('/admin/session/login','POST',{username,password},'');}catch(e){throw Error(e.message==='unauthorized'?'Wrong username or password, or the user has been revoked.':e.message);}if(r.mfaRequired){challenge=r.challenge;loginStep(true);return;}token=r.token;await enter();});
$('mfaform').onsubmit=task(async()=>{const code=$('mfacode').value;$('mfacode').value='';let r;try{r=await request('/admin/session/mfa','POST',{challenge,code},'');}catch(e){if(e.message==='unauthorized'){loginStep(false);throw Error('The sign-in attempt expired or had too many wrong codes. Sign in again.');}throw e;}loginStep(false);token=r.token;await enter();});
$('mfaback').onclick=()=>{loginStep(false);msg('');};
$('mfaenable').onsubmit=task(async()=>{const code=$('mfaenablecode').value;$('mfaenablecode').value='';await request('/admin/session/mfa/enable','POST',{code});await enter();msg('Two-step sign-in is on. Other sessions for your user have been signed out.');});
$('mfastart').onclick=task(()=>showSetup(false));
$('mfacancel').onclick=task(async()=>{await enter();});
$('bootstrapform').onsubmit=task(async()=>{token=$('token').value;$('token').value='';await enter();});
$('logout').onclick=task(async()=>{const old=token;logout();try{await request('/admin/session/logout','POST',undefined,old);}finally{msg('Signed out locally');}});$('refresh').onclick=task(refresh);$('tenant').onchange=()=>{if(edits.size&&!confirm('Discard unsaved assignment changes?')){$('tenant').value=lastTenant;return;}edits.clear();clearKey();msg('');render();};$('nav').onclick=e=>{if(tabs.includes(e.target.dataset.tab)&&(e.target.dataset.tab!=='admins'||me?.role==='owner'))showTab(e.target.dataset.tab);};
function requireTenant(){if(!tenant())throw Error('Create an organisation first');return tenant();}
$('newtenant').onsubmit=task(async e=>{const r=await request('/admin/tenants','POST',Object.fromEntries(new FormData(e.target)));e.target.reset();await refresh();$('tenant').value=r.id;render();msg('Organisation created');});
$('newaccount').onsubmit=task(async e=>{const data=Object.fromEntries(new FormData(e.target));try{await request('/admin/accounts','POST',{...data,consent:$('consent').checked,tenantId:requireTenant()});}finally{$('password').value='';}e.target.reset();await refresh();msg('Account registered, not verified');});
$('newapp').onsubmit=task(async e=>{const current=generation,t= requireTenant();clearKey();const r=await request('/admin/apps','POST',{...Object.fromEntries(new FormData(e.target)),tenantId:t});if(current!==generation||!token||tenant()!==t)return;const name=e.target.elements.name.value;e.target.reset();showKey(name,r.key);await refresh();msg('API client created');});
$('clearKey').onclick=clearKey;
$('verify').onclick=task(async()=>{const v=await request('/admin/audit/verify');const out=$('verifyresult');out.textContent=(v.ok?'Chain intact':'CHAIN BROKEN at record '+v.brokenAt)+`\nRecords checked: ${v.checked}\nRecords from before chaining: ${v.unchained}\nLatest hash: ${v.head||'none'}`;out.classList.remove('hide');v.ok?msg('Audit log verified'):msg('Audit log has been altered: chain broken at record '+v.brokenAt,'error');});
$('tryform').onsubmit=task(async()=>{const key=$('appkey').value;$('appkey').value='';$('tryresult').textContent='';const current=generation;let r;try{r=await request('/v1/accounts','GET',undefined,key);}catch(e){throw Error(e.message==='unauthorized'?'That API key is not valid or the client is inactive.':e.message);}if(current===generation&&token){$('tryresult').textContent=JSON.stringify(r,null,2);msg(r.length?`Key works: ${r.length} assigned account${r.length===1?'':'s'}.`:'Key works, but no accounts are assigned to this client.');}});

async function loadUsers(){const current=generation;const users=await request('/admin/users');if(current!==generation||!token)return;$('userrows').replaceChildren(...users.map(u=>{const tr=node('tr');tr.append(...[u.username,u.role,state.tenants.find(t=>t.id===u.tenant_id)?.name||'All',u.mfa_enabled?'On':'Not set up',u.active?'Active':'Revoked'].map(x=>node('td',x)));const td=node('td');if(u.active&&u.username!==me?.username){const list=[];if(u.mfa_enabled)list.push(['Reset two-step','',`Reset two-step sign-in for ${u.username}? Their sessions end and they set it up again at next sign-in.`,async()=>{await request('/admin/users/'+u.id+'/mfa/reset','POST');await loadUsers();msg('Two-step sign-in reset');}]);list.push(['Revoke','danger',`Revoke ${u.username}? Their sessions end and they can no longer sign in.`,async()=>{await request('/admin/users/'+u.id+'/revoke','POST');await loadUsers();msg('User revoked');}]);td.append(actions(list));}tr.append(td);return tr;}));label($('userrows'));}
$('newrole').onchange=()=>{$('usertenant').disabled=$('newrole').value==='owner';};
$('newuser').onsubmit=task(async e=>{const d=Object.fromEntries(new FormData(e.target));try{await request('/admin/users','POST',{...d,tenantId:d.role==='owner'?null:$('usertenant').value});}finally{$('newpassword').value='';}e.target.reset();$('usertenant').disabled=false;await loadUsers();msg('Administrator created');});
// Grid save: one batch, all or nothing. Granting "Request submission" asks for confirmation first.
$('matrixsave').onclick=task(async()=>{const t=requireTenant(),changes=[...edits].map(([k,permissions])=>{const [accountId,appId]=k.split('/');return {accountId,appId,permissions:SCOPES.map(([v])=>v).filter(v=>permissions.includes(v))};});
 const submit=changes.filter(c=>c.permissions.includes('submit')&&!saved(t,c.accountId,c.appId).includes('submit')).length;
 if(submit&&!confirm(`${submit} change${submit===1?'':'s'} will allow requesting submission to APAD. Every submission still needs a person to approve it. Continue?`))return;
 const r=await request('/admin/grants/batch','PUT',{tenantId:t,changes});edits.clear();await refresh();msg(`Saved ${r.updated} assignment change${r.updated===1?'':'s'}`);});
$('matrixdiscard').onclick=()=>{edits.clear();render();msg('Changes discarded');};
