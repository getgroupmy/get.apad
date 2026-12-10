import {createHash} from 'node:crypto';
// Typed lookup inputs and outputs. Each lookup declares a flat object schema; the gateway validates
// what API clients send before queueing, and what the adapter read from the portal before returning
// it. A result that does not match its schema is never returned: it usually means the portal page
// changed and the adapter needs updating.
//
// Field spec: {type:'string'|'date'|'boolean'|'integer'|'enum', nullable?, pattern? (string),
//              maxLength? (string), values? (enum), min?/max? (integer), description?}
const isDate=s=>{if(typeof s!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(s))return false;const d=new Date(s+'T00:00:00Z');return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===s;};

function checkField(spec,v){
 if(v===null)return spec.nullable===true;
 switch(spec.type){
  case 'string':return typeof v==='string'&&v.length<=(spec.maxLength??200)&&(!spec.pattern||spec.pattern.test(v));
  case 'date':return isDate(v);
  case 'boolean':return typeof v==='boolean';
  case 'integer':return Number.isSafeInteger(v)&&(spec.min===undefined||v>=spec.min)&&(spec.max===undefined||v<=spec.max);
  case 'enum':return spec.values.includes(v);
  default:return false;
 }
}

// Every field is required (use nullable for "may be empty"); unknown fields are rejected.
// Returns {ok:true,value} with a fresh object holding only declared fields, or {ok:false,fields}.
export function validate(schema,value){
 if(!value||typeof value!=='object'||Array.isArray(value))return {ok:false,fields:['(object)']};
 const fields=[],out={};
 for(const k of Object.keys(value))if(!Object.hasOwn(schema,k))fields.push(k);
 for(const [k,spec] of Object.entries(schema)){if(!Object.hasOwn(value,k)||!checkField(spec,value[k]))fields.push(k);else out[k]=value[k];}
 return fields.length?{ok:false,fields:[...new Set(fields)].sort()}:{ok:true,value:out};
}

// JSON-safe description for API clients and the console.
export function describeSchema(schema){
 return Object.fromEntries(Object.entries(schema).map(([k,s])=>[k,{type:s.type,...(s.nullable?{nullable:true}:{}),...(s.pattern?{pattern:s.pattern.source}:{}),...(s.type==='string'?{maxLength:s.maxLength??200}:{}),...(s.values?{values:[...s.values]}:{}),...(s.min!==undefined?{min:s.min}:{}),...(s.max!==undefined?{max:s.max}:{}),...(s.description?{description:s.description}:{})}]));
}

export const describeLookups=adapter=>Object.entries(adapter?.lookups||{}).map(([type,l])=>({type,description:l.description,input:describeSchema(l.input),output:describeSchema(l.output)}));

// Canonical JSON (keys sorted at every level) and its SHA-256, so the same payload always has the
// same hash regardless of key order. The hash is what a person approves.
export function canonicalJson(v){
 if(Array.isArray(v))return '['+v.map(canonicalJson).join(',')+']';
 if(v&&typeof v==='object')return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonicalJson(v[k])).join(',')+'}';
 return JSON.stringify(v);
}
export const payloadHash=v=>createHash('sha256').update(canonicalJson(v)).digest('hex');
export const describeSubmissions=adapter=>Object.entries(adapter?.submissions||{}).map(([type,s])=>({type,description:s.description,payload:describeSchema(s.payload),receipt:describeSchema(s.receipt),...(s.rules?{rules:s.rules}:{})}));
