import test from "node:test";
import assert from "node:assert/strict";
import { rig, readyResult } from "./fixture.js";
import { webhook } from "../src/bot.js";
import { question } from "../src/logic.js";
import { questions } from "../src/questions.js";
import { telegram } from "../src/edge.js";
import { DAY } from "../src/store.js";
import { runInNewContext } from "node:vm";
import { createHmac } from "node:crypto";

test("entry: route, verb, auth, config, size, type, shape; no storage work",async()=>{
  const h=rig(),x=h.pm(11,1);
  for(const [v,opts,status] of [[x,{path:"/"},404],[x,{method:"GET"},405],[x,{auth:""},403],
    [x,{auth:"Y".repeat(42)},403],[x,{content:"text/plain"},415],["{",{},400],
    ["a".repeat(262145),{},413],[{}, {},400]]) assert.equal(await h.request(v,opts),status);
  for(const key of ["WEBHOOK_SECRET","ADMIN_IDS","BOT_TOKEN","FREE_PLAN_CONFIRMED","LEGACY_MODE"]) {
    const prev=h.env[key];delete h.env[key];assert.equal(await h.request(x),503);h.env[key]=prev;
  }
  assert.equal(h.stubCalls,0);
});
test("unrelated groups, protected content and unlisted actors do not touch DO",async()=>{
  const h=rig(),x=h.admin(4,"body");x.message.chat.id=-100321;
  const p=h.pm(1,1);p.message.has_protected_content=true;
  for(const ev of [x,p,h.admin(100,"/trust",99),h.pm(1,2,"","/ban")]) assert.equal(await h.request(ev),200);
  assert.equal(h.stubCalls,0);
});
test("no raw chat text, file or caption in storage; replay and message dedup",async()=>{
  const h=rig(),x=h.pm(11,1);x.message.caption="secret-caption";x.message.photo=[{file_id:"secret-file"}];
  await Promise.all(Array.from({length:10},()=>h.request(x)));await h.pump();
  await h.send(h.pm(11,1));
  assert.equal(h.count("sendMessage"),1);
  assert.equal(h.db.user(11).pending.length,1);
  for(const table of ["tasks","users","rates","seen"]) assert.doesNotMatch(
    JSON.stringify(h.raw.prepare("SELECT * FROM "+table).all()),/secret-caption|private-sample|secret-file/);
});
test("single-use callback, exact identity, pending forward, no duplicate topic",async()=>{
  const h=rig();await h.send(h.pm(11,1));
  const c=h.db.user(11).challenge;
  await h.send(h.answer(12,c));await h.send(h.answer(11,{...c,mid:12345}));
  assert.equal(h.db.user(11).verified,0);
  await Promise.all([h.request(h.answer(11,c)),h.request(h.answer(11,c))]);await h.pump();
  assert.equal(h.count("createForumTopic"),1);assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.db.user(11).verified,h.now()+30*DAY);
});
test("absolute challenge expiry and bounded pending buffer",async()=>{
  const h=rig();await h.send(h.pm(11,1));const c=h.db.user(11).challenge;
  h.advance(148000);for(let i=2;i<=12;i++) { h.advance(2000);await h.send(h.pm(11,i)); }
  assert.equal(h.db.user(11).challenge.until,c.until);
  assert.equal(h.db.user(11).pending.length,5);
  h.advance(10001);await h.send(h.answer(11,c));assert.equal(h.db.user(11).verified,0);
});
test("three failed attempts trigger cooldown",async()=>{
  const h=rig();await h.send(h.pm(11,1));const c=h.db.user(11).challenge;
  for(let i=0;i<3;i++) await h.send(h.answer(11,c,(c.correct+1)%4));
  await h.send(h.answer(11,c));assert.equal(h.db.user(11).verified,0);
  assert.ok(h.db.user(11).cooldown>h.now());assert.equal(h.count("createForumTopic"),0);
});
test("two private sources, same album id, reversed arrival order",async()=>{
  const h=rig();h.seed(11,81);h.seed(12,82);
  for(const [uid,mid] of [[11,5],[12,8],[11,3],[12,7]]) await h.send(h.pm(uid,mid,"100"));
  h.advance(3100);await h.pump();
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessages").map(c=>[c.from_chat_id,c.message_thread_id,c.message_ids]),
    [[11,81,[3,5]],[12,82,[7,8]]]);
});
test("two admin threads, same album id, explicit recipients only",async()=>{
  const h=rig();h.seed(11,81);h.seed(12,82);
  for(const thread of [81,82,81,82]) await h.send(h.admin(thread,"photo",33,"100"));
  h.advance(3200);await h.pump();
  assert.deepEqual(h.calls.filter(c=>c.method==="copyMessages").map(c=>[c.chat_id,c.message_ids]),[[11,[1,3]],[12,[2,4]]]);
});
test("fresh role check: removed admin cannot flush or trust",async()=>{
  const h=rig();h.seed(11,81);await h.send(h.admin(81,"/reset"));
  await h.send(h.admin(81,"a",33,"9"));h.roles.delete(33);
  await h.send(h.admin(81,"/trust"));h.advance(3200);await h.pump();
  assert.equal(h.db.user(11).verified,0);assert.equal(h.count("copyMessage"),0);
});
test("ban invalidates queued album and old challenge",async()=>{
  const h=rig();h.seed(11,81);await h.send(h.pm(11,1,"23"));
  await h.send(h.admin(81,"/reset"));h.advance(2000);await h.send(h.pm(11,2));const c=h.db.user(11).challenge;
  await h.send(h.admin(81,"/ban"));await h.send(h.answer(11,c));h.advance(3000);await h.pump();
  assert.equal(h.count("forwardMessage"),0);assert.equal(h.db.user(11).ban,true);
  await h.send(h.admin(81,"/unban"));assert.equal(h.db.user(11).verified,0);
});
test("close, open and stale control events",async()=>{
  const h=rig();h.seed(11,81);const stale=h.admin(81,"/open");
  await h.send(h.admin(81,"/close"));await h.send(stale);await h.send(h.pm(11,2));
  assert.equal(h.count("forwardMessage"),0);
  await h.send(h.admin(81,"/open"));h.advance(2000);await h.send(h.pm(11,3));
  assert.equal(h.count("forwardMessage"),1);
});
test("429 honors retry_after and retries once after restart",async()=>{
  const h=rig();h.seed(11,81);
  h.override=m=>m==="forwardMessage" && h.count(m)===1?{retry:12}:null;
  await h.send(h.pm(11,1));h.restart();h.advance(11999);await h.pump();
  assert.equal(h.count("forwardMessage"),1);h.advance(1);await h.pump();
  assert.equal(h.count("forwardMessage"),2);assert.equal(h.db.next(),undefined);
});
test("unknown delivery never falls back to copy or automatic replay",async()=>{
  const h=rig();h.seed(11,81);h.override=m=>m==="forwardMessage"?{unknown:true}:null;
  const x=h.pm(11,1);await h.send(x);h.restart();await h.send(x);
  assert.deepEqual(h.failures(),["unknown"]);assert.equal(h.count("forwardMessage"),1);assert.equal(h.count("copyMessage"),0);
});
test("recover interrupted outbound write as unknown",async()=>{
  const h=rig();h.seed(11,81);
  h.db.tx(()=>h.db.push({type:"send",uid:11,actor:0,thread:81,epoch:1,ids:[1]}));
  h.raw.exec("UPDATE tasks SET phase='sending'");h.restart();await h.pump();
  assert.equal(h.count("forwardMessage"),0);assert.deepEqual(h.failures(),["unknown"]);
});
test("partial album and wrong destination trigger incident handling",async()=>{
  const h=rig();h.seed(11,81);h.override=m=>m==="forwardMessages"?{ok:true,result:[{message_id:1}]}:
    m==="forwardMessage"?{ok:true,result:{message_id:9,message_thread_id:99,chat:{id:-100123}}}:null;
  await h.send(h.pm(11,1,"9"));await h.send(h.pm(11,2,"9"));h.advance(3200);await h.pump();
  await h.send(h.pm(11,3));assert.deepEqual(h.failures(),["partial","misrouted"]);
  assert.equal(h.count("deleteMessage"),1);assert.equal(h.db.user(11).thread,null);
});
test("bounded retries with no false delivery notice",async()=>{
  const h=rig();h.seed(11,81);h.override=m=>m==="forwardMessage"?{retry:2}:null;
  await h.send(h.pm(11,1));for(let i=0;i<5;i++){h.advance(2100);await h.pump();}
  assert.equal(h.count("forwardMessage"),4);assert.deepEqual(h.failures(),["exhausted"]);
  assert.ok(!h.calls.some(c=>c.text?.includes("已送达")));
});
test("global and per user token buckets refill by time",()=>{
  const h=rig();
  for(let i=1;i<=3;i++) assert.equal(h.db.admit({type:"private",uid:11,mid:i,update:i}),"queued");
  h.advance(1999);
  assert.equal(h.db.admit({type:"private",uid:11,mid:49,update:49}).denied,"limited");
  h.advance(1);assert.equal(h.db.admit({type:"private",uid:11,mid:50,update:50}),"queued");
  h.db.tx(()=>{for(let i=0;i<8;i++) assert.ok(h.db.take("callback",8,60000));assert.equal(h.db.take("callback",8,60000),false);});
});
test("admission, row and storage budgets fail closed; UTC day resets",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.db.tx(m=>m.received=2000);assert.equal(await h.request(h.pm(11,1)),503);
  h.advance(DAY);assert.equal(await h.send(h.pm(11,2)),200);
  h.db.tx(m=>m.write=60000);assert.equal(await h.request(h.pm(11,3)),503);
  h.advance(DAY);h.ctx.storage.sql.databaseSize=300*1024*1024;assert.equal(await h.request(h.pm(11,4)),503);
});
test("frozen legacy namespace import preserves ban and mapping, never reimports after unban",async()=>{
  const h=rig(true);
  const data={"user:11":JSON.stringify({thread_id:81}),"thread:81":"11","banned:11":"1"};
  h.env.TOPIC_MAP={get:async key=>data[key]??null};
  await h.send(h.pm(11,1));assert.equal(h.db.user(11).ban,true);assert.equal(h.calls.length,0);
  await h.send(h.admin(81,"/unban"));await h.send(h.pm(11,2));assert.equal(h.db.user(11).ban,false);
  assert.equal(h.db.lookup(81),11);
});
test("conflicting legacy mapping blocks sending and creation",async()=>{
  const h=rig(true);
  h.env.TOPIC_MAP={get:async k=>({"user:11":'{"thread_id":81}',"thread:81":"12"}[k]??null)};
  await h.send(h.pm(11,1));assert.equal(h.db.user(11),undefined);assert.equal(h.calls.length,0);
});
test("cleanup visits one indexed entry, never clears unrelated records",async()=>{
  const h=rig();h.seed(11,81);h.seed(12,82);h.override=m=>m==="sendChatAction"?{missing:true}:null;
  await h.send(h.admin(0,"/cleanup"));assert.equal(h.count("sendChatAction"),1);
  assert.equal(h.db.user(11).thread,null);assert.equal(h.db.user(12).thread,82);
});
test("bot scope change fails closed",async()=>{
  const h=rig();h.env.SUPERGROUP_ID="-100567";h.restart();
  assert.equal(await h.request(h.pm(11,1)),503);assert.equal(h.calls.length,0);
});
test("ambiguous topic creation locks delivery, admin can reset without replay",async()=>{
  const h=rig();h.override=m=>m==="createForumTopic"?{unknown:true}:null;
  await h.send(h.pm(11,1));await h.send(h.answer(11,h.db.user(11).challenge));
  const id=h.raw.prepare("SELECT id FROM tasks WHERE phase='unknown'").get().id;
  await h.send(h.pm(11,2));assert.equal(h.count("createForumTopic"),1);
  await h.send(h.admin(0,"/recover "+id,99));assert.ok(h.db.user(11).creating);
  await h.send(h.admin(0,"/recover "+id));assert.equal(h.db.user(11).creating,undefined);
  assert.equal(h.db.user(11).verified,0);assert.equal(h.count("forwardMessage"),0);
  assert.equal(h.db.user(11).pending.length,0);
});
test("once banned, a delayed Telegram retry cannot deliver",async()=>{
  const h=rig();h.seed(11,81);h.override=m=>m==="forwardMessage"?{retry:12}:null;
  await h.send(h.pm(11,1));await h.send(h.admin(81,"/ban"));h.advance(13000);await h.pump();
  assert.equal(h.count("forwardMessage"),1);assert.deepEqual(h.failures(),["cancelled"]);
});
test("failed state transaction rolls back consumed task and authorization together",async()=>{
  const h=rig();await h.send(h.pm(11,1));const c=h.db.user(11).challenge;
  const previous=h.db.save;h.db.save=()=>{throw new Error("storage failure");};
  await h.request(h.answer(11,c));await Promise.all(h.ctx.pending);
  assert.equal(h.db.user(11).verified,0);assert.equal(h.count("forwardMessage"),0);
  h.db.save=previous;h.advance(5000);await h.pump();
  assert.equal(h.count("forwardMessage"),1);
});
test("GC respects dedup horizon; shared API and read budgets pause new work",async()=>{
  const h=rig();h.seed(11,81);
  await h.send(h.pm(11,1));h.advance(DAY);h.db.collect();
  assert.equal(h.raw.prepare("SELECT COUNT(*) n FROM seen").get().n,1);
  h.advance(DAY+1);h.db.collect();
  assert.equal(h.raw.prepare("SELECT COUNT(*) n FROM seen").get().n,0);
  h.db.tx(m=>m.read=2800000);assert.equal(await h.request(h.pm(11,2)),503);
  h.advance(DAY);h.db.tx(m=>m.api=8000);
  assert.equal(await h.request(h.pm(11,3)),503);
});
test("a full queue rejects new work but close and its confirmation reuse one available slot",async()=>{
  const h=rig();h.seed(11,81);
  h.db.tx(()=>{
    h.db.push({type:"admin",uid:33,thread:81,cmd:"/close",mid:99});
    for(let i=0;i<319;i++) h.db.push({type:"notice",chat:11,text:"test"},10000);
  });
  assert.equal(await h.request(h.pm(11,1)),503);
  await h.pump();
  assert.deepEqual(h.failures(),[]);
  assert.equal(h.db.user(11).closed,true);
  assert.equal(h.count("closeForumTopic"),1);
  assert.match(h.calls.at(-1).text,/已确认关闭/);
  assert.equal(h.db.next().due,h.now()+10000);
});
test("excessive verification fan-out rolls back safely without jamming a full queue",async()=>{
  const h=rig();await h.send(h.pm(11,1));
  const c=h.db.user(11).challenge;
  h.db.tx(()=>{
    h.db.push({type:"answer",uid:11,mid:c.mid,token:c.token,choice:c.correct,cb:"1"});
    for(let i=0;i<319;i++) h.db.push({type:"notice",chat:11,text:"test"},10000);
  });
  await h.pump();
  assert.deepEqual(h.failures(),["capacity"]);
  assert.equal(h.db.user(11).verified,0);
  assert.equal(h.db.next().due,h.now()+10000);
});
test("outbound origin pinned and redirect rejected",async t=>{
  const h=rig();h.env.API_BASE="https://unused.invalid";
  t.mock.method(globalThis,"fetch",async (url,opts)=>{
    assert.equal(new URL(url).origin,"https://api.telegram.org");
    assert.equal(opts.redirect,"manual");return new Response(null,{status:302});
  });
  assert.deepEqual(await telegram(h.env,"sendMessage",{}),{blocked:true});
});

const origin="https://tpchatbot.example.workers.dev";
function setupRequest(env, opts={}) {
  const time=String(opts.time??Date.now());
  const target=(opts.signOrigin??origin)+"/webhook";
  const proof=createHmac("sha256",opts.secret??env.SETUP_SECRET)
    .update("tpchatbot:register:v2|"+target+"|"+time).digest("hex");
  return webhook(new Request((opts.host??origin)+(opts.path??"/setup"),{
    method:"POST",body:opts.body,headers:{Origin:opts.origin??origin,"X-Setup-Time":time,
      "X-Setup-Proof":proof,"X-Forwarded-Host":"unrelated.invalid"}}),env);
}

test("setup GET is read-only, no secrets, no caching or framing",async t=>{
  const h=rig();const f=t.mock.method(globalThis,"fetch",async()=>{throw Error("unexpected");});
  for (const path of ["/","/setup"]) {
    const r=await webhook(new Request(origin+path),h.env);
    assert.equal(r.status,200);
    assert.match(r.headers.get("content-security-policy"),/frame-ancestors 'none'/);
    assert.equal(r.headers.get("cache-control"),"no-store");
    const html=await r.text();
    assert.ok(html.includes(origin+"/webhook"));
    assert.ok(!html.includes(h.env.SETUP_SECRET) && !html.includes(h.env.BOT_TOKEN) && !html.includes(h.env.WEBHOOK_SECRET));
  }
  assert.equal(f.mock.callCount(),0);
  assert.equal(h.stubCalls,2);
});

test("setup rejects missing credentials, wrong origin, expired proof and custom payloads",async t=>{
  const h=rig();const f=t.mock.method(globalThis,"fetch",async()=>{throw Error("unexpected");});
  assert.equal((await webhook(new Request(origin+"/setup",{method:"POST"}),h.env)).status,403);
  for(const v of [{origin:"https://unrelated.invalid"},{time:Date.now()-61000},
      {time:Date.now()+300000},{secret:"a".repeat(32)},{secret:h.env.WEBHOOK_SECRET},{body:"data"},{signOrigin:"https://other.example.workers.dev"}]) {
    assert.equal((await setupRequest(h.env,v)).status,403);
  }
  assert.equal((await setupRequest(h.env,{path:"/setup?url=test"})).status,400);
  assert.equal(f.mock.callCount(),0);
  assert.equal(h.stubCalls,0);
});

test("setup only allows production HTTPS or the pinned custom origin, supports shutdown",async()=>{
  const h=rig();
  const get=async base=>(await webhook(new Request(base+"/setup"),h.env)).status;
  for(const host of ["http://tpchatbot.example.workers.dev","https://preview--tpchatbot.example.workers.dev",
    "https://example.invalid","https://tpchatbot.example.workers.dev:8443"]) assert.equal(await get(host),400);
  h.env.WEBHOOK_ORIGIN="https://service.example.org";
  assert.equal(await get(origin),400);assert.equal(await get(h.env.WEBHOOK_ORIGIN),200);
  h.env.DISABLE_WEBHOOK_SETUP="yes";assert.equal(await get(h.env.WEBHOOK_ORIGIN),404);
  delete h.env.DISABLE_WEBHOOK_SETUP;delete h.env.BOT_TOKEN;
  assert.equal(await get(h.env.WEBHOOK_ORIGIN),503);
});

test("actual page button signs locally, registers only the displayed URL, verifies Telegram and throttles repeats",async t=>{
  const h=rig(),calls=[];
  h.bot.api=telegram;
  h.env.WEBHOOK_SECRET="1234567890abcdef".repeat(2);
  t.mock.method(globalThis,"fetch",async(url,options)=>{
    assert.equal(new URL(url).origin,"https://api.telegram.org");
    const method=url.split("/").pop();
    calls.push([method,JSON.parse(options.body)]);
    return Response.json({ok:true,result:readyResult(method,JSON.parse(options.body))??(method==="setWebhook"?true:{url:origin+"/webhook"})});
  });
  const html=await (await webhook(new Request(origin+"/"),h.env)).text();
  const nodes={target:{textContent:html.match(/<code id="target">([^<]+)</)[1]},
    register:{},secret:{value:h.env.SETUP_SECRET},result:{}};
  const browserFetch=async (path,init)=>{
    assert.equal(path,"/setup");
    assert.ok(!JSON.stringify(init).includes(h.env.WEBHOOK_SECRET));
    assert.ok(!JSON.stringify(init).includes(h.env.SETUP_SECRET));
    assert.equal(init.method,"POST");
    return webhook(new Request(origin+path,{...init,headers:{...init.headers,Origin:origin}}),h.env);
  };
  runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1],
    {document:{getElementById:id=>nodes[id]},crypto:globalThis.crypto,TextEncoder,fetch:browserFetch});
  await Promise.all([nodes.register.onclick(),nodes.register.onclick()]);
  assert.equal(nodes.secret.value,"");
  assert.equal(nodes.register.textContent,"注册成功");
  assert.deepEqual(calls.slice(0,4),[["getMe",{}],["getChat",{chat_id:-100123}],
    ["getChatMember",{chat_id:-100123,user_id:555}],["getChatAdministrators",{chat_id:-100123}]]);
  assert.deepEqual(calls.slice(4),[["setWebhook",{url:origin+"/webhook",secret_token:h.env.WEBHOOK_SECRET,
    allowed_updates:["message","callback_query"],drop_pending_updates:false,max_connections:4}],["getWebhookInfo",{}]]);
  assert.equal((await setupRequest(h.env)).status,404);
  assert.equal(calls.length,6);
});

test("setup never reports success on error, Telegram throttling or mismatched callback URL",async t=>{
  let now=Date.now()+60000;
  t.mock.method(Date,"now",()=>now);
  let response;
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    const ready=readyResult(url.split("/").pop(),JSON.parse(init.body));
    if(ready) return Response.json({ok:true,result:ready});
    return url.endsWith("/getWebhookInfo")?
      Response.json({ok:true,result:{url:"https://other.invalid/webhook"}}):response();
  });
  for (const [status,handler] of [
    [502,()=>Response.json({ok:true,result:true})],
    [502,()=>Response.json({ok:false,description:"555:"+"X".repeat(32)},{status:400})],
    [429,()=>Response.json({ok:false,error_code:429},{status:429})],
    [502,()=>{throw Error("timeout");}]
  ]) {
    const h=rig();h.bot.api=telegram;
    now+=20000;response=handler;
    const result=await setupRequest(h.env);
    assert.equal(result.status,status);
    assert.ok(!(await result.text()).includes(h.env.BOT_TOKEN));
  }
});

function installed(h) {
  h.override=method=>method==="setWebhook"?{ok:true,result:true}:method==="getWebhookInfo"?{ok:true,result:{url:origin+"/webhook"}}:null;
}
test("setup accepts only an independent, lowercase 32-hex installation secret",async()=>{
  const h=rig(); h.env.WEBHOOK_SECRET="c".repeat(32);
  for(const key of [undefined,"",h.env.WEBHOOK_SECRET,"g".repeat(32),"b".repeat(31),"B".repeat(32)]) {
    h.env.SETUP_SECRET=key;
    assert.equal((await webhook(new Request(origin),h.env)).status,404);
    assert.equal((await setupRequest(h.env,{secret:"b".repeat(32)})).status,404);
  }
  assert.equal(h.stubCalls,0);
  assert.equal(await h.send(h.pm(11,1)),200);
});
test("simultaneous registrations, independent Worker isolates and restart share the same lock",async()=>{
  const h=rig(); installed(h);
  const results=await Promise.all(Array.from({length:6},()=>setupRequest({...h.env})));
  assert.equal(results.filter(r=>r.status===200).length,1);
  assert.equal(h.count("setWebhook"),1);
  assert.equal(h.count("getWebhookInfo"),1);
  const usage=h.db.run("SELECT usage FROM config").usage;
  assert.equal(JSON.parse(usage).api,6);
  assert.ok(!usage.includes(h.env.SETUP_SECRET) && !usage.includes(h.env.WEBHOOK_SECRET));
  h.restart();
  for(const path of ["/","/setup"]) assert.equal((await webhook(new Request(origin+path),{...h.env})).status,404);
  assert.equal((await setupRequest({...h.env})).status,404);
  const previous=h.env.SETUP_SECRET;
  h.env.SETUP_SECRET="d".repeat(32);
  assert.equal((await setupRequest({...h.env})).status,429);
  h.advance(DAY);
  assert.equal((await setupRequest({...h.env},{time:Date.now()+100})).status,200);
  h.advance(DAY);h.env.SETUP_SECRET=previous;h.restart();
  assert.equal((await webhook(new Request(origin),{...h.env})).status,404);
  assert.equal((await setupRequest({...h.env},{time:Date.now()+200})).status,404);
  assert.equal(h.count("setWebhook"),2);
});
test("uncertain setWebhook is locked even when engine restarts",async()=>{
  const h=rig();h.override=m=>m==="setWebhook"?{unknown:true}:null;
  assert.equal((await setupRequest(h.env)).status,502);
  h.restart();h.advance(DAY);
  assert.equal((await setupRequest({...h.env})).status,502);
  assert.equal(h.count("setWebhook"),1);
});
test("explicit Telegram rejection consumes proof and enforces cooldown and retry_after",async()=>{
  const h=rig(),time=Date.now()-100;
  h.override=m=>m==="setWebhook"?{retry:90}:null;
  assert.equal((await setupRequest(h.env,{time})).status,429);
  h.restart();h.advance(61000);installed(h);
  assert.equal((await setupRequest(h.env)).status,429);
  h.advance(30000);
  assert.equal((await setupRequest(h.env,{time})).status,403);
  assert.equal((await setupRequest(h.env)).status,200);
  assert.equal(h.count("setWebhook"),2);
});
test("setup requires budget for preflight and registration and fails closed on storage errors",async()=>{
  const h=rig();installed(h);h.db.tx(m=>m.api=7995);
  assert.equal((await setupRequest(h.env)).status,503);
  h.db.tx(m=>m.api=0);
  h.ctx.storage.transactionSync=()=>{throw Error("unavailable");};
  assert.equal((await setupRequest(h.env)).status,503);
  assert.equal(h.calls.length,0);
});
test("forwarded and bot-assisted commands are ignored before storage",async()=>{
  const h=rig();h.seed(11,81);
  for(const field of ["forward_origin","is_automatic_forward","via_bot","forward_date","sender_business_bot"]) {
    const event=h.admin(81,"/ban");event.message[field]=true;
    await h.send(event);
  }
  assert.equal(h.stubCalls,0);assert.equal(h.db.user(11).ban,false);
});
test("escalating cooldown and configurable verification duration",async()=>{
  const h=rig();h.env.VERIFIED_DAYS="7";
  let mid=0;
  for(const minutes of [5,15,30,60,60]){
    await h.send(h.pm(11,++mid));const c=h.db.user(11).challenge;
    for(let i=0;i<3;i++) await h.send(h.answer(11,c,(c.correct+1)%4));
    assert.equal(h.db.user(11).cooldown-h.now(),minutes*60000);h.advance(minutes*60000+1);
  }
  await h.send(h.pm(11,++mid));await h.send(h.answer(11,h.db.user(11).challenge));
  assert.equal(h.db.user(11).verified,h.now()+7*DAY);assert.equal(h.db.user(11).strikes,undefined);
});
test("GC removes inactive unlinked accounts only and meters outside reads",async()=>{
  const h=rig();h.seed(11,81);h.seed(12,null);
  await h.send(h.pm(13,1));await h.send(h.pm(14,1));
  h.db.tx(()=>h.db.save({...h.db.user(14),ban:true}));
  h.advance(31*DAY);h.db.collect();
  assert.equal(h.db.user(13),undefined);assert.ok(h.db.user(11));assert.ok(h.db.user(12));assert.ok(h.db.user(14).ban);
  assert.ok(h.db.outsideReads>=3);
  h.db.tx(()=>{});assert.equal(h.db.outsideReads,0);
});
test("batch responses reject duplicate IDs or contradictory routing without replay",async()=>{
  for(const duplicate of [true,false]){
    const h=rig();h.seed(11,81);
    h.override=m=>m==="forwardMessages"?{ok:true,result:[{message_id:1},{message_id:duplicate?1:2,message_thread_id:99}]}:null;
    await h.send(h.pm(11,1,"9"));await h.send(h.pm(11,2,"9"));h.advance(3200);await h.pump();
    assert.deepEqual(h.failures(),[duplicate?"partial":"misrouted"]);
    h.restart();await h.pump();assert.equal(h.count("forwardMessages"),1);
  }
});

test("removing the installation secret closes setup without DO calls and keeps authenticated delivery",async()=>{
  const h=rig();installed(h);
  const secret=h.env.SETUP_SECRET;
  const res=await setupRequest(h.env);
  assert.equal(res.status,200);
  assert.match(await res.text(),/删除 SETUP_SECRET/);
  delete h.env.SETUP_SECRET;
  h.override=null;
  h.restart();
  const before=h.stubCalls;
  for(const path of ["/","/setup","/restore/owner"])
    assert.equal((await webhook(new Request(origin+path),{...h.env})).status,404);
  assert.equal((await setupRequest({...h.env},{secret})).status,404);
  assert.equal(h.stubCalls,before);
  h.seed(11,81);
  assert.equal(await h.request(h.pm(11,1),{auth:secret}),403);
  assert.equal(await h.send(h.pm(11,2)),200);
  assert.equal(h.count("forwardMessage"),1);
});
test("empty stream accepted by setup, non-empty stream with false zero length rejected",async()=>{
  const h=rig();installed(h);
  const time=String(Date.now()), proof=createHmac("sha256",h.env.SETUP_SECRET)
    .update("tpchatbot:register:v2|"+origin+"/webhook|"+time).digest("hex");
  for(const body of ["data",null]){
    const stream=new ReadableStream({start(c){if(body)c.enqueue(new TextEncoder().encode(body));c.close();}});
    const result=await webhook(new Request(origin+"/setup",{method:"POST",headers:{Origin:origin,
      "Content-Length":"0","X-Setup-Time":time,"X-Setup-Proof":proof},body:stream,duplex:"half"}),h.env);
    assert.equal(result.status,body?403:200);
  }
  assert.equal(h.stubCalls,1);
});

test("idle queues cancel watchdogs and 429 schedules only the actual retry",async()=>{
  const h=rig(),storage=h.ctx.storage;h.seed(11,81);
  await h.send(h.pm(11,1));
  assert.equal(await storage.getAlarm(),null);
  h.override=m=>m==="forwardMessage" && h.count(m)===2?{retry:120}:null;
  h.advance(2000);await h.send(h.pm(11,2));
  assert.equal(await storage.getAlarm(),h.now()+120000);
  h.restart();h.advance(120000);await storage.deleteAlarm();await h.bot.drain();
  assert.equal(h.count("forwardMessage"),3);
  assert.equal(await storage.getAlarm(),null);
});
test("unexpected alarm write failure does not lose committed work or duplicate delivery",async()=>{
  const h=rig(),storage=h.ctx.storage,x=h.pm(11,1);
  const original=storage.setAlarm;
  storage.setAlarm=async()=>{throw Error("storage");};
  assert.equal(await h.request(x),503);
  assert.ok(h.db.next());
  storage.setAlarm=original;
  assert.equal(await h.request(x),200);
  assert.ok(await storage.getAlarm());
  h.advance(100);await storage.deleteAlarm();await h.bot.drain();
  assert.equal(h.count("sendMessage"),1);
  assert.equal(await storage.getAlarm(),null);
});
test("daily budget replaces the watchdog with UTC reset, then resumes pending work",async()=>{
  const h=rig(),storage=h.ctx.storage;
  h.db.tx(m=>{h.db.push({type:"notice",chat:11,text:"test"});m.api=8000;});
  await h.bot.drain();
  assert.equal(h.calls.length,0);
  const at=await storage.getAlarm();
  assert.equal(at,Math.floor(h.now()/DAY+1)*DAY+1000);
  h.advance(at-h.now());h.restart();await storage.deleteAlarm();await h.bot.drain();
  assert.equal(h.count("sendMessage"),1);
  assert.equal(await storage.getAlarm(),null);
});
test("broken job is isolated, a healthy job runs, repeated faults stop after three retries",async()=>{
  const h=rig(),storage=h.ctx.storage;
  h.db.tx(()=>{
    for(const chat of [10,11,12]) h.db.push({type:"notice",chat,text:"test"});
  });
  h.raw.exec("UPDATE tasks SET data='{' WHERE id=1");
  const step=h.bot.step.bind(h.bot);
  h.bot.step=row=>{if(row.id===2) throw Error("failure");return step(row);};
  await h.bot.drain();
  assert.deepEqual(h.failures(),["invalid"]);
  assert.equal(h.count("sendMessage"),1);assert.equal(h.calls[0].chat_id,12);
  for(const delay of [5000,10000,20000]){
    assert.equal(await storage.getAlarm(),h.now()+delay);
    h.advance(delay);await storage.deleteAlarm();await h.bot.drain();
  }
  assert.deepEqual(h.failures(),["invalid","exhausted"]);
  assert.equal(await storage.getAlarm(),null);
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).pending,0);
});
test("exception after outbound claim never repeats the write",async()=>{
  const h=rig();h.seed(11,81);
  h.override=method=>{if(method==="forwardMessage")throw Error("interrupted");};
  await h.send(h.pm(11,1));
  h.restart();h.advance(60000);await h.bot.drain();
  assert.equal(h.count("sendMessage"),1);
  assert.equal(h.count("forwardMessage"),1);
  assert.deepEqual(h.failures(),["unknown"]);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("new admissions during outbound I/O use one pump and leave no alarm",async()=>{
  const h=rig();h.seed(11,81);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  h.override=method=>{
    if(method==="forwardMessage" && h.count(method)===1) {started.resolve();return release.promise;}
  };
  await h.request(h.pm(11,1));await started.promise;
  for(const mid of [2,3,4]) { h.advance(2000);await h.request(h.pm(11,mid)); }
  assert.equal(h.count("forwardMessage"),1);
  release.resolve({ok:true,result:{message_id:91,message_thread_id:81,chat:{id:-100123}}});
  await h.pump();assert.equal(h.count("forwardMessage"),4);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("edge suppresses confirmed replays but authenticates first and expires entries",async t=>{
  const h=rig(),x=h.pm(11,1);t.mock.method(Date,"now",h.now);
  assert.equal(await h.send(x),200);
  for(let i=0;i<100;i++) assert.equal(await h.request(x),200);
  assert.equal(await h.request(x,{auth:""}),403);
  assert.equal(h.stubCalls,1);
  h.advance(60001);assert.equal(await h.request(x),200);
  assert.equal(h.stubCalls,2);assert.equal(h.count("sendMessage"),1);
});
test("budget backpressure rejects at the edge without falsely acknowledging an update",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);
  h.db.tx(m=>m.received=2000);
  const ev=h.pm(11,1);
  for(let i=0;i<50;i++) assert.equal(await h.request(ev),503);
  assert.equal(h.stubCalls,1);
  h.advance(DAY);assert.equal(await h.send(ev),200);
  assert.equal(h.stubCalls,2);assert.equal(h.count("sendMessage"),1);
});
test("rejected user bucket makes no SQL writes",()=>{
  const h=rig();
  for(let i=1;i<=45;i++) h.db.admit({type:"private",uid:11,mid:i,update:i});
  const changes=()=>h.raw.prepare("SELECT total_changes() n").get().n;
  const before=changes();
  for(let i=46;i<=100;i++) assert.equal(h.db.admit({type:"private",uid:11,mid:i,update:i}),"limited");
  assert.equal(changes(),before);
});
test("public setup page burst stops before storage and locked page skips further DO visits",async t=>{
  const h=rig();installed(h);let now=Date.now();t.mock.method(Date,"now",()=>now);
  const get=()=>webhook(new Request(origin),h.env);
  for(let i=0;i<20;i++) assert.equal((await get()).status,i<6?200:429);
  assert.equal(h.stubCalls,6);
  now+=10001;assert.equal((await get()).status,200);
  assert.equal((await setupRequest(h.env)).status,200);
  assert.equal((await get()).status,404);
  assert.equal(h.stubCalls,8);
});
test("invalid Telegram responses stay ambiguous and do not request automatic replay",async t=>{
  const h=rig();
  let r;
  t.mock.method(globalThis,"fetch",async()=>r);
  for(r of [new Response("{"),new Response("x".repeat(524289)),
      Response.json({ok:false,error_code:429,parameters:{retry_after:"Infinity"}},{status:429}),
      Response.json({ok:false,error_code:429},{status:500})]){
    assert.deepEqual(await telegram(h.env,"sendMessage",{}),{unknown:true});
  }
});

test("local outbound throttle preserves the job, alarm and retry count",async()=>{
  const h=rig();
  h.db.tx(()=>{
    for(let i=0;i<24;i++) assert.equal(h.db.take("out",24,1000),true);
    h.db.push({type:"notice",chat:11,text:"test"});
  });
  await h.bot.drain();
  assert.equal(h.calls.length,0);
  assert.equal(h.db.next().tries,0);
  assert.equal(await h.ctx.storage.getAlarm(),h.now()+1000);
  await h.request(h.pm(12,1));
  assert.equal(await h.ctx.storage.getAlarm(),h.now()+1000);
  h.advance(1000);await h.pump();
  assert.equal(h.count("sendMessage"),2);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("damaged user records cannot block cleanup or redirect another user's message",async()=>{
  const h=rig();h.seed(11,81);h.seed(12,82);
  h.raw.exec("UPDATE users SET data='{' WHERE uid=11");
  await h.send(h.pm(11,1));await h.send(h.pm(12,1));
  assert.deepEqual(h.failures(),["invalid"]);
  assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.calls.find(c=>c.method==="forwardMessage").message_thread_id,82);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("definitive topic failure clears pending references and allows a fresh message",async()=>{
  const h=rig();h.seed(11,null);
  h.override=method=>method==="createForumTopic"?{ok:false}:null;
  await h.send(h.pm(11,1));
  assert.deepEqual(h.db.user(11).pending,[]);
  h.override=undefined;
  h.advance(2000);await h.send(h.pm(11,2));
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id),[2]);
});
test("persistent storage maintenance failure backs off without spinning on the head",async()=>{
  const h=rig(),collect=h.db.collect.bind(h.db);
  h.db.collect=()=>{throw Error("unavailable");};
  await h.request(h.pm(11,1));await Promise.all(h.ctx.pending);
  for(const delay of [60000,120000]){
    assert.equal(await h.ctx.storage.getAlarm(),h.now()+delay);
    h.advance(delay);
    if(delay===120000) h.db.collect=collect;
    await h.ctx.storage.deleteAlarm();await h.bot.drain();
  }
  assert.equal(h.count("sendMessage"),1);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("usage requires General, allowlist and live group role; output has no identifiers",async()=>{
  const h=rig();
  const forwarded=h.admin(0,"/usage");forwarded.message.forward_origin={};
  for(const msg of [forwarded,h.admin(0,"/usage",999),h.admin(81,"/usage"),h.pm(99,3,"","/usage")])
    assert.equal(await h.request(msg),200);
  assert.equal(h.stubCalls,0);
  h.roles.delete(44);
  await h.send(h.admin(1,"/usage",44));
  assert.equal(h.count("sendMessage"),0);
  await h.send(h.admin(0,"/usage"));
  const sent=h.calls.find(c=>c.method==="sendMessage");
  assert.equal(sent.chat_id,-100123);
  assert.equal(sent.message_thread_id,undefined);
  assert.match(sent.text,/UTC/);
  assert.match(sent.text,/业务更新 2 \/ 2000/);
  assert.match(sent.text,/SQL 估算写入/);
  for(const secret of [h.env.SUPERGROUP_ID,h.env.ADMIN_IDS,h.env.BOT_TOKEN,h.env.WEBHOOK_SECRET,h.env.SETUP_SECRET])
    assert.ok(!sent.text.includes(secret));
});
test("usage obeys its own cooldown, does not block moderation, rechecks permissions on retry",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  h.override=m=>m==="sendMessage"?{retry:10}:null;
  await h.send(h.admin(0,"/usage"));
  for(let i=0;i<20;i++) await h.request(h.admin(0,"/usage"));
  assert.equal(h.stubCalls,1);
  h.override=undefined;
  await h.send(h.admin(81,"/ban"));assert.ok(h.db.user(11).ban);
  h.roles.delete(33);h.advance(11000);h.restart();await h.pump();
  assert.equal(h.calls.filter(c=>c.text?.includes("TPChatbot")).length,1);
  h.roles.add(33);h.advance(50000);await h.send(h.admin(0,"/usage"));
  assert.equal(h.calls.filter(c=>c.text?.includes("TPChatbot")).length,2);
});
test("Worker suppresses only a confirmed user's exhausted bucket and preserves auth and refill",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);
  for(let i=1;i<=100;i++) assert.equal(await h.send(h.pm(11,i)),200);
  assert.equal(h.stubCalls,8);
  assert.equal(await h.request(h.pm(11,101),{auth:""}),403);
  await h.send(h.pm(12,1));
  assert.equal(h.stubCalls,9);
  await h.send(h.answer(11,h.db.user(11).challenge));
  assert.equal(h.stubCalls,9);
  assert.equal(h.count("answerCallbackQuery"),0);
  h.advance(60001);
  await h.send(h.pm(11,102));
  assert.equal(h.stubCalls,10);
  assert.equal(h.db.run("SELECT COUNT(*) n FROM seen").n,10);
});
test("warm and cold Worker instances both obey the shared DO bucket",async()=>{
  const h=rig();
  for(let i=1;i<=45;i++) await h.send(h.pm(11,i));
  h.restart();
  const request=new Request(origin+"/webhook",{method:"POST",headers:{
    "Content-Type":"application/json","X-Telegram-Bot-Api-Secret-Token":h.env.WEBHOOK_SECRET
  },body:JSON.stringify(h.pm(11,55))});
  const result=await webhook(request,{...h.env});
  assert.equal(result.status,200);assert.equal(result.headers.get("X-Bucket-Wait"),null);
  assert.equal(h.db.run("SELECT COUNT(*) n FROM seen").n,8);
});
test("shared buckets migrate from rates and roll back with config and job claims",()=>{
  const h=rig();
  h.raw.prepare("INSERT INTO rates VALUES ('out',1,?)").run(h.now());
  assert.throws(()=>h.db.tx(()=>{
    assert.equal(h.db.take("out",24,1000),true);
    h.db.push({type:"notice",chat:11});
    throw Error("rollback");
  }));
  assert.equal(h.db.next(),undefined);
  h.db.tx(()=>assert.equal(h.db.take("out",24,1000),true));
  h.restart();
  h.db.tx(()=>assert.equal(h.db.take("out",24,1000),false));
  assert.equal(h.db.run("SELECT value FROM rates WHERE id='out'").value,1);
});
test("ordinary private and admin delivery each insert one job, without rewriting the mapped user",async()=>{
  const h=rig();h.seed(11,81);
  h.raw.exec("CREATE TABLE audit(op TEXT); CREATE TRIGGER count_jobs AFTER INSERT ON tasks BEGIN INSERT INTO audit VALUES ('job'); END; CREATE TRIGGER count_users AFTER UPDATE ON users BEGIN INSERT INTO audit VALUES ('user'); END;");
  h.advance(61000);
  await h.send(h.pm(11,3));
  await h.send(h.admin(81,"reply"));
  assert.deepEqual(h.raw.prepare("SELECT op FROM audit").all().map(r=>r.op),["job","job"]);
  assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.count("copyMessage"),1);
  assert.equal(h.count("getChatMember"),2);
});
test("pending controls keep priority and promoted replies still need live permission",async()=>{
  const h=rig();h.seed(11,81);
  h.db.admit({type:"admin",cmd:"/ban",uid:33,thread:81,mid:20,update:80});
  await h.send(h.pm(11,1));assert.ok(h.db.user(11).ban);
  assert.equal(h.count("forwardMessage"),0);
  const b=rig();b.seed(12,82);
  b.override=m=>{if(m==="getChatMember" && b.count(m)===2)b.roles.delete(33);};
  await b.send(b.admin(82,"reply"));assert.equal(b.count("copyMessage"),0);
});
test("inline admission rolls back dedup, job and counters together on failure",async()=>{
  const h=rig();h.seed(11,81);
  const push=h.db.push.bind(h.db), x=h.pm(11,1);
  h.db.push=job=>{push(job);throw Error("storage");};
  assert.equal(await h.request(x),503);
  assert.equal(h.db.next(),undefined);
  assert.equal(h.db.run("SELECT COUNT(*) n FROM seen").n,0);
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).received,0);
  h.db.push=push;
  assert.equal(await h.send(x),200);assert.equal(h.count("forwardMessage"),1);
});
test("banned traffic and buffered pending messages avoid unnecessary alarms",async()=>{
  const h=rig();h.seed(11,81);await h.send(h.admin(81,"/ban"));
  let writes=0;
  const storage=h.ctx.storage,set=storage.setAlarm;
  storage.setAlarm=async at=>{writes++;return set(at);};
  await h.send(h.pm(11,1));h.advance(1100);await h.pump();
  assert.equal(await storage.getAlarm(),null);
  writes=0;await h.send(h.pm(11,2));assert.equal(writes,0);
  h.seed(12,82);await h.send(h.pm(12,1,"album"));
  assert.equal(writes,1);assert.equal(await storage.getAlarm(),h.now()+3000);
  h.restart();h.advance(3100);await storage.deleteAlarm();await h.bot.drain();
  assert.equal(h.count("forwardMessage"),1);
  assert.equal(await storage.getAlarm(),null);
});
test("GC uses the active queue index and its persisted interval survives cold starts",()=>{
  const h=rig();
  const plan=h.raw.prepare("EXPLAIN QUERY PLAN SELECT due FROM tasks WHERE due IS NOT NULL ORDER BY due,id LIMIT 1").all();
  assert.ok(plan.some(row=>row.detail.includes("tasks_due")));
  const next=h.db.collect();
  h.restart();
  const before=h.raw.prepare("SELECT total_changes() n").get().n;
  assert.equal(h.db.collect(),next);
  assert.equal(h.raw.prepare("SELECT total_changes() n").get().n,before);
  assert.equal(next,h.now()+300000);
});

test("fixed bank includes the airplane, keeps distinct options and leaves addition and subtraction to the generator",()=>{
  assert.equal(new Set(questions.map(q=>q.question)).size,questions.length);
  assert.equal(questions.find(q=>q.question==="在天上飞的交通工具是什么？")?.correct_answer,"飞机");
  for(const [i,q] of questions.entries()) {
    const draws=[1,i];
    assert.equal(question(()=>draws.shift()),q);
    assert.doesNotMatch(q.question,/\d+\s*[加减]\s*\d+/);
    assert.notEqual(q.question,"正常人有几只眼睛？");
    assert.notEqual(q.question,"小狗发出的叫声通常是？");
    assert.equal(q.incorrect_answers.length,3);
    assert.equal(new Set([q.correct_answer,...q.incorrect_answers]).size,4);
  }
});

test("all four arithmetic formats cover every permitted pair and have exactly one correct answer",()=>{
  const seen=new Set();
  for(const op of ["加","减"]) for(const digits of [1,2]) {
    const low=digits===1 ? 1 : 10, count=digits===1 ? 9 : 90;
    for(let a=10;a<=99;a++) for(let b=low;b<low+count;b++) {
      for(let slot=0;slot<4;slot++) {
        const draws=[0,Number(op==="减"),digits-1,a-10,b-low,slot];
        const bounds=[2,2,2,90,count,4];
        let index=0;
        const q=question(n=>{
          assert.equal(n,bounds[index]);
          return draws[index++];
        });
        assert.equal(index,draws.length);
        const [,left,sign,right]=q.question.match(/^([1-9]\d) (加|减) ([1-9]\d?) 等于几？$/);
        assert.equal(sign,op);
        assert.equal(right.length,digits);
        const answer=op==="加" ? Number(left)+Number(right) : Number(left)-Number(right);
        assert.ok(answer>=0);
        assert.equal(q.correct_answer,String(answer));
        assert.equal(q.incorrect_answers.length,3);
        const options=new Set([q.correct_answer,...q.incorrect_answers]);
        assert.equal(options.size,4);
        for(const option of options) assert.match(option,/^(0|[1-9]\d*)$/);
        seen.add(q.question);
      }
    }
  }
  for(let a=10;a<=99;a++) for(let b=1;b<=99;b++) {
    assert.ok(seen.has(a+" 加 "+b+" 等于几？"));
    assert.equal(seen.has(a+" 减 "+b+" 等于几？"),a>=b);
  }
  assert.equal(seen.size,13815);
});

test("service controls reject wrong chat, topic, sender, malformed durations and revoked roles",async()=>{
  const h=rig();
  for(const cmd of ["/pause","/pause 30","/status","/resume"]) {
    const forwarded=h.admin(0,cmd);forwarded.message.forward_origin={};
    const via=h.admin(0,cmd);via.message.via_bot={};
    for(const m of [forwarded,via,h.admin(81,cmd),h.admin(0,cmd,55),h.pm(33,100,"",cmd)])
      assert.equal(await h.send(m),200);
  }
  for(const arg of ["0","-1","1.5","30 extra","525601","99999999999","abc"])
    await h.send(h.admin(0,"/pause "+arg));
  assert.equal(h.stubCalls,0);
  h.roles.delete(44);
  await h.send(h.admin(1,"/pause",44));
  assert.equal(h.db.service.until,undefined);
  assert.equal(h.count("sendMessage"),0);
  await h.send(h.admin(0,"/pause"));
  await h.send(h.admin(0,"/resume",44));
  assert.equal(h.db.service.until,-1);
  assert.equal(h.count("sendMessage"),1);
});

test("indefinite pause survives restarts and midnight; both directions stop, moderation stays available",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  await h.send(h.admin(0,"/pause"));
  h.advance(2*DAY);h.restart();
  await h.send(h.admin(1,"/status"));
  assert.match(h.calls.at(-1).text,/无限期/);
  await h.send(h.admin(81,"reply"));
  await h.send(h.pm(11,1));
  const notice=await h.lastResponse.json();
  assert.equal(notice.method,"sendMessage");
  assert.equal(notice.chat_id,11);
  assert.match(notice.text,/暂时停止服务/);
  assert.equal(h.lastResponse.headers.get("X-Pause-Wait"),null);
  const n=h.stubCalls;
  for(let i=2;i<20;i++) await h.send(h.pm(11,i));
  assert.equal(h.stubCalls,n+18); // Every distinct update consults the singleton.
  h.advance(4000);await h.send(h.pm(11,20));
  assert.equal(await h.lastResponse.text(),"OK");
  await h.send(h.admin(82,"/ban"));
  await h.send(h.pm(12,1));
  assert.equal(await h.lastResponse.text(),"OK");
  await h.send(h.admin(0,"/usage"));
  assert.match(h.calls.at(-1).text,/TPChatbot/);
  assert.equal(h.count("copyMessage")+h.count("forwardMessage"),0);
  assert.equal(h.db.next(),undefined);
  await h.send(h.admin(0,"/resume"));
  assert.match(h.calls.at(-1).text,/已开启/);
  await h.send(h.pm(11,21));
  await h.send(h.admin(81,"new reply"));
  assert.equal(h.count("copyMessage"),1);
  assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.db.user(11).verified,"trusted");
  assert.equal(h.db.user(12).ban,true);
});

test("timed pause expires without an alarm; no delayed updates cross the boundary",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  await h.send(h.admin(1,"/pause 30"));
  assert.match(h.calls.at(-1).text,/30 分钟.*北京时间/);
  const late=h.pm(11,1),reply=h.admin(81,"delayed");
  late.message.date=reply.message.date=h.now()/1000;
  h.advance(1799500);h.restart();
  await h.send(h.admin(0,"/status"));
  assert.match(h.calls.at(-1).text,/1 分钟/);
  await h.send(h.pm(11,2));
  assert.equal(await h.ctx.storage.getAlarm(),null);
  h.advance(500);
  await h.send(late);await h.send(reply);
  assert.equal(h.count("copyMessage")+h.count("forwardMessage"),0);
  const fresh=h.pm(11,3);fresh.message.date=h.now()/1000;
  await h.send(fresh);
  assert.equal(h.count("forwardMessage"),1);
  await h.send(h.admin(1,"/status"));
  assert.match(h.calls.at(-1).text,/已开启/);
});

test("pause invalidates pending verification, answers, albums and delivery retries across resume",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  await h.send(h.pm(12,1));
  const challenge=h.db.user(12).challenge;
  h.override=m=>m==="forwardMessage"?{retry:10}:null;
  await h.send(h.pm(11,1));await h.send(h.pm(11,2,"album"));
  await h.send(h.admin(81,"image",33,"reply-album"));
  await h.send(h.admin(0,"/pause 30"));
  await h.send(h.answer(12,challenge));
  assert.equal((await h.lastResponse.json()).method,"answerCallbackQuery");
  await h.send(h.pm(13,1));
  assert.equal(h.db.user(13),undefined);
  await h.send(h.admin(0,"/resume"));
  h.override=undefined;
  h.advance(11000);h.restart();await h.pump();
  await h.send(h.answer(12,challenge));
  assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.count("copyMessage")+h.count("createForumTopic"),0);
  assert.deepEqual(h.db.user(11).albums,{});
  await h.send(h.pm(12,2));
  await h.send(h.answer(12,h.db.user(12).challenge));
  assert.equal(h.count("createForumTopic"),1);
  assert.equal(h.calls.filter(c=>c.method==="forwardMessage").at(-1).message_id,2);
});

test("stale and retried controls cannot roll back a newer decision or extend the timer",async()=>{
  const h=rig();
  h.override=m=>m==="sendMessage"?{retry:5}:null;
  await h.send(h.admin(0,"/pause 30"));
  const until=h.db.service.until;
  h.advance(5000);h.override=undefined;h.restart();await h.pump();
  assert.equal(h.db.service.until,until);
  h.override=m=>m==="getChatMember"?{retry:5}:null;
  await h.send(h.admin(0,"/resume"));
  h.override=undefined;await h.send(h.admin(0,"/pause",44));
  h.advance(5000);await h.pump();
  assert.equal(h.db.service.until,-1);
});

test("control reserve still checks roles at ingress limit and obeys hard budgets",async()=>{
  const h=rig();
  h.db.tx(m=>m.received=2000);
  assert.equal(await h.send(h.pm(11,1)),503);
  assert.equal(await h.send(h.admin(0,"/pause")),200);
  assert.equal(h.count("getChatMember"),1);
  assert.equal(h.db.service.until,-1);
  assert.equal(await h.send(h.pm(11,2)),200);
  assert.equal(await h.lastResponse.text(),"OK");
  h.db.tx(m=>m.api=8000);
  assert.equal(await h.send(h.admin(0,"/resume")),503);
  assert.equal(h.db.service.until,-1);
});

test("pause notices stop at the daily cap and do not enqueue or store messages",async()=>{
  const h=rig();
  await h.send(h.admin(0,"/pause"));
  h.db.tx(m=>m.pauseNotices=299);
  await h.send(h.pm(11,1));
  assert.equal((await h.lastResponse.json()).method,"sendMessage");
  await h.send(h.pm(12,1));
  assert.equal(await h.lastResponse.text(),"OK");
  assert.equal(h.db.next(),undefined);
  assert.equal(h.db.run("SELECT count(*) AS n FROM seen").n,1);
  assert.equal(h.db.run("SELECT count(*) AS n FROM users").n,0);
});

test("all protective commands share one overflow pool; normal commands use ordinary budget first",async()=>{
  const h=rig();h.seed(11,81);
  const usage=()=>JSON.parse(h.db.run("SELECT usage FROM config").usage);
  await h.send(h.admin(0,"/status"));
  assert.equal(usage().reserved,0);
  h.db.tx(m=>m.received=2000);
  assert.equal(await h.request(h.pm(11,1)),503);
  for(const [thread,cmd] of [[81,"/ban"],[81,"/close"],[0,"/pause"],[0,"/resume"],[0,"/usage"],[0,"/status"],[0,"/cleanup"],[0,"/recover 999"]])
    assert.equal(await h.send(h.admin(thread,cmd)),200);
  assert.equal(usage().reserved,8);
  assert.ok(h.db.user(11).ban && h.db.user(11).closed);
  assert.equal(await h.send(h.admin(81,"/trust")),503);
  assert.equal(await h.send(h.admin(81,"/unban")),503);
  h.roles.delete(44);
  await h.send(h.admin(0,"/pause",44));
  assert.notEqual(h.db.service.until,-1);
  h.db.tx(m=>m.reserved=60);
  const n=h.count("getChatMember");
  assert.equal(await h.send(h.admin(0,"/pause")),503);
  assert.equal(h.count("getChatMember"),n);
  h.advance(DAY);h.restart();
  await h.send(h.admin(0,"/pause"));
  assert.equal(h.db.service.until,-1);
  assert.equal(usage().reserved,0);
});

test("priority pause cancels queued work but keeps ambiguous topic creation locked for recovery",async()=>{
  const h=rig();h.seed(11,81);
  h.db.tx(()=>{
    h.db.push({type:"send",uid:11,actor:0,thread:81,epoch:1,ids:[1]});
    h.db.save({uid:12,thread:null,verified:"trusted",epoch:1,albums:{},pending:[{mid:2}],creating:"ticket"});
    h.db.push({type:"create",uid:12,ticket:"ticket"});
    h.db.run("UPDATE tasks SET phase='sending' WHERE id=2");
  });
  await h.send(h.admin(0,"/pause"));
  assert.equal(h.count("forwardMessage"),0);
  assert.ok(h.db.user(12).blockedUntil>h.now());
  await h.send(h.admin(0,"/resume"));
  await h.send(h.pm(12,3));
  assert.equal(h.count("createForumTopic"),0);
  await h.send(h.admin(0,"/recover 2"));
  assert.equal(h.db.user(12).creating,undefined);
});

test("manual resume notifies ambiguous same-second senders; other isolates never swallow fresh messages",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  const other={...h.env};
  const sendOther=async msg=>{
    msg.message.date=Math.floor(h.now()/1000);
    const r=await webhook(new Request("https://test.invalid/webhook",{method:"POST",
      headers:{"content-type":"application/json","X-Telegram-Bot-Api-Secret-Token":other.WEBHOOK_SECRET},
      body:JSON.stringify(msg)}),other);
    await h.pump();return r;
  };
  await h.send(h.admin(0,"/pause"));
  await sendOther(h.pm(11,1));h.advance(1234);
  await h.send(h.admin(0,"/resume"));h.advance(300);
  const response=await sendOther(h.pm(11,2));
  assert.match((await response.json()).text,/恢复.*重发/);
  await sendOther(h.admin(81,"same second"));
  assert.match(h.calls.at(-1).text,/恢复.*重发/);
  assert.equal(h.count("copyMessage")+h.count("forwardMessage"),0);
  h.advance(500);
  const next=h.pm(11,3);await sendOther(next);await sendOther(next);
  await sendOther(h.admin(81,"new"));
  assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.count("copyMessage"),1);
});
test("fractional timed pause resumes at the next whole second with no replay",async()=>{
  const h=rig();h.seed(11,81);h.advance(250);
  await h.send(h.admin(0,"/pause 1"));
  assert.equal(h.db.service.until%1000,0);
  const old=h.pm(11,1);old.message.date=h.db.service.until/1000-1;
  h.advance(60750);h.restart();
  const fresh=h.pm(11,2);fresh.message.date=h.now()/1000;
  await h.send(old);await h.send(fresh);
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id),[2]);
});
test("failed and ambiguous topic changes stay closed and notify General",async()=>{
  for(const failure of [{ok:false},{unknown:true},{ok:true,result:false}]) {
    const h=rig();h.seed(11,81);
    h.override=m=>m.endsWith("ForumTopic")?failure:null;
    for(const cmd of ["/close","/open"]) {
      await h.send(h.admin(81,cmd));
      assert.ok(h.db.user(11).closed);
      assert.match(h.calls.at(-1).text,/未确认/);
      assert.equal(h.calls.at(-1).message_thread_id,undefined);
    }
    await h.send(h.pm(11,1));await h.send(h.admin(81,"reply"));
    assert.equal(h.count("copyMessage")+h.count("forwardMessage"),0);
    h.override=undefined;await h.send(h.admin(81,"/open"));
    assert.equal(h.db.user(11).closed,false);
  }
});
test("topic reopen stays closed while retrying; newer close supersedes stale open after restart",async()=>{
  const h=rig();h.seed(11,81);
  await h.send(h.admin(81,"/close"));
  h.override=m=>m==="reopenForumTopic"?{retry:10}:null;
  await h.send(h.admin(81,"/open"));assert.ok(h.db.user(11).closed);
  h.override=undefined;await h.send(h.admin(81,"/close"));h.advance(10000);h.restart();await h.pump();
  assert.ok(h.db.user(11).closed);
  assert.equal(h.count("reopenForumTopic"),1);
});
test("cold status reads actual daily limits, pending queue and next reset",async()=>{
  const h=rig();h.db.tx(m=>m.received=2000);h.restart();
  await h.send(h.admin(0,"/status"));
  const text=h.calls.at(-1).text;
  for(const term of ["实际接收","业务更新","08:00","2000","待处理","预留"]) assert.ok(text.includes(term),term);
  assert.equal(await h.send(h.pm(11,1)),503);
});
test("storage pressure runs bounded GC on rejected intake even when idle; status and cleanup still work",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);
  await h.send(h.pm(11,1));h.seed(12,82);h.advance(31*DAY);h.restart();
  h.ctx.storage.sql.databaseSize=256*1024*1024+1;
  assert.equal(await h.request(h.pm(11,2)),503);
  assert.equal(h.db.user(11),undefined);
  assert.equal(h.db.lookup(82),12);
  assert.equal(await h.send(h.admin(0,"/status")),200);
  assert.match(h.calls.at(-1).text,/存储/);
  assert.equal(await h.send(h.admin(0,"/cleanup")),200);
  assert.match(h.calls.at(-1).text,/清理.*存储/);
  assert.equal(h.count("sendChatAction"),0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
  h.ctx.storage.sql.databaseSize=200*1024*1024;h.advance(6000);
  assert.equal(await h.send(h.pm(12,3)),200);
  assert.equal(h.count("forwardMessage"),1);
});
test("GC skips linked rows with the thread index and protects bans, trust and uncertain topics",()=>{
  const h=rig();
  h.db.tx(()=>{
    for(let uid=1;uid<=150;uid++){
      const thread=uid<=100?uid+100:null;
      h.db.save({uid,thread,pending:[],albums:{},epoch:1,verified:uid===102?"trusted":0,
        ban:uid===101,creating:uid===103?"pending":undefined,closed:uid===104});
    }
  });
  h.advance(31*DAY);h.db.collect();
  for(const id of [1,100,101,102,103,104]) assert.ok(h.db.user(id));
  assert.equal(h.db.user(105),undefined);
  assert.ok(h.db.user(150));
  const stats=JSON.parse(h.db.run("SELECT usage FROM config").usage).gcStats;
  assert.equal(stats.removed,24);
  h.advance(300000);h.db.collect();
  assert.equal(h.db.user(150),undefined);
});
test("pre-verification album overflow warns once with the number kept",async()=>{
  const h=rig();
  for(let i=1;i<=10;i++)await h.send(h.pm(11,i,"pics"));
  const messages=h.calls.filter(c=>c.method==="sendMessage"&&!c.reply_markup);
  assert.equal(messages.length,1);
  assert.match(messages[0].text,/相册.*5.*补发/);
  await h.send(h.answer(11,h.db.user(11).challenge));h.advance(3000);await h.pump();
  assert.deepEqual(h.calls.find(c=>c.method==="forwardMessages").message_ids,[1,2,3,4,5]);
});

test("status reports global throttling and SQL admission pressure after restart",async()=>{
  const h=rig();h.db.tx(m=>{m.buckets={global:{value:0,stamp:h.now()}};});
  await h.send(h.admin(0,"/status"));
  assert.match(h.calls.at(-1).text,/全局限流/);
  h.db.tx(m=>m.write=60000);
  h.restart();h.advance(1000);await h.send(h.admin(0,"/status"));
  assert.match(h.calls.at(-1).text,/SQL 写入.*[\s\S]*08:00/);
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).reserved,2);
});
test("maintenance reserve is deduplicated, survives restart and never overrides absolute budget",async()=>{
  const h=rig();h.db.tx(m=>m.received=2000);
  const x=h.admin(0,"/status");
  h.override=m=>m==="sendMessage"?{retry:5}:null;
  await h.send(x);h.override=undefined;
  h.restart();h.advance(5000);await h.pump();
  await h.send({...x,update_id:900});
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).reserved,1);
  h.db.tx(m=>m.write=78000);
  assert.equal(await h.send(h.admin(0,"/pause")),503);
  assert.equal(h.db.service.until,undefined);
});
test("topic retry exhaustion, crash and role revocation never enable forwarding",async()=>{
  for(const mode of ["exhausted","crash","revoked"]) {
    const h=rig();h.seed(11,81);
    await h.send(h.admin(81,"/close"));
    h.override=m=>m==="reopenForumTopic"?{retry:mode==="exhausted"?3700:2}:null;
    await h.send(h.admin(81,"/open"));
    if(mode==="crash") h.raw.exec("UPDATE tasks SET phase='sending' WHERE due IS NOT NULL");
    if(mode==="revoked") h.roles.delete(33);
    h.advance(2500);h.restart();await h.pump();
    assert.ok(h.db.user(11).closed);
    assert.equal(h.count("reopenForumTopic"),1);
    assert.match(h.calls.at(-1).text,/未确认/);
  }
});
test("pressure cleanup with no progress backs off across cold starts, without alarms",async()=>{
  const h=rig();h.ctx.storage.sql.databaseSize=257*1024*1024;
  assert.equal(await h.send(h.pm(11,1)),503);
  const stats=()=>JSON.parse(h.db.run("SELECT usage FROM config").usage).gcStats;
  const at=stats().at;
  h.advance(60000);h.restart();
  assert.equal((await h.bot.accept({type:"private",uid:11,mid:2,update:2})).status,503);
  assert.equal(stats().at,at);
  assert.equal(await h.ctx.storage.getAlarm(),null);
  h.advance(840000);
  assert.equal((await h.bot.accept({type:"private",uid:11,mid:3,update:3})).status,503);
  assert.ok(stats().at>at);
});
test("unlinked sweep uses the existing thread index without a temporary sort",()=>{
  const h=rig();
  const plan=h.raw.prepare("EXPLAIN QUERY PLAN SELECT uid,data FROM users WHERE thread IS NULL AND uid>? ORDER BY uid LIMIT ?").all(0,48);
  assert.ok(plan.some(r=>r.detail.includes("USING INDEX") && r.detail.includes("thread")));
  assert.ok(!plan.some(r=>r.detail.includes("TEMP B-TREE")));
});

test("same-day upgrade combines the old counters exactly once, including after restart",async()=>{
  const h=rig();
  h.db.tx(m=>{delete m.reserved;m.controls=45;m.resumes=8;m.received=2000;});
  await h.send(h.admin(0,"/status"));
  assert.match(h.calls.at(-1).text,/54 \/ 60/);
  h.restart();
  await h.send(h.admin(0,"/status",44));
  assert.match(h.calls.at(-1).text,/55 \/ 60/);
  const m=JSON.parse(h.db.run("SELECT usage FROM config").usage);
  assert.equal(m.controls,undefined);assert.equal(m.resumes,undefined);
});
test("only authorized cleanup runs a pressure batch; status stays accessible if collection fails",async()=>{
  const h=rig();h.ctx.storage.sql.databaseSize=257*1024*1024;
  let runs=0;
  h.db.collect=()=>{runs++;throw Error("injected");};
  h.roles.delete(44);
  await h.send(h.admin(0,"/cleanup",44));assert.equal(runs,0);
  await h.send(h.admin(0,"/cleanup"));
  assert.equal(runs,1);
  assert.match(h.calls.at(-1).text,/清理失败/);
  await h.send(h.admin(0,"/status"));
  assert.match(h.calls.at(-1).text,/实际接收.*存储/);
  assert.equal(runs,1);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("a pressure cleanup command reclaims at most one batch, including on cold start",async()=>{
  const h=rig();
  h.db.tx(()=>{
    for(let uid=1;uid<=60;uid++) h.db.save({uid,thread:null,epoch:1,albums:{},pending:[]});
  });
  h.advance(31*DAY);h.restart();h.ctx.storage.sql.databaseSize=257*1024*1024;
  await h.send(h.admin(0,"/cleanup"));
  assert.equal(h.db.run("SELECT COUNT(*) AS n FROM users").n,36);
  assert.match(h.calls.at(-1).text,/移除 24 条/);
});
test("mixed messages report only the buffered items in the current album",async()=>{
  const h=rig();
  await h.send(h.pm(11,1));h.advance(2000);await h.send(h.pm(11,2));h.advance(2000);
  for(let i=3;i<=8;i++) await h.send(h.pm(11,i,"mixed"));
  assert.match(h.calls.at(-1).text,/本相册已暂存 3 项/);
});

test("late confirmation retry cannot announce an obsolete topic state",async()=>{
  const h=rig();h.seed(11,81);
  h.override=m=>m==="sendMessage"?{retry:10}:null;
  await h.send(h.admin(81,"/close"));
  h.override=undefined;await h.send(h.admin(81,"/open"));
  h.restart();h.advance(10000);await h.pump();
  assert.equal(h.count("sendMessage"),2);
  assert.match(h.calls.at(-1).text,/已确认开启/);
  assert.equal(h.db.user(11).closed,false);
});
test("ordinary traffic and trust grants cannot borrow from reserved queue slots",async()=>{
  const h=rig();h.seed(11,81);
  h.db.tx(()=>{for(let i=0;i<256;i++) h.db.push({type:"notice",chat:11,text:"test"},5000);});
  assert.equal(await h.send(h.admin(81,"/trust")),503);
  assert.equal(await h.send(h.admin(81,"/ban")),200);
  assert.ok(h.db.user(11).ban);
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).reserved,1);
});

function stopRig(base=origin) {
  const h=rig();
  h.url=base+"/webhook";
  h.override=(method,b)=>{
    const special=h.intercept?.(method,b);
    if(special) return special;
    if(method==="getWebhookInfo") return {ok:true,result:{url:h.url}};
    if(method==="deleteWebhook") {h.url="";return {ok:true,result:true};}
    if(method==="setWebhook") {h.url=b.url;return {ok:true,result:true};}
  };
  h.post=async data=>{const status=await h.request(data,{origin:base});await h.pump();return status;};
  h.ask=async(cmd="/shutdown")=>{
    await h.post(h.admin(0,cmd));
    const message=h.calls.filter(c=>c.method==="sendMessage"&&c.chat_id===33).at(-1);
    assert.ok(message?.text.includes(cmd.startsWith("/migrate")?"更换机器人确认":"完全停服确认"));
    const [[copy],[yes,no]]=message.reply_markup.inline_keyboard;
    const path=message.text.match(/\/restore\/[0-9a-f]{32}/)[0];
    const mid=JSON.parse(h.db.run("SELECT usage FROM config").usage).shutdownRequest.mid;
    const callback=(data= yes.callback_data,uid=33)=>{
      const q=h.answer(uid,{mid,token:"0".repeat(32),correct:0});
      q.callback_query.message.has_protected_content=true;
      q.callback_query.message.from.id=Number(h.env.BOT_TOKEN.split(":")[0]);
      q.callback_query.data=data;return q;
    };
    return {path,move:message.text.match(/\/migrate\/[0-9a-f]{32}/)?.[0],code:copy.copy_text.text,callback,yes:yes.callback_data,no:no.callback_data};
  };
  h.stop=async cmd=>{const prompt=await h.ask(cmd);await h.post(prompt.callback());return prompt;};
  return h;
}
function restoreRequest(h,prompt,opts={}) {
  const path=opts.path??prompt.path, base=opts.base??origin;
  const time=String(opts.time??Date.now());
  const proof=createHmac("sha256",opts.code??prompt.code).update("tpchatbot:restore:v1|"+
    path.split("/").at(-1)+"|"+base+"/webhook|"+time).digest("hex");
  return webhook(new Request(base+path,{method:"POST",headers:{
    Origin:opts.origin??base,"X-Setup-Time":time,"X-Setup-Proof":proof},body:opts.body}),h.env);
}
test("shutdown requires a direct General command and private, same-actor confirmation",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const fwd=h.admin(0,"/shutdown");fwd.message.forward_origin={};
  for(const bad of [h.admin(81,"/shutdown"),h.admin(0,"/shutdown",99),h.pm(33,42,"","/shutdown"),
    fwd,h.admin(0,"/shutdown confirm")]) await h.post(bad);
  assert.equal(h.stubCalls,0);
  const p=await h.ask();
  assert.equal(h.count("deleteWebhook"),0);
  assert.match(p.code,/^[a-f0-9]{32}$/);
  assert.ok(!h.calls.some(c=>c.chat_id<0 && (c.text?.includes(p.code)||c.text?.includes(p.path))));
  assert.ok(!h.db.run("SELECT usage FROM config").usage.includes(p.code));
  const wrong=p.callback();wrong.callback_query.message.message_id++;
  const other=p.callback();other.callback_query.message.from.id=123;
  const group=p.callback();group.callback_query.message.chat={type:"supergroup",id:-100123};
  for(const bad of [wrong,other,group,p.callback(p.yes,44),p.callback("sd:y:"+"0".repeat(32))])
    await h.post(bad);
  assert.equal(h.count("deleteWebhook"),0);
  await h.post(p.callback(p.no));await h.post(p.callback());
  assert.equal(h.count("deleteWebhook"),0);
  const old=await h.ask();h.advance(60001);await h.post(old.callback());
  assert.equal(h.count("deleteWebhook"),0);
  const next=await h.ask();h.roles.delete(33);await h.post(next.callback());
  assert.equal(h.count("deleteWebhook"),0);
});
test("no confirmed private delivery or changed webhook means no shutdown",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.intercept=(m,b)=>m==="sendMessage" && b.chat_id===33?{ok:false}:null;
  await h.post(h.admin(0,"/shutdown"));
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).shutdownRequest,undefined);
  h.intercept=null;
  const old=await h.ask(),latest=await h.ask();
  await h.post(old.callback());assert.equal(h.count("deleteWebhook"),0);
  h.url="https://other.example.org/webhook";
  await h.post(latest.callback());
  assert.equal(h.count("deleteWebhook"),0);
  assert.equal(h.db.service.offline,undefined);
});
test("shutdown persists, invalidates queued albums, keeps users and disables resume and installation",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.seed(11,81);h.seed(12,82);await h.post(h.admin(82,"/ban"));
  await h.post(h.pm(11,1,"album"));
  await h.post(h.pm(13,1));
  const old=h.db.user(13).challenge;
  const p=await h.ask();h.restart();const yes=p.callback();
  await h.post(yes);await h.post(yes);
  assert.equal(h.count("deleteWebhook"),1);
  assert.equal(h.calls.find(c=>c.method==="deleteWebhook").drop_pending_updates,true);
  assert.equal(h.db.service.offline.phase,"stopped");
  assert.equal(h.url,"");assert.equal(h.db.next(),undefined);
  assert.equal(await h.ctx.storage.getAlarm(),null);
  assert.equal(h.db.user(11).thread,81);assert.equal(h.db.user(11).verified,"trusted");
  assert.equal(h.db.user(12).ban,true);
  assert.equal(h.db.user(13).challenge,undefined);
  h.restart();h.advance(DAY);const n=h.calls.length;
  await h.post(h.admin(0,"/resume"));await h.post(h.pm(11,2));await h.post(h.answer(13,old));
  await h.bot.drain();assert.equal(h.calls.length,n);
  assert.equal((await setupRequest(h.env)).status,404);
  assert.equal((await webhook(new Request(origin+"/"),h.env)).status,404);
  delete h.env.SETUP_SECRET;h.env.DISABLE_WEBHOOK_SETUP="yes";
  assert.equal((await restoreRequest(h,p)).status,200);
  assert.equal(h.url,origin+"/webhook");assert.equal(h.db.service.offline,undefined);
  assert.deepEqual(h.calls.find(c=>c.method==="setWebhook").drop_pending_updates,true);
  h.restart();h.advance(1000);
  assert.equal((await restoreRequest(h,p)).status,404);
  await h.post(h.pm(11,3));await h.post(h.pm(12,3));
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id),[3]);
  assert.equal(h.count("setWebhook"),1);
});
test("restore page binds proof to operation, time, URL and exact shutdown and never transmits the code",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.stop(),n=h.stubCalls;
  const res=await webhook(new Request(origin+p.path),h.env);
  assert.equal(res.status,200);
  const html=await res.text();
  assert.ok(!html.includes(p.code)&&!html.includes(h.env.WEBHOOK_SECRET));
  assert.match(html,/丢弃停服期间/);
  for(const opts of [{code:h.env.SETUP_SECRET},{code:"0".repeat(32)},{time:h.now()-60001},
    {origin:"https://wrong.invalid"},{body:"data"},{base:"https://other.example.workers.dev"}])
    assert.equal((await restoreRequest(h,p,opts)).status,403);
  assert.equal(h.stubCalls,n);
  const nodes={target:{textContent:origin+"/webhook"},register:{},secret:{value:p.code},result:{}};
  const browserFetch=async(path,init)=>{
    assert.equal(path,p.path);
    assert.ok(!JSON.stringify(init).includes(p.code));
    return webhook(new Request(origin+path,{...init,headers:{...init.headers,Origin:origin}}),h.env);
  };
  runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1],
    {document:{getElementById:id=>nodes[id]},crypto:globalThis.crypto,TextEncoder,fetch:browserFetch});
  await Promise.all([nodes.register.onclick(),nodes.register.onclick()]);
  assert.equal(nodes.secret.value,"");assert.equal(nodes.register.textContent,"已恢复服务");
  assert.equal(h.count("setWebhook"),1);
});
test("shutdown and restore survive unknown delete, failed registration, concurrent posts and mismatch",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.intercept=m=>m==="deleteWebhook"?{unknown:true}:null;
  const p=await h.stop();
  assert.equal(h.db.service.offline.phase,"uncertain");
  assert.match(h.calls.at(-1).text,/未能确认/);
  h.intercept=m=>m==="setWebhook"?{retry:90}:null;
  const now=h.now();
  assert.equal((await restoreRequest(h,p)).status,429);
  h.restart();h.advance(61000);assert.equal((await restoreRequest(h,p)).status,429);
  h.advance(30000);h.intercept=null;
  const results=await Promise.all(Array.from({length:4},()=>restoreRequest(h,p)));
  assert.equal(results.filter(r=>r.status===200).length,1);
  assert.equal(h.count("setWebhook"),2);
  assert.equal((await restoreRequest(h,p,{time:now})).status,403);
  const newer=await h.stop();
  assert.equal((await restoreRequest(h,p)).status,404);
  h.url="https://other.example.org/webhook";
  assert.equal((await restoreRequest(h,newer)).status,409);
  assert.ok(h.db.service.offline);
});
test("removed admin cannot restore, owner needs a new unused installation key",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.stop();h.roles.delete(33);
  assert.equal((await restoreRequest(h,p)).status,403);h.advance(61000);
  const owner={path:"/restore/owner",code:h.env.SETUP_SECRET};
  assert.equal((await restoreRequest(h,owner)).status,404);
  h.env.SETUP_SECRET=owner.code="d".repeat(32);
  const restored=await restoreRequest(h,owner);
  assert.equal(restored.status,200);
  assert.match(await restored.text(),/删除 SETUP_SECRET/);
  h.restart();
  assert.equal((await restoreRequest(h,owner)).status,404);
  assert.equal((await setupRequest(h.env)).status,404);
  delete h.env.SETUP_SECRET;
  h.restart();
  const before=h.stubCalls;
  assert.equal((await restoreRequest(h,owner)).status,404);
  assert.equal(h.stubCalls,before);
  assert.equal(h.count("setWebhook"),1);
});
test("restoration credentials cannot cross shutdowns, including after key rotation and restart",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  delete h.env.SETUP_SECRET;
  const first=await h.stop();
  assert.equal((await restoreRequest(h,first)).status,200);
  h.advance(DAY);h.restart();
  const second=await h.stop();
  assert.equal((await restoreRequest(h,first)).status,404);
  assert.equal((await restoreRequest(h,second,{code:first.code})).status,403);
  h.env.WEBHOOK_SECRET="a".repeat(32);
  h.restart();
  assert.equal((await restoreRequest(h,second)).status,403);
  const owner={path:"/restore/owner",code:"d".repeat(32)};
  h.env.SETUP_SECRET=owner.code;
  assert.equal((await restoreRequest(h,owner)).status,200);
  delete h.env.SETUP_SECRET;
  h.advance(DAY);h.restart();
  const third=await h.stop();
  h.env.SETUP_SECRET=owner.code;
  h.restart();
  assert.equal((await restoreRequest(h,owner)).status,404);
  assert.ok(h.db.service.offline);
  assert.equal(h.count("setWebhook"),2);
  delete h.env.SETUP_SECRET;
  assert.equal((await restoreRequest(h,third)).status,200);
  assert.equal(h.count("setWebhook"),3);
});
test("shutdown and confirmation share reserve limits and cannot exceed API headroom",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.db.tx(m=>m.received=2000);
  const p=await h.ask();
  h.db.tx(m=>m.api=7996);
  await h.post(p.callback());
  assert.equal(h.count("deleteWebhook"),0);
  assert.equal(h.db.service.offline,undefined);
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).reserved,2);
});

test("custom-domain restoration stays pinned, refuses unverified registration and remains recoverable",async t=>{
  const base="https://bot.example.org",h=stopRig(base);t.mock.method(Date,"now",h.now);
  h.env.WEBHOOK_ORIGIN=base;
  const p=await h.stop();
  assert.equal((await restoreRequest(h,p)).status,400);
  assert.equal((await restoreRequest(h,p,{base,time:h.now()-1000})).status,403);
  h.intercept=m=>m==="getWebhookInfo" && h.count("setWebhook")?{ok:true,result:{url:""}}:null;
  assert.equal((await restoreRequest(h,p,{base})).status,502);
  assert.ok(h.db.service.offline);
  h.intercept=null;h.restart();h.advance(61000);
  assert.equal((await restoreRequest(h,p,{base})).status,200);
  assert.equal(h.url,base+"/webhook");
});
test("interrupted stop stays locked across restarts and releases its recovery lease without alarms",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.ask();
  let fail=false;
  const sql=h.ctx.storage.sql,exec=sql.exec.bind(sql);
  sql.exec=(query,...args)=>{
    if(fail && query.startsWith("UPDATE config")) {fail=false;throw Error("commit interrupted");}
    return exec(query,...args);
  };
  h.intercept=m=>{if(m==="deleteWebhook")fail=true;};
  await h.post(p.callback());h.restart();
  assert.equal(h.db.service.offline.phase,"stopping");
  assert.equal(h.url,"");
  assert.equal(await h.ctx.storage.getAlarm(),null);
  assert.equal((await restoreRequest(h,p)).status,429);
  h.advance(61000);assert.equal((await restoreRequest(h,p)).status,200);
  assert.equal(h.count("deleteWebhook"),1);
});
test("a removed admin cannot invalidate a live private confirmation and duplicate callbacks do not delete twice",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.ask();h.roles.delete(44);
  await h.post(h.admin(0,"/shutdown",44));
  await Promise.all([h.request(p.callback(),{origin}),h.request(p.callback(),{origin})]);
  await h.pump();assert.equal(h.count("deleteWebhook"),1);
  assert.equal(h.db.service.offline.phase,"stopped");
});
test("a scheduled retry from an older shutdown prompt cannot beat a newer cancellation",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.ask();
  h.intercept=m=>m==="getChatMember"?{retry:2}:null;
  await h.post(p.callback());h.intercept=null;
  await h.post(p.callback(p.no));h.advance(2100);await h.pump();
  assert.equal(h.count("deleteWebhook"),0);
  assert.equal(h.db.service.offline,undefined);
});

function redeploy(h,id=777,hook="c",setup="d") {
  h.env.BOT_TOKEN=id+":"+"K".repeat(32);
  h.env.WEBHOOK_SECRET=hook.repeat(32);
  h.env.SETUP_SECRET=setup.repeat(32);
  h.restart();
  h.intercept=(method,b)=>{
    const block=h.block?.(method,b);
    if(block) return block;
    if(method==="getMe") return {ok:true,result:{is_bot:true,id}};
    if(method==="getChat") return {ok:true,result:{id:-100123,type:"supergroup",is_forum:true}};
    if(method==="getChatMember" && b.user_id===id)
      return {ok:true,result:{user:{id},status:"administrator",can_manage_topics:true}};
  };
}
function switchRequest(h,p,opts={}) {
  const path=opts.path??p.move, base=opts.base??origin;
  const time=String(opts.time??Date.now());
  const proof=createHmac("sha256",opts.key??h.env.SETUP_SECRET).update("tpchatbot:migrate:v1|"+
    path.split("/").at(-1)+"|"+(opts.bot??h.env.BOT_TOKEN.split(":")[0])+"|"+base+"/webhook|"+time).digest("hex");
  return webhook(new Request(base+path,{method:"POST",headers:{
    Origin:opts.origin??base,"X-Setup-Time":time,"X-Setup-Proof":proof},body:opts.body}),h.env);
}
const config=h=>JSON.parse(h.db.run("SELECT usage FROM config").usage);
test("migration requires a fresh General request, current admin and distinct private button",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const fwd=h.admin(0,"/migrate");fwd.message.forward_origin={};
  for(const bad of [fwd,h.admin(10,"/migrate"),h.admin(0,"/migrate",99),h.pm(33,4,"","/migrate"),
    h.admin(0,"/migrate 555"),h.admin(0,"/migrate 0"),h.admin(0,"/migrate 777:invalid")]) await h.post(bad);
  assert.equal(h.stubCalls,0);
  const p=await h.ask("/migrate 777");
  await h.post(p.callback(p.yes,44));
  await h.post(p.callback(p.yes.replace("mg:","sd:")));
  h.roles.delete(33);
  await h.post(p.callback());
  h.roles.add(33);
  h.advance(60001);
  await h.post(p.callback());
  const q=await h.ask("/migrate");
  await h.post(q.callback(q.no));
  await h.post(q.callback());
  assert.equal(h.count("deleteWebhook"),0);
  assert.equal(h.db.service.offline,undefined);
});
test("migration isolates old topics, trust, pending albums, challenges and update IDs but inherits bans and budgets",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.seed(11,81);h.seed(12,82);
  await h.post(h.admin(82,"/ban"));
  const old=h.pm(11,1,"album");
  await h.post(old);await h.post(h.pm(13,1));
  assert.ok(h.db.user(13).challenge);
  const p=await h.stop("/migrate 777");
  assert.equal(h.url,"");
  assert.equal(h.db.due(),undefined);
  const before=config(h);
  redeploy(h);
  const page=await webhook(new Request(origin+p.move),h.env);
  const html=await page.text();
  assert.equal(page.status,200);
  assert.match(html,/新机器人 ID 为 777/);
  for(const secret of [h.env.BOT_TOKEN,h.env.WEBHOOK_SECRET,h.env.SETUP_SECRET,p.code]) assert.ok(!html.includes(secret));
  const res=await switchRequest(h,p);
  assert.equal(res.status,200,await res.text());
  assert.equal(config(h).api,before.api+7);
  assert.equal(config(h).received,before.received);
  assert.equal(config(h).reserved,before.reserved);
  assert.equal(h.calls.find(c=>c.method==="setWebhook").drop_pending_updates,true);
  h.restart();
  assert.equal((await switchRequest(h,p)).status,404);
  assert.equal(h.db.service.generation,1);
  assert.equal(h.db.lookup(81),undefined);
  assert.equal(h.db.lookup(82),undefined);
  assert.equal(h.db.user(11).verified,0);
  assert.equal(h.db.user(13,true).challenge,undefined);
  assert.deepEqual(h.db.user(11).pending,[]);
  assert.equal(h.db.user(12).ban,true);
  assert.equal((await h.bot.accept({type:"private",uid:11,mid:5,botId:"555"})).status,403);
  assert.equal(await h.request(old,{auth:"X".repeat(42)}),403);
  h.advance(2100);
  const stale=h.pm(41,8);stale.message.date=Math.floor(h.now()/1000)-3;
  await h.post(stale);assert.equal(h.db.user(41),undefined);
  await h.post(h.admin(81,"private-sample"));await h.post(h.admin(81,"/trust"));
  assert.equal(h.count("copyMessage"),0);
  assert.equal(h.db.user(11).verified,0);
  const msg=h.pm(11,1);msg.update_id=old.update_id;
  await h.post(msg);await h.post(msg);
  const challenge=h.db.user(11).challenge;
  assert.ok(challenge);
  assert.equal(h.db.run("SELECT uid FROM retired_topics WHERE thread=81").uid,11);
  const answer=h.answer(11,challenge);answer.callback_query.message.from.id=777;
  await h.post(answer);
  assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.db.lookup(101),11);
  assert.ok(h.db.threadTaken(81));
  assert.equal(h.db.lookup(81),undefined);
  await h.post(h.admin(101,"/ban"));
  await h.post(h.admin(0,"/unban 11"));
  assert.ok(h.db.user(11).ban);
  await h.post(h.pm(12,3));assert.equal(h.db.user(12).challenge,undefined);
  h.roles.delete(44);await h.post(h.admin(0,"/unban 12",44));
  assert.ok(h.db.user(12).ban);
  await h.post(h.admin(0,"/unban 12"));
  assert.equal(h.db.user(12).ban,false);
  assert.equal(h.db.user(12).banVersion,1);
  assert.equal(h.db.user(12).unbannedSecond,Math.floor(h.now()/1000));
  h.advance(2000);await h.post(h.pm(12,4));assert.ok(h.db.user(12).challenge);
});
test("migration rejects bad signatures, origins, old secrets, swapped targets and missing privileges before registration",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.stop("/migrate 777");
  redeploy(h,778);
  assert.equal((await switchRequest(h,p)).status,409);
  redeploy(h,777,"b");
  assert.equal((await switchRequest(h,p)).status,403);
  redeploy(h);
  const n=h.stubCalls;
  for(const opts of [{key:p.code},{origin:"https://wrong.example"},{body:"bad"},{time:h.now()-61000},{bot:778}])
    assert.equal((await switchRequest(h,p,opts)).status,403);
  assert.equal(n,h.stubCalls);
  h.env.ADMIN_IDS="44";
  assert.equal((await switchRequest(h,p)).status,403);
  h.env.ADMIN_IDS="33,44";
  h.env.SUPERGROUP_ID="-100987";h.restart();
  assert.equal((await switchRequest(h,p)).status,404);
  h.env.SUPERGROUP_ID="-100123";h.restart();
  for(const method of ["getMe","getChat","getChatMember"]) {
    h.block=m=>m===method?{ok:true,result:{id:777,user:{id:777},status:"administrator"}}:null;
    assert.equal((await switchRequest(h,p)).status,403);
    h.advance(61000);
  }
  h.block=null;h.roles.delete(33);
  assert.equal((await switchRequest(h,p)).status,403);
  h.roles.add(33);h.advance(61000);h.url=origin+"/webhook";
  assert.equal((await switchRequest(h,p)).status,409);
  h.advance(DAY);
  assert.equal((await switchRequest(h,p)).status,410);
  assert.equal(h.count("setWebhook"),0);
});
test("regular shutdown and unconfirmed deletion do not authorize migration",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.stop();
  redeploy(h);
  assert.equal((await switchRequest(h,p,{path:p.path.replace("restore","migrate")})).status,404);
  const k=stopRig();k.intercept=m=>m==="deleteWebhook"?{unknown:true}:null;
  const q=await k.stop("/migrate");
  redeploy(k);
  assert.equal((await switchRequest(k,q)).status,404);
  assert.equal(k.count("getMe"),0);
});
test("old bot recovery cancels an unused migration; storage pressure blocks migration",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const original={...h.env},p=await h.stop("/migrate");
  redeploy(h);h.db.sql.databaseSize=256*1024*1024;
  assert.equal((await switchRequest(h,p)).status,503);
  h.db.sql.databaseSize=0;
  Object.assign(h.env,original);h.restart();
  assert.equal((await restoreRequest(h,p)).status,200);
  redeploy(h);
  assert.equal((await switchRequest(h,p)).status,404);
  assert.equal(h.count("getMe"),0);
});
test("concurrent migration and interrupted registration pin the same target, prohibit restore and avoid a second drop",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const original={...h.env},p=await h.stop("/migrate");
  redeploy(h);
  h.block=(m,b)=>{if(m==="setWebhook"){h.url=b.url;return {unknown:true};}};
  const both=await Promise.all([switchRequest(h,p),switchRequest(h,p)]);
  assert.deepEqual(both.map(r=>r.status).sort(),[429,502]);
  assert.equal(h.count("setWebhook"),1);
  h.advance(61000);
  Object.assign(h.env,original);h.restart();
  assert.equal((await restoreRequest(h,p)).status,404);
  redeploy(h,779);
  assert.equal((await switchRequest(h,p)).status,409);
  redeploy(h,777,"f");
  assert.equal((await switchRequest(h,p)).status,409);
  redeploy(h);h.block=null;
  assert.equal((await switchRequest(h,p)).status,200);
  assert.deepEqual(h.calls.filter(c=>c.method==="setWebhook").map(c=>c.drop_pending_updates),[true,false]);
  assert.equal((await switchRequest(h,p)).status,404);
});

test("custom domain migration page signs locally, sends no secrets and works once across cold starts",async t=>{
  const base="https://bot.example.org",h=stopRig(base);t.mock.method(Date,"now",h.now);
  h.env.WEBHOOK_ORIGIN=base;
  const p=await h.stop("/migrate 777");
  redeploy(h);
  const before=h.stubCalls;
  assert.equal((await switchRequest(h,p)).status,400);
  const html=await (await webhook(new Request(base+p.move),h.env)).text();
  assert.equal(h.stubCalls,before);
  const nodes={target:{textContent:base+"/webhook"},register:{},secret:{value:h.env.SETUP_SECRET},result:{}};
  const browserFetch=async(path,init)=>{
    assert.equal(path,p.move);
    for(const key of [h.env.SETUP_SECRET,h.env.BOT_TOKEN,h.env.WEBHOOK_SECRET,p.code])
      assert.ok(!JSON.stringify(init).includes(key));
    return webhook(new Request(base+path,{...init,headers:{...init.headers,Origin:base}}),h.env);
  };
  runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]+?)<\/script>/)[1],
    {document:{getElementById:id=>nodes[id]},crypto:globalThis.crypto,TextEncoder,fetch:browserFetch});
  await Promise.all([nodes.register.onclick(),nodes.register.onclick()]);
  assert.equal(nodes.secret.value,"");
  assert.equal(nodes.register.textContent,"已更换机器人");
  h.restart();
  assert.equal((await switchRequest(h,p,{base})).status,404);
  assert.equal(h.count("setWebhook"),1);
  assert.equal(h.url,base+"/webhook");
});
test("an ambiguous registration of the old bot cancels migration before external I/O",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const p=await h.stop("/migrate");
  h.intercept=method=>method==="setWebhook"?{unknown:true}:null;
  assert.equal((await restoreRequest(h,p)).status,502);
  h.advance(61000);
  redeploy(h);
  assert.equal((await switchRequest(h,p)).status,404);
  assert.equal(h.count("getMe"),0);
});
test("registration rollback on SQLite failure keeps bans and scope, allows safe retry and a second migration",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.seed(12,82);await h.post(h.admin(82,"/ban"));
  const p=await h.stop("/migrate 777");
  redeploy(h);
  h.raw.exec("CREATE TRIGGER fail_switch BEFORE UPDATE OF scope ON config BEGIN SELECT RAISE(ABORT,'busy'); END");
  assert.equal((await switchRequest(h,p)).status,502);
  assert.equal(h.db.run("SELECT scope FROM config").scope,"555:-100123:fresh");
  assert.equal(h.db.run("SELECT 1 FROM used_setup_keys"),undefined);
  h.raw.exec("DROP TRIGGER fail_switch");
  h.advance(61000);h.restart();
  assert.equal((await switchRequest(h,p)).status,200);
  assert.ok(h.db.user(12).ban);
  h.advance(2000);h.seed(11,91);
  const q=await h.stop("/migrate 888");
  redeploy(h,888,"f","b");
  assert.equal((await switchRequest(h,q)).status,404);
  redeploy(h,888,"f","a");
  assert.equal((await switchRequest(h,q)).status,200);
  assert.equal(h.db.service.generation,2);
  assert.ok(h.db.user(12).ban);
  assert.equal(h.db.lookup(91),undefined);
  assert.equal(h.db.user(11).verified,0);
  assert.equal((await switchRequest(h,p)).status,404);
});
test("migration enforces retry_after and daily API budget without accepting a direct token swap",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  const original={...h.env};
  redeploy(h);
  assert.equal(await h.request(h.pm(11,1)),503);
  assert.equal(h.count("setWebhook"),0);
  Object.assign(h.env,original);h.restart();
  const p=await h.stop("/migrate 777");
  redeploy(h);
  h.block=m=>m==="setWebhook"?{retry:120}:null;
  assert.equal((await switchRequest(h,p)).status,502);
  h.restart();h.advance(61000);
  assert.equal((await switchRequest(h,p)).status,429);
  h.advance(61000);h.block=null;
  const m=config(h);m.api=7994;
  h.db.run("UPDATE config SET usage=?",JSON.stringify(m));
  assert.equal((await switchRequest(h,p)).status,503);
  assert.equal(h.count("setWebhook"),1);
});

function probe(h,cmd="/diagnose",uid=33) {
  const x=h.pm(uid,1000+h.stubCalls,"",cmd);
  x.message.date=Math.floor(h.now()/1000);
  return x;
}
test("preflight rejects malformed settings only after proof without a storage visit",async()=>{
  for(const [name,issue] of [["SUPERGROUP_ID","E101"],["ADMIN_IDS","E107"]]) {
    const h=rig();h.env[name]="bad";
    const page=await webhook(new Request(origin),h.env);
    assert.equal(page.status,200);
    assert.ok(!(await page.text()).includes(issue));
    assert.equal((await setupRequest(h.env,{secret:"a".repeat(32)})).status,403);
    const res=await setupRequest(h.env);
    assert.equal(res.status,400);assert.match(await res.text(),new RegExp(issue));
    assert.equal(h.stubCalls,0);
  }
});
test("all Telegram preflight failures block registration, consume proof and leave no secret or raw error",async()=>{
  for(const [method,answer,code] of [
    ["getMe",{issue:"E110"},"E110"],
    ["getMe",{ok:true,result:{id:666,is_bot:true}},"E109"],
    ["getChat",{ok:true,result:{id:-100999}},"E102"],
    ["getChat",{issue:"E103"},"E103"],
    ["getChat",{ok:true,result:{id:-100123,type:"channel"}},"E104"],
    ["getChat",{ok:true,result:{id:-100123,type:"supergroup"}},"E105"],
    ["getChatMember",{ok:true,result:{user:{id:555},status:"administrator"}},"E106"],
    ["getChatAdministrators",{ok:true,result:[{user:{id:33},status:"creator"}]},"E107"],
    ["getChat",{issue:"E108"},"E108"],["getChat",{retry:90},"E210"],["getChat",{unknown:true},"E209"]
  ]) {
    const h=rig(),time=Date.now();
    h.override=m=>m===method?{...answer,description:"unsafe-secret"}:null;
    const res=await setupRequest(h.env,{time});
    assert.equal(res.status,answer.retry?429:502);
    const text=await res.text();assert.ok(text.includes(code),text);
    assert.doesNotMatch(text,/unsafe-secret|-100123/);
    assert.equal(h.count("setWebhook"),0);
    assert.equal((await setupRequest({...h.env},{time})).status,429);
    h.advance(100000);h.restart();
    assert.equal((await setupRequest({...h.env},{time})).status,403);
    assert.equal(h.count("setWebhook"),0);
  }
});
test("correction after failed first setup seals only a provisional scope, real bindings never move",async()=>{
  const h=rig();h.env.SUPERGROUP_ID="-100999";h.restart();
  installed(h);
  const time=Date.now()-100;
  assert.match(await (await setupRequest(h.env,{time})).text(),/E102/);
  h.advance(61000);h.env.SUPERGROUP_ID="-100456";h.restart();
  h.override=m=>m==="getChat"?{ok:true,result:{type:"supergroup",is_forum:true,id:-100456}}:
    m==="setWebhook"?{ok:true,result:true}:m==="getWebhookInfo"?{ok:true,result:{url:origin+"/webhook"}}:null;
  assert.equal((await setupRequest({...h.env})).status,200);
  assert.equal(config(h).provisional,undefined);
  assert.equal(h.db.run("SELECT scope FROM config").scope,"555:-100456:fresh");
  h.advance(DAY);h.env.SUPERGROUP_ID="-100777";h.env.SETUP_SECRET="a".repeat(32);h.restart();
  const html=await (await webhook(new Request(origin),{...h.env})).text();
  assert.doesNotMatch(html,/-100456|-100777|E102/);
  assert.equal((await setupRequest({...h.env},{secret:"f".repeat(32)})).status,403);
  const denied=await setupRequest({...h.env});
  assert.equal(denied.status,409);assert.match(await denied.text(),/E102.*-100777.*-100456/);
  h.env.BOT_TOKEN="666:"+"X".repeat(32);h.restart();
  assert.match(await (await setupRequest({...h.env})).text(),/E109/);
  assert.equal(h.count("setWebhook"),1);
});
test("private diagnosis checks the binding's live actor, redacts data, no queue or alarm and survives restart",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.seed(11,81);
  const fwd=probe(h);fwd.message.forward_origin={};
  const old=probe(h);old.message.date-=61;
  const via=probe(h);via.message.via_bot={id:123};
  for(const bad of [h.admin(0,"/diagnose"),probe(h,"/diagnose",99),probe(h,"/diagnose 6;DROP"),old,fwd,via])
    await h.post(bad);
  assert.equal(h.stubCalls,0);
  h.env.SUPERGROUP_ID="-100999";h.restart();
  const first=probe(h);
  await h.post(first);
  assert.equal(h.calls[0].chat_id,-100123);
  const sent=h.calls.at(-1);assert.equal(sent.chat_id,33);assert.ok(sent.protect_content);
  assert.match(sent.text,/E102/);assert.doesNotMatch(sent.text,/-100|555:|https/);
  for(let i=0;i<10;i++) await h.post(probe(h));
  assert.equal(h.stubCalls,1);
  h.restart();
  const colder=await webhook(new Request(origin+"/webhook",{method:"POST",headers:{"Content-Type":"application/json",
    "X-Telegram-Bot-Api-Secret-Token":h.env.WEBHOOK_SECRET},body:JSON.stringify(probe(h))}),{...h.env});
  assert.equal(colder.status,200);assert.equal(h.count("sendMessage"),1);
  assert.equal(h.db.due(),undefined);assert.equal(await h.ctx.storage.getAlarm(),null);
  h.advance(61000);h.env.SUPERGROUP_ID="wrong";h.restart();
  await h.post(probe(h));assert.match(h.calls.at(-1).text,/E101/);
  h.roles.delete(33);h.advance(61000);await h.post(probe(h));
  assert.equal(h.count("sendMessage"),2);
  assert.equal(await h.request(h.pm(11,1)),503);
});
test("Telegram errors use allowlisted causes, never infer an ID change from chat not found",async t=>{
  const h=rig();let error;
  t.mock.method(globalThis,"fetch",async()=>Response.json({ok:false,...error},{status:400}));
  for(const [method,description,parameters,expected] of [
    ["getChat","chat not found",{},"E103"],["getChat","migrate",{migrate_to_chat_id:-100123},"E108"],
    ["createForumTopic","not enough rights to create a topic",{},"E106"],
    ["forwardMessage","message thread not found",{},"E201"],["forwardMessage","TOPIC_CLOSED",{},"E202"],
    ["forwardMessage","message can't be forwarded",{},"E204"],["forwardMessage","OTHER",{},"E208"]
  ]) {
    error={description:description+" TOKEN_PRIVATE",parameters};
    const r=await telegram(h.env,method,{chat_id:-100123});
    assert.equal(r.issue,expected);assert.ok(!JSON.stringify(r).includes("TOKEN_PRIVATE"));
  }
});
test("failed delivery has a private task lookup and public-safe receipt, lookup expires",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  h.intercept=m=>m==="forwardMessage"?{rejected:true,issue:"E103",description:"private-error"}:null;
  await h.post(h.pm(11,1));
  const row=h.db.run("SELECT id,data FROM tasks WHERE due IS NULL");
  assert.equal(JSON.parse(row.data).code,"E103");assert.doesNotMatch(row.data,/private-error/);
  const receipt=h.calls.find(c=>c.method==="sendMessage");
  assert.match(receipt.text,/任务/);assert.doesNotMatch(receipt.text,/E103|-100123|private-error/);
  await h.post(probe(h,"/diagnose "+row.id));
  assert.match(h.calls.at(-1).text,/任务 \d+ · 转发或回复\nE103/);
  h.advance(8*DAY);await h.post(probe(h,"/diagnose "+row.id));
  assert.match(h.calls.at(-1).text,/未找到/);
  assert.equal(h.count("forwardMessage"),1);
});
test("private probes obey API cap, shared reserve and offline state; no extra calls in ordinary delivery",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  await h.post(h.pm(11,1));assert.deepEqual(h.calls.map(c=>c.method),["forwardMessage"]);
  h.db.tx(m=>{m.received=2000;m.api=7995;});
  await h.post(probe(h));assert.equal(h.count("getMe"),0);
  h.db.tx(m=>{m.api=1;});await h.post(probe(h));
  assert.equal(config(h).reserved,1);assert.equal(config(h).api,7);
  h.advance(61000);await h.stop();h.advance(61000);
  const n=h.calls.length;await h.post(probe(h));await h.post(probe(h,"/help"));
  assert.equal(h.calls.length,n);
});
test("scoped private and member menus require live admin, mention must match getMe, commands never affect other topics",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.intercept=m=>m==="getMe"?{ok:true,result:{id:555,is_bot:true,username:"DemoTestBot"}}:
    m==="setMyCommands"?{ok:true,result:true}:null;
  await h.post(probe(h,"/",99));assert.equal(h.stubCalls,0);
  h.roles.delete(44);await h.post(probe(h,"/help",44));assert.equal(h.count("setMyCommands"),0);
  h.advance(61000);await h.post(probe(h,"/"));
  const menus=h.calls.filter(c=>c.method==="setMyCommands");
  assert.deepEqual(menus.map(c=>c.scope),[{type:"chat",chat_id:33},{type:"chat_member",chat_id:-100123,user_id:33}]);
  assert.equal(h.calls.at(-1).chat_id,33);assert.match(h.calls.at(-1).text,/\/ban .*无参数/);
  assert.ok(menus[1].commands.some(c=>c.command==="recover" && c.description.includes("任务号")));
  h.seed(11,81);h.seed(12,82);
  await h.post(h.admin(81,"/ban@OtherTestBot"));await h.post(h.admin(81,"/ban 12"));
  assert.equal(h.db.user(11).ban,false);
  await h.post(h.admin(81,"/ban@DemoTestBot"));assert.ok(h.db.user(11).ban);
  assert.equal(h.db.user(12).ban,false);
});
test("bounded scheduled cleanup never probes Telegram or creates alarms, protects bans, ignores repeated ticks",async()=>{
  const h=rig();h.seed(11,81);h.seed(12,null);
  h.db.tx(()=>{
    for(let uid=30;uid<100;uid++) h.db.save({uid,thread:null,ban:uid===35,verified:0,albums:{},pending:[]});
  });
  h.advance(31*DAY);
  h.bot.scheduledCleanup();
  assert.equal(config(h).gcStats.removed,24);assert.ok(h.db.user(35).ban);
  assert.equal(h.db.user(12).verified,"trusted");assert.equal(h.db.lookup(81),11);
  const before=h.db.run("SELECT total_changes() n").n;
  h.bot.scheduledCleanup();
  assert.equal(h.db.run("SELECT total_changes() n").n,before);
  assert.equal(await h.ctx.storage.getAlarm(),null);assert.equal(h.calls.length,0);
  assert.equal(await h.request({}, {path:"/maintenance"}),404);
});
test("configurable budget never exceeds Free ceiling and survives deployment without resetting counts",async()=>{
  const h=rig();h.seed(11,81);await h.send(h.pm(11,1));
  h.env.DAILY_UPDATE_LIMIT="1";h.env.DAILY_API_LIMIT="500";h.restart();
  h.advance(2100);assert.equal(await h.request(h.pm(11,2)),503);
  assert.match(h.bot.usage(),/业务更新 1 \/ 1/);assert.match(h.bot.usage(),/API 预算已用 1 \/ 500/);
  h.env.DAILY_UPDATE_LIMIT="2001";assert.throws(()=>h.restart(),/invalid daily budget/);
  h.env.DAILY_UPDATE_LIMIT="0";assert.throws(()=>h.restart(),/invalid daily budget/);
});
test("flood strikes ignore repeated rejected updates; automatic silence persists across isolates and does not affect other users",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  for(let i=1;i<=3;i++) await h.send(h.pm(11,i));
  const denied=h.pm(11,4);
  for(let i=0;i<10;i++) {await h.send(denied);h.restart();}
  h.advance(2000);await h.send(h.pm(11,5));
  assert.equal(h.count("forwardMessage"),4);
  for(let i=6;i<=8;i++) await h.send(h.pm(11,i));
  assert.equal(h.db.quiet(11),false);
  await h.send(h.pm(11,9));
  h.advance(11000);h.restart();
  assert.ok(h.db.quiet(11));assert.equal(h.db.user(11).ban,false);
  await h.send(h.pm(12,1));assert.equal(h.count("forwardMessage"),5);
  await h.send(h.admin(0,"/pause"));const r=await h.request(h.pm(11,10));
  assert.equal(r,200);assert.equal(h.lastResponse.headers.get("content-type")?.includes("application/json")||false,false);
  await h.send(h.admin(0,"/resume"));h.advance(60000);await h.send(h.pm(11,11));
  assert.equal(h.count("forwardMessage"),6);
});

test("a text and two consecutive verified albums use three tokens regardless of item count",async()=>{
  const h=rig();h.seed(11,81);await h.send(h.pm(11,1));
  for(let i=2;i<=11;i++) await h.send(h.pm(11,i,"late"));
  assert.equal(h.db.quiet(11),false);assert.equal(h.count("sendMessage"),0);
  for(let i=12;i<=21;i++) await h.send(h.pm(11,i,"fresh"));
  h.advance(2100);await h.pump();
  assert.equal(h.count("forwardMessages"),2);
  assert.equal(h.calls.at(-1).message_ids.length,10);
});
test("flood penalty cancels delayed private bot notices, pause notices and quiz callbacks",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);
  h.db.tx(()=>h.db.push({type:"notice",chat:11,text:"should-stay-local"},5000));
  for(let i=1;i<=8;i++) await h.send(h.pm(11,i));
  h.advance(6000);await h.pump();
  assert.ok(!h.calls.some(c=>c.text==="should-stay-local"));
  h.advance(50000);h.restart();await h.send(h.admin(0,"/pause"));
  const req=new Request(origin+"/webhook",{method:"POST",headers:{"Content-Type":"application/json",
    "X-Telegram-Bot-Api-Secret-Token":h.env.WEBHOOK_SECRET},body:JSON.stringify(h.pm(11,99))});
  const res=await webhook(req,{...h.env});
  assert.equal(res.status,200);assert.ok(!res.headers.get("content-type")?.includes("json"));
});
test("manual bans suppress pending callback acknowledgements and edits",async()=>{
  const h=rig();h.seed(11,81);
  h.db.tx(()=>{
    h.db.push({type:"answerNotice",uid:11,cb:"999",text:"old"},3000);
    h.db.push({type:"answered",uid:11,mid:10},3000);
  });
  await h.send(h.admin(81,"/ban"));
  h.advance(4000);await h.pump();
  assert.equal(h.count("answerCallbackQuery"),0);assert.equal(h.count("editMessageText"),0);
  assert.equal(h.db.due(),undefined);assert.ok(h.db.user(11).ban);
});
test("origin change requires a new signed registration and refuses proofs for the previous hostname",async()=>{
  const h=rig();installed(h);
  assert.equal((await setupRequest(h.env,{time:Date.now()-1000})).status,200);
  const base="https://changed.example.org";
  h.advance(DAY);h.env.WEBHOOK_ORIGIN=base+"/";h.env.SETUP_SECRET="f".repeat(32);h.restart();
  const override=h.override;
  h.override=m=>m==="getWebhookInfo"?{ok:true,result:{url:base+"/webhook"}}:override(m);
  assert.equal((await setupRequest({...h.env})).status,400);
  assert.equal((await setupRequest({...h.env},{host:base,origin:base})).status,403);
  assert.equal(h.count("setWebhook"),1);
  const res=await setupRequest({...h.env},{host:base,origin:base,signOrigin:base});
  assert.equal(res.status,200);
  assert.equal(h.calls.filter(c=>c.method==="setWebhook").at(-1).url,base+"/webhook");
});
test("wrong live webhook is privately diagnosed without disclosing the foreign URL or changing it",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.url="https://foreign.example.org/credential";
  await h.post(probe(h));
  assert.match(h.calls.at(-1).text,/E111/);
  assert.doesNotMatch(h.calls.at(-1).text,/foreign|credential/);
  assert.equal(h.count("setWebhook"),0);assert.equal(h.count("deleteWebhook"),0);
});
test("scheduled cleanup skips offline and unconfirmed installations, respecting API and SQL ceilings",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.bot.scheduledCleanup();assert.equal(config(h).gcStats,undefined);
  await h.stop();h.advance(2*DAY);
  const snapshot=JSON.stringify(config(h));h.bot.scheduledCleanup();
  assert.equal(JSON.stringify(config(h)),snapshot);
  const k=rig();k.db.tx(m=>{m.write=77800;});
  k.bot.scheduledCleanup();assert.equal(config(k).gcStats,undefined);
  assert.equal(k.calls.length,0);
});

test("standalone Node registration checks permissions before writing and does not log secrets",async t=>{
  const previous=process.exitCode;
  const h=rig(),methods=[];
  const vars={BOT_TOKEN:h.env.BOT_TOKEN,WEBHOOK_SECRET:h.env.WEBHOOK_SECRET,ADMIN_IDS:"33",
    SUPERGROUP_ID:"-100123",WORKER_ORIGIN:origin};
  const saved=Object.fromEntries(Object.keys(vars).map(k=>[k,process.env[k]]));
  const reports=[];
  t.mock.method(console,"log",msg=>reports.push(msg));
  t.mock.method(console,"error",msg=>reports.push(msg));
  let permission=false;
  t.mock.method(globalThis,"fetch",async(url,opts)=>{
    const method=url.split("/").at(-1),body=JSON.parse(opts.body);
    methods.push(method);
    const result=readyResult(method,body)??(method==="setWebhook"?true:{url:origin+"/webhook"});
    if(method==="getChatMember") result.can_manage_topics=permission;
    return Response.json({ok:true,result});
  });
  try {
    Object.assign(process.env,vars);
    await import("../tools/register-webhook.mjs?missing");
    assert.equal(process.exitCode,1);assert.match(reports[0],/E106/);
    assert.ok(!methods.includes("setWebhook"));
    permission=true;process.exitCode=0;
    await import("../tools/register-webhook.mjs?ready");
    assert.equal(process.exitCode,0);
    assert.deepEqual(methods.slice(-2),["setWebhook","getWebhookInfo"]);
    assert.ok(!reports.join("").includes(vars.BOT_TOKEN));
  } finally {
    process.exitCode=previous;
    for(const [k,v] of Object.entries(saved)) if(v===undefined) delete process.env[k]; else process.env[k]=v;
  }
});

test("diagnostics honor Telegram retry_after even across cold starts and never send on a blocked probe",async t=>{
  const h=stopRig();t.mock.method(Date,"now",h.now);
  h.intercept=m=>m==="getChat"?{retry:120}:null;
  await h.post(probe(h));assert.equal(h.count("sendMessage"),0);
  h.advance(61000);h.restart();h.intercept=null;
  await h.post(probe(h));assert.equal(h.count("getChat"),1);
  h.advance(60000);await h.post(probe(h));assert.equal(h.count("sendMessage"),1);
});

test("edge state follows secret, allowlist, group and plan changes before duplicate handling",async()=>{
  const h=rig(), old=h.env.WEBHOOK_SECRET;
  h.seed(11,81);
  const msg=h.pm(11,1);
  await h.send(msg);
  h.env.WEBHOOK_SECRET="a".repeat(old.length);
  assert.equal(await h.request(msg,{auth:old}),403);
  assert.equal(await h.request(msg),200);
  assert.equal(h.stubCalls,2);
  assert.equal(h.count("forwardMessage"),1);
  h.env.ADMIN_IDS="44";
  await h.send(h.admin(81,"/ban",33));
  assert.equal(h.stubCalls,2);
  assert.equal(h.db.user(11).ban,false);
  h.env.SUPERGROUP_ID="invalid";
  assert.equal(await h.request(msg),503);
  h.env.SUPERGROUP_ID="-100123";
  h.env.FREE_PLAN_CONFIRMED="no";
  assert.equal(await h.request(msg),503);
});

test("bounded readers handle split UTF-8, malformed bytes and undeclared overflow in both directions",async t=>{
  const h=rig(), encode=s=>new TextEncoder().encode(s);
  const stream=chunks=>new ReadableStream({start(c){for(const chunk of chunks)c.enqueue(chunk);c.close();}});
  const send=chunks=>webhook(new Request("https://test.invalid/webhook",{method:"POST",duplex:"half",
    headers:{"Content-Type":"application/json","X-Telegram-Bot-Api-Secret-Token":h.env.WEBHOOK_SECRET},
    body:stream(chunks)}),h.env);
  h.seed(11,81);
  assert.equal((await send([encode('{"text":"'),new Uint8Array([255]),encode('","update_id":1}')])).status,400);
  assert.equal((await send([new Uint8Array(262144),new Uint8Array(1)])).status,413);
  assert.equal(h.stubCalls,0);
  const chunks=Array.from(encode(JSON.stringify(h.pm(11,1,"","中文🚀"))),n=>Uint8Array.of(n));
  assert.equal((await send(chunks)).status,200);
  await h.pump();
  assert.equal(h.count("forwardMessage"),1);
  let response=[new Uint8Array(524288),new Uint8Array(1)];
  t.mock.method(globalThis,"fetch",async()=>new Response(stream(response)));
  assert.ok((await telegram(h.env,"sendMessage",{})).unknown);
  response=Array.from(encode('{"ok":true,"result":"成功"}'),n=>Uint8Array.of(n));
  assert.equal((await telegram(h.env,"sendMessage",{})).result,"成功");
});

test("committed mutes skip SQL across Workers, survive restart and expire without blocking admin controls",async()=>{
  const h=rig();h.seed(33,81);
  const pm=i=>h.bot.accept({type:"private",uid:33,mid:i,update:i,botId:"555"});
  await pm(1);await h.pump();
  for(let i=2;i<=8;i++) await pm(i);
  await h.pump();
  const ops=h.db.operations;
  h.advance(500);
  assert.equal((await pm(9)).headers.get("X-Bucket-Wait"),"59500");
  assert.equal((await h.bot.accept({type:"answer",uid:33,cb:"10",update:10,botId:"555"}))
    .headers.get("X-Bucket-Wait"),"59500");
  assert.equal(h.db.operations,ops);
  assert.equal((await h.bot.accept({type:"private",uid:33,mid:10,update:10,botId:"777"})).status,403);
  await h.bot.accept({type:"admin",uid:33,cmd:"/status",mid:11,update:11,botId:"555"});
  await h.pump();
  assert.equal(h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===-100123).length,1);
  h.restart();
  h.advance(59499);
  assert.equal((await pm(12)).headers.get("X-Bucket-Wait"),"1");
  assert.ok(h.db.operations>0);
  h.advance(1);
  await pm(13);await h.pump();
  assert.equal(h.count("forwardMessage"),4);
});

test("uncommitted flood penalties do not poison the DO cache",async()=>{
  const h=rig();h.seed(11,81);
  const pm=i=>h.bot.accept({type:"private",uid:11,mid:i,update:i});
  await pm(1);await h.pump();
  for(let i=2;i<=7;i++) await pm(i);
  const sql=h.ctx.storage.sql,exec=sql.exec;
  sql.exec=(s,...args)=>{
    if(s.startsWith("UPDATE config")) throw Error("rollback");
    return exec(s,...args);
  };
  assert.equal((await pm(8)).status,503);
  sql.exec=exec;
  assert.equal(h.db.quiet(11),false);
  h.advance(2000);await pm(9);await h.pump();
  assert.equal(h.count("forwardMessage"),4);
});

test("batch collection binds one DELETE, caps repairs, rolls back cursor and resumes without skipping",()=>{
  const h=rig();
  h.db.tx(()=>{
    for(let uid=1;uid<=25;uid++) h.db.run("INSERT INTO users VALUES(?,NULL,?)",uid,
      JSON.stringify({uid,verified:0,albums:{},pending:[]}));
    for(let uid=26;uid<=52;uid++) h.db.save({uid,verified:0,ban:uid===27,albums:{},pending:[]});
  });
  h.advance(31*DAY);
  h.db.collect(true);
  assert.equal(config(h).sweep,24);
  assert.equal(h.db.user(25).lastActive,undefined);
  const sql=h.ctx.storage.sql,exec=sql.exec;
  let deletes=0,fail=true;
  sql.exec=(s,...args)=>{
    if(s.startsWith("DELETE FROM users")) {
      deletes++;
      assert.equal(args.length,23);
      assert.equal(s.match(/[?]/g).length,23);
    }
    if(fail && s.startsWith("UPDATE config")) throw Error("rollback");
    return exec(s,...args);
  };
  assert.throws(()=>h.db.collect(true),/rollback/);
  assert.equal(config(h).sweep,24);assert.ok(h.db.user(26));
  fail=false;h.db.collect(true);
  assert.equal(deletes,2);
  assert.equal(config(h).gcStats.removed,23);
  sql.exec=exec;
  h.restart();h.db.collect(true);
  assert.equal(config(h).gcStats.removed,3);
  assert.ok(h.db.user(27).ban);assert.equal(h.db.user(25).lastActive,h.now());
  assert.equal(h.db.user(52),undefined);
});

test("SQL work threshold yields between complete sends and alarm resumes once in order",async()=>{
  const h=rig();h.seed(11,81);
  const ids=Array.from({length:16},(_,i)=>i+1);
  h.db.tx(()=>{
    for(const mid of ids) h.db.push({type:"send",actor:0,uid:11,thread:81,epoch:1,ids:[mid]});
  });
  const before=h.db.operations;
  await h.bot.drain();
  const sent=h.count("forwardMessage");
  assert.ok(sent>0 && sent<16);
  assert.ok(h.db.operations-before>=128);
  assert.equal(config(h).pending,16-sent);
  assert.equal(h.db.next().phase,"ready");
  const alarm=await h.ctx.storage.getAlarm();
  assert.ok(alarm>h.now());
  h.advance(alarm-h.now());await h.ctx.storage.deleteAlarm();h.restart();
  await h.bot.drain();
  assert.deepEqual(h.calls.map(c=>c.message_id),ids);
  assert.equal(config(h).pending,0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("first ordinary message after resume persists the cleared buffers before fast routing",async()=>{
  const h=rig();h.seed(11,81);
  h.db.tx(()=>{
    const u=h.db.user(11);
    u.pending=[{mid:201}];u.albums.previous={ids:[202]};
    h.db.save(u);
  });
  await h.send(h.admin(0,"/pause"));
  await h.send(h.admin(0,"/resume"));
  h.advance(2000);
  await h.send(h.pm(11,203));
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id),[203]);
  const raw=h.db.user(11,true);
  assert.equal(raw.serviceEpoch,h.db.service.epoch);
  assert.deepEqual(raw.pending,[]);assert.deepEqual(raw.albums,{});
});

function attachment(h,uid,mid,group="",type="photo") {
  const msg=h.pm(uid,mid,group,"");
  const file={file_id:"private-file-secret",file_name:"personal.jpg"};
  msg.message[type]=type==="photo"?[file]:file;
  msg.message.caption="private-caption";
  return msg;
}

test("concurrent ten-item album uses one task, two user saves, sorted IDs, no late alarm or raw media",async()=>{
  const h=rig();h.seed(11,81);
  const sql=h.ctx.storage.sql,exec=sql.exec;
  let inserted=0,users=0,configs=0;
  sql.exec=(s,...args)=>{
    if(s.startsWith("INSERT INTO tasks")) inserted++;
    if(s.startsWith("UPDATE users")) users++;
    if(s.startsWith("UPDATE config")) configs++;
    assert.doesNotMatch(JSON.stringify(args),/private-caption|private-file-secret|personal.jpg/);
    return exec(s,...args);
  };
  const events=[9,3,7,5,4,1,2,8,6,10].map(id=>attachment(h,11,id,"same"));
  const results=await Promise.all([...events,events[4],attachment(h,11,7,"same")].map(e=>h.request(e)));
  assert.ok(results.every(code=>code===200));await h.pump();
  assert.equal(inserted,1);assert.equal(users,2);assert.ok(configs<=13);
  assert.equal(config(h).media,10);assert.equal(config(h).mediaGroups,1);
  assert.equal(config(h).received,10);
  assert.equal(h.count("forwardMessages"),1);
  assert.deepEqual(h.calls[0].message_ids,[1,2,3,4,5,6,7,8,9,10]);
  assert.equal(await h.ctx.storage.getAlarm(),null);assert.equal(h.db.next(),undefined);
  assert.deepEqual(h.db.user(11).albums,{});
  h.restart();h.advance(2500);await h.pump();assert.equal(h.calls.length,1);
});

test("two users sharing a media group stay isolated through restart, duplicates and missing alarm repair",async()=>{
  const h=rig();h.seed(11,81);h.seed(12,82);
  await h.send(attachment(h,11,3,"same"));
  await h.send(attachment(h,12,4,"same"));
  const due=h.db.due();
  await h.ctx.storage.deleteAlarm();h.restart();h.advance(500);
  await h.send(attachment(h,11,1,"same"));
  assert.equal(await h.ctx.storage.getAlarm(),due);
  await h.send(attachment(h,12,2,"same"));
  await h.send(attachment(h,12,2,"same"));
  h.restart();h.advance(2500);await h.pump();
  assert.deepEqual(h.calls.map(c=>[c.from_chat_id,c.message_thread_id,c.message_ids]),[[11,81,[1,3]],[12,82,[2,4]]]);
  assert.equal(config(h).media,4);assert.equal(config(h).mediaGroups,2);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("album append and final promotion roll back together with charges and dedup on commit failure",async()=>{
  const h=rig();h.seed(11,81);
  const sql=h.ctx.storage.sql,exec=sql.exec;
  await h.send(attachment(h,11,1,"a"));
  for(let i=2;i<=10;i++) {
    const msg=attachment(h,11,i,"a");
    if(i===2 || i===10) {
      sql.exec=(s,...args)=>{if(s.startsWith("UPDATE config")) throw Error("rollback");return exec(s,...args);};
      assert.equal(await h.request(msg),503);
      sql.exec=exec;h.restart();
      assert.equal(config(h).media,i-1);
      assert.equal(JSON.parse(h.db.next().data).ids.length,i-1);
      assert.equal(JSON.parse(h.db.next().data).type,"flush");
    }
    assert.equal(await h.send(msg),200);
  }
  assert.equal(h.count("forwardMessages"),1);assert.equal(config(h).media,10);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("429 on full album preserves the same durable send through restart with no leftover flush",async()=>{
  const h=rig();h.seed(11,81);
  h.override=m=>m==="forwardMessages" && h.count(m)===1?{retry:6}:null;
  for(let i=1;i<=10;i++) await h.send(attachment(h,11,i,"a"));
  assert.equal(config(h).pending,1);assert.equal(JSON.parse(h.db.next().data).type,"send");
  assert.equal(await h.ctx.storage.getAlarm(),h.now()+6000);
  h.restart();h.advance(5999);await h.pump();assert.equal(h.calls.length,1);
  h.advance(1);await h.pump();assert.equal(h.calls.length,2);
  assert.deepEqual(h.calls[0].message_ids,h.calls[1].message_ids);
  assert.equal(config(h).media,10);assert.equal(config(h).pending,0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("old user-side album buffer is still delivered by its original deadline",async()=>{
  const h=rig();h.seed(11,81);
  const k=JSON.stringify([11,0,0,"old",1]);
  h.db.tx(()=>{
    const u=h.db.user(11);
    u.albums[k]={ids:[11,8],until:h.now()+2000};h.db.save(u);
    h.db.push({type:"flush",uid:11,actor:0,thread:81,epoch:1,k},2000);
  });
  h.restart();await h.send(attachment(h,11,10,"old"));
  h.advance(2000);await h.pump();
  assert.deepEqual(h.calls[0].message_ids,[8,10,11]);assert.equal(config(h).pending,0);
});

test("pre-verification release bounds three waiting private albums without losing prior items",async()=>{
  const h=rig();
  for(let i=1;i<=3;i++) {
    await h.send(attachment(h,11,i,"g"+i));
    h.advance(10000);
  }
  await h.send(h.answer(11,h.db.user(11).challenge));
  assert.equal(Object.keys(h.db.user(11).albums).length,3);
  assert.equal(h.count("forwardMessage"),0);
  h.advance(3000);await h.pump();
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id),[1,2,3]);
});

test("album strikes are per distinct group, cached at edge and persisted for fifteen minutes",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  for(let i=40;i<=42;i++) await h.send(attachment(h,11,i,"g"+i));h.advance(3100);await h.pump();
  await h.send(attachment(h,11,2,"fast"));
  const calls=h.stubCalls;
  for(let i=3;i<=11;i++) await h.send(attachment(h,11,i,"fast"));
  assert.equal(h.stubCalls,calls);assert.equal(h.db.quiet(11),false);
  const ops=h.db.operations;
  const cold=async msg=>webhook(new Request(origin+"/webhook",{method:"POST",
    headers:{"Content-Type":"application/json","X-Telegram-Bot-Api-Secret-Token":h.env.WEBHOOK_SECRET},
    body:JSON.stringify(msg)}),{...h.env});
  assert.equal((await cold(attachment(h,11,12,"fast"))).status,200);
  assert.equal(h.db.operations,ops);
  h.advance(3100);await h.send(attachment(h,11,13,"again"));h.advance(3100);await h.send(attachment(h,11,14,"third"));
  assert.equal(h.db.quiet(11),true);assert.equal(config(h).media,3);
  const count=h.stubCalls;
  await h.send(h.pm(11,15));await h.send(attachment(h,11,16));
  assert.equal(h.stubCalls,count);
  await h.send(attachment(h,12,2,"fast"));
  assert.equal(config(h).media,4);assert.equal(config(h).mediaGroups,4);
  h.restart();h.advance(899999);
  assert.equal((await cold(attachment(h,11,17))).headers.get("content-type")?.includes("json")||false,false);
  assert.equal(config(h).media,4);
  h.advance(1);await h.send(attachment(h,11,18));assert.equal(config(h).media,5);
  assert.equal(h.db.user(11).ban,false);assert.equal(h.count("sendMessage"),3);
});

test("rapid single attachments spend the shared burst, never double-counting a media strike",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  for(let i=1;i<=3;i++) await h.send(attachment(h,11,i));
  assert.deepEqual(h.calls.map(c=>c.message_id),[1,2,3]);
  const denied=attachment(h,11,4);
  for(let i=0;i<8;i++) await h.send(denied);
  assert.equal(h.stubCalls,4);
  assert.equal(alerts(h)[0].reply_parameters.message_id,4);
  assert.match(alerts(h)[0].text,/未转发.*2 秒\s*后重发/);
  await h.send(attachment(h,11,4)); // A different update identifier must not add a strike.
  for(let i=5;i<=7;i++) await h.send(attachment(h,11,i));
  assert.equal(h.db.quiet(11),false);
  await h.send(attachment(h,11,8));
  assert.equal(h.db.quiet(11),true);
  assert.equal(config(h).media,3);assert.equal(config(h).received,3);
  const before=h.stubCalls;
  await h.send(h.pm(11,9));assert.equal(h.stubCalls,before);
  h.advance(1000);await h.pump();
  assert.match(alerts(h).at(-1).text,/暂停接收 1 分钟/);
  h.advance(59000);await h.send(attachment(h,11,10));
  assert.equal(h.count("forwardMessage"),4);assert.equal(config(h).media,4);
});

test("three distinct single-media strikes mute once, repeated rejected updates do not stack",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  for(let mid=1;mid<=30;mid++) await h.send(attachment(h,11,mid,"g"+Math.ceil(mid/10)));
  h.advance(6000); // Refill the shared bucket, leaving only the media cap in force.
  for(let i=0;i<8;i++) await h.send(attachment(h,11,31));
  assert.equal(h.stubCalls,31);
  await h.send(attachment(h,11,32));assert.equal(h.db.quiet(11),false);
  await h.send(attachment(h,11,33));assert.ok(h.db.quiet(11));
  const n=h.stubCalls;
  await h.send(attachment(h,11,34));assert.equal(h.stubCalls,n);
  assert.equal(h.count("forwardMessages"),3);assert.equal(config(h).received,30);
});

test("all private attachment types count once and usage separates inbound albums from staff replies",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  let mid=1;
  for(const type of ["photo","video","document","voice","sticker","audio","animation","video_note","live_photo"]) {
    await h.send(attachment(h,11,mid++,"",type));
    h.advance(2000);
  }
  const bad=attachment(h,11,mid++);
  bad.message.has_protected_content=true;
  const before=h.stubCalls;
  await h.send(bad);await h.request(attachment(h,11,mid++),{auth:"wrong"});
  assert.equal(h.stubCalls,before);
  await h.send(attachment(h,11,mid++,"x"));await h.send(attachment(h,11,mid++,"x"));
  h.advance(3000);await h.pump();
  await h.send(h.admin(81,"photo",33,"x"));await h.send(h.admin(81,"photo",33,"x"));
  h.advance(3000);await h.pump();await h.send(h.admin(0,"/usage"));
  assert.equal(h.count("copyMessages"),1);
  assert.match(h.calls.at(-1).text,/私聊媒体 11 \/ 800 项，含相册 1 组/);
  assert.equal(config(h).media,11);assert.equal(config(h).mediaGroups,1);
});

test("three album starts per rolling minute, merge grace, independent item quota",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  const first=h.now();
  for(const [i,delay] of [[1,0],[2,10000],[3,20000],[4,30000]]) {
    h.advance(first+delay-h.now());await h.pump();
    await h.send(attachment(h,11,i,"g"+i));
  }
  assert.equal(config(h).mediaGroups,3);
  h.advance(30000);h.restart();
  await h.send(attachment(h,11,5,"next"));
  assert.equal(config(h).mediaGroups,4);
  h.advance(1999);await h.send(attachment(h,11,6,"next"));
  h.advance(1);await h.send(attachment(h,11,7,"next"));
  assert.equal(config(h).media,6);
  h.advance(1600);await h.pump();
  assert.deepEqual(h.calls.at(-1).message_ids,[5,6,7]);
  for(let i=0;i<3;i++) {
    for(let j=0;j<10;j++) await h.send(attachment(h,12,10*i+j+1,"a"+i));
    h.advance(10000);
  }
  assert.equal(config(h).media,36);
  h.restart();await h.send(attachment(h,12,31));
  assert.equal(config(h).media,36);assert.equal(h.db.quiet(12),false);
  await h.send(h.pm(12,32));
  assert.equal(h.calls.at(-1).message_id,32);
  h.advance(30000);await h.send(attachment(h,12,33));assert.equal(config(h).media,37);
});

test("per-user daily limit blocks only this user's media through UTC reset, without muting text",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  for(let n=0;n<10;n++) {
    for(let i=1;i<=10;i++) await h.send(attachment(h,11,n*10+i,"g"+n));
    h.advance(21000);
  }
  assert.equal(config(h).media,100);assert.equal(h.count("forwardMessages"),10);
  const count=h.stubCalls;
  for(let i=101;i<=110;i++) await h.send(attachment(h,11,i));
  assert.equal(h.stubCalls,count+1);assert.equal(h.db.quiet(11),false);
  h.restart();
  await h.send(h.pm(11,111));await h.send(attachment(h,12,1));
  assert.equal(h.count("forwardMessage"),2);assert.equal(config(h).media,101);
  const denied=await h.bot.accept({uid:11,mid:112,update:500,type:"private",media:true});
  assert.equal(denied.headers.get("X-Media-Block"),"user");
  h.advance(DAY-h.now()%DAY);
  await h.send(attachment(h,11,113));assert.equal(config(h).media,1);
  assert.equal(config(h).mediaGroups,0);
});

test("global media cap holds across concurrent requests, protects text and controls and resets at UTC midnight",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  h.db.tx(m=>m.media=799);
  await Promise.all([h.request(attachment(h,11,1)),h.request(attachment(h,12,1))]);
  await h.pump();
  assert.equal(config(h).media,800);assert.equal(h.count("forwardMessage"),1);
  const calls=h.stubCalls;
  for(let i=20;i<40;i++) await h.request(attachment(h,i,1,"different"+i));
  assert.equal(h.stubCalls,calls+20); // first warning is per user
  for(let i=20;i<40;i++) await h.request(attachment(h,i,2,"next"+i));
  assert.equal(h.stubCalls,calls+20);await h.pump();
  h.advance(2500);
  await h.send(h.pm(11,2));await h.send(h.admin(81,"photo",33,"staff"));
  await h.send(h.admin(81,"photo",33,"staff"));
  h.advance(3000);await h.pump();
  assert.equal(h.count("copyMessages"),1);assert.equal(h.count("forwardMessage"),2);
  await h.send(h.admin(0,"/usage"));
  assert.match(h.calls.at(-1).text,/私聊媒体 800 \/ 800/);
  await h.send(h.admin(82,"/ban"));assert.ok(h.db.user(12).ban);
  h.restart();
  const result=await h.bot.accept({uid:15,mid:1,update:500,type:"private",media:true});
  assert.equal(result.headers.get("X-Media-Block"),"user");
  h.advance(DAY-h.now()%DAY);
  await h.send(attachment(h,11,3));assert.equal(config(h).media,1);
});

test("global quota denial is never cached on rollback, even at the last available slot",async()=>{
  const h=rig();h.seed(11,81);h.db.tx(m=>m.media=799);
  const sql=h.ctx.storage.sql,exec=sql.exec;
  sql.exec=(s,...args)=>{if(s.startsWith("UPDATE config")) throw Error("rollback");return exec(s,...args);};
  const last=attachment(h,11,1);
  assert.equal(await h.request(last),503);sql.exec=exec;
  assert.equal(config(h).media,799);
  await h.send(last);assert.equal(config(h).media,800);
  assert.equal(h.count("forwardMessage"),1);
});

test("full admin album rechecks live role before delivery and clears its timer on denial",async t=>{
  const h=rig();t.mock.method(console,"warn",()=>{});h.seed(11,81);
  h.override=(method,body)=>{
    if(method==="getChatMember" && h.count(method)===1) {
      h.roles.delete(33);
      return {ok:true,result:{user:{id:33},status:"administrator"}};
    }
  };
  for(let i=0;i<10;i++) await h.send(h.admin(81,"item",33,"staff"));
  assert.equal(h.count("getChatMember"),2);assert.equal(h.count("copyMessages"),0);
  assert.equal(config(h).pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  assert.deepEqual(h.failures(),["denied"]);
});

test("media quota and cold restart cannot hide a committed job after alarm failure",async t=>{
  for(const cold of [false,true]) {
    const h=rig();h.seed(11,81);h.db.tx(m=>m.media=799);
    const s=h.ctx.storage,original=s.setAlarm;
    s.setAlarm=async()=>{throw Error("alarm unavailable");};
    const first=attachment(h,11,1,"g");
    assert.equal(await h.request(first),503);
    assert.equal(config(h).pending,1);
    assert.equal(await h.request(attachment(h,11,2,"g")),503);
    s.setAlarm=original;if(cold) h.restart();
    assert.equal(await h.request(attachment(h,11,3,"g")),200);
    assert.equal(await h.request(first),200);
    assert.ok(await s.getAlarm());
    h.advance(6500);await s.deleteAlarm();await h.bot.drain();
    assert.equal(h.count("forwardMessage"),1);assert.equal(config(h).pending,0);
    assert.equal(await s.getAlarm(),null);
  }
});
test("scheduled maintenance repairs stranded work without waking an idle queue",async()=>{
  const h=rig();h.seed(11,81);
  await h.send(attachment(h,11,1,"repair"));
  await h.ctx.storage.deleteAlarm();h.restart();await h.bot.scheduledCleanup();
  assert.ok(await h.ctx.storage.getAlarm());
  h.advance(6000);await h.bot.drain();assert.equal(h.count("forwardMessage"),1);
  await h.bot.scheduledCleanup();assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("ban before admission uses no ordinary budget, suppresses a whole group and clears on unban",async()=>{
  const h=rig();h.seed(11,81);await h.send(h.admin(81,"/ban"));
  const before=config(h),calls=h.stubCalls;
  for(let i=1;i<=10;i++) await h.send(attachment(h,11,i,"denied"));
  assert.equal(h.stubCalls,calls+1);
  const ops=h.db.operations;
  await h.request(h.pm(11,20));assert.equal(h.db.operations,ops);
  const after=config(h);assert.equal(after.received,before.received);assert.equal(after.media,0);
  assert.ok(after.write>before.write);assert.equal(after.pending,1);
  h.restart();await h.request(attachment(h,11,22));assert.equal(config(h).received,before.received);
  await h.send(h.admin(81,"/unban"));await h.send(attachment(h,11,23,"new"));
  assert.ok(h.db.user(11).challenge);assert.equal(config(h).media,1);
});
test("verified text then 25 interleaved images preserve three independent sorted albums",async()=>{
  const h=rig();h.seed(11,81);await h.send(h.pm(11,100));h.advance(2000);
  for(let j=10;j>0;j--) for(let k=0;k<3;k++) {
    const id=k*10+j;if(id<=25) await h.send(attachment(h,11,id,"g"+k));
  }
  h.advance(6500);await h.pump();
  const batches=h.calls.filter(c=>c.method==="forwardMessages").map(c=>c.message_ids);
  assert.deepEqual(batches.map(ids=>ids.length),[10,10,5]);
  assert.deepEqual(batches.flat(),Array.from({length:25},(_,i)=>i+1));
  assert.equal(config(h).mediaGroups,3);assert.equal(config(h).media,25);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("late items have bounded grace and a separate follow-up without automatic penalties",async()=>{
  const h=rig();h.seed(11,81);
  await h.send(attachment(h,11,1,"late"));
  h.advance(2050);await h.send(attachment(h,11,2,"late"));
  h.advance(950);await h.pump();assert.equal(h.calls.length,0);
  h.advance(700);await h.pump();assert.deepEqual(h.calls[0].message_ids,[1,2]);
  h.advance(3300);await h.send(attachment(h,11,3,"late"));h.advance(6500);await h.pump();
  assert.equal(h.calls.at(-1).message_id,3);assert.equal(config(h).mediaGroups,1);
  assert.equal(h.db.quiet(11),false);assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("file and image bursts share a rolling quota; over-limit tail groups count as a single strike",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  for(let i=1;i<=30;i++) await h.send(attachment(h,11,i,"g"+Math.ceil(i/10),i<=20?"document":"photo"));
  for(let i=31;i<=35;i++) await h.send(attachment(h,11,i,"tail"+i,"document"));
  assert.equal(h.count("forwardMessages"),3);assert.equal(config(h).media,30);
  assert.equal(h.db.quiet(11),false);
  h.advance(3000);await h.send(h.pm(11,40));assert.equal(h.calls.at(-1).message_id,40);
  h.advance(58000);await h.send(attachment(h,11,41,"","document"));
  assert.equal(config(h).media,31);
});
test("admin album role retry defers the whole batch, keeps order and checks again after restart",async()=>{
  const h=rig();h.seed(11,81);
  h.override=m=>m==="getChatMember" && h.count(m)===2?{retry:5}:null;
  for(let i=0;i<3;i++) await h.send(h.admin(81,"doc",33,"g"));
  h.advance(6000);await h.pump();assert.equal(h.count("copyMessages"),0);
  h.restart();h.advance(5000);await h.pump();
  assert.equal(h.count("copyMessages"),1);assert.deepEqual(h.calls.at(-1).message_ids,[1,2,3]);
  assert.equal(h.count("copyMessage"),0);assert.equal(h.count("getChatMember"),3);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("usage separates denied media, possibly clipped albums and Telegram partial results",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);t.mock.method(console,"warn",()=>{});h.seed(11,81);h.db.tx(m=>m.media=798);
  h.override=m=>m==="forwardMessages"?{ok:true,result:[{message_id:123}]}:null;
  for(let i=1;i<=5;i++)await h.send(attachment(h,11,i,"clip"));
  h.advance(6500);await h.pump();await h.send(h.admin(0,"/usage"));
  assert.match(h.calls.at(-1).text,/媒体拒绝 [1-9].*疑似缺项 1.*接口部分成功 1/);
  assert.equal(config(h).media,800);
});

const alerts=(h,uid=11)=>h.calls.filter(c=>c.chat_id===uid && c.method==="sendMessage");
test("three-message burst with two-second refill quotes each rejected private message and never acknowledges a successful delivery",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  for(let i=1;i<=3;i++) {
    await h.send(h.pm(11,i));assert.equal(await h.lastResponse.text(),"OK");
  }
  h.advance(1999);const denied=h.pm(11,4);
  await h.send(denied);
  const response=alerts(h)[0];
  assert.equal(response.method,"sendMessage");assert.equal(response.chat_id,11);
  assert.deepEqual(response.reply_parameters,{message_id:4,allow_sending_without_reply:true});
  assert.match(response.text,/【限流】.*未转发.*1 秒/);
  assert.doesNotMatch(JSON.stringify(response),/private-sample|BAN|话题/);
  assert.equal(h.lastResponse.headers.get("X-Bucket-Wait"),null);
  assert.equal(await h.ctx.storage.getAlarm(),null);assert.equal(config(h).pending,0);
  h.restart();await h.send(h.pm(11,4));assert.equal(await h.lastResponse.text(),"OK");
  h.advance(1);await h.send(attachment(h,11,5,"","document"));
  assert.equal(await h.lastResponse.text(),"OK");
  await h.send(h.pm(11,6));
  h.advance(2000);await h.send(h.pm(11,7));
  await h.pump();assert.equal(alerts(h).at(-1).reply_parameters.message_id,6);
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id),[1,2,3,5,7]);
  assert.equal(h.count("sendMessage"),2);
  assert.equal(config(h).api,7);assert.equal(config(h).received,5);
  assert.equal(config(h).rejectionsSent,2);assert.equal(config(h).reserved,0);
  assert.equal(h.stubCalls,8);
});

test("automatic silence explains duration once and suppresses subsequent requests at the edge",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  for(let mid=1;mid<=8;mid++) await h.send(h.pm(11,mid));
  const n=h.stubCalls;await h.send(h.pm(11,9));
  assert.equal(h.stubCalls,n);assert.equal(await h.lastResponse.text(),"OK");
  h.advance(1100);await h.pump();
  assert.equal(alerts(h).length,2);
  assert.equal(alerts(h)[0].reply_parameters.message_id,4);
  assert.match(alerts(h)[1].text,/限流.*1 分钟.*合计 4 条/);
  assert.equal(config(h).rejectionsSent,2);assert.equal(config(h).received,3);
  h.advance(58900);await h.send(h.pm(11,10));assert.equal(h.count("forwardMessage"),4);
});

test("ban alerts only the affected user, once on transition and with a bounded first rejection",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  await h.send(h.admin(81,"/ban"));await h.send(h.admin(81,"/ban"));
  const notices=h.calls.filter(c=>c.chat_id>0);
  assert.equal(notices.length,1);assert.equal(notices[0].chat_id,11);
  assert.match(notices[0].text,/封禁（BAN）/);
  await h.send(h.pm(11,42));h.advance(1100);await h.pump();const reply=alerts(h).at(-1);
  assert.match(reply.text,/封禁（BAN）.*未转发/);assert.doesNotMatch(reply.text,/限流/);
  assert.equal(reply.chat_id,11);assert.equal(reply.reply_parameters.message_id,42);
  h.restart();await h.send(h.pm(11,43));assert.equal(await h.lastResponse.text(),"OK");
  await h.send(h.pm(12,44));assert.equal(h.calls.at(-1).message_id,44);
  await h.send(h.admin(81,"/unban"));await h.send(h.pm(11,45));
  assert.ok(h.db.user(11).challenge);assert.equal(config(h).rejectionsSent,1);
});

test("failed ban notice cannot undo moderation, retry or create a stranded task",async()=>{
  const h=rig();h.seed(11,81);
  h.override=(method,b)=>{if(method==="sendMessage" && b.chat_id===11) throw Error("offline");};
  await h.send(h.admin(81,"/ban"));await h.pump();
  assert.equal(h.db.user(11).ban,true);assert.equal(config(h).pending,0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
  assert.equal(h.calls.filter(c=>c.chat_id===11).length,1);
});

test("one quoted album warning for a denied group, no successful album receipts or duplicated alerts",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  for(let i=1;i<=3;i++) await h.send(attachment(h,11,i,"g"+i));
  await h.send(attachment(h,11,4,"g4"));const msg=alerts(h)[0];
  assert.match(msg.text,/相册限流.*未转发.*3 组/);assert.equal(msg.reply_parameters.message_id,4);
  assert.equal(h.lastResponse.headers.get("X-Media-Block"),null);
  const n=h.stubCalls;
  for(let i=5;i<14;i++) await h.send(attachment(h,11,i,"g4"));
  assert.equal(h.stubCalls,n);
  h.advance(3100);await h.pump();
  assert.equal(h.count("forwardMessage"),3);assert.equal(h.count("sendMessage"),1);
  assert.equal(config(h).rejectionsSent,1);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("media and text strikes are independent; media mute, daily limits and cooldown have different reasons",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);h.seed(13,83);
  for(let i=1;i<=30;i++) await h.send(attachment(h,11,i,"g"+Math.ceil(i/10)));
  for(let i=31;i<=33;i++) await h.send(h.pm(11,i));
  h.advance(2000); // The next media denials must count only against the media strike limit.
  for(let i=34;i<=35;i++) await h.send(attachment(h,11,i));
  assert.equal(h.db.quiet(11),false);
  h.advance(300);await h.send(attachment(h,11,36));
  h.advance(1000);await h.pump();assert.match(alerts(h).at(-1).text,/限流.*15 分钟/);
  h.db.tx(m=>{m.media=800;const u=h.db.user(13);u.cooldown=h.now()+60000;h.db.save(u);});
  h.advance(2000);await h.send(attachment(h,12,8));
  assert.match(alerts(h,12)[0].text,/媒体限流.*机器人.*08:00/);
  await h.send(h.pm(13,9));assert.match(alerts(h,13)[0].text,/验证冷却.*1 分钟/);
});

test("denial feedback is metered, fails closed on rollback and never spends the management reserve",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  for(let i=1;i<=3;i++) await h.send(h.pm(11,i));
  const sql=h.ctx.storage.sql,exec=sql.exec, denied=h.pm(11,4);
  sql.exec=(q,...args)=>{if(q.startsWith("UPDATE config")) throw Error("rollback");return exec(q,...args);};
  assert.equal(await h.request(denied),503);sql.exec=exec;
  assert.equal(config(h).api,3);assert.equal(config(h).rejectionsSent,0);
  await h.send(denied);assert.equal(alerts(h)[0].reply_parameters.message_id,4);
  h.db.tx(m=>{m.rejectionsSent=200;m.firstAlerts=50;});await h.send(h.pm(11,5));
  assert.equal(await h.lastResponse.text(),"OK");assert.equal(config(h).api,4);
  assert.equal(config(h).reserved,0);assert.match(h.bot.usage(),/拒绝提示入队 200/);
  h.advance(DAY);for(let i=6;i<=9;i++) await h.send(h.pm(11,i));
  assert.equal(config(h).rejectionsSent,1);
  h.db.tx(m=>m.api=7560);assert.equal(await h.send(h.pm(11,10)),503);
  assert.equal(config(h).api,7560);
});

test("uncertain forward, explicit failure and partial batch quote only the source and never infer missing IDs",async t=>{
  t.mock.method(console,"warn",()=>{});
  for(const [outcome,pattern] of [[{unknown:true},/未能确认投递/],[{rejected:true},/转发失败/],
      [{ok:true,result:[{message_id:91}]},/本批 2 项.*可能部分已送达/]]) {
    const h=rig();h.seed(11,81);
    h.override=m=>m.startsWith("forward")?outcome:null;
    if(outcome.ok) {
      await h.send(attachment(h,11,9,"album"));await h.send(attachment(h,11,3,"album"));
      h.advance(3200);await h.pump();
    } else await h.send(h.pm(11,3));
    const b=h.calls.at(-1);assert.equal(b.method,"sendMessage");
    assert.equal(b.chat_id,11);assert.equal(b.reply_parameters.message_id,3);
    assert.match(b.text,pattern);assert.equal(h.count("sendMessage"),1);
    assert.equal(await h.ctx.storage.getAlarm(),null);
  }
});

test("Telegram 429 exhaustion quotes the private original with a separate provider-limit reason",async t=>{
  t.mock.method(console,"warn",()=>{});
  const h=rig();h.seed(11,81);
  h.override=m=>m==="forwardMessage"?{retry:2}:null;
  await h.send(h.pm(11,35));
  for(let i=0;i<3;i++){h.advance(2100);await h.pump();}
  const b=h.calls.at(-1);
  assert.equal(b.chat_id,11);assert.equal(b.reply_parameters.message_id,35);
  assert.match(b.text,/Telegram 限流.*未转发.*重试已停止/);assert.equal(config(h).pending,0);
});
test("custom low API budget caps feedback; forged or unrelated commands cannot trigger an alert",async()=>{
  const h=rig();h.env.DAILY_API_LIMIT="10";h.restart();h.seed(11,81);
  for(let i=1;i<=3;i++) await h.send(h.pm(11,i));
  assert.equal(await h.request(h.pm(11,20),{auth:"invalid"}),403);
  await h.send(h.pm(11,30,"","/start@UnrelatedBot"));assert.equal(await h.lastResponse.text(),"OK");
  assert.equal(config(h).api,3);
  await h.send(h.pm(11,4));assert.equal(alerts(h)[0].reply_parameters.message_id,4);
  await h.send(h.pm(11,5));assert.equal(await h.lastResponse.text(),"OK");
  assert.match(h.bot.usage(),/拒绝提示入队 1 \/ 1/);assert.equal(config(h).api,4);
});

test("100 rapid texts after a ban cost one DO call on a warm edge and an unban invalidates the hint",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);h.seed(12,82);
  await h.send(h.admin(81,"/ban"));
  const calls=h.stubCalls;
  for(let i=1;i<=100;i++) {
    await h.request(h.pm(11,i));
    assert.equal(h.lastResponse.headers.get("X-Ban-Wait"),null);
    assert.equal(await h.lastResponse.text(),"OK");
  }
  assert.equal(h.stubCalls,calls+1);assert.equal(h.count("forwardMessage"),0);
  await h.send(h.pm(12,1));assert.equal(h.count("forwardMessage"),1);
  h.advance(3000);await h.pump();assert.match(alerts(h).at(-1).text,/封禁（BAN）.*未转发/);await h.request(h.pm(11,101));assert.equal(h.stubCalls,calls+3);
  assert.equal(await h.lastResponse.text(),"OK");
  await h.send(h.admin(81,"/unban"));await h.send(h.pm(11,102));
  assert.ok(h.db.user(11).challenge);
});
test("a ban hint does not slide on edge hits and expires after an unban from a different isolate",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  await h.send(h.admin(81,"/ban"));await h.request(h.pm(11,1));
  const admin=h.admin(81,"/unban");
  await webhook(new Request(origin+"/webhook",{method:"POST",
    headers:{"Content-Type":"application/json","X-Telegram-Bot-Api-Secret-Token":h.env.WEBHOOK_SECRET},
    body:JSON.stringify(admin)}),{...h.env});
  await h.pump();assert.equal(h.db.user(11).ban,false);
  h.advance(2999);const calls=h.stubCalls;await h.request(h.pm(11,2));assert.equal(h.stubCalls,calls);
  h.advance(1);await h.send(h.pm(11,3));assert.ok(h.db.user(11).challenge);
});
