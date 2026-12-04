import {randomBytes,randomUUID,createHash,timingSafeEqual,scrypt as rawScrypt} from 'node:crypto';
import {promisify} from 'node:util';
const scrypt=promisify(rawScrypt);
export const hash=s=>createHash('sha256').update(s).digest('hex');
export const bearer=r=>r.headers.authorization?.startsWith('Bearer ')?r.headers.authorization.slice(7):'';
export const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
export const usernameValid=s=>typeof s==='string'&&/^[a-z0-9_.-]{3,64}$/.test(s);
export const passwordValid=s=>typeof s==='string'&&s.length>=12&&Buffer.byteLength(s)<=256;
export async function passwordHash(password,salt=randomBytes(16).toString('hex')){return salt+':'+(await scrypt(password,salt,64)).toString('hex');}
export async function passwordMatches(password,stored){if(typeof password!=='string'||Buffer.byteLength(password)>256)return false;const [salt,expected]=stored.split(':');const actual=await passwordHash(password,salt);return timingSafeEqual(Buffer.from(actual),Buffer.from(salt+':'+expected));}
export function allowed(actor,tenantId,write=false){return !!actor&&(actor.role==='owner'||(actor.tenant_id===tenantId&&(actor.role==='operator'||(!write&&actor.role==='viewer'))));}
const schema=`
CREATE TABLE IF NOT EXISTS console_users(id uuid PRIMARY KEY, username text UNIQUE NOT NULL, password_hash text NOT NULL, role text NOT NULL CHECK(role IN ('owner','operator','viewer')), tenant_id uuid REFERENCES tenants(id), active boolean NOT NULL DEFAULT true, CHECK((role='owner' AND tenant_id IS NULL) OR (role<>'owner' AND tenant_id IS NOT NULL)));
CREATE TABLE IF NOT EXISTS console_sessions(token_hash text PRIMARY KEY,user_id uuid NOT NULL REFERENCES console_users(id),expires_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS console_sessions_expiry ON console_sessions(expires_at);
`;
export async function registerAdminAuth(api,db,bootstrapToken){
 await db.query(schema);
 api.decorateRequest('actor',null);
 const dummy=await passwordHash(randomBytes(32).toString('hex'));
 const attempts=new Map();let windowStart=0,total=0,inflight=0;
 function throttle(ip){const now=Date.now();if(now-windowStart>60000){windowStart=now;total=0;attempts.clear();}const count=attempts.get(ip)||0;if(count>=10||total>=60||inflight>=4)return false;attempts.set(ip,count+1);total++;return true;}
 async function authenticate(r,p){const t=bearer(r);if(!t)return p.code(401).send({error:'unauthorized'});if(timingSafeEqual(Buffer.from(hash(t)),Buffer.from(hash(bootstrapToken)))){r.actor={username:'bootstrap',role:'owner',tenant_id:null};return;}const q=await db.query('SELECT u.id,u.username,u.role,u.tenant_id FROM console_sessions s JOIN console_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.active',[hash(t)]);if(!q.rowCount)return p.code(401).send({error:'unauthorized'});r.actor=q.rows[0];}
 async function owner(r,p){await authenticate(r,p);if(p.sent)return;if(r.actor.role!=='owner')return p.code(403).send({error:'forbidden'});}
 async function write(r,p){await authenticate(r,p);if(p.sent)return;if(!allowed(r.actor,r.body?.tenantId,true))return p.code(403).send({error:'forbidden'});}
 api.post('/admin/session/login',async(r,p)=>{const {username,password}=r.body||{};if(!throttle(r.ip))return p.code(429).send({error:'try_again_later'});if(!usernameValid(username)||typeof password!=='string'||Buffer.byteLength(password)>256)return p.code(401).send({error:'unauthorized'});inflight++;try{const q=await db.query('SELECT * FROM console_users WHERE username=$1',[username]);const u=q.rows[0];const ok=await passwordMatches(password,u?.password_hash||dummy);if(!ok||!u?.active)return p.code(401).send({error:'unauthorized'});const t=randomBytes(32).toString('hex');await db.query('DELETE FROM console_sessions WHERE expires_at<=now()');await db.query('INSERT INTO console_sessions VALUES($1,$2,now()+interval \'8 hours\')',[hash(t),u.id]);return {token:t};}finally{inflight--;}});
 api.get('/admin/session/me',{preHandler:authenticate},async r=>({username:r.actor.username,role:r.actor.role,tenant_id:r.actor.tenant_id}));
 api.post('/admin/session/logout',{preHandler:authenticate},async r=>{await db.query('DELETE FROM console_sessions WHERE token_hash=$1',[hash(bearer(r))]);return {ok:true};});
 api.get('/admin/users',{preHandler:owner},async()=> (await db.query('SELECT id,username,role,tenant_id,active FROM console_users ORDER BY username')).rows);
 api.post('/admin/users',{preHandler:owner},async(r,p)=>{const {username,password,role,tenantId=null}=r.body||{};if(!usernameValid(username)||!passwordValid(password)||!['owner','operator','viewer'].includes(role)||(role==='owner'?tenantId!==null:!uuid(tenantId)))return p.code(400).send({error:'invalid_user'});const id=randomUUID();const ph=await passwordHash(password);const c=await db.connect();try{await c.query('BEGIN');await c.query('INSERT INTO console_users VALUES($1,$2,$3,$4,$5,true)',[id,username,ph,role,tenantId]);await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[tenantId,r.actor.username,'admin.create',id]);await c.query('COMMIT');return {id};}catch(e){await c.query('ROLLBACK');if(e.code==='23505')return p.code(409).send({error:'username_exists'});throw e;}finally{c.release();}});
 api.post('/admin/users/:id/revoke',{preHandler:owner},async(r,p)=>{if(!uuid(r.params.id)||r.actor.id===r.params.id)return p.code(400).send({error:'invalid_target'});const c=await db.connect();try{await c.query('BEGIN');const q=await c.query('UPDATE console_users SET active=false WHERE id=$1 RETURNING tenant_id',[r.params.id]);if(!q.rowCount){await c.query('ROLLBACK');return p.code(404).send({error:'not_found'});}await c.query('DELETE FROM console_sessions WHERE user_id=$1',[r.params.id]);await c.query('INSERT INTO audit(tenant_id,actor,action,target) VALUES($1,$2,$3,$4)',[q.rows[0].tenant_id,r.actor.username,'admin.revoke',r.params.id]);await c.query('COMMIT');return {ok:true};}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}});
 return {authenticate,owner,write};
}
