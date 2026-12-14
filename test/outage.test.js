import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {webhook} from "../src/edge.js";
import {admit,circuit} from "../src/outage.js";
import {DAY} from "../src/store.js";

function scenario(t) {
  const h=rig();
  t.mock.method(Date,"now",h.now);
  const out=h.out=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    out.push({url,redirect:init.redirect,...JSON.parse(init.body)});
    return h.result ? h.result() : Response.json({ok:true,result:{message_id:99}});
  });
  h.fresh=(uid,mid,g="")=>{
    const x=h.pm(uid,mid,g);
    x.message.date=Math.floor(h.now()/1000);
    return x;
  };
  h.post=(x,env=h.env,key=env.WEBHOOK_SECRET)=>webhook(new Request("https://test.invalid/webhook",{
    method:"POST",headers:{"content-type":"application/json","x-telegram-bot-api-secret-token":key},
    body:JSON.stringify(x)}),env,h.ctx);
  h.real=h.env.BOT.get().fetch;
  h.mock=fetch=>{h.env.BOT.get=()=>({fetch});};
  h.general=()=>out.filter(o=>o.chat_id===-100123);
  h.private=()=>out.filter(o=>o.chat_id>0);
  return h;
}

test("daily limit: one General alert, private reply, empty 503, no fake ack or extra DO calls",async t=>{
  const h=scenario(t);
  h.db.tx(m=>m.received=2000);
  const x=h.fresh(111111,765432);
  for(let i=0;i<50;i++) {
    const r=await h.post(x);
    assert.equal(r.status,503);
    assert.equal(r.headers.get("Retry-After"),"60");
    assert.equal(r.headers.get("Cache-Control"),"no-store");
    assert.equal(await r.text(),"");
  }
  await h.pump();
  assert.equal(h.stubCalls,1);
  assert.equal(h.general().length,1);assert.equal(h.private().length,1);
  const a=h.general()[0],u=h.private()[0];
  assert.equal(a.message_thread_id,undefined);assert.equal(a.reply_parameters,undefined);
  assert.match(a.text,/额度已达上限.*已暂停接收.*08:00.*status.*usage/);
  assert.doesNotMatch(a.text,/111111|765432|private-sample/);
  assert.equal(u.chat_id,111111);
  assert.deepEqual(u.reply_parameters,{message_id:765432,allow_sending_without_reply:false});
  assert.match(u.text,/已暂停接收.*尚未确认.*可能重试/);
  assert.doesNotMatch(u.text,/未转发|已转发|未送达|private-sample/);
  for(const body of h.out) {
    assert.equal(body.url,"https://api.telegram.org/bot"+h.env.BOT_TOKEN+"/sendMessage");
    assert.equal(body.redirect,"manual");assert.equal(body.protect_content,true);
  }
  assert.equal(h.db.run("SELECT count(*) n FROM seen").n,0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
  assert.equal((await h.post(h.admin(0,"/status"))).status,200);await h.pump();
  assert.equal((await h.post(x)).status,503);assert.equal(h.stubCalls,2);
  const second={...h.env};
  assert.equal((await h.post(h.fresh(12,25),second)).status,503);
  assert.equal(h.general().length,1); // same warm singleton, different edge
  h.advance(61000);
  assert.equal((await h.post(x)).status,503);assert.equal(h.general().length,1);
  h.restart();
  assert.equal((await h.post(h.fresh(91,2),{...h.env})).status,503);
  assert.equal(h.general().length,1);
  h.advance(DAY);
  const accepted=await h.post(x);assert.equal(accepted.status,200);
  assert.equal(accepted.headers.get("X-TP-Ack"),null);
  await h.pump();assert.equal(h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===111111).length,1);
});

test("no 2xx without the correct internal confirmation, even with forged headers in the update",async t=>{
  const h=scenario(t);
  for(const [status,ack] of [[200,""],[201,""],[202,""],[204,""],[302,""],[429,""],[500,""],[503,""],
      [200,"777/1/private/11/1"],[200,"555/2/private/11/1"],[200,"555/1/private/12/1"]]) {
    const x=h.fresh(11,1);x.update_id=1;x.ack="555/1/private/11/1";
    const env={...h.env};
    h.mock(async()=>new Response(status===204?null:"secret",{status,headers:{
      "X-TP-Ack":ack,"Retry-After":"Infinity","Location":"https://bad.invalid/"}}));
    const r=await h.post(x,env);
    assert.equal(r.status,503);assert.equal(await r.text(),"");
    assert.equal(r.headers.get("Location"),null);assert.equal(r.headers.get("X-TP-Ack"),null);
    h.advance(61000);h.mock(h.real);
    assert.equal((await h.post(x,env)).status,200);
  }
  assert.equal(h.stubCalls,11);
});

test("overload opens immediately; probe is exclusive and backs off until a confirmed admission",async t=>{
  const h=scenario(t);let n=0;
  h.mock(async()=>{n++;throw Object.assign(Error("full"),{overloaded:true});});
  const x=h.fresh(11,1);
  assert.equal((await h.post(x)).headers.get("Retry-After"),"5");
  for(let i=0;i<20;i++) assert.equal((await h.post(x)).status,503);
  assert.equal(n,1);assert.equal(h.general().length,1);
  h.advance(5000);
  assert.equal((await h.post(x)).headers.get("Retry-After"),"10");
  h.advance(10000);
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  h.mock(async(...args)=>{n++;started.resolve();await gate.promise;return h.real(...args);});
  const probe=h.post(x);await started.promise;
  assert.equal((await h.post(h.fresh(12,2))).status,503);assert.equal(n,3);
  gate.resolve();assert.equal((await probe).status,200);
  assert.equal((await h.post(h.fresh(12,2))).status,200);assert.equal(n,4);
  assert.equal(h.general().length,1);await h.pump();
});

test("three failures open the circuit; a stale concurrent confirmation cannot clear it",async t=>{
  const h=scenario(t);let n=0;
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  h.mock(async(...args)=>{
    n++;
    if(n===1) {started.resolve();await gate.promise;return h.real(...args);}
    throw Error("network");
  });
  const first=h.post(h.fresh(11,1));await started.promise;
  for(let i=0;i<3;i++) assert.equal((await h.post(h.fresh(12,i+2))).status,503);
  gate.resolve();assert.equal((await first).status,200);
  assert.equal((await h.post(h.fresh(11,10))).status,503);
  assert.equal(h.general().length,1);assert.equal(n,4);
  await h.pump();
});

test("stuck stub is aborted even if fetch ignores the signal; late success is inert",async t=>{
  const h=scenario(t),c=circuit();
  t.mock.timers.enable({apis:["setTimeout"]});
  const gate=Promise.withResolvers();
  let signal;
  h.mock((url,init)=>{signal=init.signal;return gate.promise;});
  const p=admit(h.env,c,{botId:"555",update:1,type:"private",uid:11,mid:1});
  t.mock.timers.tick(5001);
  assert.equal(await p,undefined);assert.ok(signal.aborted);
  gate.resolve(new Response(null,{headers:{"X-TP-Ack":"555/1/private/11/1"}}));
  await gate.promise;
  assert.equal(c.failures,1);assert.equal(c.leases.size,0);
});

test("commit followed by lost response, quota reached, duplicate confirmed without a second forward",async t=>{
  const h=scenario(t);h.seed(11,81);
  const x=h.fresh(11,1);h.db.tx(m=>m.received=1999);
  h.mock(async(...args)=>{await h.real(...args);throw Error("response lost");});
  assert.equal((await h.post(x)).status,503);
  await h.pump();assert.equal(h.count("forwardMessage"),1);
  assert.match(h.private()[0].text,/尚未确认/);
  h.mock(h.real);
  assert.equal((await h.post(h.fresh(12,2))).status,503);
  h.advance(60000);
  assert.equal((await h.post(x)).status,200);
  const n=h.stubCalls;
  assert.equal((await h.post(h.fresh(13,3))).status,503);
  assert.equal(h.stubCalls,n);
  h.restart();
  assert.equal((await h.post(x,{...h.env})).status,200);
  await h.pump();assert.equal(h.count("forwardMessage"),1);
});

test("alerts stay bounded for concurrent albums, multiple users, replays, and Telegram 429",async t=>{
  const h=scenario(t);h.db.tx(m=>m.write=61000);
  h.result=()=>Response.json({ok:false,error_code:429,parameters:{retry_after:120}},{status:429});
  const burst=Array.from({length:10},(_,i)=>h.fresh(11,i+1,"album"));
  assert.ok((await Promise.all(burst.map(x=>h.post(x)))).every(r=>r.status===503));
  await h.pump();
  assert.equal(h.private().length,1);assert.match(h.private()[0].text,/相册/);
  assert.equal(h.general().length,1);
  h.result=null;h.advance(61000);
  assert.equal((await h.post(h.fresh(12,11))).status,503);
  assert.equal(h.out.length,2);
  h.advance(60000);
  for(let i=0;i<12;i++) await h.post(h.fresh(20+i,1));
  assert.equal(h.private().length,3);
  for(let i=0;i<10;i++) {h.advance(1500);await h.post(h.fresh(50+i,1));}
  assert.equal(h.private().length,6);
  h.advance(300000);
  await h.post(h.fresh(11,30,"album"));assert.equal(h.private().length,6);
  assert.equal(h.general().length,1);
});

test("invalid inputs never dispatch alerts; no private fallback to groups, callbacks or stale messages",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  const x=h.fresh(11,1);
  assert.equal((await h.post(x,h.env,"invalid")).status,403);
  const other=h.fresh(11,2);other.message.chat.id=12;
  assert.equal((await h.post(other)).status,200);
  assert.equal(h.stubCalls,0);assert.equal(h.out.length,0);
  x.message.date-=400;assert.equal((await h.post(x)).status,503);
  assert.equal((await h.post(h.admin(81,"reply"))).status,503);
  assert.equal((await h.post(h.answer(11,{mid:3,token:"a".repeat(32),correct:0}))).status,503);
  const targeted=h.fresh(11,4);targeted.message.text="/start@OtherBot";
  assert.equal((await h.post(targeted)).status,503);
  assert.equal(h.private().length,0);assert.equal(h.general().length,1);
});

test("binding mismatch fails closed without alerting another group or bot",async t=>{
  const h=scenario(t);
  t.mock.method(console,"warn",()=>{});
  h.env.SUPERGROUP_ID="-100456";h.restart();
  for(let i=0;i<6;i++) assert.equal((await h.post(h.fresh(11,1))).status,503);
  assert.equal(h.out.length,0);
});

test("failed or redirected notifications cannot acknowledge or replay a webhook",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  h.result=()=>Response.redirect("https://bad.invalid/");
  const x=h.fresh(11,1);
  assert.equal((await h.post(x)).status,503);await h.pump();
  assert.equal((await h.post(x)).status,503);
  assert.equal((await h.post(h.fresh(12,2))).status,503);
  assert.equal(h.out.length,2);assert.equal(h.stubCalls,1);
});

function adminHelp(t) {
  const h=scenario(t);
  h.override=m=>m==="getMe"?{ok:true,result:{id:555,is_bot:true,username:"DemoTestBot"}}:
    m==="setMyCommands"?{ok:true,result:true}:h.edit?.(m);
  h.help=(uid,mid)=>{
    const x=h.fresh(uid,mid);x.message.text="/help";
    return x;
  };
  return h;
}
test("help retries across edges and aliases refresh only the original private help message",async t=>{
  const h=adminHelp(t), x=h.help(33,12);
  await Promise.all([h.post(x),h.post(x,{...h.env}),h.post(h.help(33,13))]);await h.pump();
  assert.equal(h.count("sendMessage"),1);assert.equal(h.count("setMyCommands"),2);
  h.advance(61000);h.restart();
  const group=h.admin(0,"/help@DemoTestBot");group.message.date=Math.floor(h.now()/1000);
  await h.post(group);await h.pump();
  assert.equal(h.count("sendMessage"),1);
  const edit=h.calls.at(-1);
  assert.equal(edit.method,"editMessageText");assert.equal(edit.chat_id,33);
  assert.equal(edit.message_id,1);assert.match(edit.text,/管理员指令/);
  h.advance(61000);await h.post(h.help(44,14));await h.pump();
  assert.equal(h.count("sendMessage"),2);assert.equal(h.calls.at(-1).chat_id,44);
  h.advance(61000);h.roles.delete(33);await h.post(h.help(33,15));await h.pump();
  assert.equal(h.count("editMessageText"),1);assert.equal(h.count("sendMessage"),2);
  assert.equal(h.out.length,0);assert.equal(h.count("forwardMessage"),0);
});
test("only a definitive missing edit can send replacement help, with a budget check",async t=>{
  const h=adminHelp(t);await h.post(h.help(33,1));await h.pump();
  for(const result of [{unknown:true},{rejected:true},{rejected:true,editMissing:true}]) {
    h.advance(61000);
    h.edit=m=>m==="editMessageText"?result:null;
    await h.post(h.help(33,2+h.stubCalls));await h.pump();
    assert.equal(h.count("sendMessage"),result.editMissing?2:1);
  }
  h.advance(61000);h.db.tx(m=>m.api=7995);
  await h.post(h.help(33,20));await h.pump();
  assert.equal(h.count("sendMessage"),2);
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).api,8000);
});
test("Telegram edit errors are classified narrowly and never exposed",async t=>{
  const h=scenario(t);
  const {telegram}=await import("../src/edge.js");
  for(const description of ["Bad Request: message to edit not found","Bad Request: message is not modified","Bad Request: chat not found"]) {
    h.result=()=>Response.json({ok:false,error_code:400,description},{status:400});
    const out=await telegram(h.env,"editMessageText",{chat_id:33,message_id:1,text:"sample"});
    assert.equal(!!out.editMissing,description.endsWith("edit not found"));
    assert.ok(!JSON.stringify(out).includes(description));
  }
});

test("SQL hard stop survives failed daily notice accounting and never replays the update as accepted",async t=>{
  const h=scenario(t);
  h.db.tx(m=>m.write=78000);
  const x=h.fresh(11,1);
  for(let i=0;i<4;i++) {
    assert.equal((await h.post(x)).status,503);
    h.advance(60000);
  }
  await h.pump();
  assert.equal(h.general().length,1);assert.equal(h.private().length,1);
  assert.equal(h.db.run("SELECT count(*) n FROM seen").n,0);
  assert.equal(h.db.run("SELECT count(*) n FROM tasks").n,0);
});
test("alert limits survive a user burst; an ordinary alert cannot consume the daily management slot",async t=>{
  const h=scenario(t);h.env.DAILY_API_LIMIT="100";
  h.mock(async()=>{throw Error("disconnected");});
  for(let i=0;i<3;i++) assert.equal((await h.post(h.fresh(11+i,i+1))).status,503);
  assert.equal(h.private().length,1);assert.equal(h.general().length,1);
  h.db.tx(m=>m.received=2000);
  h.mock(h.real);h.advance(6000);
  assert.equal((await h.post(h.fresh(21,9))).status,503);
  assert.equal(h.general().length,2);assert.match(h.general()[1].text,/今日处理额度/);
  assert.equal(h.private().length,1);
});
test("a protective command has an independent circuit and cannot fake ordinary recovery",async t=>{
  const h=scenario(t);
  h.mock(async()=>new Response(null,{status:429,headers:{"Retry-After":"999999"}}));
  assert.equal((await h.post(h.fresh(11,1))).headers.get("Retry-After"),"60");
  h.mock(h.real);
  assert.equal((await h.post(h.admin(0,"/usage"))).status,200);
  await h.pump();assert.equal(h.count("getChatMember"),1);
  assert.equal((await h.post(h.fresh(12,1))).status,503);
  assert.equal(h.stubCalls,1);
  h.advance(60001);
  assert.equal((await h.post(h.fresh(12,2))).status,200);
});
test("temporary failures back off at most 60 seconds and reset after a healthy request",async t=>{
  const h=scenario(t);
  const fail=async()=>{throw Object.assign(Error(),{overloaded:true});};
  h.mock(fail);
  for(const wait of [5,10,20,40,60,60]) {
    const r=await h.post(h.fresh(11,2));
    assert.equal(r.headers.get("Retry-After"),String(wait));
    h.advance(wait*1000);
  }
  assert.equal(h.general().length,1);
  h.mock(h.real);assert.equal((await h.post(h.fresh(11,3))).status,200);
  h.mock(fail);assert.equal((await h.post(h.fresh(11,4))).headers.get("Retry-After"),"5");
});

test("a later transport failure cannot override a confirmed binding mismatch",async t=>{
  const h=scenario(t);t.mock.method(console,"warn",()=>{});
  h.env.SUPERGROUP_ID="-100456";h.restart();
  assert.equal((await h.post(h.fresh(11,1))).status,503);
  h.advance(60001);
  h.mock(async()=>{throw Error("down");});
  assert.equal((await h.post(h.fresh(11,2))).status,503);
  assert.equal(h.out.length,0);
});
test("parallel slow admissions have an upper bound, with no timer-driven probes",async t=>{
  const h=scenario(t),c=circuit(),gate=Promise.withResolvers();
  let n=0;h.mock(async()=>{n++;return gate.promise;});
  const inFlight=Array.from({length:16},()=>admit(h.env,c,{}));
  assert.equal(await admit(h.env,c,{}),undefined);assert.equal(n,16);
  gate.resolve(null);await Promise.all(inFlight);
  assert.equal(c.leases.size,0);assert.ok(c.until>h.now());
  h.advance(120000);assert.equal(n,16);
});
