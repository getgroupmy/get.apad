// Turns masked snapshots into a DRAFT lookup adapter and a review checklist. The draft is a starting
// point for a developer working with an authorised test account: every selector in it is marked
// unverified, and the gateway never loads it (src/portal/adapters.js only knows 'disabled' and
// 'fixture'). Nothing here contacts the portal.
import {markers} from './capture.js';

const SIGN_OUT=/(log[ _-]?out|sign[ _-]?out|log[ _-]?off|keluar)/i;
const PLATE=/\b(plate|no\.? ?pendaftaran|registration (no|number)|vehicle (no|number)|nombor kenderaan)\b/i;
const js=v=>JSON.stringify(v);

// A selector seen on every signed-in page and on no sign-in page. Prefers a sign-out control.
export function signedInMarker(snapshots){
 const login=snapshots.filter(s=>s.login),signed=snapshots.filter(s=>!s.login);
 if(!login.length||!signed.length)return null;
 const loginSel=new Set(login.flatMap(s=>[...markers(s).keys()]));
 const sets=signed.map(markers);
 const common=[...sets[0].values()].filter(m=>!loginSel.has(m.selector)&&sets.every(x=>x.has(m.selector)));
 const rank=m=>(SIGN_OUT.test(m.text+' '+m.selector)?0:10)+({id:0,data:1,href:2,aria:3,name:4,class:5}[m.stability]??9);
 return common.sort((a,b)=>rank(a)-rank(b))[0]||null;
}

// A selector on the not-found page and not on the result page.
export function notFoundMarker(result,notFound){
 if(!notFound)return null;
 const have=markers(result),cands=[...markers(notFound).values()].filter(m=>!have.has(m.selector)&&m.selector!=='body');
 const rank=m=>({data:0,id:1,aria:2,class:3,name:4,href:5}[m.stability]??9);
 return cands.sort((a,b)=>rank(a)-rank(b))[0]||null;
}

export function camel(label,used){
 const words=String(label||'').normalize('NFKD').replace(/[^\x20-\x7e]/g,'').toLowerCase().match(/[a-z0-9]+/g)||[];
 let k=words.map((w,i)=>i?w[0].toUpperCase()+w.slice(1):w).join('').replace(/^\d+/,'')||'field';
 if(k.length>40)k=k.slice(0,40);
 let n=k,i=2;while(used.has(n))n=k+i++;used.add(n);return n;
}

// Shape of a masked sample: dates are recognised; everything else is a string for a person to type.
export function dateOrder(sample){
 if(/^9{4}-9{2}-9{2}$/.test(sample))return 'ymd';
 if(/^9{1,2}[/.-]9{1,2}[/.-]9{4}$/.test(sample))return 'dmy';
 return null;
}

const pathOf=url=>{const u=String(url||'');if(/^https?:/.test(u))return null;const p=u.split('?')[0];return p&&!p.includes('*')?p:null;};

/**
 * @param {{type:string, manifest:object, snapshots:object[], search:string, result:string, notFound?:string}} o
 * Returns {code, review, plan}: code is the draft module, review the checklist (Markdown).
 */
export function generateDraft({type,manifest,snapshots,search,result,notFound}){
 if(!/^[a-z][a-z0-9]*\.[a-z][a-z0-9-]{1,40}$/.test(type||''))throw Error('--type must look like "apad.vehicle"');
 const get=n=>{const s=snapshots.find(x=>x.name===n);if(!s)throw Error('No snapshot named '+n);return s;};
 const S=get(search),R=get(result),N=notFound?get(notFound):null,login=snapshots.find(s=>s.login);
 const todo=[];
 const form=S.forms.find(f=>f.fields.some(x=>!x.hidden)&&f.submit.length);
 if(!form)throw Error(`Snapshot "${search}" has no form with a visible field and a submit button.`);
 if(S.forms.filter(f=>f.fields.length).length>1)todo.push(`"${search}" has several forms; the first with a visible field was used. Check it is the search form.`);
 const used=new Set(),inputs=[];
 for(const f of form.fields.filter(x=>!x.hidden)){
  if(!f.s){todo.push(`Field "${f.label||f.name||f.type}" has no unique selector; add one by hand.`);continue;}
  const key=PLATE.test(f.label||'')||PLATE.test(f.name||'')?(used.has('plate')?camel(f.label||f.name,used):(used.add('plate'),'plate')):camel(f.label||f.name,used);
  let spec;
  if(key==='plate')spec={type:'string',pattern:'^[A-Z0-9]{2,12}$',maxLength:12,note:'plate convention (docs/PORTAL.md)'};
  else if(f.tag==='select')spec={type:'string',pattern:'^[\\s\\S]{1,100}$',maxLength:100,note:'TODO: an enum of the real option values'};
  else if(f.type==='date')spec={type:'date'};
  else{
   let pat=null;if(f.pattern){try{new RegExp('^(?:'+f.pattern+')$');pat='^(?:'+f.pattern+')$';}catch{}}
   const max=Math.min(f.maxlength||100,200);
   spec={type:'string',pattern:pat||`^[A-Za-z0-9 ./-]{1,${max}}$`,maxLength:max,note:pat?'pattern from the page':'TODO: tighten to what the portal accepts'};
  }
  inputs.push({key,field:f,spec});
 }
 if(!inputs.length)throw Error('The search form has no usable fields.');
 const submit=form.submit.find(b=>b.s);if(!submit)throw Error('The search form\'s submit button has no unique selector.');
 const outUsed=new Set(['found']),outputs=[];
 for(const p of R.pairs){const key=PLATE.test(p.label)&&!outUsed.has('plate')?(outUsed.add('plate'),'plate'):camel(p.label,outUsed);outputs.push({key,pair:p,date:dateOrder(p.sample)});}
 if(!outputs.length)todo.push(`No label/value pairs were recognised on "${result}". Add output fields by hand.`);
 const signed=signedInMarker(snapshots),nf=notFoundMarker(R,N);
 if(!signed)todo.push('No signed-in marker was found. Capture the sign-in page with "login <name>" and at least one signed-in page; until then isSignedIn() is always false and every job ends needs_reauth.');
 if(!nf)todo.push(notFound?`Nothing distinguishes "${notFound}" from "${result}" by a stable selector; write the not-found check by hand.`:'No not-found page was captured; capture one so a missing record is not mistaken for a changed page.');
 const searchPath=pathOf(S.url),loginPath=login?pathOf(login.url):null;
 if(!searchPath)todo.push(`The search page's path was masked (${S.url}); set SEARCH_PATH by hand.`);
 for(const x of [...inputs.map(i=>i.field),submit,...outputs.map(o=>o.pair)])if(x.s?.[1]==='path')todo.push(`Selector ${x.s[0]} depends on page structure (no id, name or data attribute); confirm it survives small page changes.`);
 for(const o of outputs.filter(o=>o.date==='dmy'))todo.push(`"${o.pair.label}" looks like day/month/year; confirm the order.`);
 const origins=manifest.origins||[];

 const inputCode=inputs.map(({key,spec,field})=>`    ${js(key)}:{type:${js(spec.type)}${spec.pattern?`,pattern:new RegExp(${js(spec.pattern)})`:''}${spec.maxLength?`,maxLength:${spec.maxLength}`:''},description:${js(field.label||key)}}, // ${spec.note||''} [from ${field.s[0]}]`).join('\n');
 const outputCode=['    found:{type:\'boolean\'},',...outputs.map(o=>`    ${js(o.key)}:{type:${js(o.date?'date':'string')},nullable:true${o.date?'':',maxLength:200'}}, // "${o.pair.label.replace(/\*\//g,'')}" sample ${o.pair.sample.replace(/\*\//g,'')} (${o.pair.how}) [from ${o.pair.s[0].replace(/\*\//g,'')}]`)].join('\n');
 const fillCode=inputs.map(({key,field})=>field.tag==='select'?`   await page.selectOption(${js(field.s[0])},String(input[${js(key)}]));`:`   await page.fill(${js(field.s[0])},String(input[${js(key)}]));`).join('\n');
 const readCode=outputs.map(o=>`    ${js(o.key)}:${o.date?`isoDate(await read(page,${js(o.pair.s[0])}),${js(o.date)})`:`await read(page,${js(o.pair.s[0])})`},`).join('\n');
 const nullCode=outputs.map(o=>`${js(o.key)}:null`).join(',');
 const code=`// DRAFT portal adapter generated by scripts/discover.js on ${new Date().toISOString().slice(0,10)}.
// NOT VERIFIED. It was generated from masked snapshots of ${origins.join(', ')||'(unknown origin)'}, captured by an
// operator signed in with an authorised test account (authorisation: ${String(manifest.authorisation||'').replace(/[\r\n]/g,' ').replace(/\*\//g,'')}).
// Before it can be used:
//   - check every selector and field against the real portal with the same test account;
//   - resolve every TODO here and in REVIEW.md; tighten input patterns and output types;
//   - add fixture tests (the replay server serves the masked pages: node scripts/discover.js replay <run>);
//   - add it to src/portal/adapters.js only once APAD authorisation is confirmed (CLAUDE.md).
// The gateway never loads this file.
const SIGNED_IN=${js(signed?.selector??null)}; // ${signed?`${signed.stability} selector on every signed-in page, absent from the sign-in page`:'TODO: no marker found'}
const NOT_FOUND=${js(nf?.selector??null)}; // ${nf?'present on the not-found page only':'TODO'}
const SEARCH_PATH=${js(searchPath)};${searchPath?'':' // TODO'}
const LOGIN_PATH=${js(loginPath)};
const SUBMIT=${js(submit.s[0])}; // "${submit.text.replace(/\*\//g,'')}"
const EXTRA_ORIGINS=${js(origins.slice(1))};

export function createDraftAdapter(baseUrl=${js(origins[0]||null)}){
 const base=new URL(baseUrl);
 const isSignedIn=async page=>SIGNED_IN!==null&&(await page.locator(SIGNED_IN).count())>0;
 const read=async(page,sel)=>{const l=page.locator(sel);if(!(await l.count()))return null;const t=((await l.first().textContent())??'').replace(/\\s+/g,' ').trim();return t||null;};
 const isoDate=(t,order)=>{if(t===null)return null;const m=order==='ymd'?/^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(t):/^(\\d{1,2})[/.-](\\d{1,2})[/.-](\\d{4})$/.exec(t);if(!m)return t;const [y,mo,d]=order==='ymd'?[m[1],m[2],m[3]]:[m[3],m[2],m[1]];return \`\${y}-\${mo.padStart(2,'0')}-\${d.padStart(2,'0')}\`;};
 return {
  name:'draft',baseUrl:base.origin,origins:new Set([base.origin,...EXTRA_ORIGINS]),loginUrl:new URL(LOGIN_PATH||'/',base).href,isSignedIn,
  async checkSession(page){await page.goto(new URL(SEARCH_PATH,base).href,{waitUntil:'domcontentloaded'});return isSignedIn(page);},
  lookups:{
   ${js(type)}:{
    description:'DRAFT, unverified: generated from portal discovery.',
    input:{
${inputCode}
    },
    output:{
${outputCode}
    },
    async run(page,input){
     await page.goto(new URL(SEARCH_PATH,base).href,{waitUntil:'domcontentloaded'});
     if(!(await isSignedIn(page)))return {signedIn:false};
${fillCode.replace(/^ {3}/gm,'     ')}
     await Promise.all([page.waitForNavigation({waitUntil:'domcontentloaded'}),page.click(SUBMIT)]);
     if(!(await isSignedIn(page)))return {signedIn:false};
     if(NOT_FOUND!==null&&await page.locator(NOT_FOUND).count())return {signedIn:true,record:{found:false,${nullCode}}};
     return {signedIn:true,record:{found:true,
${readCode.replace(/^ {4}/gm,'      ')}
     }};
    },
   },
  },
 };
}
`;
 const row=(...c)=>'| '+c.map(x=>String(x??'').replace(/\|/g,'\\|')).join(' | ')+' |';
 const review=`# Review: ${type} (draft)

Generated ${new Date().toISOString()} from run \`${manifest.run||''}\`. Origins: ${origins.join(', ')}.
Authorisation recorded by the operator: ${String(manifest.authorisation||'').replace(/[\r\n]/g,' ')}

**This draft is unverified.** Check every line below against the real portal, signed in with the same
authorised test account, before anything here is relied on.

## Pages used
${row('Role','Snapshot','Path (masked)')}
${row('---','---','---')}
${row('sign-in',login?.name||'(none)',login?.url||'')}
${row('search',S.name,S.url)}
${row('result',R.name,R.url)}
${row('not found',N?.name||'(none)',N?.url||'')}

## Markers
- Signed in: ${signed?`\`${signed.selector}\` (${signed.stability})`:'**none found**'}
- Not found: ${nf?`\`${nf.selector}\` (${nf.stability})`:'**none found**'}

## Input (search form \`${form.s?.[0]||'?'}\`, ${form.method.toUpperCase()} ${form.action}, ${form.hiddenFields} hidden field(s) carried by the form)
${row('Key','Label','Selector','Kind','Schema')}
${row('---','---','---','---','---')}
${inputs.map(i=>row(i.key,i.field.label,'`'+i.field.s[0]+'`',i.field.s[1],`${i.spec.type} ${i.spec.pattern||''} ${i.spec.note||''}`)).join('\n')}

Submit: \`${submit.s[0]}\` (${submit.s[1]}) "${submit.text}"

## Output
${row('Key','Label','Selector','Kind','Masked sample','Type')}
${row('---','---','---','---','---','---')}
${outputs.map(o=>row(o.key,o.pair.label,'`'+o.pair.s[0]+'`',o.pair.s[1],o.pair.sample,o.date?'date ('+o.date+')':'string')).join('\n')}

## To do
${[...todo,'Decide which output fields the gateway may return at all, and drop the rest: every field returned is personal data an application receives.','Turn string outputs with a fixed set of values into enums, with the values the portal really shows.','Write fixture tests against the replay pages and, with the test account, against the portal.'].map(t=>'- [ ] '+t).join('\n')}
`;
 return {code,review,plan:{signed,notFound:nf,searchPath,inputs:inputs.map(i=>i.key),outputs:outputs.map(o=>o.key),todo}};
}
