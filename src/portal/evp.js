// eVP registration types, shaped on the iSPKP "Add eVP" dialog as observed by hand (docs/ISPKP-EVP-FINDINGS.md).
//
// These are FIXTURE types. They run only against the loopback test portal (test/fixtures/fake-portal.js)
// and the sandbox, with made-up data, so API clients can be built against the shape of eVP registration
// before any live adapter exists. Nothing here contacts APAD, iSPKP or JPJ, and no iSPKP selector or
// endpoint is used: the live adapter needs APAD authorisation and selectors studied with an authorised
// test account first (CLAUDE.md, docs/DISCOVERY.md).
//
// What comes from the findings: the dropdown values below, which JPJ fields the dialog fills in
// (body type, seating capacity, owner's name), the body type to vehicle class mapping (MKR → MOTOKAR,
// JIP → JIP/VAN), and that the class also depends on whether the owner is an individual or a company.
// What is not known yet, and so is NOT modelled: the Operational State options, the driver section
// (owner is not the driver), the JPN/JPJ identity checks on Save, and the portal's reference format.

// "Type of Vehicle Class" dropdown, exactly as observed.
export const VEHICLE_CLASSES=['PERSENDIRIAN MOTOKAR INDIVIDU','PSDN JIP/VAN/ BAS/KVN INDIVIDU','PSDN MOTOKAR SYARIKAT','PSDN JIP/VAN/ BAS/KVN SYARIKAT'];
// "Owner's Identity Type" dropdown, exactly as observed.
export const ID_TYPES=['NO KAD PENGENALAN','NO PERMASTAUTIN TETAP','TENTERA','POLIS','SYARIKAT'];
// Which class group a JPJ body type falls in. Only the two codes seen so far are mapped; any other
// body type gives null rather than a guess.
const GROUP_OF_BODY={MKR:'MOTOKAR',JIP:'JIP_VAN'};
export const classGroup=bodyType=>GROUP_OF_BODY[bodyType]??null;
const groupOfClass=c=>c.includes('MOTOKAR')?'MOTOKAR':'JIP_VAN';
const isCompanyClass=c=>c.endsWith('SYARIKAT');
// The vehicle classes that fit a body type and owner kind ('individual' or 'company').
export const classesFor=(bodyType,ownerKind)=>VEHICLE_CLASSES.filter(c=>groupOfClass(c)===classGroup(bodyType)&&isCompanyClass(c)===(ownerKind==='company'));

import {vehicleInput,vehicleOutput} from './apad.js';

const PLATE=/^[A-Z0-9]{2,12}$/;
const NAME=/^[A-Za-z0-9][A-Za-z0-9 .,'@/()&-]{0,149}$/;

// The JPJ vehicle check behind "Verify". Input and output are exactly those of the live portal's parser
// (src/portal/apad.js), so a client built against this type keeps working when a live adapter exists;
// classGroup is the one extra field, derived from bodyType. Owner address, chassis and engine numbers,
// which JPJ also returns, are deliberately left out. This is the gateway's single plate lookup, so the
// SDK's lookupVehicleByPlate finds it.
export const vehicleCheck={
 description:'Test-only eVP vehicle check (JPJ check behind Verify), on the fixture portal. Same fields as the live portal\'s Verify reply; made-up data.',
 input:vehicleInput,
 output:{...vehicleOutput,classGroup:{type:'enum',values:['MOTOKAR','JIP_VAN'],nullable:true,description:'Derived from bodyType; null for body types not yet mapped'}},
};
const EMPTY={make:null,model:null,yearMade:null,registeredOn:null,status:null,engineCc:null,usageType:null,bodyType:null,seats:null,colour:null,ownerName:null,classGroup:null};
export const notFoundVehicle=plate=>({found:false,plate,...EMPTY});

// The Add eVP form, owner-is-driver case only.
export const registration={
 description:'Test-only eVP registration (Add eVP, owner is the driver), on the fixture portal. Shaped on the iSPKP dialog; made-up data.',
 payload:{
  vehicleRegNo:{type:'string',pattern:PLATE,maxLength:12,description:'Vehicle registration number, checked with the vehicle check first'},
  vehicleClass:{type:'enum',values:VEHICLE_CLASSES,description:'Type of Vehicle Class'},
  operationalState:{type:'string',pattern:/^[A-Za-z][A-Za-z .()/-]{0,39}$/,maxLength:40,description:'Operational State (the portal\'s options are not recorded yet)'},
  ownerName:{type:'string',pattern:NAME,maxLength:150,description:'Owner\'s name; must match JPJ\'s'},
  ownerPhone:{type:'string',pattern:/^\+[1-9]\d{7,14}$/,maxLength:16,description:'Owner\'s phone number, international format'},
  applicationDate:{type:'date',description:'Owner\'s application date'},
  ownerIdType:{type:'enum',values:ID_TYPES,description:'Owner\'s identity type'},
  ownerIdNumber:{type:'string',pattern:/^[A-Z0-9-]{3,20}$/,maxLength:20,description:'Owner\'s identity number'},
  ownerIsDriver:{type:'boolean',description:'The owner is also the driver. Only true is accepted: the driver section is not studied yet'},
 },
 receipt:{evpReference:{type:'string',pattern:/^EVP-TEST-\d{5}$/,maxLength:14}},
 // Cross-field rule from the findings: the class says individual or company, and so does the identity type.
 rules:'A vehicleClass ending in SYARIKAT needs ownerIdType SYARIKAT; the INDIVIDU classes need a personal identity type (otherwise 400 invalid_payload with fields ownerIdType and vehicleClass). ownerIsDriver must be true (otherwise fields ownerIsDriver).',
 check:p=>[...(isCompanyClass(p.vehicleClass)===(p.ownerIdType==='SYARIKAT')?[]:['ownerIdType','vehicleClass']),...(p.ownerIsDriver===true?[]:['ownerIsDriver'])],
};

// Made-up but well-formed data for sandbox organisations: the same input always gives the same record.
const pick=(seed,list)=>list[[...seed].reduce((n,c)=>(n*31+c.charCodeAt(0))>>>0,7)%list.length];
export function sandboxVehicle({plate},{seed,found=true}){
 if(!found)return notFoundVehicle(plate);
 const [bodyType,usageType,seats,model]=pick(seed,[['MKR','AB',5,'SANDBOX SEDAN 1.5'],['JIP','AD',7,'SANDBOX SUV 1.8'],['MKR','AB',4,'SANDBOX HATCH 1.3']]);
 const yearMade=2016+[...seed].length%10;
 return {found:true,plate,make:'SBX',model,yearMade,registeredOn:`${yearMade}-0${1+[...seed].length%9}-15`,status:'A',engineCc:1300+100*([...seed].length%8),usageType,bodyType,seats,colour:'PTH',ownerName:'SANDBOX OWNER',classGroup:classGroup(bodyType)};
}
export const sandboxReceipt=id=>({evpReference:'EVP-TEST-'+String(parseInt(id.replace(/-/g,'').slice(0,8),16)%100000).padStart(5,'0')});
