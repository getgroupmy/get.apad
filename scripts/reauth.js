#!/usr/bin/env node
// Manual re-authentication for one APAD account. Run on an operator's own computer (it opens a
// visible browser window):
//
//   GATEWAY_URL=https://gateway.example node scripts/reauth.js --tenant <organisation id> --account <account id>
//
// 1. Signs in to the gateway console as you (password, then two-step code if enabled).
// 2. Opens the portal sign-in page in a fresh browser. YOU sign in there, solving any CAPTCHA or MFA
//    yourself. This script never types portal credentials and never touches a CAPTCHA.
// 3. When the adapter sees you are signed in, it uploads the session (cookies for approved portal
//    origins only) to the gateway, where it is stored encrypted. Then it closes the browser.
import {chromium} from 'playwright';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {loadAdapter} from '../src/portal/adapters.js';
import {allowedUrl,filterState} from '../src/portal/origins.js';
import {isolatedContext} from '../src/portal/guard.js';

// Waits until the person has signed in on `page`, then returns the session limited to approved origins.
export async function captureSession(page,adapter,{timeoutMs=10*60*1000,pollMs=2000}={}){
 const end=Date.now()+timeoutMs;
 while(Date.now()<end){
  if(page.isClosed())throw Error('The browser window was closed before sign-in finished.');
  if(allowedUrl(page.url(),adapter.origins)&&await adapter.isSignedIn(page).catch(()=>false))return filterState(await page.context().storageState(),adapter.origins);
  await sleep(pollMs);
 }
 throw Error('Timed out waiting for sign-in.');
}

// Fresh isolated context restricted to the adapter's origins, opened at its sign-in page.
// Returns {page, close()}; close() also stops its origin proxy.
export async function openSignIn(browser,adapter){
 const guard=await isolatedContext(browser,adapter.origins);
 try{await guard.page.goto(adapter.loginUrl);}catch(e){await guard.close();throw e;}
 return guard;
}

function ask(question,{hidden=false}={}){
 const rl=createInterface({input:process.stdin,output:process.stdout,terminal:true});
 if(hidden)rl._writeToOutput=s=>{if(s.includes(question))process.stdout.write(s);};
 return new Promise(res=>rl.question(question,a=>{rl.close();if(hidden)process.stdout.write('\n');res(a.trim());}));
}

async function main(){
 const arg=n=>{const i=process.argv.indexOf('--'+n);return i>0?process.argv[i+1]:undefined;};
 const gateway=(process.env.GATEWAY_URL||'http://127.0.0.1:3000').replace(/\/$/,''),tenantId=arg('tenant'),accountId=arg('account');
 if(!tenantId||!accountId)throw Error('Usage: node scripts/reauth.js --tenant <organisation id> --account <account id>');
 const call=async(path,{method='GET',token,body}={})=>{const r=await fetch(gateway+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(`${path}: ${d.error||r.status}`);return d;};
 const username=await ask('Console username: '),password=await ask('Console password: ',{hidden:true});
 let login=await call('/admin/session/login',{method:'POST',body:{username,password}});
 if(login.mfaRequired)login=await call('/admin/session/mfa',{method:'POST',body:{challenge:login.challenge,code:await ask('Two-step code: ')}});
 const token=login.token;
 try{
  const info=await call('/admin/portal',{token});
  if(info.adapter==='disabled')throw Error('The gateway has no portal adapter enabled.');
  const adapter=loadAdapter(info.adapter,{baseUrl:info.baseUrl});
  const browser=await chromium.launch({headless:false});
  try{
   const signIn=await openSignIn(browser,adapter);
   console.log('Sign in to the portal in the browser window. Complete any CAPTCHA or two-step check yourself.\nWaiting for you to finish (up to 10 minutes)...');
   const storageState=await captureSession(signIn.page,adapter).finally(()=>signIn.close());
   const r=await call(`/admin/accounts/${accountId}/session`,{method:'PUT',token,body:{tenantId,storageState}});
   console.log(`Session saved (${r.cookies} cookie${r.cookies===1?'':'s'}). Use "Check session" in the console to confirm it works.`);
  }finally{await browser.close();}
 }finally{await call('/admin/session/logout',{method:'POST',token}).catch(()=>{});}
}

if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error(e.message);process.exit(1);});
