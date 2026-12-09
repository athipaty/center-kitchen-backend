// Run: node tools/embervale-anticheat/trade-test.js (no database needed)
// trades and player shops on the saved heroes, with an in-memory stand-in for the accounts collection
const path=require('path').join(__dirname,'../../')+'/';
const mongoose=require(path+'node_modules/mongoose');
const get=(o,p)=>p.split('.').reduce((a,k)=>a==null?undefined:a[k],o);
const set=(o,p,v)=>{const ks=p.split('.');let a=o;for(const k of ks.slice(0,-1)){if(a[k]==null)a[k]={};a=a[k];}a[ks.at(-1)]=v;};
const clone=x=>JSON.parse(JSON.stringify(x));
const match=(d,q)=>Object.entries(q).every(([k,v])=>{const x=k==='_id'?String(d._id):get(d,k);
  if(v&&typeof v==='object'&&!Array.isArray(v)){if('$exists' in v)return (x!==undefined)===v.$exists;if('$gte' in v)return typeof x==='number'&&x>=v.$gte;if('$gt' in v)return typeof x==='number'&&x>v.$gt;if('$ne' in v)return x!==v.$ne;if('$in' in v)return v.$in.includes(x);}
  return JSON.stringify(x)===JSON.stringify(k==='_id'?String(v):v);});
const apply=(d,u)=>{for(const [op,f] of Object.entries(u)){for(const [k,v] of Object.entries(f)){if(op==='$set')set(d,k,clone(v));else if(op==='$inc')set(d,k,(get(d,k)||0)+v);else if(op==='$push'){const a=get(d,k)||[];if(v&&v.$each){a.push(...v.$each);}else a.push(clone(v));set(d,k,a);}}}};
function coll(){const docs=[];const lean=x=>({lean:async()=>x?clone(x):null});
  return {docs,
    findOne:(q)=>lean(docs.find(d=>match(d,q))),
    find:(q)=>({sort:()=>({limit:()=>({lean:async()=>clone(docs.filter(d=>match(d,q)))}),lean:async()=>clone(docs.filter(d=>match(d,q)))})}),
    countDocuments:async q=>docs.filter(d=>match(d,q)).length,
    create:async o=>{const d={...clone(o),_id:new mongoose.Types.ObjectId(),createdAt:new Date()};docs.push(d);return d;},
    updateOne:async(q,u,opt)=>{let d=docs.find(x=>match(x,q));if(!d&&opt&&opt.upsert){d={...Object.fromEntries(Object.entries(q).filter(([k,v])=>typeof v!=='object'))};docs.push(d);}if(!d)return{matchedCount:0};apply(d,u);return{matchedCount:1};},
    findOneAndDelete:q=>{const i=docs.findIndex(d=>match(d,q));const d=i<0?null:docs.splice(i,1)[0];return lean(d);},
    findOneAndUpdate:(q,u)=>{const d=docs.find(x=>match(x,q));const before=d?clone(d):null;if(d)apply(d,u);return lean(before);}};}
const Account=coll(),Listing=coll(),Purse=coll();
const Module=require('module');const orig=Module._load;
Module._load=function(r,...a){if(/EmberMarket$/.test(r))return{EmberListing:Listing,EmberPurse:Purse};if(/EmberAccount$/.test(r))return Account;if(r==='mongoose')return mongoose;return orig.call(this,r,...a);};
const {attachTrade}=require(path+'routes/embervale/trade.js');
const ns={sockets:new Map()};
function client(username,x){const h={},got=[];const s={id:'s'+Math.random(),data:{username,channel:1,presence:{n:(username||'guest')+'Hero',z:'town',x,y:0}},on:(e,f)=>h[e]=f,emit:(e,m)=>got.push([e,m])};
  ns.sockets.set(s.id,s);attachTrade(s,ns);
  return {s,got,send:async(e,m)=>{await new Promise(r=>setTimeout(r,160));await h[e](m||{});await new Promise(r=>setTimeout(r,30));},last:e=>[...got].reverse().find(x=>x[0]===e)};}
const P=(u,n)=>{const a=Account.docs.find(d=>d.username===u);return n?a['character'+n].p:a.character.p;};
const count=(p,id)=>p.inv.filter(e=>e.id===id).reduce((a,e)=>a+(e.n||1),0);
(async()=>{let ok=0,bad=0;const t=(c,msg)=>{console.log((c?'✓ ':'✗ ')+msg);c?ok++:bad++;};
  const gear={id:'spiked',uid:5,s:['hopper_sig',null],r:3};
  Account.docs.push({_id:'a1',username:'anna',character:{v:1,p:{name:'Anna',gold:1000,inv:[{id:'redtonic',n:10},gear]}}},
                    {_id:'a2',username:'bob',character2:{v:1,p:{name:'Bob',gold:5000,inv:[{id:'emberore',n:3}]}}});
  const A=client('anna',0),B=client('bob',50),G=client(null,20);
  // guests cannot trade
  await G.send('tradeRequest',{peer:A.s.id});t(/account/.test((G.last('socialError')||[])[1]?.error||''),'a guest cannot ask to trade');
  await A.send('tradeRequest',{peer:G.s.id});t(/guest/.test((A.last('socialError')||[])[1]?.error||''),'nobody can trade with a guest');
  const open=async()=>{await A.send('tradeRequest',{peer:B.s.id});await B.send('tradeAccept',{peer:A.s.id});};
  // a cheat: Anna offers gear she does not have and more gold than she saved
  await open();
  await A.send('tradeOffer',{items:[{id:'godsword',s:[],r:9}],gold:0});await B.send('tradeOffer',{items:[{id:'emberore',n:3}],gold:100});
  await A.send('tradeLock');await B.send('tradeLock');await A.send('tradeConfirm',{slot:0});await B.send('tradeConfirm',{slot:2});
  t(/not in their saved hero/.test((B.last('tradeClosed')||[])[1]?.reason||'')&&!B.last('tradeDone'),'an offer of gear that is not in the saved bag cancels the trade');
  t(count(P('bob',2),'emberore')===3&&P('bob',2).gold===5000&&P('anna').gold===1000,'and nothing moved on either side');
  await open();
  await A.send('tradeOffer',{items:[],gold:999999});await B.send('tradeOffer',{items:[],gold:0});
  await A.send('tradeLock');await B.send('tradeLock');await A.send('tradeConfirm',{slot:0});await B.send('tradeConfirm',{slot:2});
  t(!A.last('tradeDone')&&P('bob',2).gold===5000,'offering more gold than the saved hero has cancels the trade');
  // Bob's side fails: Anna's part goes back
  await open();
  await A.send('tradeOffer',{items:[{id:'redtonic',n:4}],gold:200});await B.send('tradeOffer',{items:[{id:'emberore',n:30}],gold:0});
  await A.send('tradeLock');await B.send('tradeLock');await A.send('tradeConfirm',{slot:0});await B.send('tradeConfirm',{slot:2});
  t(count(P('anna'),'redtonic')===10&&P('anna').gold===1000&&!A.last('tradeDone'),'when the other side is not held, the first side gets its part back');
  // old game without the slot
  await open();await A.send('tradeOffer',{items:[],gold:1});await A.send('tradeLock');await B.send('tradeLock');await A.send('tradeConfirm',{});
  t(/reload/.test((A.last('socialError')||[])[1]?.error||''),'an old game without the slot is asked to reload');
  await A.send('tradeCancel');
  // a real trade
  await open();
  await A.send('tradeOffer',{items:[{id:'redtonic',n:4},{id:'spiked',s:['hopper_sig',null],r:3}],gold:300});await B.send('tradeOffer',{items:[{id:'emberore',n:2}],gold:1000});
  await A.send('tradeLock');await B.send('tradeLock');await A.send('tradeConfirm',{slot:0});await B.send('tradeConfirm',{slot:2});
  t(A.last('tradeDone')&&B.last('tradeDone'),'a real trade completes');
  t(count(P('anna'),'redtonic')===6&&!P('anna').inv.some(e=>e.id==='spiked')&&count(P('anna'),'emberore')===2&&P('anna').gold===1700,'Anna\'s saved hero: 6 tonics, no gear, 2 ore, 1700 gold');
  t(count(P('bob',2),'redtonic')===4&&P('bob',2).inv.some(e=>e.id==='spiked'&&e.r===3&&e.s[0]==='hopper_sig')&&count(P('bob',2),'emberore')===1&&P('bob',2).gold===4300,'Bob\'s saved hero: 4 tonics, the +3 gear with its sigil, 1 ore, 4300 gold');
  // ---- player shops
  A.got.length=0;B.got.length=0;
  await A.send('vendOpen',{title:'x',items:[{e:{id:'godsword',s:[],r:0},price:5}],slot:0});t(!A.last('vendOpened')&&A.last('socialError'),'a shop cannot sell what is not in the saved hero');
  await G.send('vendOpen',{title:'x',items:[{e:{id:'redtonic',n:1},price:5}],slot:0});t(!G.last('vendOpened'),'a guest cannot open a shop');
  await A.send('vendOpen',{title:'x',items:[{e:{id:'redtonic',n:5},price:50}],slot:0});t(A.last('vendOpened'),'a shop with tonics in the saved bag opens');
  await G.send('vendBuy',{peer:A.s.id,k:1,n:1,slot:0});t(!G.last('vendBought'),'a guest cannot buy from a shop');
  P('bob',2).gold=60;
  await B.send('vendBuy',{peer:A.s.id,k:1,n:2,slot:2});t(!B.last('vendBought')&&P('bob',2).gold===60,'a buyer without the saved gold cannot buy');
  P('bob',2).gold=4300;
  await B.send('vendBuy',{peer:A.s.id,k:1,n:2,slot:2});
  t(B.last('vendBought')&&A.last('vendSold')&&P('bob',2).gold===4200&&count(P('bob',2),'redtonic')===6&&count(P('anna'),'redtonic')===4&&P('anna').gold===1800,'a sale moves 2 tonics and 100 gold between the saved heroes');
  // the seller's saved bag no longer holds them (say it was traded away): the buyer gets the gold back
  P('anna').inv=P('anna').inv.filter(e=>e.id!=='redtonic');B.got.length=0;
  await B.send('vendBuy',{peer:A.s.id,k:1,n:1,slot:2});t(!B.last('vendBought')&&P('bob',2).gold===4200,'when the seller no longer has it, the buyer keeps their gold');
  console.log(ok+' passed, '+bad+' failed');process.exit(bad?1:0);})();
