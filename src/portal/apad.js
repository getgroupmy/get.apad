// The live APAD (iSPKP) adapter: vehicle data by plate, read from the portal's own eVP "Verify" check.
// Everything here was observed on the live portal on 2026-12-10 from an operator's own signed-in
// session (docs/ISPKP-EVP-FINDINGS.md); nothing is invented.
//
// This portal ends a session on any fresh page load, so the adapter is `live`: it only works inside
// one page that a person signed in to and that has been kept open since (src/live.js). It never
// loads an address after sign-in, never types credentials, never touches the CAPTCHA and never
// clicks Save: the Add eVP dialog is opened, Verify is clicked, the portal's own reply is read, and
// the dialog is cancelled.
import {parseOrigins} from './origins.js';

// Selectors of the Add eVP dialog (IBL > eVP Registration > Add Information).
export const EVP_DIALOG={
 open:'button:has-text("Add Information")',
 dialog:'mat-dialog-container',
 plate:'mat-dialog-container input[formcontrolname="vehRegNo"]',
 verify:'mat-dialog-container button.btn_save:has-text("Verify")',
 // Shown under the plate field when JPJ has no such vehicle: "JPJ validation failed!"
 error:'mat-dialog-container div.error-message',
 // Closes the dialog without saving. An adapter must never click Save.
 cancel:'mat-dialog-container button.btn_previous:has-text("Cancel")',
};
// The request the page itself sends when Verify is clicked, for recognising its response. The adapter
// never sends it.
export const VERIFY_REQUEST={method:'PUT',path:'/iapi/integration',marker:'CheckingVehicleInfo'};
export const JPJ_FOUND='GLB000000I',JPJ_NOT_FOUND='VEL000001E';

// Convention for every adapter: a plate lookup takes exactly {plate}.
export const vehicleInput={plate:{type:'string',pattern:/^[A-Z0-9]{2,12}$/,maxLength:12,description:'Plate number, uppercase, no spaces'}};
// Deliberately leaves out the owner's address and the chassis and engine numbers: a vehicle check
// does not need them, and they are personal data.
const code=n=>({type:'string',pattern:/^[A-Z0-9]{1,6}$/,maxLength:n,nullable:true});
export const vehicleOutput={
 found:{type:'boolean'},
 plate:{type:'string',pattern:/^[A-Z0-9]{2,12}$/,maxLength:12},
 make:{...code(6),description:'JPJ make code, e.g. PRO'},
 model:{type:'string',maxLength:80,nullable:true},
 yearMade:{type:'integer',min:1900,max:2100,nullable:true},
 registeredOn:{type:'date',nullable:true},
 status:{...code(4),description:'JPJ vehicle status code'},
 engineCc:{type:'integer',min:0,max:100000,nullable:true},
 usageType:{...code(4),description:'JPJ usage code'},
 bodyType:{...code(6),description:'JPJ body type code, e.g. MKR, JIP'},
 seats:{type:'integer',min:0,max:200,nullable:true},
 colour:{...code(6),description:'JPJ colour code'},
 ownerName:{type:'string',maxLength:150,nullable:true,personal:true,description:'Registered owner, as JPJ holds it. Personal data: null unless the client has the personal_data permission'},
};

const str=v=>typeof v==='string'&&v.trim()?v.trim():null;
const int=v=>{const s=str(v);return s&&/^\d+$/.test(s)?Number(s):null;};
const notFound=plate=>({found:false,plate,make:null,model:null,yearMade:null,registeredOn:null,status:null,engineCc:null,usageType:null,bodyType:null,seats:null,colour:null,ownerName:null});

// Turns the body of the portal's Verify response into a record for vehicleOutput. Throws on anything
// it does not recognise (another response code, another plate), so that a changed portal is noticed
// and never guessed at. The caller still validates the record against vehicleOutput.
export function parseVehicleResponse(body,plate){
 const r=typeof body==='string'?JSON.parse(body):body;
 if(!r||typeof r!=='object')throw Error('unrecognised_response');
 if(str(r.Veh_reg_no)?.replace(/\s+/g,'').toUpperCase()!==plate)throw Error('plate_mismatch');
 if(r.Response_code===JPJ_NOT_FOUND)return notFound(plate);
 if(r.Response_code!==JPJ_FOUND)throw Error('unrecognised_response');
 return {found:true,plate,make:str(r.Vehicle_make),model:str(r.Vehicle_model),yearMade:int(r.Year_made),registeredOn:str(r.Reg_date),
  status:str(r.Veh_status),engineCc:int(r.Engine_displacement),usageType:str(r.Usage_type),bodyType:str(r.Body_type),
  seats:int(r.Seating_capacity),colour:str(r.Colour),ownerName:str(r.Owner_name)};
}

export const APAD_ORIGIN='https://ispkp.apad.gov.my';
// The sign-in page's "I'm not a robot" check loads from these. The person signing in needs them.
export const CAPTCHA_ORIGINS=['https://www.google.com','https://www.gstatic.com'];
const LOOPBACK=new Set(['localhost','127.0.0.1']);

// needsAuthorisation: every lookup needs a recorded, confirmed APAD authorisation for the organisation
// (src/portal-authorisation.js), checked when it is requested and again when it runs (CLAUDE.md).
// vehicleClass: which licence class row to pick in the IBL step to reach eVP Registration.
export function apadAdapter({vehicleClass='PRIVATE',baseUrl=APAD_ORIGIN}={}){
 if(!/^[A-Z0-9 -]{1,40}$/.test(vehicleClass))throw Error('APAD_VEHICLE_CLASS is not a valid class name');
 const base=new URL(baseUrl),test=base.protocol==='http:'&&LOOPBACK.has(base.hostname);
 if(base.origin!==APAD_ORIGIN&&!test)throw Error('The apad adapter only targets '+APAD_ORIGIN);
 const origins=parseOrigins(test?[base.origin]:[base.origin,...CAPTCHA_ORIGINS]);
 // Signed in: the company selector of the signed-in header is there and the password field is not.
 const isSignedIn=page=>page.evaluate(()=>!document.querySelector('input[type="password"]')&&!!document.querySelector('mat-select.loginUCls1'));
 const add=page=>page.locator(EVP_DIALOG.open);
 const closeDialog=async page=>{const c=page.locator(EVP_DIALOG.cancel);if(await c.count()){await c.click();await page.locator(EVP_DIALOG.dialog).waitFor({state:'detached',timeout:5000});}};
 // Dashboard > Intermediation Business Licensing > EVP Registration > pick the class > Next. In-app
 // navigation only: a page load would end the session. Nothing on this path saves anything.
 async function openEvpStep(page){
  await page.evaluate(()=>{location.hash='#/dashboard';});
  await page.getByText('Intermediation Business Licensing',{exact:true}).click({timeout:15000});
  await page.getByText('EVP Registration',{exact:true}).click({timeout:15000});
  const row=page.locator('mat-row',{has:page.locator('mat-cell.mat-column-type',{hasText:new RegExp('^\\s*'+vehicleClass+'\\s*$')})});
  await row.locator('mat-radio-button').click({timeout:15000});
  await page.locator('button.btn_save',{hasText:'Next'}).click();
  await add(page).waitFor({state:'visible',timeout:15000});
 }
 const isVerify=r=>r.request().method()===VERIFY_REQUEST.method&&new URL(r.url()).pathname===VERIFY_REQUEST.path&&String(r.request().postData()||'').includes(VERIFY_REQUEST.marker);
 return {
  name:'apad',live:true,needsAuthorisation:true,baseUrl:base.origin,origins,loginUrl:base.origin+'/apad/',isSignedIn,
  // No navigation: on this portal a page load is a sign-out.
  checkSession:isSignedIn,
  lookups:{
   'apad.vehicle':{
    description:'Vehicle details from JPJ by plate number, through the iSPKP eVP Verify check.',
    input:vehicleInput,output:vehicleOutput,
    async run(page,{plate}){
     if(!(await isSignedIn(page)))return {signedIn:false};
     try{
      await closeDialog(page);
      if(!(await add(page).isVisible()))await openEvpStep(page);
      await add(page).click();
      await page.locator(EVP_DIALOG.plate).fill(plate);
      const [response]=await Promise.all([page.waitForResponse(isVerify,{timeout:45000}),page.locator(EVP_DIALOG.verify).click()]);
      const record=parseVehicleResponse(await response.text(),plate);
      await closeDialog(page);
      return {signedIn:true,record};
     }catch(e){
      // The portal's idle timer may have signed the person out part-way.
      if(!(await isSignedIn(page).catch(()=>true)))return {signedIn:false};
      await closeDialog(page).catch(()=>{});
      throw e;
     }
    },
   },
  },
  submissions:{},
 };
}
