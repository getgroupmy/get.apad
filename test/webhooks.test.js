import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {parseWebhookUrl,addressAllowed,sign,verifySignature,post} from '../src/webhooks.js';

test('webhook URLs: https on public hosts only',()=>{
 delete process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK;
 assert.ok(parseWebhookUrl('https://hooks.example.com/apad'));
 for(const bad of ['http://hooks.example.com/','https://localhost/','https://intranet/','https://127.0.0.1/','https://10.1.2.3/','https://169.254.169.254/latest','https://[::1]/','https://[fd00::1]/','https://user:pw@hooks.example.com/','ftp://hooks.example.com/','https://hooks.example.com/#x','not a url',42,'https://'+'a'.repeat(2000)+'.com'])
  assert.equal(parseWebhookUrl(bad),null,String(bad).slice(0,40));
 assert.equal(parseWebhookUrl('http://127.0.0.1:9/'),null);
 process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK='true';
 try{assert.ok(parseWebhookUrl('http://127.0.0.1:9/'));assert.equal(parseWebhookUrl('http://10.0.0.1/'),null);}finally{delete process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK;}
});

test('private, loopback, link-local and mapped addresses are blocked',()=>{
 for(const ip of ['127.0.0.1','10.0.0.1','172.16.5.5','192.168.1.1','169.254.169.254','100.64.0.1','0.0.0.0','::1','fe80::1','fd12::1','::ffff:127.0.0.1','::ffff:7f00:1','64:ff9b::a00:1','64:ff9b:1::a00:1','2002:a00:1::1','2001::1','::a00:1','fec0::1','224.0.0.1'])assert.equal(addressAllowed(ip),false,ip);
 for(const ip of ['93.184.216.34','2606:4700::1111','::ffff:93.184.216.34'])assert.equal(addressAllowed(ip),true,ip);
});

test('signatures: HMAC over timestamp and body; previous secret accepted during rotation; old timestamps refused',()=>{
 const body='{"a":1}',h=sign(body,['new','old']);
 assert.match(h,/^t=\d+,v1=[0-9a-f]{64},v1=[0-9a-f]{64}$/);
 assert.ok(verifySignature(h,body,'new'));assert.ok(verifySignature(h,body,'old'));
 assert.equal(verifySignature(h,body+' ','new'),false);assert.equal(verifySignature(h,body,'other'),false);
 const stale=sign(body,['new'],Math.floor(Date.now()/1000)-3600);assert.equal(verifySignature(stale,body,'new'),false);
});

test('delivery refuses a loopback receiver unless explicitly allowed, and never follows redirects',async t=>{
 let hits=0;const srv=http.createServer((req,res)=>{hits++;res.writeHead(302,{Location:'http://127.0.0.1:1/'});res.end();});
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));t.after(()=>srv.close());
 const url='http://127.0.0.1:'+srv.address().port+'/hook';
 assert.deepEqual(await post(url,'{}',{}),{error:'invalid_url'});assert.equal(hits,0);
 process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK='true';
 try{assert.deepEqual(await post(url,'{}',{}),{status:302});assert.equal(hits,1);}finally{delete process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK;}
});

test('a receiver that trickles its response cannot hold a delivery past the deadline',async t=>{
 const srv=http.createServer((req,res)=>{res.writeHead(200);const i=setInterval(()=>res.write('.'),50);res.on('close',()=>clearInterval(i));});
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));t.after(()=>{srv.closeAllConnections();srv.close();});
 const slow=http.createServer(()=>{});await new Promise(r=>slow.listen(0,'127.0.0.1',r));t.after(()=>{slow.closeAllConnections();slow.close();});
 process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK='true';process.env.WEBHOOK_TIMEOUT_MS='400';
 try{
  const t0=Date.now();assert.deepEqual(await post('http://127.0.0.1:'+srv.address().port+'/','{}',{}),{status:200});assert.ok(Date.now()-t0<300,'status returned without reading the body');
  const t1=Date.now();assert.deepEqual(await post('http://127.0.0.1:'+slow.address().port+'/','{}',{}),{error:'timeout'});assert.ok(Date.now()-t1<1000);
 }finally{delete process.env.WEBHOOK_ALLOW_INSECURE_LOOPBACK;delete process.env.WEBHOOK_TIMEOUT_MS;}
});
