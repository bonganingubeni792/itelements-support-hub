'use strict';
const crypto = require('node:crypto');
const fields = 'name sku category description price compareAtPrice productType stock branchStock imageUrl images status featured createdAt updatedAt';
const pageSize = 50;
const secret = process.env.SESSION_SECRET || crypto.randomBytes(32);
const key = crypto.createHmac('sha256', secret).update('store-pages-v1').digest();

function ticket(offset, scope) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(scope));
    const data = Buffer.alloc(4);
    data.writeUInt32BE(offset);
    return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function readTicket(token, scope) {
    if (!token) return 0;
    if (!/^[\w-]{43}$/.test(token)) throw Error('Bad cursor');
    const bytes = Buffer.from(token, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12));
    decipher.setAAD(Buffer.from(scope));
    decipher.setAuthTag(bytes.subarray(16));
    return Buffer.concat([decipher.update(bytes.subarray(12,16)), decipher.final()]).readUInt32BE();
}

function queryFor(params) {
    const {q='',cat='',price='',avail='',sort='',collection='',cursor=''} = params;
    if (![q,cat,price,avail,sort,collection,cursor].every(v=>typeof v==='string' && v.length<=200))
        throw Error('Invalid query');
    const literal = value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const filter = {status:'active'};
    if (cat) filter.category = new RegExp('^'+literal(cat)+'$','i');
    if (q.trim()) filter.$or = ['name','description','category','sku'].map(k=>({[k]:new RegExp(literal(q.trim()),'i')}));
    if (collection==='sale') filter.$and = [{$or:[{productType:'sale'},{$expr:{$gt:['$compareAtPrice','$price']}}]}];
    if (avail==='in') filter.stock = {$gt:0};
    if (avail==='out') filter.stock = {$lte:0};
    const ranges = new Map([
        ['0-500',{$lt:500}],['500-1500',{$gte:500,$lte:1500}],
        ['1500-5000',{$gte:1500,$lte:5000}],['5000-10000',{$gte:5000,$lte:10000}],
        ['10000+',{$gt:10000}]
    ]);
    if (ranges.has(price)) filter.price = ranges.get(price);
    const order = new Map([['name',{name:1}],['price-low',{price:1}],['price-high',{price:-1}],['newest',{createdAt:-1}]]);
    const scope = JSON.stringify([q,cat,price,avail,sort,collection]);
    return {filter, sort:{...(order.get(sort)||{featured:-1,createdAt:-1}),_id:1},scope,offset:readTicket(cursor,scope)};
}

function catalogue(Model) {
    return async (req,res)=>{
        res.setHeader('Cache-Control','private, no-store');
        let query;
        try { query = queryFor(req.query); }
        catch { return res.status(400).json({success:false,message:'Refresh your search.'}); }
        const {filter,sort,scope,offset} = query;
        try {
            const rows = await Model.find(filter).select(fields).sort(sort).skip(offset).limit(pageSize+1).lean();
            const result = {success:true,products:rows.slice(0,pageSize)};
            if (rows.length>pageSize) result.next = ticket(offset+pageSize,scope);
            return res.json(result);
        } catch {
            return res.status(500).json({success:false,message:'Could not load store products.'});
        }
    };
}
module.exports = {catalogue,fields};
