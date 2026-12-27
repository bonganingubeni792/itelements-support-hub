'use strict';
// Run through npm run repair:lock. Runs a local-only HTTP check with isolated credentials.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const npm = process.env.npm_execpath;
assert(npm && path.basename(npm)==='npm-cli.js','Use npm run repair:lock');
const root = path.resolve(__dirname,'..');
const target = path.join(root,'package-lock.json');
const before = fs.existsSync(target) ? fs.readFileSync(target) : null;
const manifest = fs.readFileSync(path.join(root,'package.json'));
const cwd = fs.mkdtempSync(path.join(root,'.resolve-'));
try {
    const run = (...args) => execFileSync(process.execPath,[npm,...args],{cwd,stdio:'inherit'});
    for (const file of ['package.json','catalogue.js','server.js','public','views','scripts','test','nav-store-global.js'])
        fs.cpSync(path.join(root,file),path.join(cwd,file),{recursive:true});
    if(before) fs.writeFileSync(path.join(cwd,'package-lock.json'),before);
    else run('install','--package-lock-only','--ignore-scripts','--no-audit','--no-fund');
    run('ci','--no-audit','--no-fund');
    run('audit','--audit-level=high');
    run('ls','--all','--silent');
    run('run','verify:deps');
    run('test');
    run('run','test:http');
    assert.deepEqual(fs.readFileSync(path.join(root,'package.json')),manifest);
    assert.deepEqual(fs.existsSync(target)?fs.readFileSync(target):null,before);
    if(before){console.log('Existing lockfile verified and retained.');return;}
    fs.renameSync(path.join(cwd,'package-lock.json'),target);
    console.log('Verified lockfile saved. No deployment performed.');
} finally {
    fs.rmSync(cwd,{recursive:true,force:true});
}
