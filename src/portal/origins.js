// Outbound restriction for portal browsers: only approved origins may be requested.
const LOCAL=new Set(['localhost','127.0.0.1','[::1]']);

// Origins must be https, except loopback http (used only by the test fixture portal).
export function parseOrigins(list){
 const out=new Set();
 for(const raw of (Array.isArray(list)?list:String(list||'').split(',')).map(s=>String(s).trim()).filter(Boolean)){
  const u=new URL(raw);
  if(u.protocol!=='https:'&&!(u.protocol==='http:'&&LOCAL.has(u.hostname)))throw Error('Portal origins must use https: '+raw);
  out.add(u.origin);
 }
 return out;
}

export function allowedUrl(url,origins){
 if(url==='about:blank')return true;
 try{return origins.has(new URL(url).origin);}catch{return false;}
}

const hostsOf=origins=>[...origins].map(o=>new URL(o).hostname);
// A cookie applies to an approved host if its domain is that host or a parent of it.
function cookieAllowed(cookie,hosts){const d=String(cookie.domain||'').replace(/^\./,'').toLowerCase();return !!d&&hosts.some(h=>h===d||h.endsWith('.'+d));}

// Keep only cookies and local storage that belong to approved origins.
export function filterState(state,origins){
 const hosts=hostsOf(origins);
 return {
  cookies:(state?.cookies||[]).filter(c=>c&&typeof c.name==='string'&&typeof c.value==='string'&&cookieAllowed(c,hosts)),
  origins:(state?.origins||[]).filter(o=>o&&origins.has(o.origin)&&Array.isArray(o.localStorage)),
 };
}
