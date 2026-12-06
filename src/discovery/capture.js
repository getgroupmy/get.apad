// Masked page snapshots for portal discovery (scripts/discover.js).
//
// A snapshot records a page's STRUCTURE: elements, safe attributes, selectors checked for uniqueness
// on the live page, form fields with their labels, and label/value pairs. It does not record what
// the page says about anyone. Masking happens inside the browser, so unmasked text never reaches this
// process or the disk:
//   - Text is masked (letters -> x/X, digits -> 9) except text that is a label: <label>, <dt>,
//     <legend>, <caption>, <summary>, submit buttons outside menus, column headers, the header cells
//     of a key/value table, and short "Something:" texts. Even kept text has runs of 3+ digits masked
//     and is masked whole if it repeats a word shown as data. Navigation links, headings and the
//     page title are masked: they often name the signed-in person or the record.
//   - Attribute values are kept only when they look like identifiers and do not repeat words seen in
//     the page's masked text; URLs keep their path (with data-looking segments masked) and only the
//     names of query parameters. Field values are never read. Option texts are masked unless asked.
//   - No screenshots, no cookies, no storage, no network log.
// The operator still reviews every file before it leaves their computer (docs/DISCOVERY.md).

/* Runs in the page (passed to page.evaluate): must not use anything from this module's scope. */
export function captureInPage({keepOptions=false,maxNodes=5000}={}){
 const SKIP=new Set(['script','style','noscript','template','svg','canvas','video','audio','object','embed','link','meta','base','head','iframe','frame','img','picture','source','track','map','math']);
 const VOID=new Set(['input','br','hr','wbr','col']);
 const FIELD=new Set(['input','select','textarea']);
 const mask=s=>s.replace(/[\p{L}\p{N}]/gu,c=>/\p{N}/u.test(c)?'9':/\p{Lu}/u.test(c)?'X':'x');
 const norm=s=>s.replace(/\s+/g,' ').trim();
 const cut=s=>s.length>200?s.slice(0,200)+'…':s;
 const keepSafe=s=>{s=norm(s);return s.length>80?mask(s):s.replace(/\d{3,}/g,m=>'9'.repeat(m.length));};
 const wordsOf=s=>s.match(/[\p{L}\p{N}][\p{L}\p{N}._@+-]*/gu)||[];
 // Key/value tables: no header section, every row starts with exactly one <th>.
 const kvTable=t=>{const rows=[...t.rows];return rows.length>0&&!t.tHead&&rows.every(r=>r.cells.length>1&&r.cells[0].localName==='th'&&[...r.cells].filter(c=>c.localName==='th').length===1);};
 const keptByContext=el=>{
  if(!el)return false;
  if(el.closest('label,dt,legend,caption,summary,thead,th[scope=col]'))return true;
  // Submit and reset buttons only: menu buttons and navigation often show the signed-in person's name.
  const b=el.closest('button');
  if(b)return ['submit','reset'].includes(b.type)&&!b.hasAttribute('aria-haspopup')&&!b.hasAttribute('aria-expanded')&&!b.closest('nav,header,[role=navigation],[role=menu],[role=menubar]');
  const th=el.closest('th');
  if(th){const t=th.closest('table');if(t&&(t.rows[0]===th.parentElement||kvTable(t)))return true;}
  return false;
 };
 const colonLabel=s=>{s=norm(s);return s.length>1&&s.length<=40&&/:$/.test(s)&&!/\d/.test(s);};
 const keptText=node=>keptByContext(node.parentElement)||colonLabel(node.nodeValue);
 const visibleText=node=>{const p=node.parentElement;return p&&!SKIP.has(p.localName)&&!p.closest('script,style,noscript,template,svg');};

 // Words shown as data on this page: attribute values repeating one of them are masked.
 const dataWords=new Set();
 {const w=document.createTreeWalker(document.body||document.documentElement,NodeFilter.SHOW_TEXT);
  for(let n=w.nextNode();n;n=w.nextNode())if(visibleText(n)&&!keptText(n))for(const x of wordsOf(n.nodeValue))if(x.length>1)dataWords.add(x.toLowerCase());}
 // Identifier-like: starts with a letter, no long digit runs, not a code such as a plate number.
 const idLike=t=>/^[A-Za-z_][\w:.-]{0,63}$/.test(t)&&!/\d{4,}/.test(t)&&!(/^[A-Z0-9]+$/.test(t)&&/\d/.test(t));
 const safeToken=t=>idLike(t)&&!dataWords.has(t.toLowerCase());
 const safeText=s=>{s=keepSafe(s);return wordsOf(s).some(x=>dataWords.has(x.toLowerCase()))?mask(s):s;};
 const maskUrl=raw=>{
  let u;try{u=new URL(raw,location.href);}catch{return '*';}
  if(u.protocol!=='http:'&&u.protocol!=='https:')return '*';
  const path=u.pathname.split('/').map(seg=>{if(!seg)return seg;let d=seg;try{d=decodeURIComponent(seg);}catch{}return idLike(d)?seg:'*';}).join('/');
  const keys=[...new Set([...u.searchParams.keys()])].map(k=>idLike(k)?k:'*');
  return (u.origin===location.origin?'':u.origin)+path+(keys.length?'?'+keys.map(k=>k+'=*').join('&'):'');
 };
 const TOKENS=new Set(['id','name','for','form','list']),TOKEN_LISTS=new Set(['class','headers','aria-labelledby','aria-describedby','aria-controls']);
 const RAW=new Set(['type','role','method','scope','autocomplete','inputmode','required','readonly','disabled','multiple','hidden','aria-hidden','aria-live','aria-expanded','aria-required','colspan','rowspan','maxlength','minlength','pattern','min','max','step','enctype','target','checked','selected']);
 const TEXTY=new Set(['aria-label','title','placeholder','alt']),URLS=new Set(['href','action']);
 function attrs(el){
  const out={},tag=el.localName;
  for(const {name,value} of el.attributes){
   if(TOKENS.has(name))out[name]=safeToken(value)?value:'*';
   else if(TOKEN_LISTS.has(name)){const k=value.split(/\s+/).filter(safeToken);if(k.length)out[name]=k.join(' ');}
   else if(name.startsWith('data-')&&/^data-[a-z0-9-]{1,40}$/.test(name))out[name]=value===''||safeToken(value)?value:'*';
   else if(RAW.has(name))out[name]=value.length<=200?value:'*';
   else if(TEXTY.has(name))out[name]=safeText(value);
   else if(URLS.has(name))out[name]=maskUrl(value);
   else if(name==='value'){
    if(tag==='input'&&['submit','button','reset'].includes((el.getAttribute('type')||'').toLowerCase()))out.value=safeText(value);
    else if(tag==='option'||tag==='button')out.value=keepOptions&&tag==='option'?keepSafe(value):'*';
   }
  }
  return out;
 }

 // Selectors, verified unique on the live page. Only values that survived masking are used.
 const esc=s=>CSS.escape(s),str=s=>'"'+s.replace(/["\\]/g,'\\$&')+'"';
 const uniq=s=>{try{return document.querySelectorAll(s).length===1;}catch{return false;}};
 const stableCache=new Map();
 function stable(el){
  if(stableCache.has(el))return stableCache.get(el);
  const a=attrMap.get(el)||attrs(el),tag=el.localName;let r=null;
  const tries=[];
  if(a.id&&a.id!=='*'&&!/\d{3,}/.test(a.id))tries.push(['#'+esc(a.id),'id']);
  for(const [k,v] of Object.entries(a))if(k.startsWith('data-')&&v&&v!=='*')tries.push([`${tag}[${k}=${str(v)}]`,'data']);
  if(a.name&&a.name!=='*')tries.push([`${tag}[name=${str(a.name)}]`,'name']);
  if(tag==='a'&&a.href&&a.href===el.getAttribute('href')&&!a.href.includes('?'))tries.push([`a[href=${str(a.href)}]`,'href']);
  if(a['aria-label']&&!/[x9X]{3,}/.test(a['aria-label']))tries.push([`${tag}[aria-label=${str(a['aria-label'])}]`,'aria']);
  if(a.class){const cl=a.class.split(' ');for(const c of cl)tries.push([`${tag}.${esc(c)}`,'class']);if(cl.length>1)tries.push([tag+cl.map(c=>'.'+esc(c)).join(''),'class']);}
  for(const t of tries)if(uniq(t[0])){r=t;break;}
  stableCache.set(el,r);return r;
 }
 function selector(el){
  const s=stable(el);if(s)return s;
  const steps=[];let cur=el,anchor=null;
  while(cur&&cur!==document.body&&cur!==document.documentElement){
   const p=cur.parentElement;if(!p)break;
   const same=[...p.children].filter(c=>c.localName===cur.localName);
   steps.unshift(cur.localName+(same.length>1?`:nth-of-type(${same.indexOf(cur)+1})`:''));
   cur=p;const st=cur!==document.body?stable(cur):null;if(st){anchor=st[0];break;}
  }
  const s2=(anchor||'body')+' > '+steps.join(' > ');
  return uniq(s2)?[s2,'path']:null;
 }

 const attrMap=new Map();let count=0,truncated=false;
 function walk(el){
  if(count>=maxNodes){truncated=true;return null;}
  count++;
  const tag=el.localName,a=attrs(el);attrMap.set(el,a);
  const node={t:tag,a};
  const st=stable(el);if(st)node.s=st;
  if(typeof el.checkVisibility==='function'&&!el.checkVisibility())node.h=1;
  if(VOID.has(tag)||tag==='select')return Object.assign(node,tag==='select'?{o:[...el.options].slice(0,100).map(o=>keepOptions?keepSafe(o.text):mask(norm(o.text)))}:{});
  if(tag==='textarea')return node;
  const c=[];
  for(const ch of el.childNodes){
   if(ch.nodeType===3){const t=norm(ch.nodeValue);if(!t)continue;const k=keptText(ch);c.push(k?{x:cut(safeText(t)),k:1}:{x:cut(mask(t))});}
   else if(ch.nodeType===1){
    if(ch.localName==='iframe'||ch.localName==='frame'){c.push({t:ch.localName,a:{src:(()=>{try{return new URL(ch.src,location.href).origin;}catch{return '*';}})()}});continue;}
    if(SKIP.has(ch.localName))continue;
    const n=walk(ch);if(n)c.push(n);
   }
  }
  if(c.length)node.c=c;
  return node;
 }
 const body=walk(document.body||document.documentElement);

 // Form fields with labels, and how each form is submitted.
 const labelOf=el=>{
  const l=el.labels&&el.labels[0];if(l)return keepSafe(l.textContent||'').replace(/\s*[:*]+\s*$/,'')||null;
  if(el.getAttribute('aria-label'))return safeText(el.getAttribute('aria-label'));
  const by=el.getAttribute('aria-labelledby');if(by){const t=by.split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' ');if(norm(t))return safeText(t);}
  if(el.getAttribute('placeholder'))return safeText(el.getAttribute('placeholder'));
  return null;
 };
 const isField=el=>FIELD.has(el.localName)&&!(el.localName==='input'&&['hidden','submit','button','image','reset'].includes(el.type));
 const isSubmit=el=>(el.localName==='button'&&(el.type||'submit')==='submit')||(el.localName==='input'&&['submit','image'].includes(el.type));
 const forms=[...document.forms].map(f=>({
  s:selector(f),method:(f.getAttribute('method')||'get').toLowerCase(),action:maskUrl(f.getAttribute('action')||location.href),
  hiddenFields:[...f.elements].filter(e=>e.localName==='input'&&e.type==='hidden').length,
  fields:[...f.elements].filter(isField).map(e=>{const a=attrMap.get(e)||attrs(e);return {s:selector(e),tag:e.localName,type:e.localName==='input'?e.type:e.localName,name:a.name??null,id:a.id??null,label:labelOf(e),
   required:e.required||null,maxlength:e.maxLength>0?e.maxLength:null,pattern:e.getAttribute('pattern')||null,hidden:typeof e.checkVisibility==='function'&&!e.checkVisibility()||null,
   ...(e.localName==='select'?{options:[...e.options].slice(0,100).map(o=>({text:keepOptions?keepSafe(o.text):mask(norm(o.text)),value:keepOptions?keepSafe(o.value):'*'}))}:{})};}),
  submit:[...f.elements].filter(isSubmit).map(e=>({s:selector(e),text:keepSafe(e.localName==='input'?e.value||'':e.textContent||'')})),
 }));

 // Label/value pairs: <dt>/<dd>, key/value tables, column headers over the first data row, and
 // "Label:" cells or spans followed by their value.
 const pairs=[];
 const sample=el=>cut(mask(norm(el.textContent||'')));
 const addPair=(label,el,how)=>{label=keepSafe(label).replace(/\s*:\s*$/,'');if(!label||/^[xX9\s\p{P}\p{S}]+$/u.test(label))return;const s=selector(el);if(s)pairs.push({label,s,sample:sample(el),how});};
 for(const dt of document.querySelectorAll('dt')){let n=dt.nextElementSibling;if(n&&n.localName==='dd')addPair(dt.textContent||'',n,'dl');}
 for(const t of document.querySelectorAll('table')){
  if(kvTable(t)){for(const r of t.rows)addPair(r.cells[0].textContent||'',r.cells[1],'table-row');continue;}
  const head=t.tHead?.rows[0]||t.rows[0];if(!head||![...head.cells].every(c=>c.localName==='th'))continue;
  const first=[...t.rows].find(r=>r!==head&&[...r.cells].some(c=>c.localName==='td'));if(!first)continue;
  [...first.cells].forEach((c,i)=>{if(head.cells[i])addPair(head.cells[i].textContent||'',c,'table-column');});
 }
 for(const el of document.querySelectorAll('body *')){
  if(el.children.length||el.closest('dt,th,label,button,option,select,thead'))continue;
  const t=el.textContent||'';if(!colonLabel(t))continue;
  const next=el.nextElementSibling||(el.localName==='td'?null:el.parentElement?.nextElementSibling);
  if(next&&!FIELD.has(next.localName))addPair(t,next,'colon');
 }
 return {url:maskUrl(location.href),title:mask(norm(document.title||'')),body,forms,pairs,nodes:count,truncated};
}

// Non-label text must be fully masked; label text may hold no digit run. Throws if anything slipped.
export function assertMasked(snapshot){
 const bad=[];
 const walk=n=>{if(!n)return;if('x' in n){if(n.k?/\d{3,}/.test(n.x):!/^[xX9\s\p{P}\p{S}]*$/u.test(n.x))bad.push(n.x.slice(0,20));return;}for(const c of n.c||[])walk(c);};
 walk(snapshot.body);
 for(const p of snapshot.pairs||[])if(!/^[xX9\s\p{P}\p{S}]*$/u.test(p.sample))bad.push('pair '+p.label);
 if(bad.length)throw Error('Snapshot masking check failed; nothing was saved ('+bad.length+' text item(s)).');
 return snapshot;
}

// Snapshot of the page's main frame. Frames are listed by origin only, never entered.
export async function snapshotPage(page,{name,login=false,keepOptions=false,maxNodes}={}){
 if(!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name||''))throw Error('Snapshot names are lowercase letters, digits and hyphens.');
 await page.waitForLoadState('domcontentloaded');
 const snap=await page.evaluate(captureInPage,{keepOptions,maxNodes});
 return assertMasked({name,login:!!login,capturedAt:new Date().toISOString(),...snap,frames:page.frames().length-1});
}

// Elements that can tell pages apart: stable selectors that are visible, with any kept text.
export function markers(snapshot){
 const out=new Map();
 const walk=n=>{if(!n||'x' in n)return;if(n.s&&n.s[1]!=='path'&&!n.h){const kept=(n.c||[]).filter(c=>c.k).map(c=>c.x).join(' ');if(!out.has(n.s[0]))out.set(n.s[0],{selector:n.s[0],stability:n.s[1],text:kept});}for(const c of n.c||[])walk(c);};
 walk(snapshot.body);return out;
}
