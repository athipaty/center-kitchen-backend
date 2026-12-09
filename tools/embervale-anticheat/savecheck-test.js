// Save checks (routes/embervale/savecheck.js): honest saves made by playing the game (levels, gear, a stat reset, a
// rebirth) must have no hard problems; hand-edited cheats must. Run: node tools/embervale-anticheat/savecheck-test.js
const path=require('path').join(__dirname,'../../routes/embervale/')+'/';
const Module=require('module');const orig=Module._load;
Module._load=function(r,...a){if(/models\/embervale\//.test(r))return {};return orig.call(this,r,...a);};
const { checkSave } = require(path+'savecheck.js');
const S=require('./honest-saves.json');
let bad=0;const order=['fresh','lv40','items','lv80','reset','reborn1','reborn55','reborn99'];
for(let i=0;i<order.length;i++){const k=order[i],prev=i?S[order[i-1]].p:null;const r=checkSave(prev,S[k].p,{minutes:30});
  console.log(k.padEnd(9),'lv',S[k].p.lv,'hard:',JSON.stringify(r.hard),'soft:',JSON.stringify(r.soft));if(r.hard.length)bad++;}
console.log('honest saves with hard problems:',bad);process.exitCode=bad?1:0;
const cheat=(name,f)=>{const p=JSON.parse(JSON.stringify(S.lv80.p));f(p);const r=checkSave(S.lv80.p,p,{minutes:1});console.log('CHEAT',name.padEnd(18),r.hard.length?'HARD '+r.hard[0]:'(no hard)',r.soft.length?'| soft '+r.soft[0]:'');};
cheat('level 150',p=>p.lv=150);
cheat('extra stats',p=>p.st.str+=60);
cheat('made-up item',p=>p.inv.push({id:'godsword',uid:1,s:[],r:0}));
cheat('refine +15',p=>{const g=p.inv.find(e=>e.s);g.r=15;});
cheat('fake sigil',p=>{const g=p.inv.find(e=>e.s&&e.s.length);g.s[0]='admin_sig';});
cheat('huge stack',p=>p.inv.push({id:'redtonic',n:500000}));
cheat('gold +50M',p=>p.gold+=5e7);
cheat('level 80->95',p=>p.lv=95);
cheat('neg gold',p=>p.gold=-5);
