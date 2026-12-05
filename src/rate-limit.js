// Token bucket per key. Process-local: with several gateway instances each enforces its own limit.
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
