const $=id=>document.getElementById(id);
let token='', state={tenants:[],accounts:[],apps:[],grants:[],audit:[]}, generation=0;
const tabs=['overview','accounts','clients','assignments','try','activity'];
function msg(t){$('message').textContent=t;}
function showTab(tab){for(const t of tabs)$(t).classList.toggle('hide',t!==tab);for(const b of $('nav').children)b.classList.toggle('on',b.dataset.tab===tab);}
function clearKey(){$('key').textContent='';$('keyresult').classList.add('hide');}
function logout(){generation++;token='';state={tenants:[],accounts:[],apps:[],grants:[],audit:[]};clearKey();for(const f of document.querySelectorAll('form'))f.reset();for(const id of ['stats','accountrows','approws','grantrows','auditrows','tenant','grantaccount','grantapp','tryresult'])$(id).replaceChildren();$('workspace').classList.add('hide');$('nav').classList.add('hide');$('logout').classList.add('hide');$('login').classList.remove('hide');}
async function request(path,method='GET',body,auth=token){const r=await fetch(path,{method,cache:'no-store',headers:{Authorization:'Bearer '+auth,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});const data=await r.json();if(!r.ok)throw Error(data.error||'Request failed');return data;}
function node(tag,text,cls){const e=document.createElement(tag);e.textContent=text??'';if(cls)e.className=cls;return e;}
function rows(id,data){$(id).replaceChildren(...data.map(values=>{const tr=node('tr');tr.append(...values.map(x=>node('td',x)));return tr;}));}
function options(id,data,label){const prev=$(id).value;$(id).replaceChildren(...data.map(x=>{const o=node('option',x[label]);o.value=x.id;return o;}));if(data.some(x=>x.id===prev))$(id).value=prev;}
const tenant=()=>$('tenant').value;
function render(){options('tenant',state.tenants,'name');const t=tenant(),a=state.accounts.filter(x=>x.tenant_id===t),b=state.apps.filter(x=>x.tenant_id===t),g=state.grants.filter(x=>x.tenant_id===t);options('grantaccount',a,'label');options('grantapp',b,'name');
rows('accountrows',a.map(x=>[x.label,x.id,x.active?'Unverified':'Inactive']));
rows('approws',b.map(x=>[x.name,x.id,x.active?'Active':'Inactive']));
rows('grantrows',g.map(x=>[a.find(y=>y.id===x.account_id)?.label||x.account_id,b.find(y=>y.id===x.app_id)?.name||x.app_id,x.scopes.join(', '),x.active?'Active':'Revoked']));
rows('auditrows',state.audit.filter(x=>x.tenant_id===t).map(x=>[new Date(x.created_at).toLocaleString(),x.actor,x.action,x.target]));
$('stats').replaceChildren(...[['APAD accounts',a.length],['API clients',b.length],['Active assignments',g.filter(x=>x.active).length]].map(([label,n])=>{const d=node('div','','stat');d.append(node('b',n),node('span',label,'mute'));return d;}));loadGrant();}
function loadGrant(){const g=state.grants.find(x=>x.tenant_id===tenant()&&x.account_id===$('grantaccount').value&&x.app_id===$('grantapp').value);for(const c of document.querySelectorAll('[name=scope]'))c.checked=!!g?.active&&g.scopes.includes(c.value);}
async function refresh(){const current=generation;const data=await request('/admin/snapshot');if(current!==generation||!token)return;state=data;render();}
function task(fn){return async e=>{e?.preventDefault();try{msg('');await fn(e);}catch(err){msg(err.message);}};}
$('loginform').onsubmit=task(async()=>{token=$('token').value;$('token').value='';try{await refresh();}catch(e){logout();throw e;}if(!token)return;$('login').classList.add('hide');for(const id of ['workspace','nav','logout'])$(id).classList.remove('hide');showTab('overview');});
$('logout').onclick=()=>{logout();msg('Signed out');};$('refresh').onclick=task(refresh);$('tenant').onchange=()=>{clearKey();render();};$('nav').onclick=e=>{if(tabs.includes(e.target.dataset.tab))showTab(e.target.dataset.tab);};
function requireTenant(){if(!tenant())throw Error('Create an organisation first');return tenant();}
$('newtenant').onsubmit=task(async e=>{const r=await request('/admin/tenants','POST',Object.fromEntries(new FormData(e.target)));e.target.reset();await refresh();$('tenant').value=r.id;render();msg('Organisation created');});
$('newaccount').onsubmit=task(async e=>{const data=Object.fromEntries(new FormData(e.target));try{await request('/admin/accounts','POST',{...data,tenantId:requireTenant()});}finally{$('password').value='';}e.target.reset();await refresh();msg('Account registered, not verified');});
$('newapp').onsubmit=task(async e=>{const current=generation,t= requireTenant();clearKey();const r=await request('/admin/apps','POST',{...Object.fromEntries(new FormData(e.target)),tenantId:t});if(current!==generation||!token||tenant()!==t)return;$('key').textContent=r.key;$('keyresult').classList.remove('hide');e.target.reset();await refresh();msg('API client created');});
$('clearKey').onclick=clearKey;
$('grantaccount').onchange=loadGrant;$('grantapp').onchange=loadGrant;
async function grant(active){const permissions=[...document.querySelectorAll('[name=scope]:checked')].map(x=>x.value);if(active&&!permissions.length)throw Error('Choose at least one permission');if(!$('grantaccount').value||!$('grantapp').value)throw Error('Select an account and app');await request('/admin/grants','PUT',{tenantId:requireTenant(),accountId:$('grantaccount').value,appId:$('grantapp').value,permissions:active?permissions:[],active});await refresh();msg(active?'Assignment saved':'Assignment revoked');}
$('grantform').onsubmit=task(()=>grant(true));$('revoke').onclick=task(()=>grant(false));
$('tryform').onsubmit=task(async()=>{const key=$('appkey').value;$('appkey').value='';$('tryresult').textContent='';const current=generation;const r=await request('/v1/accounts','GET',undefined,key);if(current===generation&&token)$('tryresult').textContent=JSON.stringify(r,null,2);});
