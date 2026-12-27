'use strict';
// Real HTTP checks, isolated from credentials, mail, payment and database services.
const {Worker} = require('node:worker_threads');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root=path.resolve(__dirname,'..');

async function smoke(){
    assert(!fs.existsSync(path.join(root,'.env')), 'Run from a clean copy without a .env file.');
    assert.equal(require('../package.json').scripts.start,'node server.js');
    const env={NODE_ENV:'test',ITE_LOCAL_CHECK:'1',SESSION_SECRET:randomUUID(),ADMIN_EMAIL:'admin@example.invalid',ADMIN_PASSWORD:randomUUID()};
    for(const k of ['SystemRoot','PATH','TEMP','TMP','HOME'])if(process.env[k])env[k]=process.env[k];
    const child=new Worker(path.join(root,'server.js'),{env,stdout:true});
    let timer;
    try{
        const port=await new Promise((resolve,reject)=>{
            let output='';
            timer=setTimeout(()=>reject(Error('Startup timed out')),15000);
            child.once('error',reject);
            child.once('exit',code=>reject(Error('Server exited before readiness: '+code)));
            child.stdout.on('data',b=>{
                output+=b;
                const match=/IT Elements listening on port (\d+)\s/.exec(output);
                if(match)resolve(match[1]);
            });
        });
        clearTimeout(timer);
        const base='http://127.0.0.1:'+port;
        let count=0;
        async function expect(route,status,options={}){
            const r=await fetch(base+route,{redirect:'manual',signal:AbortSignal.timeout(5000),...options});
            assert.equal(r.status,status,route);
            const content=await r.text();
            if(status===200)assert(content.length>0,route+' empty');
            count++;
            return {r,content};
        }
        const guarded=['admin.html','store-admin.html','account.html','dashboard.html'];
        for(const f of fs.readdirSync(path.join(root,'views')).filter(f=>f.endsWith('.html')))
            await expect('/'+f,guarded.includes(f)?302:200);
        for(const route of ['/','/store','/client/login','/register','/contact','/support','/services','/reviews','/business-tools','/pricing','/admin-layout.css','/store-phone.css','/assets/itel-support-icon.png'])
            await expect(route,200);
        for(const route of ['/admin','/admin/store','/dashboard','/account','/api/admin/store/products'])
            await expect(route,302);
        await expect('/api/store/cart',401);
        await expect('/api/payment/payfast-product-checkout',401,{method:'POST'});
        await expect('/webhooks/payfast',503,{method:'POST'});
        const {r}=await expect('/client/login',302,{method:'POST',body:new URLSearchParams({email:env.ADMIN_EMAIL,password:env.ADMIN_PASSWORD})});
        assert.equal(r.headers.get('location'),'/admin');
        const cookie=r.headers.get('set-cookie')?.split(';')[0];
        assert(cookie?.startsWith('itelements.sid='));
        for(const route of ['/admin','/admin/store'])await expect(route,200,{headers:{cookie}});
        console.log(count+' HTTP checks passed using installed packages. No external services used.');
    } finally {
        clearTimeout(timer);
        await child.terminate();
    }
}
smoke().catch(e=>{console.error(e.message);process.exitCode=1;});
