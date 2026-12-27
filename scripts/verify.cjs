'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const {isBuiltin} = require('node:module');
const manifest = require('../package.json');
const sources = ['server.js','catalogue.js'].map(file => fs.readFileSync(file,'utf8'));
const used = new Set(sources.flatMap(s => [...s.matchAll(/require\(['"]([^'"]+)['"]\)/g)]
    .map(m => m[1]).filter(name => !name.startsWith('.') && !isBuiltin(name))));
// The MongoDB driver is the direct peer required by connect-mongo and shared by Mongoose.
assert(used.has('mongoose') && used.has('connect-mongo'));
used.add('mongodb');
assert.equal(manifest.dependencies.mongodb,'7.9.1');
assert.equal(manifest.dependencies.mongoose,'9.13.6');
assert.deepEqual([...used].sort(), Object.keys(manifest.dependencies).sort());
console.log('Runtime imports and MongoDB peer match the manifest:', [...used].join(', '));
if (process.argv.includes('--manifest-only')) process.exit(0);
assert(fs.existsSync('package-lock.json'), 'No verified lockfile. Run npm run repair:lock in a network-enabled Node environment.');
const lock = JSON.parse(fs.readFileSync('package-lock.json','utf8'));
const root = lock.packages[''];
assert.equal(root.name,manifest.name);
assert.equal(root.version,manifest.version);
assert.deepEqual(root.dependencies,manifest.dependencies);
assert.equal(lock.lockfileVersion,3);
assert.deepEqual(root.engines,manifest.engines);
const [major,minor]=process.versions.node.split('.').map(Number);
assert(major>20 || (major===20 && minor>=19),'Mongoose requires Node >=20.19.0');
for(const [path,record] of Object.entries(lock.packages)){
    if(path){
        assert(record.version && record.resolved?.startsWith('https://registry.npmjs.org/'),path);
        assert.match(record.integrity,/^sha512-[A-Za-z0-9+/]{86}==$/,path);
    }
    for(const dep of Object.keys({...record.dependencies,...record.peerDependencies})){
        if(record.peerDependenciesMeta?.[dep]?.optional && !record.dependencies?.[dep])continue;
        let base=path;
        while(base && !lock.packages[base+'/node_modules/'+dep]){
            base=base.split('/node_modules/').slice(0,-1).join('/node_modules/');
        }
        assert(lock.packages[(base?base+'/':'')+'node_modules/'+dep],path+' missing '+dep);
    }
}
for(const [name,range] of Object.entries(root.dependencies)){
    const version=lock.packages['node_modules/'+name].version;
    if(range.startsWith('^')){
        const [a,b,c]=range.slice(1).split('.').map(Number),[x,y,z]=version.split('.').map(Number);
        assert(a>0 && x===a && (y>b || (y===b && z>=c)),name);
    }else assert.equal(version,range);
}
console.log(Object.keys(lock.packages).length-1,'lock records checked');
const entries=Object.keys(lock.packages).filter(k=>/(^|\/)node_modules\/mongodb$/.test(k));
assert.deepEqual(entries,['node_modules/mongodb'],'Unexpected nested MongoDB driver. Review npm ls mongodb.');
for(const name of ['mongodb','mongoose'])assert.equal(lock.packages['node_modules/'+name]?.version,manifest.dependencies[name]);
if(process.argv.includes('--lock-only'))process.exit(0);
for(const name of used){
    const entry = lock.packages['node_modules/'+name];
    assert(entry?.integrity && entry.version, 'Missing lock record for '+name);
    const installed = JSON.parse(fs.readFileSync('node_modules/'+name+'/package.json','utf8'));
    assert.equal(installed.version,entry.version);
    require(name);
}
console.log('Locked runtime packages loaded successfully.');

const mongo=require('connect-mongo');
assert([mongo.MongoStore,mongo.default,mongo].some(x=>typeof x?.create==='function'));
const resolveFrom=require('node:module').createRequire;
for (const dep of ['mongoose','connect-mongo']) {
    const near=resolveFrom(require.resolve(dep));
    assert.equal(near.resolve('mongodb'),require.resolve('mongodb'),dep+' resolves a different driver');
}
console.log('MongoStore factory and shared driver resolution verified.');
