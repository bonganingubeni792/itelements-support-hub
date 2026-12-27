'use strict';
const {test}=require('node:test');
const vm=require('node:vm'),fs=require('node:fs'),assert=require('node:assert/strict'),path=require('node:path');
const source=fs.readFileSync('server.js','utf8');
function boot(env={},provider='INVALID',shape='direct',dnsFailure=false){
 const routes=new Map(),state={writes:0,requests:0,registered:0},models={};
 const app={disable(){},use(){},set(){},listen(port){state.port=port}};
 for(const method of ['get','post','patch','put','delete'])app[method]=(urls,...handlers)=>{
  state.registered++;
  for(const url of [urls].flat()){
   assert(!routes.has(method+' '+url),url);
   routes.set(method+' '+url,handlers);
  }
 };
 class Schema{index(){}}
 Schema.Types={ObjectId:String,Mixed:Object};
 const fake={
  dns:{promises:{lookup:async()=>[{address:'192.0.2.15'}]}},
  express:Object.assign(()=>app,{static(){},json(){},urlencoded(opts){state.body=opts}}),
  mongoose:{Schema,model(name,schema){return models[name]={schema}},connect:async url=>{state.db=url},isValidObjectId:s=>/^[a-f0-9]{24}$/i.test(s)},
  'express-session':options=>{state.options=options},
  'connect-mongo':{create:settings=>{state.mongo=settings;return settings}},
  multer:Object.assign(()=>({single:()=>()=>{}}),{diskStorage:opts=>opts}),
  cors:()=>{},fs:{existsSync:()=>false,readFileSync:()=>''}
 };
 fake.mongoose.connection={name:'shop',getClient:()=>state.client};
 state.client={};
 if(shape!=='direct')fake['connect-mongo']={[shape]:fake['connect-mongo']};
 if(dnsFailure)fake.mongoose.connect=async()=>{throw Object.assign(Error('secret'),{syscall:'querySrv',code:'ENOTFOUND'})};
 const context={process:{env,exit:code=>{state.exit=code}},__dirname:path.resolve('.'),Buffer,URL,URLSearchParams,AbortSignal,console:{log(){},warn(){},error(message){state.error=message}},
 require:n=>fake[n]||require(n==='./catalogue'?'../catalogue':n),
 fetch:async url=>{state.requests++;state.url=url;return {ok:true,text:async()=>provider}}};
 vm.runInNewContext(source,context,{filename:'server.js'});
 const run=async (name,req={})=>{
  const handlers=routes.get(name);assert(handlers,name);
  const response={code:200,headers:{},set(k,v){this.headers[k]=v;return this},setHeader(k,v){this.headers[k]=v},status(code){this.code=code;return this},
   sendStatus(code){this.code=code},send(v){this.data=v},json(v){this.data=v},sendFile(f){this.file=f},redirect(x){this.redirectTo=x}};
  let index=0;
  const next=()=>handlers[index++](req,response,next);
  await next();return response;
 };
 return {state,context,models,run,routes,db:fake.mongoose};
}
test('complete server startup against doubles registers all routes once',()=>{
 const {state,routes}=boot();assert.equal(state.registered,93);assert.equal(routes.size,101);assert.equal(state.port,3000);
});
test('production requires a stable secret and configures Mongo session persistence',async()=>{
 assert.throws(()=>boot({NODE_ENV:'production'}),/SESSION_SECRET/);
 const uri='mongodb://database.invalid/unit';
 const {state}=boot({NODE_ENV:'production',MONGODB_URI:uri,SESSION_SECRET:'fixture-only'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(state.db,uri);assert.equal(state.mongo.client,state.client);assert.equal(state.mongo.dbName,'shop');
 assert.equal(state.mongo.collectionName,'sessions');assert.equal(state.options.cookie.secure,true);
 assert.equal(state.options.cookie.httpOnly,true);
});
test('admin API guest and customer requests stop at session guard',async()=>{
 const {routes,run}=boot();let count=0;
 for(const key of routes.keys())if(key.includes(' /api/admin/')){
  for(const session of [{},{isUser:true}])assert.equal((await run(key,{session})).redirectTo,'/client/login');
  count++;
 }
 assert(count>10);console.log('Admin API routes checked',count);
});
test('account, dashboard, invoice and store-admin aliases redirect unauthenticated users',async()=>{
 const {run}=boot();
 for(const url of ['/account','/account.html','/dashboard','/dashboard.html','/tools/invoices','/invoice-maker.html','/admin','/admin.html','/admin/store','/store-admin.html'])
  assert.equal((await run('get '+url,{path:url,session:{}})).redirectTo,'/client/login');
 assert.equal(path.basename((await run('get /admin/store',{session:{isAdmin:true}})).file),'store-admin.html');
});
test('admin login regenerates and saves the session before redirecting',async()=>{
 const {run}=boot({ADMIN_EMAIL:'test@example.invalid',ADMIN_PASSWORD:'test-value'});const calls=[];
 const session={regenerate(fn){calls.push('regen');fn()},save(fn){calls.push('save');fn()}};
 const res=await run('post /client/login',{body:{email:'test@example.invalid',password:'test-value'},session});
 assert.equal(res.redirectTo,'/admin');assert.equal(session.isAdmin,true);assert.deepEqual(calls,['regen','save']);
});
test('private cart endpoints reject guests',async()=>{
 const {run}=boot();
 for(const method of ['get','put'])assert.equal((await run(method+' /api/store/cart',{session:{}})).code,401);
});
test('PayFast webhook stops when merchant settings are missing',async()=>{
 assert.equal((await boot().run('post /webhooks/payfast')).code,503);
});
for(const mode of ['invalid signature','wrong merchant','wrong source','provider rejection','valid notification']){
 test('PayFast webhook with simulated provider: '+mode,async()=>{
  const env={PAYFAST_MODE:'test',PAYFAST_MERCHANT_ID:'12345678',PAYFAST_MERCHANT_KEY:'abcdefghijklm'};
  const {context,run,state,models}=boot(env,mode==='valid notification'?'VALID':'INVALID');
  models.PayFastPurchase.findOne=async()=>({status:'pending',mode:'test',amount:12000});
  models.PayFastPurchase.updateOne=async()=>{state.writes++;return {modifiedCount:1}};
  const fields={merchant_id:mode==='wrong merchant'?'00000000':'12345678',amount_gross:'120.00',payment_status:'COMPLETE',m_payment_id:'fixture'};
  fields.signature=mode==='invalid signature'?'bad':context.payfastSignature(fields);
  const req={path:'/webhooks/payfast',ip:mode==='wrong source'?'192.0.2.16':'192.0.2.15'};state.body.verify(req,null,Buffer.from(new URLSearchParams(fields).toString()));
  const res=await run('post /webhooks/payfast',req);
  assert.equal(res.code,mode==='valid notification'?200:mode==='invalid signature'?401:mode==='wrong source'?403:400);
  assert.equal(state.writes,mode==='valid notification'?1:0);
  if(mode==='valid notification')assert.equal(state.url,'https://sandbox.payfast.co.za/eng/query/validate');
 });
}
const ref='ite-00000000-0000-0000-0000-000000000001',email='fixture@example.invalid';
function orders(){
 const unit=boot(),tickets=[];
 unit.models.SupportRequest.create=async ticket=>tickets.push(ticket);
 unit.models.PayFastPurchase.findOne=q=>({select:()=>({lean:async()=>q.paymentId===ref&&q.$or[0]['orderDetails.checkoutEmail']===email?
  {paymentId:ref,status:'paid',amount:129900,orderDetails:{deliveryAddress:'private',items:[{name:'Laptop',quantity:1,productId:'abc',supplier:'private'}]}}:null})});
 return {...unit,tickets};
}
test('tracking requires matching reference and email, returns rand and public fields',async()=>{
 const {run}=orders();
 const track=who=>run('post /api/store/order-tracking',{body:{paymentId:ref,email:who}});
 assert.equal((await track('other@example.invalid')).code,404);
 const r=await track(email);assert.equal(r.data.order.amount,1299);assert(!JSON.stringify(r.data).includes('private'));
});
test('quote validation and ticket creation',async()=>{
 const {run,tickets}=orders();
 const quote=quantity=>run('post /api/store/quotes',{body:{name:'Test',email,items:[{name:'PC',quantity}]}});
 assert.equal((await quote(-1)).code,400);assert.equal((await quote(2)).code,201);
 assert.equal(tickets.length,1);assert.equal(tickets[0].issue,'2 x PC');
});
test('warranty requires matching paid item before ticket registration',async()=>{
 const {run,tickets}=orders();
 const warranty=productName=>run('post /api/store/warranty',{body:{email,orderPaymentId:ref,productName,serialNumber:'serial'}});
 assert.equal((await warranty('Other')).code,404);assert.equal((await warranty('Laptop')).code,201);
 assert.equal(tickets.length,1);assert.match(tickets[0].issue,/serial/);
});
test('store payment uses one transaction for stock and status, ignores repeated notification',async()=>{
 const {context,db,models}=boot({PAYFAST_MODE:'test',PAYFAST_MERCHANT_ID:'12345678',PAYFAST_MERCHANT_KEY:'abcdefghijklm'});
 const state={status:'pending',stock:1};
 const session={};
 db.connection={transaction:async fn=>{
  const before={...state};
  try{await fn(session)}catch(e){Object.assign(state,before);throw e}
 }};
 models.PayFastPurchase.findOne=async()=>({status:state.status,mode:'test',purchaseType:'storeOrder',amount:12000,orderDetails:{items:[{productId:'abc',quantity:2}]}});
 models.PayFastPurchase.updateOne=async(q,u,o)=>{assert.equal(o.session,session);assert.equal(q.status,'pending');state.status=u.$set.status;return {modifiedCount:1}};
 models.StoreProduct.updateOne=async(q,u,o)=>{
  assert.equal(o.session,session);if(state.stock<q.stock.$gte)return {modifiedCount:0};
  state.stock+=u.$inc.stock;return {modifiedCount:1};
 };
 const pay=()=>context.markPayFastPurchasePaid({merchant_id:'12345678',amount_gross:'120.00',payment_status:'COMPLETE'});
 await assert.rejects(pay,/reconciliation/);assert.equal(state.status,'pending');
 state.stock=4;await pay();await pay();assert.deepEqual(state,{status:'paid',stock:2});
});
test('a password alone does not create an administrator session',async()=>{
 const {run,models}=boot({ADMIN_EMAIL:'correct@example.invalid',ADMIN_PASSWORD:'test-value'});
 models.UserAccount.findOne=async()=>null;
 const session={};
 await run('post /client/login',{body:{email:'other@example.invalid',password:'test-value'},session});
 assert(!session.isAdmin);
});
test('login limiter stops repeated requests',async()=>{
 const {run,models}=boot();models.UserAccount.findOne=async()=>null;
 let res;for(let i=0;i<21;i++)res=await run('post /client/login',{ip:'192.0.2.8',body:{},session:{}});
 assert.equal(res.code,429);
});
test('order history uses the signed-in customer email, not a query parameter',async()=>{
 const {run,models}=boot();let filter;
 models.PayFastPurchase.find=q=>{filter=q;return {select(){return this},sort(){return this},limit(){return this},lean:async()=>[]}};
 const result=await run('get /api/client/store-orders',{session:{isUser:true,userEmail:' CUSTOMER@EXAMPLE.INVALID '},query:{email:'other@example.invalid'}});
 assert.equal(result.data.success,true);assert.equal(filter.userEmail,'customer@example.invalid');
});
test('sparse supplier row handles category without a name',()=>{
 const {context}=boot();const p=context.supplierRecordToProduct({sku:'ABC',rrp_incl:'100',category:'Cables'},35);
 assert.equal(p.price,135);assert.equal(p.hasDetailsData,true);
});
test('cart rejects missing items and duplicate lines exceeding maximum',async()=>{
 const {run}=boot(),session={isUser:true,userEmail:email};
 for(const body of [{},{items:[{id:'a'.repeat(24),qty:999},{id:'a'.repeat(24),qty:1}]},{items:[{id:'a'.repeat(24),qty:1.9}]}])
  assert.equal((await run('put /api/store/cart',{session,body})).code,400);
});
test('checkout enforces customer session, combined quantity and recomputed price',async()=>{
 const {run,models}=boot(),id='a'.repeat(24),url='post /api/payment/payfast-product-checkout';
 const body={customerName:'Test Client',phone:'+27820000000',email,deliveryAddress:'Unit test address',expectedCents:1,items:[{id,qty:1}]};
 assert.equal((await run(url,{body,session:{}})).code,401);
 const session={isUser:true,userEmail:email};
 models.StoreProduct.find=()=>({lean:async()=>[{_id:id,name:'Example',stock:200,price:500}]});
 assert.equal((await run(url,{body,session})).code,409);
 body.items.push({id,qty:99});assert.equal((await run(url,{body,session})).code,400);
});
test('reject duplicate PayFast notification fields',async()=>{
 const {run}=boot({PAYFAST_MODE:'test',PAYFAST_MERCHANT_ID:'12345678',PAYFAST_MERCHANT_KEY:'abcdefghijklm'});
 assert.equal((await run('post /webhooks/payfast',{payfastRawBody:Buffer.from('a=1&a=2')})).code,400);
});
test('production refuses missing Mongo and incomplete admin configuration',()=>{
 const env={NODE_ENV:'production',SESSION_SECRET:'fixture'};
 assert.throws(()=>boot(env),/MONGODB_URI/);
 assert.throws(()=>boot({...env,MONGODB_URI:'mongodb://test.invalid/db',ADMIN_PASSWORD:'fixture'}),/ADMIN_EMAIL/);
});
test('database-backed startup does not listen before connection resolves',async()=>{
 const {state}=boot({MONGODB_URI:'mongodb://test.invalid/db'});
 assert.equal(state.port,undefined);await new Promise(resolve=>setImmediate(resolve));assert.equal(state.port,3000);
});
test('guest-facing page handlers point to existing files',async()=>{
 const {routes,run}=boot();let pages=0;
 for(const [key,handlers] of routes){
  if(!key.startsWith('get ')||handlers.length!==1||!String(handlers[0]).includes('res.sendFile'))continue;
  const result=await run(key,{query:{},session:{}});
  assert(result.file&&fs.existsSync(result.file),key);pages++;
 }
 assert(pages>=16);console.log('Page aliases checked',pages);
});
test('store checkout builds sandbox fields from stored prices and session ownership',async()=>{
 const {models,db,run}=boot({PAYFAST_MODE:'test',PAYFAST_MERCHANT_ID:'12345678',PAYFAST_MERCHANT_KEY:'abcdefghijklm',PUBLIC_BASE_URL:'https://stage.example.invalid'});
 db.connection={readyState:1};const id='a'.repeat(24);
 let purchase;
 models.PayFastPurchase.create=async v=>{purchase=v};
 models.StoreProduct.find=()=>({lean:async()=>[{_id:id,stock:4,name:'Laptop',price:300}]});
 const body={customerName:'Test Customer',email:'checkout@example.invalid',phone:'+27820000000',deliveryAddress:'Example address',items:[{id,qty:2}],expectedCents:68000};
 const result=await run('post /api/payment/payfast-product-checkout',{session:{isUser:true,userEmail:email},body});
 assert.equal(result.code,200);assert.equal(purchase.userEmail,email);assert.equal(purchase.amount,68000);
 assert.equal(purchase.orderDetails.deliveryFeeCents,8000);
 assert.equal(result.data.action,'https://sandbox.payfast.co.za/eng/process');
 assert.equal(result.data.fields.amount,'680.00');assert.equal(result.data.fields.notify_url,'https://stage.example.invalid/webhooks/payfast');
 assert.equal(result.data.fields.m_payment_id,purchase.paymentId);
});
test('test mode cannot send payment callbacks to the live website',async()=>{
 for(const url of ['','https://www.itelements.co.za','https://itelements.co.za','http://stage.example.invalid']){
  const {context}=boot({PAYFAST_MODE:'test',PAYFAST_MERCHANT_ID:'12345678',PAYFAST_MERCHANT_KEY:'abcdefghijklm',PUBLIC_BASE_URL:url});
  await assert.rejects(context.createPayFastCheckout({amount:500,purchaseType:'storeOrder'}),/PUBLIC_BASE_URL/);
 }
});
test('status read failures are handled without disclosing database errors',async()=>{
 const {models,run}=boot();
 models.PayFastPurchase.findOne=async()=>{throw Error('private database error')};
 const res=await run('get /api/payment/payfast-status',{query:{paymentId:ref}});
 assert.equal(res.code,503);assert(!JSON.stringify(res.data).includes('private database'));
});
test('cart uses session owner and persists consolidated line quantities',async()=>{
 const {models,run}=boot(),id='b'.repeat(24);let saved;
 models.StoreProduct.find=()=>({select(){return this},lean:async()=>[{_id:id,stock:4}]});
 models.StoreCustomerCart.findOneAndUpdate=async(filter,u)=>{saved={filter,items:u.$set.items}};
 const r=await run('put /api/store/cart',{session:{isUser:true,userEmail:email},body:{ownerEmail:'other@example.invalid',items:[{id,qty:1},{id,qty:2}]}});
 assert.equal(r.code,200);assert.equal(saved.filter.ownerEmail,email);
 assert.equal(saved.items.length,1);assert.equal(saved.items[0].quantity,3);
});
for(const shape of ['MongoStore','default'])test('connect-mongo export '+shape+' reuses the connected client',async()=>{
 const {state}=boot({MONGODB_URI:'mongodb://test.invalid/shop'},'INVALID',shape);
 assert.equal(state.mongo,undefined);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(state.mongo.client,state.client);assert.equal(state.port,3000);assert(!state.mongo.mongoUrl);
});
test('SRV failure starts neither a session store nor an HTTP listener',async()=>{
 const {state}=boot({MONGODB_URI:'mongodb+srv://example.invalid/shop'},'INVALID','MongoStore',true);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(state.exit,1);assert.equal(state.mongo,undefined);assert.equal(state.port,undefined);
 assert.match(state.error,/ENOTFOUND/);assert(!state.error.includes('secret'));
});
test('Mongoose 9 updates use the post-write document option',()=>{
 assert(!/\bnew:\s*true/.test(source));
 assert.equal((source.match(/returnDocument: 'after'/g)||[]).length,11);
});
test('every guarded route denies guests before executing business logic',async()=>{
 const {routes,run}=boot();let n=0;
 for(const [key,handlers] of routes){
  if(!['checkUserAuth','checkAdminAuth'].includes(handlers[0].name))continue;
  assert.equal((await run(key,{session:{},path:key.split(' ')[1]})).redirectTo,'/client/login',key);
  n++;
 }
 assert(n>30);console.log('Protected paths checked',n);
});
test('cart reads do not expose another account, even if supplied in query',async()=>{
 const {run,models}=boot();let owner;
 models.StoreCustomerCart.findOne=filter=>{owner=filter.ownerEmail;return {lean:async()=>({items:[{productId:'a'.repeat(24),quantity:2}]})}};
 const r=await run('get /api/store/cart',{session:{isUser:true,userEmail:email},query:{ownerEmail:'other@example.invalid'}});
 assert.equal(owner,email);assert.equal(r.data.items[0].qty,2);
});
test('admin role is not granted when admin identity is missing',async()=>{
 const {models,run}=boot({ADMIN_PASSWORD:'test-value'});models.UserAccount.findOne=async()=>null;
 const session={};await run('post /client/login',{session,body:{email,password:'test-value'}});
 assert(!session.isAdmin);
});
test('public product detail handler enforces active status and allowed fields',async()=>{
 const {models,run}=boot();let projection,filter;
 const id='a'.repeat(24);
 models.StoreProduct.findOne=q=>{filter=q;return {select:p=>{projection=p;return {lean:async()=>({_id:id,name:'PC'})}}}};
 const res=await run('get /api/store/products/:id',{params:{id}});
 assert.equal(res.code,200);assert.equal(filter.status,'active');assert.equal(filter._id,id);
 assert(!/supplier|cost|markup/i.test(projection));assert(projection.includes('price'));
});
test('clean payment status response rejects unknown identifiers without a database call',async()=>{
 const {run}=boot();assert.equal((await run('get /api/payment/payfast-status',{query:{paymentId:'bad'}})).code,400);
});
