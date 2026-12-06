// Example webhook receiver for an application connected to GET.APAD.
//
//   GETAPAD_WEBHOOK_SECRET=whsec_... PORT=8080 node examples/webhook-receiver.js
//
// It verifies every notice before trusting it, ignores repeats of the same delivery, answers fast,
// and does the real work afterwards (here: fetching the details through the API and printing them).
// Behind your own HTTPS endpoint, register its URL in the console under API clients -> Webhook.
import http from 'node:http';
import {verifyWebhook,GetApadClient} from '../sdk/index.js';

/**
 * @param {{secrets:string[], onEvent:(event:object)=>Promise<void>|void, maxBody?:number}} options
 * secrets: the current signing secret, plus the previous one while you switch after a rotation.
 */
export function createWebhookReceiver({secrets,onEvent,maxBody=65536}){
 const seen=new Map(); // delivery id -> time; a real app would keep this in its database
 return http.createServer((req,res)=>{
  if(req.method!=='POST'){res.writeHead(405).end();return;}
  const chunks=[];let size=0;
  req.on('data',c=>{size+=c.length;if(size>maxBody){res.writeHead(413).end();req.destroy();}else chunks.push(c);});
  req.on('end',()=>{
   if(res.writableEnded)return;
   let event;
   try{event=verifyWebhook(req.headers,Buffer.concat(chunks),secrets);}catch{res.writeHead(401).end();return;}
   // Acknowledge first: the gateway retries anything that is not a quick 2xx.
   res.writeHead(204).end();
   if(seen.has(event.id))return;
   seen.set(event.id,Date.now());for(const [k,t] of seen)if(Date.now()-t>86400000)seen.delete(k);
   Promise.resolve(onEvent(event)).catch(e=>console.error('webhook handler failed:',e.message));
  });
 });
}

async function main(){
 const secrets=[process.env.GETAPAD_WEBHOOK_SECRET,process.env.GETAPAD_WEBHOOK_PREVIOUS_SECRET].filter(Boolean);
 if(!secrets.length)throw Error('Set GETAPAD_WEBHOOK_SECRET');
 const apad=process.env.GETAPAD_URL&&process.env.GETAPAD_KEY?new GetApadClient({baseUrl:process.env.GETAPAD_URL,apiKey:process.env.GETAPAD_KEY}):null;
 const server=createWebhookReceiver({secrets,onEvent:async e=>{
  console.log(new Date().toISOString(),e.event,JSON.stringify(e.data));
  // Notices carry ids and statuses only; details come from the API, where access is checked again.
  if(apad&&e.event==='lookup.finished'&&e.data.status==='succeeded')console.log('  result:',JSON.stringify((await apad.getJob(e.data.jobId)).result));
  if(apad&&e.event==='batch.finished')console.log('  results:\n'+await apad.getBatchResultsCsv(e.data.batchId));
  if(apad&&e.event==='submission.updated'&&e.data.status==='submitted')console.log('  receipt:',JSON.stringify((await apad.getSubmission(e.data.submissionId)).receipt));
 }});
 const port=Number(process.env.PORT||8080);server.listen(port,()=>console.log('Listening for GET.APAD webhooks on port',port));
}
if(import.meta.url===`file://${process.argv[1]}`)main().catch(e=>{console.error(e.message);process.exit(1);});
