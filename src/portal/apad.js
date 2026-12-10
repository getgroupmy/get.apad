// Building blocks for a future live APAD (iSPKP) adapter. This is NOT an adapter and loadAdapter does
// not load it: PORTAL_ADAPTER has no 'apad' choice yet (see docs/ISPKP-EVP-FINDINGS.md, "Session
// behaviour", for why the current worker cannot drive this portal). Everything here was observed on
// the live portal on 2026-12-10 from an operator's own signed-in session; nothing is invented.
//
// The portal's eVP "Verify" button makes the portal itself ask JPJ for a vehicle by plate. The pieces
// below describe that dialog and turn the portal's reply into a typed record.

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
// The request the page sends when Verify is clicked, for recognising its response. Never sent by us.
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
 ownerName:{type:'string',maxLength:150,nullable:true},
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
