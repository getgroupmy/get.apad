// Portal adapters drive one portal. The choices are 'disabled' (default), 'fixture' (the fake portal
// in test/fixtures; refuses any non-loopback address) and 'apad' (src/portal/apad.js: the live iSPKP
// portal, lookups only, each needing a recorded APAD authorisation, run under src/live.js). Selectors are
// never invented: they come from studying the portal with an authorised account (docs/DISCOVERY.md).
//
// An adapter provides:
//   name, baseUrl, origins (Set of approved origins), loginUrl
//   needsAuthorisation (optional): lookups run only under a recorded APAD authorisation (src/portal-authorisation.js)
//   isSignedIn(page), checkSession(page) -> boolean
//   lookups: {type: {description, input, output, run(page,input)}}. input/output are schemas
//     (src/portal/schema.js). run returns {signedIn:false} when the portal asks for sign-in, or
//     {signedIn:true,record} where record is checked against output before anyone sees it.
//   submissions: {type: {description, payload, receipt, submit(page,payload,{reference}), reconcile(page,{reference})}}.
//     reference is the gateway's own submission id, entered in the portal where it allows a client
//     reference so that an uncertain submission can be found again. submit returns:
//       {signedIn:false}                      only if it is CERTAIN nothing was sent (checked before submitting)
//       {signedIn:true,outcome:'accepted',receipt}
//       {signedIn:true,outcome:'rejected',reason}  the portal refused it; nothing was recorded
//     Anything else, including any error or timeout, is treated as an uncertain outcome.
//     reconcile is read-only and returns {signedIn:false} or {signedIn:true,found,receipt}.
import {parseOrigins} from './origins.js';
import {apadAdapter} from './apad.js';
import {vehicleCheck,registration,classGroup,notFoundVehicle,sandboxVehicle,sandboxReceipt as evpSandboxReceipt} from './evp.js';

// The fixture's selectors and lookup types belong to test/fixtures/fake-portal.js, not to APAD.
function fixtureAdapter(baseUrl){
 const base=new URL(baseUrl);
 if(!['localhost','127.0.0.1'].includes(base.hostname))throw Error('The fixture adapter only targets a loopback test portal');
 const origins=parseOrigins([base.origin]);
 // True when the current page is a signed-in portal page. Never fills in credentials.
 const isSignedIn=async page=>(await page.locator('[data-fixture="signed-in"]').count())>0;
 const text=async(page,field)=>(await page.locator(`[data-fixture="record"] [data-field="${field}"]`).textContent())?.trim()??'';
 return {
  name:'fixture',baseUrl:base.origin,origins,loginUrl:base.origin+'/login',isSignedIn,
  async checkSession(page){await page.goto(base.origin+'/home',{waitUntil:'domcontentloaded'});return isSignedIn(page);},
  lookups:{
   'fixture.record':{
    description:'Test-only record lookup on the fixture portal.',
    input:{reference:{type:'string',pattern:/^[A-Z0-9-]{1,20}$/,maxLength:20,description:'Record reference'}},
    output:{
     found:{type:'boolean'},
     reference:{type:'string',maxLength:20},
     status:{type:'enum',values:['active','expired','pending'],nullable:true},
     validUntil:{type:'date',nullable:true},
    },
    async run(page,{reference}){
     const url=new URL('/records',base);url.searchParams.set('ref',reference);
     await page.goto(url.href,{waitUntil:'domcontentloaded'});
     if(!(await isSignedIn(page)))return {signedIn:false};
     if(await page.locator('[data-fixture="not-found"]').count())return {signedIn:true,record:{found:false,reference,status:null,validUntil:null}};
     const validUntil=await text(page,'valid-until');
     return {signedIn:true,record:{found:true,reference:await text(page,'reference'),status:await text(page,'status'),validUntil:validUntil||null}};
    },
   },
   // eVP vehicle check (src/portal/evp.js): the fixture's Verify form. Reads only the fields it declares;
   // the address, chassis and engine number on the page are never read.
   'fixture.evp_vehicle_check':{...vehicleCheck,sandboxRecord:sandboxVehicle,
    async run(page,{plate}){
     await page.goto(base.origin+'/evp',{waitUntil:'domcontentloaded'});
     if(!(await isSignedIn(page)))return {signedIn:false};
     await page.fill('#evp-regno',plate);
     await Promise.all([page.waitForURL('**/evp/check**',{waitUntil:'domcontentloaded'}),page.click('#evp-verify')]);
     if(!(await isSignedIn(page)))return {signedIn:false};
     if(await page.locator('[data-fixture="not-found"]').count())return {signedIn:true,record:notFoundVehicle(plate)};
     const f=async k=>((await page.locator(`[data-fixture="evp-vehicle"] [data-field="${k}"]`).textContent())??'').trim()||null;
     // A number the page shows as anything but digits stays text, so the record fails its type and is not returned.
     const int=s=>s!==null&&/^\d+$/.test(s)?Number(s):s;
     const bodyType=await f('body-type');
     return {signedIn:true,record:{found:true,plate:await f('regno'),make:await f('make'),model:await f('model'),yearMade:int(await f('year-made')),registeredOn:await f('registered-on'),
      status:await f('status'),engineCc:int(await f('engine-cc')),usageType:await f('usage-type'),bodyType,seats:int(await f('seats')),colour:await f('colour'),ownerName:await f('owner-name'),classGroup:classGroup(bodyType)}};
    },
   },
  },
  submissions:{
   'fixture.application':{
    description:'Test-only application on the fixture portal.',
    payload:{
     applicant:{type:'string',pattern:/^[A-Za-z][A-Za-z .'-]{0,79}$/,maxLength:80,description:'Applicant name'},
     vehicles:{type:'integer',min:1,max:50,description:'Number of vehicles'},
     startDate:{type:'date',description:'Start date'},
    },
    receipt:{receiptNumber:{type:'string',pattern:/^APP-\d{5}$/,maxLength:9}},
    // What the sandbox (src/sandbox.js) returns as the receipt, from the submission id.
    sandboxReceipt:id=>({receiptNumber:'APP-'+String(parseInt(id.replace(/-/g,'').slice(0,8),16)%100000).padStart(5,'0')}),
    async submit(page,payload,{reference}){
     await page.goto(base.origin+'/applications/new',{waitUntil:'domcontentloaded'});
     // Not signed in: the form was never reached, so nothing can have been sent.
     if(!(await isSignedIn(page)))return {signedIn:false};
     await page.fill('#applicant',payload.applicant);await page.fill('#vehicles',String(payload.vehicles));
     await page.fill('#start',payload.startDate);await page.fill('#yourref',reference);
     await Promise.all([page.waitForURL('**/applications',{waitUntil:'domcontentloaded',timeout:0}),page.click('#submit')]);
     const rejected=page.locator('[data-fixture="rejected"]');
     if(await rejected.count())return {signedIn:true,outcome:'rejected',reason:await rejected.getAttribute('data-reason')};
     const receipt=page.locator('[data-fixture="receipt"]');
     if(await receipt.count())return {signedIn:true,outcome:'accepted',receipt:{receiptNumber:(await receipt.textContent()).trim()}};
     throw Error('unrecognised_response');
    },
    async reconcile(page,{reference}){
     const url=new URL('/applications',base);url.searchParams.set('yourref',reference);
     await page.goto(url.href,{waitUntil:'domcontentloaded'});
     if(!(await isSignedIn(page)))return {signedIn:false};
     if(await page.locator('[data-fixture="not-found"]').count())return {signedIn:true,found:false};
     const receipt=page.locator('[data-fixture="receipt"]');
     if(await receipt.count())return {signedIn:true,found:true,receipt:{receiptNumber:(await receipt.textContent()).trim()}};
     throw Error('unrecognised_response');
    },
   },
   // eVP registration (src/portal/evp.js), owner is the driver: the fixture's Add eVP form.
   'fixture.evp_registration':{...registration,sandboxReceipt:evpSandboxReceipt,
    async submit(page,p,{reference}){
     await page.goto(base.origin+'/evp/new',{waitUntil:'domcontentloaded'});
     if(!(await isSignedIn(page)))return {signedIn:false};
     await page.fill('#evp-regno',p.vehicleRegNo);await page.selectOption('#evp-class',p.vehicleClass);await page.fill('#evp-state',p.operationalState);
     await page.fill('#evp-owner',p.ownerName);await page.fill('#evp-phone',p.ownerPhone);await page.fill('#evp-date',p.applicationDate);
     await page.selectOption('#evp-idtype',p.ownerIdType);await page.fill('#evp-idno',p.ownerIdNumber);await page.setChecked('#evp-owner-driver',p.ownerIsDriver===true);
     await page.fill('#evp-yourref',reference);
     await Promise.all([page.waitForURL('**/evp/applications',{waitUntil:'domcontentloaded',timeout:0}),page.click('#evp-save')]);
     const rejected=page.locator('[data-fixture="rejected"]');
     if(await rejected.count())return {signedIn:true,outcome:'rejected',reason:await rejected.getAttribute('data-reason')};
     const receipt=page.locator('[data-fixture="receipt"]');
     if(await receipt.count())return {signedIn:true,outcome:'accepted',receipt:{evpReference:(await receipt.textContent()).trim()}};
     throw Error('unrecognised_response');
    },
    async reconcile(page,{reference}){
     const url=new URL('/evp/applications',base);url.searchParams.set('yourref',reference);
     await page.goto(url.href,{waitUntil:'domcontentloaded'});
     if(!(await isSignedIn(page)))return {signedIn:false};
     if(await page.locator('[data-fixture="not-found"]').count())return {signedIn:true,found:false};
     const receipt=page.locator('[data-fixture="receipt"]');
     if(await receipt.count())return {signedIn:true,found:true,receipt:{evpReference:(await receipt.textContent()).trim()}};
     throw Error('unrecognised_response');
    },
   },
  },
 };
}

export function loadAdapter(name=process.env.PORTAL_ADAPTER||'disabled',config={baseUrl:process.env.FIXTURE_PORTAL_URL}){
 if(name==='disabled')return null;
 if(name==='fixture'){if(!config.baseUrl)throw Error('FIXTURE_PORTAL_URL is required for the fixture adapter');return fixtureAdapter(config.baseUrl);}
 // The live APAD portal: lookups only, each needing a recorded authorisation (src/portal-authorisation.js);
 // runs only under src/live.js (npm run live), never the per-job worker. APAD_TEST_PORTAL_URL points it
 // at the fake iSPKP in test/fixtures instead (loopback only; apadAdapter refuses anything else).
 if(name==='apad')return apadAdapter({vehicleClass:config.vehicleClass??(process.env.APAD_VEHICLE_CLASS||'PRIVATE'),...((config.apadBaseUrl??process.env.APAD_TEST_PORTAL_URL)?{baseUrl:config.apadBaseUrl??process.env.APAD_TEST_PORTAL_URL}:{})});
 throw Error('Unknown PORTAL_ADAPTER: '+name);
}

// The fixture adapter's lookup and submission types, for the sandbox when no adapter is enabled. Never
// used to reach anything: the base address is a closed loopback port.
export const fixtureCatalog=()=>{const a=fixtureAdapter('http://127.0.0.1:9');return {lookups:a.lookups,submissions:a.submissions};};

// What the console and the re-authentication helper may know: no secrets.
export const describe=a=>a?{adapter:a.name,live:!!a.live,needsAuthorisation:!!a.needsAuthorisation,baseUrl:a.baseUrl,loginUrl:a.loginUrl,origins:[...a.origins],lookups:Object.keys(a.lookups||{}),submissions:Object.keys(a.submissions||{})}:{adapter:'disabled',origins:[],lookups:[],submissions:[]};
