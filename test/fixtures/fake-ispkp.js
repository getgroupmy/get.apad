// A fake iSPKP for testing the apad adapter (src/portal/apad.js). It copies only what the adapter
// relies on, as observed on the real portal (docs/ISPKP-EVP-FINDINGS.md): the element names on the
// click path to the Add eVP dialog, the Verify request and reply shape, and the fact that a page
// load signs you out (the sign-in lives in page memory). Vehicles and names are invented.
import {createServer} from 'node:http';

export const FAKE_VEHICLES={
 ABC1234:{Owner_name:'TEST OWNER A/L EXAMPLE',Owner_address:'1 JALAN CONTOH 50000 KUALA LUMPUR ',Vehicle_make:'PRO',Vehicle_model:'X70 1.8 TGDI PREMIUM X 2WD',Chassis_no:'TESTCHASSIS0000001',Engine_no:'TESTENGINE01',Year_made:'2020',Reg_date:'2020-10-07',Veh_status:'C',Engine_displacement:'1799',Usage_type:'AD',Body_type:'JIP',Seating_capacity:'5',Colour:'KEL'},
 XYZ88:{Owner_name:'CONTOH SDN. BHD.',Owner_address:'2 JALAN UJIAN 40000 SHAH ALAM ',Vehicle_make:'MIN',Vehicle_model:'COOPER S COUNTRYMAN (F60)',Chassis_no:'TESTCHASSIS0000002',Engine_no:'TESTENGINE02',Year_made:'2019',Reg_date:'2019-09-04',Veh_status:'C',Engine_displacement:'1998',Usage_type:'AB',Body_type:'MKR',Seating_capacity:'5',Colour:'BIR'},
};
const FIELDS=['STK_no','Owner_name','Owner_address','Vehicle_make','Vehicle_model','Chassis_no','Engine_no','Year_made','Reg_date','Veh_status','Engine_displacement','Usage_type','Body_type','Seating_capacity','Inspection_date','Colour'];

const PAGE=`<!doctype html><meta charset="utf-8"><title>Ispkp</title><div id="app"></div><script>
let signedIn=false,step='ibl',picked=false;const app=document.getElementById('app');
const header='<mat-select class="mat-select loginUCls1">TEST COMPANY</mat-select>';
function render(){
 const h=location.hash||'#/';
 if(!signedIn){app.innerHTML='<h2>Login</h2><input id="u"><input id="p" type="password"><button id="go">LOGIN</button>';document.getElementById('go').onclick=()=>{signedIn=true;location.hash='#/dashboard';render();};return;}
 if(h==='#/dashboard'){app.innerHTML=header+'<div class="cursPoint" data-go="#/intermediate-business-license"><div><p>Intermediation Business Licensing</p></div></div><div class="cursPoint"><div><p>Driver Card</p></div></div>';}
 else if(h==='#/intermediate-business-license'){step='ibl';picked=false;app.innerHTML=header+'<div class="cursPoint" data-go="#/intermediate-business-license/evp-register"><div><p>EVP Registration</p></div></div><div class="cursPoint"><div><p>eVP Driver Registration</p></div></div>';}
 else if(h==='#/intermediate-business-license/evp-register'){
  if(step==='ibl'){app.innerHTML=header+'<a>eVP Registration</a>'+['PRIVATE','TEKSI-IBL'].map(c=>'<mat-row class="mat-row"><mat-cell class="mat-cell mat-column-select"><mat-radio-button data-c="'+c+'">o</mat-radio-button></mat-cell><mat-cell class="mat-cell mat-column-type">'+c+'</mat-cell></mat-row>').join('')+'<button class="btn btn_save float-right" id="next" disabled>Next</button>';
   app.querySelectorAll('mat-radio-button').forEach(r=>r.onclick=()=>{picked=r.dataset.c;document.getElementById('next').disabled=false;});
   document.getElementById('next').onclick=()=>{step='evp';render();};}
  else{app.innerHTML=header+'<span id="cls">'+picked+'</span><button id="add">add_circle Add Information</button><button class="btn btn_save">Save &amp; Next</button>';document.getElementById('add').onclick=dialog;}
 }else app.innerHTML=header;
 app.querySelectorAll('[data-go]').forEach(e=>e.onclick=()=>{location.hash=e.dataset.go;});
}
function dialog(){
 const d=document.createElement('mat-dialog-container');
 d.innerHTML='<h2>Add eVP</h2><input formcontrolname="vehRegNo"><button type="button" class="btn btn_save" id="v">Verify</button><div id="msg"></div><button class="btn btn_save" id="s">Save</button><button class="btn btn_previous" id="c">Cancel</button>';
 document.body.appendChild(d);
 d.querySelector('#c').onclick=()=>d.remove();
 d.querySelector('#s').onclick=()=>fetch('/saved',{method:'POST'});
 d.querySelector('#v').onclick=async()=>{const plate=d.querySelector('input').value;
  const r=await fetch('/iapi/integration',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:'http://integration.invalid/Prod/ispkp/jpj/4.15/CheckingVehicleInfo',json:{Veh_reg_no:plate,Branchcode:'APAD'},method:'POST'})});
  const j=await r.json();d.querySelector('#msg').innerHTML=j.Response_code==='GLB000000I'?'JPJ check successful':'<div class="error-message errorStyle">JPJ validation failed!</div>';if(plate==='SIGNOUT1'){signedIn=false;d.remove();render();}};
}
window.addEventListener('hashchange',render);render();
</script>`;

// SLOW1's reply takes SLOW_MS, so a test can make a lookup outlast the job timeout.
export const SLOW_MS=6000;
export async function startFakeIspkp(){
 const verifies=[];let saves=0,active=0,maxActive=0;
 const server=createServer((req,res)=>{
  const url=new URL(req.url,'http://x');
  if(req.method==='GET'&&url.pathname==='/apad/'){res.writeHead(200,{'Content-Type':'text/html'});return res.end(PAGE);}
  if(req.method==='POST'&&url.pathname==='/saved'){saves++;return res.end('{}');}
  if(req.method==='PUT'&&url.pathname==='/iapi/integration'){
   let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    const plate=JSON.parse(body).json.Veh_reg_no,v=FAKE_VEHICLES[plate];verifies.push(plate);
    // How many Verify requests are open at once: more than one means two lookups shared the page.
    active++;maxActive=Math.max(maxActive,active);
    const out={Response_code:v?'GLB000000I':plate==='ODD1'?'XXX000009E':'VEL000001E',Veh_reg_no:plate==='WRONG1'?'OTHER9':plate,...Object.fromEntries(FIELDS.map(f=>[f,v?.[f]??null])),Overall_length:v?'0':null,BG1:v?'0':null};
    setTimeout(()=>{active--;res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(out));},plate==='SLOW1'?SLOW_MS:0);});
   return;
  }
  res.writeHead(404);res.end();
 });
 const port=await new Promise(r=>server.listen(0,'127.0.0.1',()=>r(server.address().port)));
 return {url:`http://127.0.0.1:${port}`,verifies,get saves(){return saves;},get maxActive(){return maxActive;},close:()=>new Promise(r=>{server.closeAllConnections?.();server.close(()=>r());})};
}
