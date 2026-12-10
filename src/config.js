// Deployment checks. `npm run preflight` prints them; the API and worker refuse to start in production
// (NODE_ENV=production) while any error remains, and log warnings at startup either way.
const b64len=v=>Buffer.from(String(v||''),'base64').length;
const PLACEHOLDERS=/^(REPLACE|CHANGE)_?ME|REPLACE_WITH|CHANGE_ME|^changeme$|^password$/i;
const LOCAL_DB=new Set(['localhost','127.0.0.1','::1','db','']);

export function checkConfig(env=process.env,{role='api'}={}){
 const errors=[],warnings=[],production=env.NODE_ENV==='production';
 const fail=(msg,always=false)=>(always||production?errors:warnings).push(msg);
 // Secrets
 if(!env.DATABASE_URL)fail('DATABASE_URL is not set',true);
 if(b64len(env.VAULT_KEY)!==32)fail('VAULT_KEY must be 32 random bytes, base64',true);
 if(role==='api'){
  if(!env.ADMIN_TOKEN||env.ADMIN_TOKEN.length<32)fail('ADMIN_TOKEN must be at least 32 characters',true);
  else if(PLACEHOLDERS.test(env.ADMIN_TOKEN))fail('ADMIN_TOKEN is still the example placeholder',true);
  if(env.ADMIN_TOKEN&&env.VAULT_KEY&&env.ADMIN_TOKEN===env.VAULT_KEY)fail('ADMIN_TOKEN and VAULT_KEY must be different secrets',true);
  if(env.METRICS_TOKEN&&env.METRICS_TOKEN.length<32)fail('METRICS_TOKEN must be at least 32 characters (or unset to turn /metrics off)',true);
  if(env.METRICS_TOKEN&&env.METRICS_TOKEN===env.ADMIN_TOKEN)fail('METRICS_TOKEN must not be the ADMIN_TOKEN',true);
  // Sign-in and transport
  if(env.MFA_REQUIRED==='false')fail('MFA_REQUIRED=false: console users can sign in without two-step sign-in');
  if(!String(env.PUBLIC_URL||'').startsWith('https://'))fail('PUBLIC_URL is not an https:// address: put the API behind TLS (docs/OPERATIONS.md)');
  if(String(env.PUBLIC_URL||'').startsWith('https://')&&(!env.TRUST_PROXY||env.TRUST_PROXY==='false'))warnings.push('PUBLIC_URL is https but TRUST_PROXY is off: behind a proxy every client shares the proxy address, so per-IP limits apply to all of them together');
  if(env.TRUST_PROXY==='true')fail('TRUST_PROXY=true trusts X-Forwarded-For from anyone who can reach the API port, so a client could choose its own address and slip past per-address limits; give the proxy address (or network) or a hop count');
  if(env.WEBHOOK_ALLOW_INSECURE_LOOPBACK==='true')fail('WEBHOOK_ALLOW_INSECURE_LOOPBACK=true is for tests only');
 }
 // Database transport
 try{
  const u=new URL(env.DATABASE_URL||'postgres://localhost/x'),mode=u.searchParams.get('sslmode');
  if(!LOCAL_DB.has(u.hostname)&&!['require','verify-ca','verify-full'].includes(mode))fail(`DATABASE_URL points at ${u.hostname} without sslmode=verify-full: database traffic may be unencrypted`);
  if(u.password&&PLACEHOLDERS.test(decodeURIComponent(u.password)))fail('DATABASE_URL still has the example password',true);
 }catch{fail('DATABASE_URL is not a valid URL',true);}
 // Portal
 if(env.PORTAL_ADAPTER==='fixture')fail('PORTAL_ADAPTER=fixture drives a local test portal only');
 if(env.APAD_AUTHORISATION_REF)warnings.push('APAD_AUTHORISATION_REF is no longer used: record APAD\'s authorisation in the console (Organisation → APAD authorisation) instead, and remove the variable');
 if(env.APAD_TEST_PORTAL_URL)fail('APAD_TEST_PORTAL_URL is for tests only');
 if(env.SUBMISSIONS_ENABLED==='true'&&(!env.PORTAL_ADAPTER||env.PORTAL_ADAPTER==='disabled'))warnings.push('SUBMISSIONS_ENABLED=true has no effect while the portal adapter is disabled');
 if(env.VAULT_PREVIOUS_KEYS)warnings.push('VAULT_PREVIOUS_KEYS is set: finish the key rotation (npm run rotate-vault-key -- --check) and remove the old keys');
 if(!['fatal','error','warn','info','debug','trace','silent',undefined,''].includes(env.LOG_LEVEL))fail('LOG_LEVEL must be one of fatal, error, warn, info, debug, silent',true);
 return {production,errors,warnings};
}

// Throws if the configuration has errors; returns the warnings for the caller to log.
export function enforceConfig(env=process.env,opts){
 const r=checkConfig(env,opts);
 if(r.errors.length)throw Error('Configuration not safe to start:\n - '+r.errors.join('\n - '));
 return r.warnings;
}
