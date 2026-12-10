import test from 'node:test';import assert from 'node:assert/strict';
import {parseOrigins,allowedUrl,filterState} from '../src/portal/origins.js';
import {loadAdapter} from '../src/portal/adapters.js';
test('portal origins must be https or loopback, and only exact origins are allowed',()=>{
 assert.throws(()=>parseOrigins('http://portal.example'),/https/);
 const o=parseOrigins('https://portal.example, http://127.0.0.1:4000');
 assert.equal(allowedUrl('https://portal.example/a?b',o),true);assert.equal(allowedUrl('https://evil.example/',o),false);
 assert.equal(allowedUrl('https://portal.example.evil.example/',o),false);assert.equal(allowedUrl('http://portal.example/',o),false);
 assert.equal(allowedUrl('about:blank',o),true);assert.equal(allowedUrl('not a url',o),false);});
test('stored sessions keep only cookies and storage for approved origins',()=>{
 const o=parseOrigins('https://app.portal.example');
 const s=filterState({cookies:[{name:'a',value:'1',domain:'app.portal.example'},{name:'b',value:'2',domain:'.portal.example'},{name:'c',value:'3',domain:'tracker.example'},{name:'d',value:'4',domain:'evilportal.example'},{name:'e'}],origins:[{origin:'https://app.portal.example',localStorage:[]},{origin:'https://tracker.example',localStorage:[]}]},o);
 assert.deepEqual(s.cookies.map(c=>c.name),['a','b']);assert.deepEqual(s.origins.map(x=>x.origin),['https://app.portal.example']);});
test('unknown adapters are refused, apad needs authorisation, and the fixture adapter refuses non-loopback hosts',()=>{
 assert.equal(loadAdapter('disabled'),null);assert.throws(()=>loadAdapter('nope'),/Unknown PORTAL_ADAPTER/);assert.throws(()=>loadAdapter('apad',{authorisation:''}),/APAD_AUTHORISATION_REF is required/);
 assert.throws(()=>loadAdapter('fixture',{baseUrl:'https://portal.example'}),/loopback/);assert.equal(loadAdapter('fixture',{baseUrl:'http://127.0.0.1:1234'}).name,'fixture');});
