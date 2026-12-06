#!/usr/bin/env node
// Checks the environment before a deployment. Prints findings only, never values.
//   NODE_ENV=production npm run preflight      (as the API sees it)
//   npm run preflight -- --worker               (as the worker sees it)
import {checkConfig} from '../src/config.js';
const role=process.argv.includes('--worker')?'worker':'api';
const {production,errors,warnings}=checkConfig(process.env,{role});
console.log(`Checking the ${role} configuration${production?' for production':' (NODE_ENV is not production: production-only problems are shown as warnings)'}.`);
for(const e of errors)console.log('ERROR    '+e);
for(const w of warnings)console.log('WARNING  '+w);
console.log(errors.length?`${errors.length} error(s): the ${role} will not start.`:warnings.length?'No errors.':'No problems found.');
process.exitCode=errors.length?1:0;
