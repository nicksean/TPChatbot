// Offline only. Measure successful admissions and delivery, including late alarms.
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {DAY} from "../src/store.js";

const photo=(h,uid,mid,group)=>{
  const update=h.pm(uid,mid,group,"");
  update.message.photo=[{file_id:"fixture",width:20,height:20}];
  return JSON.stringify(update);
};
async function sample(size,n) {
  const h=rig(),sql=h.ctx.storage.sql,exec=sql.exec;
  for(let i=1;i<=n;i++) h.seed(i,i+1000);
  const updates=Array.from({length:n},(_,i)=>Array.from({length:size},(_,j)=>
    photo(h,i+1,j+1,size>1?"same-id":"")));
  let queries=0,writes=0,tasks=0,users=0,config=0,alarms=0;
  sql.exec=(s,...args)=>{
    const cursor=exec(s,...args);
    queries++;writes+=cursor.rowsWritten;
    if(s.startsWith("INSERT INTO tasks")) tasks++;
    if(s.startsWith("UPDATE users")) users++;
    if(s.startsWith("UPDATE config")) config++;
    return cursor;
  };
  const start=process.threadCpuUsage();
  for(let i=0;i<n;i++) {
    if(i && i%60===0) h.advance(DAY);
    for(const update of updates[i]) {
      assert.equal(await h.request(update),200);
      await Promise.all(h.ctx.pending.splice(0));
    }
    h.advance(5500);
    if(await h.ctx.storage.getAlarm()!==null) {
      alarms++;
      await h.ctx.storage.deleteAlarm();
      await h.bot.drain();
    }
  }
  const cpu=process.threadCpuUsage(start);
  assert.equal(h.count(size===1?"forwardMessage":"forwardMessages"),n);
  if(size>1) assert.ok(h.calls.every(c=>c.message_ids?.length===size));
  assert.equal(h.db.next(),undefined);
  h.raw.close();
  return Object.fromEntries(Object.entries({queries,writes,tasks,users,config,alarms,
    threadUs:cpu.user+cpu.system}).map(([k,v])=>[k,v/n]));
}
const result={};
for(const size of [1,5,10]) {
  await sample(size,10);
  const samples=[];
  for(let i=0;i<5;i++) samples.push(await sample(size,180));
  result[size]=Object.fromEntries(Object.keys(samples[0]).map(k=>[k,
    Number(samples.map(s=>s[k]).sort((a,b)=>a-b)[2].toFixed(2))]));
}
console.table(result);
