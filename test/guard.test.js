// The origin guard must hold for every hop of a redirect chain, which page.route() alone does not see.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import net from 'node:net';
import {chromium} from 'playwright';
import {isolatedContext,startOriginProxy} from '../src/portal/guard.js';
import {parseOrigins} from '../src/portal/origins.js';

const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',()=>r(`http://127.0.0.1:${s.address().port}`)));

test('redirects and sub-resources reach only approved origins',{timeout:30000},async t=>{
 const hits=[];const other=createServer((q,s)=>{hits.push(q.url);s.end('<p id="other">other</p>');});const B=await listen(other);
 const app=createServer((q,s)=>{
  const go=to=>{s.writeHead(302,{Location:to});s.end();};
  if(q.url==='/hop')return go('/hop2');if(q.url==='/hop2')return go('/final');
  if(q.url==='/out')return go(B+'/stolen');if(q.url==='/late')return go('/out');
  if(q.url==='/final'){s.writeHead(200,{'Content-Type':'text/html','Set-Cookie':'k=v; Path=/'});return s.end('<p id="final">final</p><img src="'+B+'/img"><iframe src="/out"></iframe>');}
  s.writeHead(404);s.end();
 });const A=await listen(app);t.after(()=>{app.close();other.close();});
 const browser=await chromium.launch();t.after(()=>browser.close());
 const open=()=>isolatedContext(browser,parseOrigins([A]));
 const g=await open();t.after(()=>g.close());
 await g.page.goto(A+'/hop');assert.equal(g.page.url(),A+'/final');assert.equal(await g.page.textContent('#final'),'final');
 assert.deepEqual((await g.context.cookies()).map(c=>c.name),['k'],'cookies set by the approved origin are kept');
 assert.equal(g.navigationBlocked(),false);
 // Wait for the iframe's redirect to be refused.
 for(let i=0;i<50&&!g.redirectBlocked;i++)await new Promise(r=>setTimeout(r,50));
 assert.ok(g.blocked.includes(B),'image and iframe redirect refused');
 for(const path of ['/out','/late']){const h=await open();await assert.rejects(h.page.goto(A+path),path);assert.ok(h.navigationBlocked()||h.redirectBlocked,path);await h.close();}
 const d=await open();await assert.rejects(d.page.goto(B+'/direct'));assert.equal(d.navigationBlocked(),true);await d.close();
 assert.deepEqual(hits,[],'the other origin received no request at all');
});

test('the proxy refuses tunnels to unapproved https hosts',async t=>{
 const proxy=await startOriginProxy(parseOrigins(['https://portal.example']));t.after(()=>proxy.close());
 const {port}=new URL(proxy.url);
 const reply=await new Promise((res,rej)=>{const s=net.connect(Number(port),'127.0.0.1',()=>s.write('CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n'));let b='';s.on('data',d=>{b+=d;});s.on('end',()=>res(b));s.on('error',rej);});
 assert.match(reply,/^HTTP\/1\.1 403/);assert.deepEqual(proxy.blocked,['https://evil.example']);
});
