// Run: node tools/embervale-anticheat/market-test.js (no database needed)
// market step 2 with in-memory stand-ins for the database collections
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
const {attachMarket}=require(path+'routes/embervale/market.js');
function client(username){const h={},got=[];const s={data:{username,presence:{n:username+'Hero'}},on:(e,f)=>h[e]=f,emit:(e,m)=>got.push([e,m])};
  return {s,got,send:async(e,m)=>{await new Promise(r=>setTimeout(r,300));await h[e](m);},last:e=>[...got].reverse().find(x=>x[0]===e)};}
const ns={sockets:new Map()};
(async()=>{let ok=0,bad=0;const t=(c,msg)=>{console.log((c?'✓ ':'✗ ')+msg);c?ok++:bad++;};
  const gear={id:'spiked',uid:5,s:['hopper_sig',null],r:3};
  Account.docs.push({_id:'a1',username:'sella',character1:{v:1,p:{name:'Sel',gold:100,inv:[{id:'redtonic',n:10},gear]}}},
                    {_id:'a2',username:'buyer',character:{v:1,p:{name:'Buy',gold:5000,inv:[]}}});
  const A=client('sella'),B=client('buyer'),G=client(null);for(const c of [A,B,G]){ns.sockets.set(c.s.id=Math.random(),c.s);attachMarket(c.s,ns);}
  // listing what is not in the saved bag fails
  await A.send('mkPost',{e:{id:'godsword',s:[],r:0},price:100,ref:'r1',slot:1});t(A.last('mkError')&&!Listing.docs.length,'an item not in the saved bag cannot be listed');
  await A.send('mkPost',{e:{id:'redtonic',n:50},price:100,ref:'r2',slot:1});t(Listing.docs.length===0,'nor more of a stack than the saved bag holds');
  await A.send('mkPost',{e:{id:'redtonic',n:4},price:100,ref:'r3'});t(Listing.docs.length===0&&/reload/.test(A.last('mkError')[1].error),'an old game without the slot is asked to reload');
  // listing a real stack and real gear takes them out of the saved bag
  await A.send('mkPost',{e:{id:'redtonic',n:4},price:100,ref:'r4',slot:1});
  t(A.last('mkPosted')&&get(Account.docs[0],'character1.p.inv.0.n')===6,'listing 4 of 10 tonics leaves 6 in the saved bag');
  await A.send('mkPost',{e:{id:'spiked',s:['hopper_sig',null],r:3},price:3000,ref:'r5',slot:1});
  t(Listing.docs.length===2&&get(Account.docs[0],'character1.p.inv').length===1,'the refined gear with its sigil is listed and leaves the saved bag');
  await A.send('mkPost',{e:{id:'spiked',s:['hopper_sig',null],r:3},price:3000,ref:'r6',slot:1});t(Listing.docs.length===2,'the same gear cannot be listed twice');
  // buying
  const k=String(Listing.docs.find(l=>l.e.id==='spiked')._id);
  await G.send('mkBuy',{k,price:3000});t(/account/.test(G.last('mkError')[1].error)&&Listing.docs.length===2,'a guest cannot buy any more');
  Account.docs[1].character.p.gold=1000;
  await B.send('mkBuy',{k,price:3000,slot:0});t(/Not enough gold/.test(B.last('mkError')[1].error)&&Listing.docs.length===2,'a buyer without the saved gold cannot buy (whatever the game says)');
  Account.docs[1].character.p.gold=5000;
  await B.send('mkBuy',{k,price:3000,slot:0});
  t(B.last('mkBought')&&Account.docs[1].character.p.gold===2000&&Account.docs[1].character.p.inv.some(e=>e.id==='spiked')&&Listing.docs.length===1,'a real purchase takes the saved gold and puts the gear in the saved bag');
  await B.send('mkBuy',{k,price:3000,slot:0});t(Account.docs[1].character.p.gold===2000,'buying a sold item again costs nothing');
  // the seller collects into the saved hero
  await A.send('mkClaim',{slot:1});t(A.last('mkClaimed')&&A.last('mkClaimed')[1].gold===3000&&Account.docs[0].character1.p.gold===3100,'the seller collects 3000 gold into the saved hero');
  await A.send('mkClaim',{slot:1});t(Account.docs[0].character1.p.gold===3100,'collecting twice gives nothing more');
  // cancel returns to the saved bag
  const k2=String(Listing.docs[0]._id);await A.send('mkCancel',{k:k2,slot:1});
  t(A.last('mkReturned')&&Account.docs[0].character1.p.inv.filter(e=>e.id==='redtonic').reduce((a,e)=>a+e.n,0)===10&&!Listing.docs.length,'taking a listing back puts the tonics back in the saved bag');
  console.log(ok+' passed, '+bad+' failed');process.exit(bad?1:0);})();
