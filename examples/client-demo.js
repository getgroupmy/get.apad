// Command-line tour of the GET.APAD client.
//
//   export GETAPAD_URL=https://gateway.example.org GETAPAD_KEY=<API key>
//   node examples/client-demo.js accounts
//   node examples/client-demo.js lookups
//   node examples/client-demo.js lookup <accountId> fixture.record '{"reference":"ABC-123"}'
//   node examples/client-demo.js vehicle <accountId> "WXY 1234"
//   node examples/client-demo.js plates <accountId> plates.txt        (one plate per line; prints CSV)
//   node examples/client-demo.js submit <accountId> fixture.application '{"applicant":"Alice Tan","vehicles":3,"startDate":"2027-01-01"}' [idempotencyKey]
//   node examples/client-demo.js status <submissionId>
//
// `submit` prepares a draft, checks the hash, asks for approval and waits: a person must approve it in
// the console before anything is sent. Re-running with the same idempotencyKey is safe.
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {GetApadClient,GetApadError} from '../sdk/index.js';

const [cmd,...args]=process.argv.slice(2);
const apad=new GetApadClient({baseUrl:process.env.GETAPAD_URL||'',apiKey:process.env.GETAPAD_KEY||''});
const show=x=>console.log(JSON.stringify(x,null,2));
try{
 switch(cmd){
  case 'accounts':show(await apad.listAccounts());break;
  case 'lookups':show(await apad.listLookups());break;
  case 'vehicle':show(await apad.lookupVehicleByPlate(args[0],args[1]));break;
  case 'plates':{
   const plates=(await readFile(args[1],'utf8')).split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
   const b=await apad.lookupPlates(args[0],plates);console.error(`Batch ${b.id}: ${b.total} plates queued. Waiting…`);
   const done=await apad.waitForBatch(b.id,{intervalMs:5000,timeoutMs:Number(process.env.WAIT_MS||1800000)});
   console.error(`Batch ${done.status}${done.stopReason?' ('+done.stopReason+')':''}: ${JSON.stringify(done.counts)}`);
   process.stdout.write(await apad.getBatchResultsCsv(b.id));break;}
  case 'lookup':{const job=await apad.lookupAndWait(args[0],args[1],JSON.parse(args[2]));show(job);break;}
  case 'submit':{
   const s=await apad.prepareAndRequest(args[0],{type:args[1],payload:JSON.parse(args[2]),idempotencyKey:args[3]||'demo-'+randomUUID()});
   console.log(`Submission ${s.id} is ${s.status}. Payload hash ${s.payloadHash}: approve it in the console. Waiting…`);
   show(await apad.waitForSubmission(s.id,{timeoutMs:Number(process.env.WAIT_MS||600000)}));break;}
  case 'status':show(await apad.getSubmission(args[0]));break;
  default:console.log('Commands: accounts | lookups | lookup <account> <type> <json> | vehicle <account> <plate> | plates <account> <file> | submit <account> <type> <json> [key] | status <submission>');process.exitCode=2;
 }
}catch(e){
 if(e instanceof GetApadError){console.error(`Error ${e.status} ${e.code}${e.index!==undefined?' at item '+e.index:''}${e.fields?' ('+e.fields.join(', ')+')':''}${e.currentStatus?' status '+e.currentStatus:''}`);process.exitCode=1;}
 else throw e;
}
