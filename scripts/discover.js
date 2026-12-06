#!/usr/bin/env node
// Portal discovery kit. Run on an operator's own computer, with an APAD-authorised TEST account.
// See docs/DISCOVERY.md. Nothing here runs on the gateway, and the gateway never loads its output.
//
//   node scripts/discover.js capture --origin https://portal.example --start https://portal.example/login \
//        --authorisation "<APAD authorisation reference for this test account>" [--out discovery/run1] [--keep-options]
//     Opens a visible browser limited to the given origins. YOU sign in (any CAPTCHA or two-step check
//     is yours to complete) and browse. In this terminal:
//       login <name>   snapshot the current page as the sign-in page
//       snap <name>    snapshot the current page
//       list           list snapshots;   quit   close the browser
//
//   node scripts/discover.js generate <run dir> --type apad.vehicle --search <snapshot> --result <snapshot> [--not-found <snapshot>]
//     Writes <run dir>/<type>/adapter-draft.js and REVIEW.md. Offline.
//
//   node scripts/discover.js replay <run dir>
//     Serves the masked pages on 127.0.0.1 for fixture tests. Offline.
import {mkdir,readFile,writeFile,readdir,stat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {parseOrigins,allowedUrl} from '../src/portal/origins.js';
import {isolatedContext} from '../src/portal/guard.js';
import {snapshotPage} from '../src/discovery/capture.js';
import {generateDraft} from '../src/discovery/generate.js';
import {startReplay} from '../src/discovery/replay.js';

const PRIVATE={mode:0o600};

export async function loadRun(dir){
 const manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));
 const snapshots=[];
 for(const f of (await readdir(join(dir,'snapshots'))).filter(f=>f.endsWith('.json')).sort())snapshots.push(JSON.parse(await readFile(join(dir,'snapshots',f),'utf8')));
 return {manifest,snapshots};
}

export async function saveSnapshot(dir,manifest,snap){
 await mkdir(join(dir,'snapshots'),{recursive:true,mode:0o700});
 await writeFile(join(dir,'snapshots',snap.name+'.json'),JSON.stringify(snap,null,1)+'\n',PRIVATE);
 manifest.snapshots=[...(manifest.snapshots||[]).filter(s=>s.name!==snap.name),{name:snap.name,login:snap.login,url:snap.url,capturedAt:snap.capturedAt}];
 await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest,null,1)+'\n',PRIVATE);
}

export function describeSnapshot(s){
 const lines=[`${s.name}${s.login?' (sign-in page)':''}: ${s.url}  ${s.nodes} elements${s.truncated?' (truncated)':''}${s.frames?`, ${s.frames} frame(s) not captured`:''}`];
 for(const [i,f] of s.forms.entries())lines.push(`  form ${i+1} ${f.method.toUpperCase()} ${f.action}: `+f.fields.map(x=>`${x.label||x.name||x.type}${x.s?'':' (no selector)'}`).join(', ')+(f.submit.length?` -> [${f.submit.map(b=>b.text||'submit').join(', ')}]`:''));
 if(s.pairs.length)lines.push('  values: '+s.pairs.map(p=>`${p.label} = ${p.sample}`).join('; '));
 return lines.join('\n');
}

const arg=(argv,n)=>{const i=argv.indexOf('--'+n);return i>=0?argv[i+1]:undefined;};

async function capture(argv){
 const origins=parseOrigins((arg(argv,'origin')||'').split(','));
 const start=arg(argv,'start'),authorisation=(arg(argv,'authorisation')||'').trim();
 if(!origins.size||!start)throw Error('Usage: capture --origin <https origin>[,<origin>] --start <url> --authorisation "<reference>"');
 if(!allowedUrl(start,origins))throw Error('--start must be on one of the --origin origins');
 if(authorisation.length<4)throw Error('--authorisation is required: the reference of APAD\'s authorisation for this test account. Do not run discovery without it.');
 const dir=resolve(arg(argv,'out')||join('discovery',new Date().toISOString().replace(/[:.]/g,'-').slice(0,19)));
 await mkdir(dir,{recursive:true,mode:0o700});
 let manifest;try{manifest=JSON.parse(await readFile(join(dir,'manifest.json'),'utf8'));if(manifest.origins.join()!==[...origins].join())throw Error('This run directory was made for other origins: '+manifest.origins.join(', '));}
 catch(e){if(e.code!=='ENOENT')throw e;manifest={run:dir.split(/[\\/]/).pop(),tool:'get.apad discover 1',created:new Date().toISOString(),origins:[...origins],authorisation,snapshots:[]};await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest,null,1)+'\n',PRIVATE);}
 const keepOptions=argv.includes('--keep-options');
 const {chromium}=await import('playwright');
 const browser=await chromium.launch({headless:false});
 const guard=await isolatedContext(browser,origins);
 try{
  await guard.page.goto(start).catch(e=>console.error('Could not open the start page:',e.message.split('\n')[0]));
  console.log(`Saving to ${dir}\nSign in and browse in the browser window. Commands: login <name> | snap <name> | list | quit`);
  const rl=createInterface({input:process.stdin,output:process.stdout,prompt:'discover> '});rl.prompt();
  for await (const line of rl){
   const [cmd,name]=line.trim().split(/\s+/);
   try{
    if(cmd==='quit'||cmd==='exit')break;
    else if(cmd==='list')console.log((manifest.snapshots||[]).map(s=>`${s.name}${s.login?' (sign-in)':''}  ${s.url}`).join('\n')||'(none)');
    else if(cmd==='snap'||cmd==='login'){
     if(!allowedUrl(guard.page.url(),origins))throw Error('The browser is not on an approved origin.');
     const snap=await snapshotPage(guard.page,{name,login:cmd==='login',keepOptions});
     await saveSnapshot(dir,manifest,snap);console.log(describeSnapshot(snap));
     if(guard.blocked.length)console.log('  requests to other origins were blocked: '+guard.blocked.join(', '));
    }
    else if(cmd)console.log('Commands: login <name> | snap <name> | list | quit');
   }catch(e){console.error(e.message);}
   rl.prompt();
  }
  rl.close();
 }finally{await guard.close();await browser.close();}
 console.log(`Done. Review the files in ${dir} before sharing them, then: node scripts/discover.js generate ${dir} --type apad.<name> --search <snapshot> --result <snapshot> --not-found <snapshot>`);
}

async function generate(argv){
 const dir=argv[0];if(!dir||!(await stat(dir).catch(()=>null))?.isDirectory())throw Error('Usage: generate <run dir> --type apad.<name> --search <snapshot> --result <snapshot> [--not-found <snapshot>]');
 const {manifest,snapshots}=await loadRun(dir),type=arg(argv,'type');
 const out=generateDraft({type,manifest,snapshots,search:arg(argv,'search'),result:arg(argv,'result'),notFound:arg(argv,'not-found')});
 const target=join(dir,type);await mkdir(target,{recursive:true,mode:0o700});
 await writeFile(join(target,'adapter-draft.js'),out.code,PRIVATE);await writeFile(join(target,'REVIEW.md'),out.review,PRIVATE);
 console.log(`Wrote ${join(target,'adapter-draft.js')} and REVIEW.md: ${out.plan.inputs.length} input(s), ${out.plan.outputs.length} output field(s), ${out.plan.todo.length} item(s) to resolve.`);
}

async function replay(argv){
 const dir=argv[0];if(!dir)throw Error('Usage: replay <run dir>');
 const {snapshots}=await loadRun(dir),r=await startReplay(snapshots);
 console.log(`Replaying ${snapshots.length} masked page(s) at ${r.url}\n`+snapshots.map(s=>`  ${s.name}: ${s.url}`).join('\n')+'\nType "show <name>" to choose between pages sharing a path; Ctrl+C to stop.');
 for await (const line of createInterface({input:process.stdin})){const [c,n]=line.trim().split(/\s+/);try{if(c==='show'){r.show(n);console.log('showing',n);}}catch(e){console.error(e.message);}}
 await r.close();
}

async function main(){
 const [cmd,...argv]=process.argv.slice(2);
 if(cmd==='capture')return capture(argv);
 if(cmd==='generate')return generate(argv);
 if(cmd==='replay')return replay(argv);
 throw Error('Usage: node scripts/discover.js capture|generate|replay ... (see docs/DISCOVERY.md)');
}
if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error(e.message);process.exit(1);});
