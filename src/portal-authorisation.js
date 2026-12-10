// Recorded portal authorisation (db/023.sql).
//
// CLAUDE.md: no live portal operations until APAD has authorised them. An adapter that drives the live
// APAD portal says so with needsAuthorisation, and then a lookup runs for an organisation only while a
// recorded authorisation covers it:
//   - recorded by a gateway owner, with APAD's reference, the lookup types it covers and its dates;
//   - confirmed by a second, different named console user who can manage the organisation;
//   - not revoked, and today (Malaysia time) between its first and last day, both included.
// It is checked when a lookup or bulk lookup is requested and again when each job runs, so revoking a
// record or letting it end stops lookups that are already queued. Records are never edited: to extend
// or correct one, record a new one; to withdraw one, revoke it (any operator of the organisation may).
import {randomUUID} from 'node:crypto';

export const AUTH_TIMEZONE='Asia/Kuala_Lumpur';
// Adapters whose authorisation can be recorded: those with needsAuthorisation.
export const AUTH_ADAPTERS=['apad'];
export const MAX_LOOKUPS=20,MAX_YEARS=5;
const REFERENCE=/^[A-Za-z0-9][A-Za-z0-9 .,:/()_#-]{0,79}$/;
const TYPE=/^[a-z][a-z0-9_]*\.[a-z0-9_.]{1,60}$/;
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const realDate=s=>typeof s==='string'&&DATE.test(s)&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
// Plain text on one line: no control characters.
const plain=(s,max)=>typeof s==='string'&&s.trim().length>0&&s.length<=max&&!/[\u0000-\u001f\u007f]/.test(s);

/** {reference, lookups, validFrom, validUntil, note} from a request body, or {error, fields}. */
export function parseRecord(body){
 const {reference,lookups,validFrom,validUntil,note=null}=body||{},bad=[];
 if(typeof reference!=='string'||!REFERENCE.test(reference.trim()))bad.push('reference');
 if(!Array.isArray(lookups)||!lookups.length||lookups.length>MAX_LOOKUPS||!lookups.every(t=>typeof t==='string'&&TYPE.test(t))||new Set(lookups).size!==lookups.length)bad.push('lookups');
 if(!realDate(validFrom))bad.push('validFrom');
 if(!realDate(validUntil))bad.push('validUntil');
 else if(realDate(validFrom)){
  const years=(Date.parse(validUntil)-Date.parse(validFrom))/(365.25*86400000);
  if(years<0||years>MAX_YEARS)bad.push('validUntil');
 }
 if(note!==null&&!plain(note,500))bad.push('note');
 if(bad.length)return {error:'invalid_authorisation',fields:bad};
 return {reference:reference.trim(),lookups:[...lookups].sort(),validFrom,validUntil,note:note===null?null:note.trim()};
}

const TODAY=`(now() AT TIME ZONE '${AUTH_TIMEZONE}')::date`;
// In force: confirmed, not revoked, today within its dates.
const IN_FORCE=a=>`${a}.confirmed_at IS NOT NULL AND ${a}.revoked_at IS NULL AND ${a}.valid_from<=${TODAY} AND ${a}.valid_until>=${TODAY}`;

/** The record that lets this organisation run this lookup through this adapter now, or null. */
export async function inForce(c,{tenantId,adapter,lookup}){
 return (await c.query(`SELECT id,reference,to_char(valid_until,'YYYY-MM-DD') AS valid_until FROM portal_authorisations a WHERE tenant_id=$1 AND adapter=$2 AND $3=ANY(lookups) AND ${IN_FORCE('a')}
  ORDER BY valid_until DESC LIMIT 1`,[tenantId,adapter,lookup])).rows[0]||null;
}

/**
 * Why this lookup may not run for the organisation now, or null. Adapters that need no authorisation
 * (the test fixture, the sandbox) always pass.
 */
export async function authorisationBlock(c,adapter,{tenantId,lookup}){
 if(!adapter?.needsAuthorisation)return null;
 return (await inForce(c,{tenantId,adapter:adapter.name,lookup}))?null:'not_authorised';
}

/** What the console shows of a record. */
export const view=(r,today)=>({id:r.id,adapter:r.adapter,reference:r.reference,lookups:r.lookups,validFrom:r.valid_from,validUntil:r.valid_until,note:r.note,
 recordedBy:r.recorded_by,recordedAt:r.recorded_at,confirmedBy:r.confirmed_by,confirmedAt:r.confirmed_at,revokedBy:r.revoked_by,revokedAt:r.revoked_at,revokeReason:r.revoke_reason,
 status:r.revoked_at?'revoked':!r.confirmed_at?'awaiting_confirmation':r.valid_until<today?'ended':r.valid_from>today?'not_started':'in_force'});

// Dates come back as text, so comparisons with today's date are plain string comparisons.
const COLUMNS=`id,adapter,reference,lookups,to_char(valid_from,'YYYY-MM-DD') AS valid_from,to_char(valid_until,'YYYY-MM-DD') AS valid_until,note,recorded_by,recorded_at,confirmed_by,confirmed_at,revoked_by,revoked_at,revoke_reason`;
export async function today(c){return (await c.query(`SELECT to_char(${TODAY},'YYYY-MM-DD') AS d`)).rows[0].d;}

/** An organisation's records, newest first. */
export async function listAuthorisations(c,tenantId){
 const d=await today(c);
 return {today:d,timezone:AUTH_TIMEZONE,authorisations:(await c.query(`SELECT ${COLUMNS} FROM portal_authorisations WHERE tenant_id=$1 ORDER BY recorded_at DESC,id`,[tenantId])).rows.map(r=>view(r,d))};
}

/** Records a new authorisation, awaiting confirmation. */
export async function recordAuthorisation(c,{tenantId,adapter,record,by}){
 const id=randomUUID();
 await c.query('INSERT INTO portal_authorisations(tenant_id,id,adapter,reference,lookups,valid_from,valid_until,note,recorded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
  [tenantId,id,adapter,record.reference,record.lookups,record.validFrom,record.validUntil,record.note,by]);
 return id;
}

/** Confirms a record as the second person. Returns the record's view or an error code. */
export async function confirmAuthorisation(c,{tenantId,id,by}){
 const r=(await c.query(`SELECT ${COLUMNS} FROM portal_authorisations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[tenantId,id])).rows[0];
 if(!r)return 'not_found';
 if(r.revoked_at)return 'revoked';
 if(r.confirmed_at)return 'already_confirmed';
 if(r.recorded_by===by)return 'same_person';
 const u=(await c.query(`UPDATE portal_authorisations SET confirmed_by=$3,confirmed_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING ${COLUMNS}`,[tenantId,id,by])).rows[0];
 return view(u,await today(c));
}

/** Revokes a record, confirmed or not. Returns the record's view or an error code. */
export async function revokeAuthorisation(c,{tenantId,id,by,reason}){
 const u=(await c.query(`UPDATE portal_authorisations SET revoked_by=$3,revoked_at=now(),revoke_reason=$4 WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING ${COLUMNS}`,[tenantId,id,by,reason])).rows[0];
 if(u)return view(u,await today(c));
 return (await c.query('SELECT 1 FROM portal_authorisations WHERE tenant_id=$1 AND id=$2',[tenantId,id])).rowCount?'already_revoked':'not_found';
}
export const parseReason=x=>plain(x,300)?x.trim():null;

// For alerts (src/alerts.js): records in force that end within `days` with no later confirmed record
// for the same organisation and adapter, and records waiting for their second person.
export const EXPIRING_SQL=`SELECT a.tenant_id,a.id,a.reference,to_char(a.valid_until,'YYYY-MM-DD') AS valid_until FROM portal_authorisations a WHERE ${IN_FORCE('a')}
 AND a.valid_until<${TODAY}+$1::int AND NOT EXISTS (SELECT 1 FROM portal_authorisations b WHERE b.tenant_id=a.tenant_id AND b.adapter=a.adapter
  AND b.confirmed_at IS NOT NULL AND b.revoked_at IS NULL AND b.valid_until>a.valid_until AND b.valid_from<=a.valid_until+1)`;
export const UNCONFIRMED_SQL=`SELECT tenant_id,id,reference,recorded_by,recorded_at FROM portal_authorisations WHERE confirmed_at IS NULL AND revoked_at IS NULL AND valid_until>=${TODAY}`;
