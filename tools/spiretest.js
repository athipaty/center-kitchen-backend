// the server side on its own: weeks, plans, the simulation, and the books against a local database
// needs a throwaway local MongoDB: MONGO_TEST=mongodb://127.0.0.1:27018/sptest node tools/spiretest.js
const R=__dirname+'/../';const m=require(R+'node_modules/mongoose');
const Sp=require(R+'routes/embervale/spire'),M=require(R+'models/embervale/EmberSpire');let ok=0,bad=0;const T=(c,n)=>{c?ok++:(bad++,console.log('FAIL',n));};
(async()=>{T(Sp.weekOf(Date.parse('2026-12-27T16:59:00Z'))==='2026-12-21','Sunday 23:59 Thai is still the old week');T(Sp.weekOf(Date.parse('2026-12-27T17:00:00Z'))==='2026-12-28','Monday 00:00 Thai is a new one');T(Sp.lastWeek('2026-12-28')==='2026-12-21','last week');
T(JSON.stringify([0,4,5,18,20].map(Sp.startFloors))==='[[1],[1],[1,6],[1,16],[1,21]]','starts');
for(const lv of [30,45,60,75,82,99])for(let f=1;f<=60;f++){const p=Sp.floorPlan(lv,f);if(!(p.mobs.length<=10&&p.mobs.length>=5&&p.mobs.every(x=>x.h>0&&x.a>0)&&p.boss===(f%5===0)))T(0,'plan '+lv+' '+f);const s=new Sp.SpireSim(p);if(!s.mobs.every(q=>s.canStand(q.x,q.y,11)))T(0,'stands '+lv+' '+f);}
{const s=new Sp.SpireSim(Sp.floorPlan(82,20)),me={id:'a',x:530,y:530};for(let i=0;i<20;i++)s.tick(.1,[me]);s.hit({...me,lv:82},{m:0,d:9e9});T(s.mobs[0].hp===s.mobs[0].d.hp,'no hits during the intro');for(let i=0;i<300;i++)s.tick(.1,[me]);T(s.mobs.every(q=>q.state==='chase'&&!q.elite),'they all come');T(s.evs.some(e=>e.k==='a'),'and attack');
 for(let i=0;i<5;i++)for(let k=0;k<9999&&!s.mobs[i].dead;k++){s.mobs[i].mvGone=0;const q=s.mobs[i];s.hit({id:'a',x:q.x,y:q.y,lv:82},{m:i,d:12000,mx:1,my:1});}T(s.left()===0,'can be cleared '+s.left());for(let i=0;i<600;i++)s.tick(.1,[me]);T(s.left()===0,'nobody rises again');}
await m.connect(process.env.MONGO_TEST||'mongodb://127.0.0.1:27018/sptest');await M.deleteMany({});await M.syncIndexes();const H={name:'A.b$c',lv:80,cls:'x'},t0=Date.parse('2026-12-23T05:00:00Z'),W=7*864e5;
let g=0;for(let f=1;f<=40;f++)g+=(await Sp.payFloor('u1',f,H,t0)).coins;T(g===100,'100 coins a week at most: '+g);T((await Sp.payFloor('u1',3,H,t0)).coins===0,'a floor pays once');
await Promise.all([Sp.payFloor('u2',5,{...H,name:'Two'},t0),Sp.payFloor('u2',5,{...H,name:'Two'},t0)]);let d=await M.findOne({acct:'u2'}).lean();T(d.coins===10,'paid once when it comes twice: '+d.coins);
await Sp.payFloor('u3',5,{name:'Three',lv:90,cls:'x'},t0+5);await Sp.payFloor('u4',2,{name:'Four',lv:99,cls:'x'},t0);Sp._clearRanks();let r=await Sp.ranks(t0);T(r.top.map(x=>x.acct).join()==='u1,u3,u2,u4','ranked by floor, then level: '+r.top.map(x=>x.acct));
await Sp.payFloor('u3',1,{name:'Three',lv:90,cls:'x'},t0+W);Sp._clearRanks();r=await Sp.ranks(t0+W);T(r.champs.map(x=>x.name).join()==='A.b$c,Three,Two','last week\'s best: '+r.champs.map(x=>x.name));T(r.top.map(x=>x.acct).join()==='u3','a new week starts empty');
d=await Sp.book('u1',t0+W);T(d.got===0&&d.coins===100&&!d.fl.length&&Object.values(d.heroes)[0]===40,'coins and best floor stay, the week clears');
Sp._clearRanks();r=await Sp.ranks(t0+2*W);T(r.champs.map(x=>x.name).join()==='Three','two weeks on');
console.log(ok,'ok',bad,'bad');await M.collection.drop();process.exit(bad?1:0);})().catch(e=>{console.log(e);process.exit(1)});
