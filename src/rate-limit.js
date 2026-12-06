// Token buckets. rateLimiter is process-local; sharedLimiter keeps buckets in PostgreSQL (db/007.sql) so
// a limit holds across every gateway instance. If the database cannot be reached the shared limiter
// falls back to a local bucket rather than letting requests through unlimited.
export function rateLimiter({capacity,refillPerSecond,maxKeys=10000}){
 const buckets=new Map();
 return function take(key,now=Date.now()){
  let b=buckets.get(key);
  if(!b){if(buckets.size>=maxKeys)for(const [k,v] of buckets)if(v.tokens+(now-v.at)/1000*refillPerSecond>=capacity)buckets.delete(k);b={tokens:capacity,at:now};buckets.set(key,b);}
  b.tokens=Math.min(capacity,b.tokens+(now-b.at)/1000*refillPerSecond);b.at=now;
  if(b.tokens>=1){b.tokens-=1;return {ok:true,retryAfter:0};}
  return {ok:false,retryAfter:Math.ceil((1-b.tokens)/refillPerSecond)};
 };
}

// One statement: refill, then take a token only if one is available. Concurrent callers serialise on
// the row, so the bucket can never go below zero. Returns {ok, retryAfter} like rateLimiter.
const TAKE=`INSERT INTO rate_limits AS b(key,tokens,at) VALUES($1,$2-1,clock_timestamp())
 ON CONFLICT(key) DO UPDATE SET tokens=LEAST($2,b.tokens+EXTRACT(EPOCH FROM clock_timestamp()-b.at)*$3)-1,at=clock_timestamp()
 WHERE LEAST($2,b.tokens+EXTRACT(EPOCH FROM clock_timestamp()-b.at)*$3)>=1
 RETURNING tokens`;
export function sharedLimiter(db,{name,capacity,refillPerSecond}){
 const local=rateLimiter({capacity,refillPerSecond});
 return async function take(key){
  const k=name+':'+key;
  try{
   if((await db.query(TAKE,[k,capacity,refillPerSecond])).rowCount)return {ok:true,retryAfter:0};
   const b=(await db.query('SELECT LEAST($2,tokens+EXTRACT(EPOCH FROM clock_timestamp()-at)*$3) AS t FROM rate_limits WHERE key=$1',[k,capacity,refillPerSecond])).rows[0];
   return {ok:false,retryAfter:Math.max(1,Math.ceil((1-(b?.t??0))/refillPerSecond))};
  }catch{return local(k);}
 };
}
