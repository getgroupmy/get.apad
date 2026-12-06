// Structured JSON logs (one line per event) for the API and the worker. LOG_LEVEL: fatal, error, warn,
// info (default), debug or silent.
//
// What is never logged: request or response bodies, headers (so no Authorization tokens or cookies),
// query strings, lookup inputs and results, submission payloads, receipts, portal session state,
// credentials and secrets. Free text that does reach a log (error messages) passes through redact(),
// which removes anything shaped like a token, key or long encoded value.
import pino from 'pino';

const TOKENISH=/[A-Za-z0-9+/_=.-]{32,}/g;
const BEARER=/(bearer|basic)\s+\S+/gi;
const URL_CREDS=/\/\/[^/\s:@]+:[^/\s@]+@/g;
export function redact(text,max=300){
 return String(text??'').replace(URL_CREDS,'//[redacted]@').replace(BEARER,'$1 [redacted]').replace(TOKENISH,'[redacted]').slice(0,max);
}
// Error summary safe to log: class, code and a redacted, shortened message. No stack by default.
export const errorInfo=e=>({type:e?.name||'Error',code:e?.code,message:redact(e?.message)});

export function createLogger(name){
 return pino({
  name,
  level:process.env.LOG_LEVEL||'info',
  base:{service:name},
  timestamp:pino.stdTimeFunctions.isoTime,
  formatters:{level:label=>({level:label})},
  // Defence in depth: if a header or body object is ever logged by mistake, these paths are removed.
  redact:{paths:['req.headers','headers','authorization','body','password','secret','token','key','payload','input','result','receipt','storageState','*.password','*.secret','*.token','*.key'],remove:true},
 });
}
