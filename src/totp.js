// RFC 6238 time-based one-time passwords (HMAC-SHA1, 30-second steps, 6 digits), the format
// every common authenticator app uses.
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

const ALPHABET='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const STEP_SECONDS=30;

export function base32Encode(buf){let bits=0,value=0,out='';for(const byte of buf){value=(value<<8)|byte;bits+=8;while(bits>=5){out+=ALPHABET[(value>>>(bits-5))&31];bits-=5;}}if(bits>0)out+=ALPHABET[(value<<(5-bits))&31];return out;}
export function base32Decode(text){let bits=0,value=0;const out=[];for(const ch of text.replace(/=+$/,'').toUpperCase()){const i=ALPHABET.indexOf(ch);if(i<0)throw Error('invalid base32');value=(value<<5)|i;bits+=5;if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8;}}return Buffer.from(out);}

export const newSecret=()=>base32Encode(randomBytes(20));
export const stepAt=(ms=Date.now())=>Math.floor(ms/1000/STEP_SECONDS);

export function codeAt(secret,step,digits=6){
 const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(step));
 const mac=createHmac('sha1',typeof secret==='string'?base32Decode(secret):secret).update(counter).digest();
 const offset=mac[mac.length-1]&15;
 const n=(mac.readUInt32BE(offset)&0x7fffffff)%10**digits;
 return String(n).padStart(digits,'0');
}

// Accepts the current step and one either side for clock drift. Returns the matched step so the caller
// can refuse any step at or before the last one used (a code works only once).
export function verify(secret,code,{now=Date.now(),lastStep=-1}={}){
 if(typeof code!=='string'||!/^\d{6}$/.test(code))return null;
 const current=stepAt(now);
 for(const step of [current-1,current,current+1]){
  if(step<=lastStep)continue;
  if(timingSafeEqual(Buffer.from(codeAt(secret,step)),Buffer.from(code)))return step;
 }
 return null;
}

export const otpauthUri=(secret,account,issuer='GET APAD')=>`otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${STEP_SECONDS}`;
