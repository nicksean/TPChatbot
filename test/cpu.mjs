// Local comparative benchmark only. No network or real credentials.
import assert from "node:assert/strict";
import { rig } from "./fixture.js";
import { DAY } from "../src/store.js";

const message=i=>({type:"private",uid:11,mid:i,update:i,botId:"555"});
async function deliver(h,x) {
  h.advance(2500);
  assert.equal((await h.bot.accept(x)).status,200);
  await Promise.all(h.ctx.pending.splice(0));
}
const cases=[
  ["private",800,async h=>{
    h.seed(11,81);
    return i=>deliver(h,message(i));
  },"forwardMessage"],
  ["reply",800,async h=>{
    h.seed(11,81);
    return i=>deliver(h,{...message(i),type:"admin",uid:33,thread:81,cmd:""});
  },"copyMessage"],
  ["muted",60000,async h=>{
    h.seed(11,81);
    await deliver(h,message(1));
    for(let i=2;i<=6;i++) await h.bot.accept(message(i));
    await h.pump();
    assert.equal(h.count("forwardMessage"),1);
    return async i=>assert.equal((await h.bot.accept(message(i+6))).headers.get("X-Bucket-Wait"),"600000");
  }],
  ["cleanup",200,async (h,n)=>{
    h.db.tx(()=>{
      for(let uid=1;uid<=24*n;uid++) h.db.save({uid,verified:0,albums:{},pending:[]});
    });
    h.advance(31*DAY);
    return ()=>h.db.collect(true);
  }],
  ["edge duplicate",8000,async h=>{
    h.seed(11,81);
    const data=JSON.stringify(h.pm(11,1));
    await h.send(data);
    return async()=>assert.equal(await h.request(data),200);
  }]
];
async function run([name,n,prepare,method],warm) {
  if(warm) n=20;
  const h=rig(), step=await prepare(h,n);
  const sql=h.ctx.storage.sql, exec=sql.exec;
  let statements=0;
  sql.exec=(...args)=>{statements++;return exec(...args);};
  const before=process.threadCpuUsage(),start=performance.now();
  for(let i=1;i<=n;i++) await step(i);
  const elapsed=performance.now()-start, cpu=process.threadCpuUsage(before);
  if(method) assert.equal(h.count(method),n,name);
  if(name==="cleanup") assert.equal(h.raw.prepare("SELECT count(*) AS n FROM users").get().n,0);
  if(name==="edge duplicate") assert.equal(h.stubCalls,1);
  h.raw.close();
  return {sql:statements/n,wall:elapsed*1000/n,cpu:(cpu.user+cpu.system)/n};
}
const results={};
for(const spec of cases) {
  await run(spec,true);
  const samples=[];
  for(let i=0;i<5;i++) samples.push(await run(spec,false));
  const median=key=>Number(samples.map(s=>s[key]).sort((a,b)=>a-b)[2].toFixed(2));
  results[spec[0]]={SQL:median("sql"),"thread CPU us":median("cpu"),"elapsed us":median("wall")};
}
console.table(results);
