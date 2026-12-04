import test from 'node:test';import assert from 'node:assert/strict';import {rateLimiter} from '../src/rate-limit.js';
test('rate limiter allows a burst, then refills over time',()=>{const take=rateLimiter({capacity:3,refillPerSecond:1});const t=1000;
 for(let i=0;i<3;i++)assert.equal(take('a',t).ok,true);
 const denied=take('a',t);assert.equal(denied.ok,false);assert.equal(denied.retryAfter,1);
 assert.equal(take('b',t).ok,true,'keys are limited separately');
 assert.equal(take('a',t+1000).ok,true,'one token back after a second');assert.equal(take('a',t+1000).ok,false);});
