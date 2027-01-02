// the doors between two Spire floors (game v2.3.828), on their own: no database, no server. node tools/spiredoortest.js
const E=require('../models/embervale/EmberSpire');let paid=[];
E.findOne=()=>({lean:async()=>({acct:'a',week:Sp.weekOf(),got:0,fl:[],best:0,heroes:{}})});E.updateOne=async(q,u)=>{if(u.$push&&u.$push.fl)paid.push(u.$push.fl);return{modifiedCount:1};};
const Sp=require('../routes/embervale/spire');let ok=0,bad=0;const T=(c,n)=>{c?ok++:(bad++,console.log('FAIL',n));},zz=()=>new Promise(r=>setTimeout(r,5));
(async()=>{
  // what is offered, over many climbs
  const N=20000,seen={},C={floors:0,loot:0,rest:0,n:{2:0,3:0}};let wrong=0;
  for(let i=0;i<N;i++){const r={floor:1,door:true,plan:{kind:''},seen:{}},used={};for(let f=1;f<10;f++){r.floor=f;const d=Sp.doorsFor(r);if((f+1)%5===0){if(d.length)wrong++;r.plan={kind:''};continue;}
    const b=Math.floor(f/5);if(d.length<2||d.length>3||new Set(d).size!==d.length||r.plan.kind&&d.includes(r.plan.kind))wrong++;C.n[d.length]++;C.floors++;
    for(const k of ['loot','rest'])if(d.includes(k)){C[k]++;if(used[k]===b)wrong++;}
    const k=d.includes('loot')?'loot':d.includes('rest')?'rest':d[0];r.plan={kind:k};if(k){r.seen[k]=b;used[k]=b;}}}
  T(!wrong,'the rules of the doors hold, '+wrong);T(C.loot/C.floors<=.105,'treasure no more often than before (10%): '+C.loot/C.floors);console.log('treasure offered',(C.loot/C.floors*100).toFixed(1)+'%, rest',(C.rest/C.floors*100).toFixed(1)+'%, two/three doors',C.n);
  T(!Sp.doorsFor({floor:1,plan:{kind:''}}).length,'an older game gets no doors');
  // a climb: fake socket, real run code
  const out=[],sock={data:{presence:null},emit:(e,m)=>out.push([e,m])},ns={sockets:new Map([['s',sock]])},run=x=>{const r={acct:'a',sid:'s',hero:{name:'H',lv:60,cls:'x'},from:1,floor:1,bless:{time:2},cleared:0,coins:0,hxSeen:0,door:true,...x};Sp._runs.set('a',r);Sp._beginFloor(ns,r);return r;},last=()=>out.at(-1),
    win=async r=>{for(const m of r.sim.mobs)m.dead=true;Sp._tickRun(ns,r);await zz();};
  const r=run({});await win(r);T(last()[0]==='spireClear'&&last()[1].doors.length>=2&&last()[1].picks.length===3,'blessings and doors together');
  Sp._take(ns,r,r.picks[0],'nonsense');T(r.floor===1,'only a door on offer opens');Sp._take(ns,r,'nonsense',r.doors[0]);T(r.floor===1,'only a blessing on offer counts');
  const d=r.doors[0];Sp._take(ns,r,r.picks[0],d);T(r.floor===2&&r.plan.kind===d&&last()[0]==='spireFloor'&&last()[1].kind===d,'the picked door leads to its floor');
  for(const k of ['','horde','champ','loot','rest']){const q=run({floor:2});await win(q.plan.kind==='rest'?q:q);if(q.state!=='pick'){T(0,'cleared '+k);continue;}q.doors=[k];q.plan={kind:'x'};Sp._take(ns,q,q.picks[0],k);T(q.plan.kind===k,'door '+k);}
  // the rest room
  const q=Sp._runs.get('a');paid=[];T(q.plan.kind==='rest'&&q.plan.mobs.length===0&&q.ms===9000,'the rest room is empty and short, whatever the blessings');const c0=q.cleared;Sp._tickRun(ns,q);await zz();T(q.state==='fight','it is not over at once');
  Sp._tickRun(ns,q,q.endAt+1);await zz();const m=last()[1];T(m.rest===1&&!m.picks.length&&m.doors.length>=2&&!m.doors.includes('rest')&&!m.coins&&!paid.length&&q.cleared===c0,'no coins, blessing or rank; doors again '+JSON.stringify(m));
  Sp._tickRun(ns,q,q.pickAt+1);T(q.floor===4&&q.state==='fight','time up: the run goes on');
  const b=run({floor:4});b.plan=Sp.floorPlan(60,4,Math.random,'rest');b.endAt=1;Sp._tickRun(ns,b);await zz();T(b.floor===5&&b.plan.boss,'from a rest room before a boss straight to the boss');
  const o=run({door:false});await win(o);T(!last()[1].doors.length&&last()[1].picks.length===3&&last()[1].ms===30000,'an older game: as before');Sp._take(ns,o,o.picks[0],'');T(o.floor===2,'and it goes on with the blessing alone');
  let rest=0;for(let i=0;i<3000;i++){const p=Sp.floorPlan(60,3);if(p.kind==='rest')rest++;}T(!rest,'chance never gives a rest room');
  console.log(ok,'ok',bad,'bad');process.exit(bad?1:0);})().catch(e=>{console.log(e);process.exit(1);});
