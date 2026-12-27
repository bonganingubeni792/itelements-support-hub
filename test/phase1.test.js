const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const {catalogue,fields}=require('../catalogue');
const read=f=>fs.readFileSync(f,'utf8');
const server=read('server.js'),html=read('views/store.html');
function section(s,a,b){
 const i=s.indexOf(a),j=s.indexOf(b,i+1);
 assert(i>=0&&j>i,a);return s.slice(i,j);
}
test('parse scripts across the project',()=>{
 let count=0;
 for(const dir of ['.','public','views'])for(const f of fs.readdirSync(dir)){
  if(!/\.(html|js)$/.test(f))continue;
  const s=read(dir+'/'+f);
  if(f.endsWith('.js')){new vm.Script(s,{filename:f});count++;continue;}
  for(const m of s.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))
   if(m[2].trim()&&!m[1].includes('json')){new vm.Script(m[2],{filename:f});count++;}
 }
 console.log('Parsed scripts:',count);
});
test('route registrations and protected admin endpoints',()=>{
 const routes=[...server.matchAll(/^app\.(get|post|put|patch|delete)\((\[[^\]]+\]|'[^']+'),(.*)$/gm)];
 assert(routes.length>70);
 const keys=new Set();
 for(const [,method,raw,handler] of routes){
  for(const [,url] of raw.matchAll(/'([^']+)'/g)){
   const key=method+' '+url;assert(!keys.has(key),key);keys.add(key);
   if(/^\/api\/admin\//.test(url)||['/admin','/admin/store','/admin.html','/store-admin.html'].includes(url))assert.match(handler,/checkAdminAuth/,url);
   if(['/account','/account.html','/invoice-maker.html','/tools/invoices','/dashboard','/dashboard.html'].includes(url))assert.match(handler,/checkUserAuth/,url);
  }
 }
 console.log(routes.length,'registrations',keys.size,'method/path combinations');
});
test('session guards for guests, customers and admins',()=>{
 for(const name of ['checkUserAuth','checkAdminAuth']){
  const guard=vm.runInNewContext('('+section(server,'function '+name,'\n}')+'\n})');
  for(const session of [{},{isAdmin:true},{isUser:true}]){
   const result=guard({session,path:'/account'},{redirect:path=>path},()=>true);
   assert.equal(result,session.isAdmin||name==='checkUserAuth'&&session.isUser?true:'/client/login');
  }
 }
});
test('PayFast payment state checks with stubbed persistence',async()=>{
 let writes=0;
 const purchase={status:'pending',amount:17500,mode:'sandbox'};
 const fn=vm.runInNewContext('('+section(server,'async function markPayFastPurchasePaid','// PayFast ITN webhook')+')',{
  payfastConfig:()=>({mode:'sandbox',merchantId:'test'}),
  PayFastPurchase:{findOne:async()=>purchase,updateOne:async q=>{assert.equal(q.status,'pending');writes++;return {modifiedCount:1}}}
 });
 const ok={payment_status:'COMPLETE',merchant_id:'test',amount_gross:'175.00'};
 for(const patch of [{payment_status:'FAILED'},{merchant_id:'other'},{amount_gross:'1'}])await fn({...ok,...patch});
 assert.equal(writes,0);await fn(ok);purchase.status='paid';await fn(ok);assert.equal(writes,1);
});
const rows=Array.from({length:103},(_,i)=>({_id:String(i).padStart(24,'0'),name:'Laptop <Test>',price:120,stock:3,imageUrl:'/photo.png',supplier:'private',supplierCost:13,supplierRrp:99}));
let last;
async function request(query){
 const result={statusCode:200,setHeader(){},status(n){this.statusCode=n;return this},json(data){this.data=data}};
 const model={find(filter){last={filter};return {
  select(s){last.fields=s;return this},sort(s){last.sort=s;return this},skip(n){last.offset=n;return this},limit(n){last.limit=n;return this},
  async lean(){return rows.slice(last.offset,last.offset+last.limit).map(({_id,...row})=>({_id,...Object.fromEntries(Object.entries(row).filter(([k])=>last.fields.split(' ').includes(k))) }))}}}};
 await catalogue(model)({query},result);
 return result;
}
test('fixed pages, opaque cursor, no totals or supplier keys, no arbitrary jumps',async()=>{
 const first=(await request({limit:999,page:9,skip:40})).data;
 assert.equal(last.offset,0);assert.equal(last.limit,51);assert.equal(last.filter.status,'active');
 assert.deepEqual(Object.keys(first),['success','products','next']);
 assert(!JSON.stringify(first).includes('supplier'));assert(!fields.includes('supplier'));
 assert(server.includes('.select(publicStore.fields)'));
 const second=(await request({cursor:first.next})).data;
 const third=(await request({cursor:second.next})).data;
 assert.deepEqual([first,second,third].map(r=>r.products.length),[50,50,3]);
 assert(!third.next);assert.equal(new Set([...first.products,...second.products,...third.products].map(p=>p._id)).size,103);
 assert.equal((await request({cursor:first.next,q:'other'})).statusCode,400);
 assert.equal((await request({cursor:'invalid'})).statusCode,400);
});
test('search escapes metacharacters and filters are composed before pagination',async()=>{
 await request({q:'a.*',price:'0-500',cat:'PC',avail:'in',collection:'sale',sort:'price-low'});
 assert(!last.filter.$or[0].name.test('abc'));assert(last.filter.$or[0].name.test('A.*'));
 assert(last.filter.category.test('pc'));assert.equal(last.filter.price.$lt,500);assert.equal(last.filter.stock.$gt,0);
 assert(last.filter.$and);assert.equal(last.sort.price,1);
});
test('checkout calculation for delivery threshold and collection',()=>{
 const ctx={products:[{_id:'x',price:754.99}],cart:[{id:'x',qty:1}],$:id=>id==='deliveryMethod'?{value:ctx.method}:null};
 const calc=vm.runInNewContext('('+section(html,'function checkoutMoneySummary','function closeCheckout')+')',ctx);
 assert.equal(calc().totalCents,83499);ctx.method='collection';assert.equal(calc().totalCents,75499);
 ctx.method='delivery';ctx.products[0].price=755;assert.equal(calc().totalCents,75500);
});
for(const width of [320,360,375,390,414,430,480,760,761,768,1024,1039,1040,1280,1359,1360,1440,1699,1700,1920])test('store JS with simulated matchMedia '+width,async()=>{
 const nodes={};const $=id=>nodes[id]??={value:'',children:[],scrollIntoView(){}};
 const ctx={$,window:{},document:{querySelector:()=>null,querySelectorAll:()=>[],getElementById:$},
  matchMedia:q=>({matches:width<=Number(q.match(/\d+/)[0]),addEventListener(){}}),URLSearchParams,AbortController,clearTimeout,setTimeout,
  fetch:async url=>{const r=await request(Object.fromEntries(new URL(url,'https://local.invalid').searchParams));return {ok:r.statusCode===200,json:async()=>r.data}}};
 const src=['let products=[];',section(html,'const money=', 'function esc').split('\n')[0],section(html,'function esc(','function paintPage()'),
 section(html,'function paintPage()', "document.querySelectorAll('.collection-tab').forEach(button"),
 section(html,'window.goToProductPage=','// Capture the click')].join('\n');
 vm.runInNewContext(src,ctx);
 assert(await ctx.requestPage());assert($('products').innerHTML.includes('&lt;Test&gt;'));
 assert($('products').innerHTML.includes('Add to cart'));assert($('products').innerHTML.includes('/photo.png'));
 assert(! $('productPagination').innerHTML.includes('Previous'));
 await ctx.window.goToProductPage(2);assert($('productPagination').innerHTML.includes('Previous'));
 await ctx.window.goToProductPage(3);assert(!$('productPagination').innerHTML.includes('Next'));
 await ctx.window.goToProductPage(2);assert($('productPagination').innerHTML.includes('Next'));
});
test('public payment lookup only returns checkout status',async()=>{
 let handler,result;
 vm.runInNewContext(section(server,"app.get('/api/payment/payfast-status'","app.get('/api/payment/payfast-invoice-status'"),{
  app:{get:(path,fn)=>handler=fn},PayFastPurchase:{findOne:async()=>({status:'paid',orderDetails:{address:'private'},userEmail:'private'})}
 });
 await handler({query:{paymentId:'ite-00000000-0000-0000-0000-000000000000'}},{set(){},json:r=>{result=r}});
 assert.equal(JSON.stringify(result),JSON.stringify({success:true,checkout:{status:'paid'}}));
});
test('restore saved items outside current page without discarding temporary failures',async()=>{
 const ids=rows.slice(0,3).map(p=>p._id);
 const ctx={wishlistIds:[ids[0]],recentIds:[],cart:[{id:ids[1]},{id:ids[2]}],URLSearchParams,AbortSignal,location:{search:''},products:[],
  fetch:async url=>url.endsWith(ids[2])?{status:503,ok:false,json:async()=>({})}:{ok:true,json:async()=>({product:rows.find(p=>url.endsWith(p._id))})}};
 vm.runInNewContext(section(html,'function cacheProducts','async function requestPage'),ctx);
 const failed=await ctx.restoreSelections();
 assert.equal(ctx.products.length,2);assert(failed.has(ids[2]));assert.equal(ctx.cart.length,2);
});
test('cart add, stock limit, quantity adjustment and removal',async()=>{
 let saves=0;
 const ctx={products:[{_id:'p',stock:3}],cart:[],window:{},restoringCart:false,cartRestoreFailed:false,
 fetch:async()=>({ok:true,json:async()=>({authenticated:true})}),alert(){},saveCart(){saves++},renderCart(){},
 $:()=>({classList:{contains:()=>false}})};
 vm.runInNewContext(section(html,'async function addToCart','function renderSafeProductDescription')+
 section(html,'window.removeCartItem=','async function openStoreCart'),ctx);
 assert(await ctx.addToCart('p',2));assert.equal(await ctx.addToCart('p',2),false);
 ctx.window.changeQty('p',1);ctx.window.changeQty('p',1);
 assert.equal(ctx.cart[0].qty,3);ctx.window.removeCartItem('p');assert.equal(ctx.cart.length,0);assert.equal(saves,3);
});
test('guest cart preserves selection across login',async()=>{
 let pending;
 const ctx={products:[{_id:'p',stock:3}],cart:[],restoringCart:false,cartRestoreFailed:false,
 fetch:async()=>({ok:true,json:async()=>({authenticated:false})}),location:{},sessionStorage:{setItem:(k,v)=>pending=JSON.parse(v)}};
 vm.runInNewContext(section(html,'async function addToCart','function renderSafeProductDescription'),ctx);
 assert.equal(await ctx.addToCart('p',2),false);
 assert.deepEqual(pending,{id:'p',quantity:2});assert.match(ctx.location.href,/^\/client\/login/);
});
test('shared CSS with phone navigation limited to intended breakpoint and cart actions have minimum height',()=>{
 const css=read('public/store-phone.css');
 assert(html.includes('href="/store-phone.css?v=shop-6"'));
 assert(css.includes('@media (min-width:760.01px)'));
 assert(css.includes('body.store-page .ite-mobile-bottom-nav {display:none!important}'));
 assert.match(css,/@media \(max-width:760px\)/);
 assert.match(css,/\.card-actions button\s*\{[^}]*min-height:44px/);
 assert.equal(css.split('{').length,css.split('}').length);
});
test('payment return removes exactly the purchased quantities once and only for this cart owner',()=>{
 const records=new Map(),ctx={cart:[{id:'a',qty:3},{id:'b',qty:2}],sessionStorage:{getItem:k=>records.get(k),removeItem:k=>records.delete(k)},storeAccountKey:'user:A',renderCart(){},saveCart(){}};
 records.set('ite-checkout-id',JSON.stringify({owner:'user:B',items:[{id:'a',qty:2}]}));
 vm.runInNewContext(section(html,'function removePaidItems','async function checkReturnedPayment'),ctx);
 ctx.removePaidItems('id');assert.equal(ctx.cart[0].qty,3);
 ctx.storeAccountKey='user:B';ctx.removePaidItems('id');ctx.removePaidItems('id');
 assert.equal(ctx.cart[0].qty,1);assert.equal(ctx.cart[1].qty,2);
});
test('failed account-cart requests do not fall back to guest data',async()=>{
 const ctx={cart:[],cartRestoreFailed:false,console:{warn(){}},fetch:async()=>({ok:false,json:async()=>({})}),readSavedCart(){throw Error('guest data accessed')}};
 vm.runInNewContext(section(html,'async function loadAccountCart','function saveCart'),ctx);
 await ctx.loadAccountCart();assert(ctx.cartRestoreFailed);assert.equal(ctx.cart.length,0);
});
test('admin and store-admin use the same bounded navigation and scrollable tables',()=>{
 for(const f of ['admin','store-admin'])assert(read('views/'+f+'.html').includes('href="/admin-layout.css"'));
 const css=read('public/admin-layout.css');assert.match(css,/position:fixed!important/);assert.match(css,/position:sticky!important/);
 assert.match(css,/\.table-scroll[^}]*overflow:auto!important/);assert.equal(css.split('{').length,css.split('}').length);
});
test('check public static references, HTML navigation and subscription aliases for all pages',()=>{
 let count=0,checked=0;
 for(const file of fs.readdirSync('views').filter(f=>f.endsWith('.html'))){
  count++;
  const src=read('views/'+file);
  for(const [,url] of src.matchAll(/\s(?:href|src|action)=["']([^"'?#\s]+)["'?#]/gi)){
   if(/[:$<>]/.test(url)||url.startsWith('//'))continue;
   const local=url.replace(/^\//,'').replace(/^assets\//,'');
   if(url.startsWith('/subscribe/')){
    const plan=url.slice(11);assert(section(server,'const SLA_PLANS','function payfastConfig').includes(plan),plan);
   }else assert(fs.existsSync('public/'+local)||fs.existsSync('views/'+local)||server.includes("'/"+local+"'"),file+' '+url);
   checked++;
  }
 }
 assert.equal(count,23);console.log('Public links and assets checked',checked);
});

test('phone rows preserve every result once and leave products after each carousel',()=>{
 const groups=vm.runInNewContext('('+section(html,'function phoneGroups','function buildPhoneGrid')+')');
 for(let count=0;count<=50;count++){
  const rows=groups(count),ids=[];
  for(const row of rows){
   if(row.rail)assert(row.length>=4 && row.start+row.length<=count-2);
   for(let i=0;i<row.length;i++)ids.push(row.start+i);
  }
  assert.deepEqual(ids,Array.from({length:count},(_,i)=>i));
  if(count>=12)assert(rows.some(g=>g.rail));
 }
});
test('phone grid, full images, isolated scrolling, safe navigation and checkout',()=>{
 const css=read('public/store-phone.css');
 for(const rule of ['repeat(2,minmax(0,1fr))','object-fit:contain','scroll-snap-type:x mandatory','grid-auto-columns:calc((100% - 8px)/2)','safe-area-inset-bottom','.checkout-modal.open','min-height:44px'])assert(css.includes(rule),rule);
 assert.equal(css.split('(').length,css.split(')').length);
 assert(html.includes('if(phoneLayout.matches)return buildPhoneGrid();'));
});
test('actual row builder selects the correct containers on either side of the breakpoint',()=>{
 const code=section(html,'const phoneLayout=',"function paintPage()");
 for(const width of [320,360,375,390,414,430,480,760,761,768,1024,1039,1040,1280,1359,1360,1440,1699,1700,1920]){
  function box(){
   return {children:[],appendChild(c){this.children.push(c)},replaceChildren(...items){this.children=items},
    setAttribute(){},querySelector(){return this.track=box()},querySelectorAll(){return [{},{}]},addEventListener(){}};
  }
  const root=box();
  for(let i=0;i<50;i++)root.children.push({id:i,classList:{contains:c=>c==='card'}});
  vm.runInNewContext(code+';organizeAlternatingProductRows()',{matchMedia:q=>({matches:width<=parseInt(q.split(':')[1]),addEventListener(){}}),$:()=>root,document:{createElement:box,createDocumentFragment:box},requestAnimationFrame:cb=>cb()});
  const cols=width<=760?2:width<1040?3:width<1360?4:width<1700?5:6;
  const rows=root.children[0].children;
  assert.equal(rows[cols===2?6:cols*2].className,'phone-rail');
  assert.equal(rows[cols===2?6:cols*2].track.children.length,cols*3);
  assert.deepEqual(rows.flatMap(c=>c.track?c.track.children:[c]).map(c=>c.id),Array.from({length:50},(_,i)=>i));
 }
});
test('shared panels retain controls on desktop and mobile and save the correct item',()=>{
 const code=section(html,'<script id="phone-shopping-panels">','</script>').replace(/^<script[^>]*>/,'');
 assert(code.includes('function enhance'));
 function el(){
  return {children:[],attrs:{},setAttribute(k,v){this.attrs[k]=v},before(n){n.owner=this;if(n.className==='phone-panels')this.bar=n},appendChild(n){this.children.push(n)},replaceWith(n){assert.equal(n,this.owner);restored++},addEventListener(){},remove(){this.removed=true},querySelector(q){return this[q]||(q==='summary'?this.children[0]:null)},querySelectorAll(){return []}};
 }
 let restored=0,resize,click,selected;
 const root=el(),grid=el(),card=el(),photo=el(),list=el(),tools=el(),filter=el(),ids={catalogue:root,products:grid,storePersonalLists:list,wishlistCount:el()};
 for(const id of ['search','priceRange','availability','departmentPicker','sort'])ids[id]={value:id==='sort'?'featured':''};
 root['.shop-filters']=filter;root['.it-store-tools']=tools;
 card['.photo']=photo;card['h3']={textContent:'Test'};card['.it-compare-btn']={dataset:{productId:'abc'}};
 grid.querySelectorAll=q=>q==='.card'?[card]:photo.children;
 const media={matches:false,addEventListener(k,f){resize=f}};
 const doc={getElementById:k=>ids[k],createElement(){return Object.assign(el(),{dataset:{}})},createComment:el,querySelector:()=>null,addEventListener(k,f){click=f}};
 vm.runInNewContext(code,{document:doc,matchMedia:()=>media,MutationObserver:class {observe(){}},wishlistIds:[],pageItems:[],window:{toggleWishlist:id=>selected=id}});
 assert(filter.bar);
 const bar=filter.bar;
 assert.deepEqual(bar.children.map(c=>c.id),['phoneSearch','phoneTools']);
 for(const c of bar.children)ids[c.id]=c;
 assert(ids.phoneSearch.children.includes(filter));
 assert(ids.phoneTools.children.includes(list)&&ids.phoneTools.children.includes(tools));
 click({target:{closest:q=>q==='[data-mobile-action]'?{dataset:{mobileAction:'categories'}}:null}});
 assert.equal(ids.phoneSearch.open,true);
 photo.children[0].onclick({stopPropagation(){}});
 assert.equal(selected,'abc');
 assert.equal(restored,0);assert(!bar.removed);
});
test('phone branch quantities must corroborate a positive stock total',()=>{
 const show=vm.runInNewContext('('+section(html,'function phoneBranchBreakdown','function phoneGroups')+')');
 for(const [stock,cpt,jhb,dbn,expected] of [[13,0,0,0,false],[0,0,0,0,false],[1,2,0,0,false],[6,1,2,3,true],[2,2,0,0,true],[3,3,undefined,0,false],[3,4,-1,0,false]]){
  assert.equal(show({stock,branchStock:{cpt,jhb,dbn}}),expected);
 }
 assert.equal(show({stock:5}),false);
 assert(html.includes('p.branchStock&&phoneBranchBreakdown(p)'));
});
test('mobile collection tabs and price rows share tracks with safe scrolling',()=>{
 const css=read('public/store-phone.css');
 assert.match(css,/catalogue-heading .collection-tabs\s*\{[^}]*repeat\(2,minmax\(0,1fr\)\)/);
 assert(css.includes('grid-template-rows:subgrid'));
 assert(css.includes('grid-template-rows:repeat(7,auto)'));
 assert(css.includes('scroll-margin-block:90px'));
 assert(css.includes('#checkoutModal[aria-hidden="false"]'));
});
test('compare tracks products across redraws, escapes names and clears state',()=>{
 const code=section(html,'const compareIds=[];', 'async function postForm(');
 let clear;const panel={closest:()=>({setAttribute(){}})};
 const btn={dataset:{productId:'a'},setAttribute(k,v){this[k]=v}};
 const window={getStoreProducts:()=>[{_id:'a',name:'A & B',price:110,stock:2}]};
 const document={querySelectorAll:()=>[btn],getElementById:id=>id==='itComparePanel'?panel:{addEventListener(k,cb){clear=cb}}};
 vm.runInNewContext(code,{window,document,money:n=>'R'+n});
 window.toggleProductCompare('a');
 assert(window.isStoreComparison('a'));assert.equal(btn['aria-pressed'],'true');
 assert(panel.innerHTML.includes('A &amp; B'));assert(panel.innerHTML.includes('R110'));
 clear();assert(!window.isStoreComparison('a'));assert.equal(btn['aria-pressed'],'false');
});
test('every partial result page keeps product order across tablet and desktop shelves',()=>{
 const groups=vm.runInNewContext('('+section(html,'function phoneGroups','function buildPhoneGrid')+')');
 for(let cols=2;cols<=6;cols++)for(let n=0;n<=50;n++){
  let offset=0;
  for(const row of groups(n,cols)){
   assert.equal(row.start,offset);
   if(row.rail)assert(row.length>cols&&n-offset-row.length>=cols);
   offset+=row.length;
  }
  assert.equal(offset,n);
 }
});
