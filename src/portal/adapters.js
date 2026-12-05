// Portal adapters drive one portal. There is deliberately NO adapter for the real APAD portal yet:
// its pages must first be studied with an APAD-authorised test account (CLAUDE.md), and selectors
// must not be invented. Until then the only choices are 'disabled' (default) and 'fixture', which
// targets the fake portal in test/fixtures and refuses any non-loopback address.
//
// An adapter provides:
//   name, baseUrl, origins (Set of approved origins), loginUrl
//   isSignedIn(page), checkSession(page) -> boolean
//   lookups: {type: {description, input, output, run(page,input)}}. input/output are schemas
//     (src/portal/schema.js). run returns {signedIn:false} when the portal asks for sign-in, or
//     {signedIn:true,record} where record is checked against output before anyone sees it.
import {parseOrigins} from './origins.js';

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
  },
 };
}

export function loadAdapter(name=process.env.PORTAL_ADAPTER||'disabled',config={baseUrl:process.env.FIXTURE_PORTAL_URL}){
 if(name==='disabled')return null;
 if(name==='fixture'){if(!config.baseUrl)throw Error('FIXTURE_PORTAL_URL is required for the fixture adapter');return fixtureAdapter(config.baseUrl);}
 throw Error('Unknown PORTAL_ADAPTER: '+name+'. No adapter for the live APAD portal exists yet.');
}

// What the console and the re-authentication helper may know: no secrets.
export const describe=a=>a?{adapter:a.name,baseUrl:a.baseUrl,loginUrl:a.loginUrl,origins:[...a.origins],lookups:Object.keys(a.lookups||{})}:{adapter:'disabled',origins:[],lookups:[]};
