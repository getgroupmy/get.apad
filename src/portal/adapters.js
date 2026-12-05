// Portal adapters drive one portal. There is deliberately NO adapter for the real APAD portal yet:
// its pages must first be studied with an APAD-authorised test account (CLAUDE.md), and selectors
// must not be invented. Until then the only choices are 'disabled' (default) and 'fixture', which
// targets the fake portal in test/fixtures and refuses any non-loopback address.
import {parseOrigins} from './origins.js';

// The fixture's selectors belong to test/fixtures/fake-portal.js, not to APAD.
function fixtureAdapter(baseUrl){
 const base=new URL(baseUrl);
 if(!['localhost','127.0.0.1'].includes(base.hostname))throw Error('The fixture adapter only targets a loopback test portal');
 const origins=parseOrigins([base.origin]);
 return {
  name:'fixture',baseUrl:base.origin,origins,loginUrl:base.origin+'/login',
  // True when the stored session reaches the signed-in page. Never fills in credentials.
  async isSignedIn(page){return (await page.locator('[data-fixture="signed-in"]').count())>0;},
  async checkSession(page){await page.goto(base.origin+'/home',{waitUntil:'domcontentloaded'});return this.isSignedIn(page);},
 };
}

export function loadAdapter(name=process.env.PORTAL_ADAPTER||'disabled',config={baseUrl:process.env.FIXTURE_PORTAL_URL}){
 if(name==='disabled')return null;
 if(name==='fixture'){if(!config.baseUrl)throw Error('FIXTURE_PORTAL_URL is required for the fixture adapter');return fixtureAdapter(config.baseUrl);}
 throw Error('Unknown PORTAL_ADAPTER: '+name+'. No adapter for the live APAD portal exists yet.');
}

// What the console and the re-authentication helper may know: no secrets.
export const describe=a=>a?{adapter:a.name,baseUrl:a.baseUrl,loginUrl:a.loginUrl,origins:[...a.origins]}:{adapter:'disabled',origins:[]};
