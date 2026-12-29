import test from "node:test";
import assert from "node:assert/strict";
import {webhook} from "../src/edge.js";
import {rig} from "./fixture.js";

function setup(t,seed=true,legacy=false) {
  const h=rig(legacy);
  t.mock.method(Date,"now",h.now);
  t.mock.method(console,"warn",()=>{});
  t.after(()=>h.raw.close());
  if(seed) h.seed(11,81);
  h.tick=async ms=>{h.advance(ms);await h.pump();};
  h.meta=()=>JSON.parse(h.raw.prepare("SELECT usage FROM config").get().usage);
  h.fresh=(mid,group="",uid=11)=>{
    const p=h.pm(uid,mid,group,group?"":"hello");
    p.message.date=Math.floor(h.now()/1000);
    if(group) p.message.photo=[{file_id:"sample"}];
    return p;
  };
  h.cold=async p=>{
    const res=await webhook(new Request("https://test.invalid/webhook",{
      method:"POST",headers:{"content-type":"application/json",
      "x-telegram-bot-api-secret-token":h.env.WEBHOOK_SECRET},body:JSON.stringify(p)}),{...h.env});
    await h.pump();return res;
  };
  h.notes=(uid=11)=>h.calls.filter(c=>c.chat_id===uid && c.method==="sendMessage");
  h.sent=()=>h.calls.filter(c=>c.method.startsWith("forward")).flatMap(c=>c.message_ids||[c.message_id]);
  h.copied=()=>h.calls.filter(c=>c.method.startsWith("copy")).flatMap(c=>c.message_ids||[c.message_id]);
  return h;
}

for(const group of ["","album"]) test("late private content cannot cross two close intervals: "+group,async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/close"));await h.tick(2000);
  const old=h.fresh(1,group);
  const lookup=h.db.unseenSignature;
  h.db.unseenSignature=()=>{throw Error("interrupted")};
  assert.equal(await h.send(old),503);h.db.unseenSignature=lookup;
  await h.tick(3000);await h.send(h.admin(81,"/open"));await h.tick(2000);
  const gap=h.fresh(2);
  await h.tick(2000);await h.send(h.admin(81,"/close"));await h.tick(3000);
  const older=h.fresh(3);await h.tick(2300);await h.send(h.admin(81,"/open"));h.restart();
  await h.cold(old);await h.cold(old);await h.cold(gap);await h.cold(older);
  await h.tick(5000);await h.send(h.fresh(4));await h.tick(60000);
  // Even the gap belonged to a session that has since ended.
  assert.deepEqual(h.sent(),[4]);
  assert.ok(h.notes().some(x=>x.reply_parameters?.message_id===2 && /原会话已结束/.test(x.text)));
  assert.equal(h.notes().filter(x=>x.reply_parameters?.message_id===1 && x.text.includes("未转发")).length,1);
});
for(const cmd of ["/pause","/ban","/close"])test("rejected protected command is final after refill: "+cmd,async t=>{
  const h=setup(t);
  for(let i=0;i<12;i++)await h.send(h.admin(0,"/status"));
  const x=h.admin(cmd==="/pause"?0:81,cmd);
  assert.equal(await h.send(x),200);
  await h.tick(7000);h.restart();await h.cold(x);await h.tick(2000);
  const changed=()=>!!(h.db.service.until||h.db.user(11).ban||h.db.user(11).closed);
  assert.equal(changed(),false);
  assert.equal(h.meta().staffLimited,1);
  assert.equal(h.notes(33).filter(m=>m.text.includes(cmd+" 未执行")).length,1);
  await h.send(h.admin(cmd==="/pause"?0:81,cmd));assert.equal(changed(),true);
});
for(const cmd of ["/pause","/close","/ban","/reset","/trust","/open","/unban"])test("in-flight staff album on "+cmd,async t=>{
  const h=setup(t);
  for(let i=0;i<3;i++){
    const p=h.admin(81,"",33,"a");p.message.photo=[{}];await h.send(p);
  }
  await h.send(h.admin(cmd==="/pause"?0:81,cmd,44));
  await h.tick(4500);await h.tick(1500);
  if(["/trust","/open","/unban"].includes(cmd)){
    assert.deepEqual(h.copied(),[1,2,3]);assert.equal(h.notes(33).length,0);
  }else{
    assert.deepEqual(h.copied(),[]);assert.equal(h.notes(33).length,1);
    assert.match(h.notes(33)[0].text,/未发送.*取消.*1、2、3/);
    assert.equal(h.notes(44).length,0);assert.equal(h.meta().staffCancelled,1);
  }
});
for(const revoked of [true,false])test("paused staff reply after 429 checks live role before cancellation report "+revoked,async t=>{
  const h=setup(t);h.override=m=>m==="copyMessage"?{retry:10}:null;
  await h.send(h.admin(81,"hi"));await h.send(h.admin(0,"/pause",44));
  if(revoked)h.roles.delete(33);
  h.restart();await h.tick(12000);await h.tick(1500);
  assert.equal(h.count("copyMessage"),1);
  assert.equal(h.notes(33).length,revoked?0:1);assert.equal(h.meta().staffCancelled,1);
  assert.equal(h.meta().staffUnreported||0,revoked?1:0);
});
for(const mode of ["ban","pause","timer"])test("late arrival after "+mode+" has one outcome across replays",async t=>{
  const h=setup(t);
  await h.send(mode==="ban"?h.admin(81,"/ban"):h.admin(0,mode==="timer"?"/pause 1":"/pause"));
  await h.tick(2000);const p=h.fresh(1);await h.tick(60000);
  if(mode==="ban"){await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));}
  if(mode==="pause")await h.send(h.admin(0,"/resume"));
  await h.tick(2000);await h.send(p);await h.tick(2000);h.restart();await h.cold(p);
  await h.send(h.fresh(2));assert.deepEqual(h.sent(),[2]);
  const notes=h.notes().filter(c=>c.reply_parameters?.message_id===1);
  assert.equal(notes.length,1);assert.match(notes[0].text,/未转发/);
});
for(const missing of [true,false])test("one action for a lost or ambiguous topic "+missing,async t=>{
  const h=setup(t);
  h.override=m=>m==="forwardMessage"?(missing?{rejected:true,missing:true,issue:"E201"}:
    {ok:true,result:{message_id:99,chat:{id:-100123},message_thread_id:555}}):null;
  await h.send(h.fresh(1));await h.tick(2000);
  assert.equal(h.notes().length,1);
  assert.match(h.notes()[0].text,missing?/未转发.*话题.*验证/:/核对/);
  if(!missing)assert.doesNotMatch(h.notes()[0].text,/重新发送|请重发/);
  assert.equal(h.db.user(11).thread,null);
});

test("topic events and ambiguous reopening seconds fence old arrivals",async t=>{
  const h=setup(t);
  const event=async closed=>{
    const p=h.admin(81,"");p.message[closed?"forum_topic_closed":"forum_topic_reopened"]={};
    p.message.date=Math.floor(h.now()/1000);await h.send(p);
  };
  await event(true);await h.tick(3000);const old=h.fresh(1);await h.tick(2200);
  await event(false);await h.send(h.fresh(2));await h.tick(1500);await h.cold(old);
  await h.send(h.fresh(3));assert.deepEqual(h.sent(),[3]);
  assert.match(h.notes()[0].text,/状态已变更|刚恢复/);
});

test("a real closed-topic rejection permits manual recovery",async t=>{
  const h=setup(t);h.override=m=>m==="forwardMessage"?{rejected:true,issue:"E202"}:null;
  await h.send(h.fresh(1));assert.equal(h.db.user(11).closed,true);
  h.override=null;await h.tick(1500);await h.send(h.admin(81,"/open"));
  assert.equal(h.count("reopenForumTopic"),1);await h.tick(2000);await h.send(h.fresh(2));
  assert.deepEqual(h.sent(),[1,2]);assert.equal(h.notes().length,1);
});

test("legacy quiz tokens survive migration without an extra rates write",async t=>{
  const h=setup(t,false);
  h.db.tx(()=>h.db.run("INSERT INTO rates VALUES(?,?,?)","quiz:11",0,h.now()));
  await h.send(h.fresh(1));assert.equal(h.db.user(11).challenge,undefined);
  await h.tick(100000);await h.send(h.fresh(2));
  const u=h.db.user(11);assert.ok(u.challenge);assert.equal(u.quizBudget.value,0);
  h.restart();assert.deepEqual(h.db.user(11).quizBudget,u.quizBudget);
  assert.ok(h.db.run("SELECT stamp FROM rates WHERE id='quiz:11'").stamp<h.now());
  const m=h.meta();assert.ok(m.writeKinds.intake && m.writeKinds.delivery && m.writeKinds.cleanup);
  assert.equal(Object.values(m.writeKinds).reduce((a,b)=>a+b,0),m.write);
  assert.match(h.bot.usage(),/写入分项.*接收.*投递.*清理.*距接收保护线/);
});

for(const ok of [true,false])test("in-flight duplicate shares only a verified outcome "+ok,async t=>{
  const h=setup(t);const p=h.fresh(1);
  const original=h.bot.accept.bind(h.bot);let release;
  const delay=new Promise(resolve=>{release=resolve;});
  h.bot.accept=async x=>{await delay;return ok?original(x):new Response(null,{status:200});};
  const jobs=Array.from({length:8},()=>h.request(p));
  await new Promise(resolve=>setImmediate(resolve));release();
  assert.deepEqual(await Promise.all(jobs),Array(8).fill(ok?200:503));
  await h.pump();assert.equal(h.stubCalls,1);assert.deepEqual(h.sent(),ok?[1]:[]);
});

test("a confirmed pause only suppresses completed seconds for this sender",async t=>{
  const h=setup(t);
  await h.send(h.admin(0,"/pause"));await h.tick(2000);
  const batch=Array.from({length:30},(_,i)=>h.fresh(i+1));
  await h.tick(2000);const start=h.stubCalls;
  for(const p of batch)await h.request(p);
  assert.equal(h.stubCalls-start,1);
  await h.send(h.fresh(31,"",12));assert.equal(h.stubCalls-start,2);
  await h.cold(h.admin(0,"/resume"));await h.send(h.fresh(32));
  assert.match((await h.lastResponse.json()).text,/恢复.*未转发/);
  await h.tick(1000);await h.send(h.fresh(33));
  assert.deepEqual(h.sent(),[33]);
});

test("no false ACK if control rejection could not be committed",async t=>{
  const h=setup(t);h.db.tx(m=>{m.controlDrops=240;h.db.take("maintenance:33",1,60000);});
  const p=h.admin(81,"/ban");
  assert.equal(await h.send(p),503);
  assert.ok(h.db.unseenSignature({type:"admin",mid:p.message.message_id,update:p.update_id}));
  await h.tick(6000);await h.cold(p);assert.equal(h.db.user(11).ban,true);
});

test("mixed delayed notices list only refused messages, surviving a restart",async t=>{
  const h=setup(t);
  let id=10;
  for(const [close,open,thread] of [["/close","/open",81],["/pause","/resume",0],["/ban","/unban",81]]){
    await h.send(h.admin(thread,close));await h.tick(2000);
    const old=h.fresh(id++);await h.tick(2000);await h.send(h.admin(thread,open));
    if(open==="/unban")await h.send(h.admin(81,"/trust"));
    await h.tick(1500);await h.send(old);await h.send(h.fresh(id++));await h.tick(1500);
  }
  h.restart();await h.tick(60000);
  assert.deepEqual(h.sent(),[11,13,15]);
  const results=h.notes().filter(c=>c.reply_parameters);
  assert.equal(results.length,2);
  assert.match(results[1].text,/未转发.*12、14/);
  assert.equal(h.meta().pending,0);
});

test("genuine trust changes still revoke a buffered reply and report only to the sender",async t=>{
  const h=setup(t);
  h.db.tx(()=>{const u=h.db.user(11);u.verified=h.now()+60000;h.db.save(u);});
  const x=h.admin(81,"",33,"g");x.message.photo=[{}];await h.send(x);
  await h.send(h.admin(81,"/trust",44));await h.tick(4000);await h.tick(1000);
  assert.deepEqual(h.copied(),[]);assert.equal(h.notes(44).length,0);
  assert.match(h.notes(33)[0].text,/相册.*未发送.*取消/);
});

for(const [first,next,field] of [["/ban","/open","ban"],["/close","/unban","closed"],
  ["/ban","/trust","ban"],["/close","/reset","closed"]])
  for(const actor of [33,44])test("role retry survives "+first+" then "+next+" by "+actor,async t=>{
    const h=setup(t);
    h.override=m=>m==="getChatMember"?{retry:4}:null;
    await h.send(h.admin(81,first));h.override=null;
    await h.tick(1000);await h.send(h.admin(81,next,actor));
    h.restart();await h.tick(5000);await h.send(h.fresh(301));
    assert.equal(h.db.user(11)[field],true);
    assert.deepEqual(h.sent(),[]);assert.equal(h.meta().staffCancelled,0);
  });

for(const [first,next] of [["/ban","/unban"],["/close","/open"],["/reset","/trust"],["/trust","/ban"]])
  test("superseded "+first+" before "+next+" has one private outcome",async t=>{
    const h=setup(t),p=h.admin(81,first);
    h.override=m=>m==="getChatMember"?{retry:4}:null;
    await h.send(p);h.override=null;
    await h.tick(1000);await h.send(h.admin(81,next,44));
    h.restart();await h.tick(5000);await h.cold(p);
    assert.equal(h.meta().staffCancelled,1);assert.equal(h.notes(44).length,0);
    assert.equal(h.notes(33).length,1);assert.match(h.notes(33)[0].text,/未执行.*取代/);
    assert.equal(h.db.user(11).ban,next==="/ban");assert.equal(h.db.user(11).closed,false);
    assert.equal(h.db.user(11).verified,next==="/ban"?0:"trusted");
  });

for(const next of ["/reset","/open"])test("topic API retry after "+next,async t=>{
  const h=setup(t);
  h.override=m=>m==="closeForumTopic"?{retry:4}:null;
  await h.send(h.admin(81,"/close"));h.override=null;
  await h.tick(1000);await h.send(h.admin(81,next,44));h.restart();await h.tick(5000);
  assert.equal(h.count("closeForumTopic"),next==="/reset"?2:1);
  assert.equal(h.db.user(11).closed,next==="/reset");
  assert.equal(h.notes(33).filter(c=>c.text.includes("取代")).length,next==="/reset"?0:1);
});

for(const cmd of ["/trust","/reset","quiz","legacy"])test("historical verification reason after "+cmd,async t=>{
  const h=setup(t);
  h.db.tx(()=>{
    const u=h.db.user(11);u.verified=0;u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);
  });
  await h.tick(2000);const old=h.fresh(1);await h.tick(61000);
  if(cmd==="quiz") {
    await h.send(h.fresh(2));await h.send(h.answer(11,h.db.user(11).challenge));
  } else if(cmd==="legacy") h.db.tx(()=>{
    const u=h.db.user(11);u.restrictedAt=u.cooledAt;u.rejectBefore=u.cooldown;delete u.cooldown;h.db.save(u);
  });
  else await h.send(h.admin(81,cmd));
  h.restart();await h.cold(old);await h.cold(old);
  const notes=h.notes().filter(c=>c.reply_parameters?.message_id===1);
  assert.equal(notes.length,1);assert.match(notes[0].text,cmd==="legacy"?/接收受限/:/验证冷却/);
  assert.doesNotMatch(notes[0].text,/封禁|重新验证/);assert.ok(!h.sent().includes(1));
});

test("paused staff receive at most one private alert each per continuous pause",async t=>{
  const h=setup(t);
  await h.send(h.admin(0,"/pause",44));await h.tick(2000);
  const p=h.admin(81,"hi");p.message.date=h.now()/1000;
  await h.send(p);h.restart();await h.cold(p);await h.send(h.admin(0,"/pause",44));
  await h.send(h.admin(81,"again"));
  for(let i=0;i<3;i++) {
    const a=h.admin(81,"",44,"album");a.message.photo=[{}];await h.send(a);
  }
  for(const id of [33,44]){
    assert.equal(h.notes(id).length,1);assert.match(h.notes(id)[0].text,/未发送.*暂停/);
  }
  await h.send(h.admin(0,"/resume"));await h.tick(2000);await h.cold(p);
  await h.send(h.admin(0,"/pause"));await h.send(h.admin(81,"again"));
  assert.equal(h.notes(33).length,2);assert.deepEqual(h.copied(),[]);
});
test("revoked staff never receive a pause alert or execute retried controls",async t=>{
  const h=setup(t);
  h.override=m=>m==="getChatMember"?{retry:4}:null;
  await h.send(h.admin(81,"/ban"));h.override=null;h.roles.delete(33);
  await h.send(h.admin(0,"/pause",44));await h.send(h.admin(81,"hi"));await h.tick(5000);
  assert.equal(h.notes(33).length,0);assert.equal(h.db.user(11).ban,false);
  assert.deepEqual(h.copied(),[]);
});

test("an unrelated verification reset cannot swallow a retried close confirmation",async t=>{
  const h=setup(t);
  h.override=m=>m==="sendMessage"?{retry:5}:null;
  await h.send(h.admin(81,"/close"));h.override=null;
  await h.send(h.admin(81,"/reset"));h.restart();await h.tick(5500);
  assert.match(h.calls.at(-1).text,/已确认关闭/);
});

test("legacy action watermark applies to each family only once",async t=>{
  const h=setup(t);
  h.db.tx(()=>{
    const u=h.db.user(11);u.lastAction=2;u.lastControl=1;h.db.save(u);
  });
  const old=h.admin(81,"/ban");h.admin(81,"/open");
  const delayed=h.admin(81,"/ban");
  await h.send(h.admin(81,"/open"));h.restart();await h.cold(old);
  assert.equal(h.db.user(11).ban,false);await h.cold(delayed);
  assert.equal(h.db.user(11).ban,true);
  assert.deepEqual(h.db.user(11).controlOrder,{topic:4,verify:3,ban:3});
});

for(const mode of ["pause","closed","ban","cooldown"])
  test("bounded historical refusals keep exact references and recovery boundaries: "+mode,async t=>{
    const h=setup(t);
    await h.send(h.fresh(99));await h.tick(2000);
    if(mode==="cooldown") h.db.tx(()=>{
      const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);
    });
    else await h.send(h.admin(mode==="pause"?0:81,mode==="closed"?"/close":"/"+mode));
    await h.tick(2500);
    const old=Array.from({length:40},(_,i)=>h.fresh(100+i));
    await h.tick(3000);
    const boundary=h.fresh(140);
    if(mode!=="cooldown") await h.send(h.admin(mode==="pause"?0:81,
      mode==="closed"?"/open":mode==="pause"?"/resume":"/unban"));
    if(mode==="cooldown" || mode==="ban")await h.send(h.admin(81,"/trust"));
    await h.tick(1500);h.calls.length=0;
    // Duplicate of a previously accepted identity must not appear in any receipt.
    const accepted=h.fresh(99);accepted.message.date=old[0].message.date;
    await h.cold(accepted);
    for(const p of old.slice(0,32))assert.equal((await h.cold(p)).status,200);
    h.restart();await h.tick(62000);
    const before=h.meta().write;
    for(const p of old.slice(32))assert.equal((await h.cold(p)).status,200);
    await h.cold(old[0]);await h.cold(old[39]);
    assert.equal(h.meta().write,before);assert.equal(h.meta().denials.late,32);
    assert.equal(h.notes().length,2);assert.equal(h.notes()[0].reply_parameters.message_id,100);
    assert.match(h.notes()[1].text,/不再逐条提醒/);
    assert.ok(h.notes()[1].text.includes(old.slice(1,32).map(p=>p.message.message_id).join("、")));
    assert.doesNotMatch(h.notes()[1].text,/99|132/);
    const reply=await h.cold(boundary);await h.tick(62000);
    if(mode==="pause"){
      const inline=await reply.json();
      assert.equal(inline.reply_parameters.message_id,140);assert.match(inline.text,/刚恢复/);
    } else assert.ok(h.notes().some(c=>c.reply_parameters.message_id===140));
    await h.send(h.fresh(141));assert.deepEqual(h.sent(),[141]);
  });
test("interrupted history commit cannot acknowledge or suppress the first receipt",async t=>{
  const h=setup(t);await h.send(h.admin(0,"/pause"));await h.tick(3000);
  const p=h.fresh(11);await h.tick(3000);await h.send(h.admin(0,"/resume"));
  h.db.remember=()=>{throw Error("rollback")};
  assert.equal(await h.send(p),503);
  assert.equal(h.db.run("SELECT value FROM rates WHERE id LIKE 'history:%'"),undefined);
  h.restart();await h.cold(p);await h.cold(p);
  assert.equal(h.notes().length,1);assert.deepEqual(h.sent(),[]);
});

for(const kind of ["pause","ban","cooldown"])test("a prior "+kind+" keeps its refusal interval after another cycle",async t=>{
  const h=setup(t);
  const begin=async()=>{
    if(kind==="cooldown") h.db.tx(()=>{
      const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+300000;u.verified=0;h.db.save(u);
    });
    else await h.send(h.admin(kind==="pause"?0:81,"/"+kind));
    await h.tick(2200);
  };
  const end=async()=>{
    await h.tick(2500);
    if(kind==="pause")await h.send(h.admin(0,"/resume"));
    else {
      if(kind==="ban")await h.send(h.admin(81,"/unban"));
      await h.send(h.admin(81,"/trust"));
    }
    await h.tick(2000);
  };
  await begin();
  const old=Array.from({length:36},(_,i)=>h.fresh(100+i));
  await end();
  for(const msg of old)assert.equal((await h.cold(msg)).status,200);
  await h.tick(65000);
  const gap=h.fresh(150);await h.send(gap);await h.tick(2000);
  await begin();const newer=h.fresh(160);
  h.restart();const active=h.notes().length;
  await h.cold(old[35]);await h.tick(1200);
  assert.equal(h.notes().length,active);
  await end();
  h.restart();h.calls.length=0;
  const before=h.meta().write;
  for(const msg of [old[0],...old.slice(32),gap])assert.equal((await h.cold(msg)).status,200);
  assert.equal(h.meta().write,before);assert.equal(h.notes().length,0);
  await h.cold(newer);await h.tick(65000);await h.send(h.fresh(170));
  assert.deepEqual(h.sent(),[170]);assert.equal(h.notes().length,1);
  assert.equal(h.notes()[0].reply_parameters.message_id,160);
  assert.match(h.notes()[0].text,kind==="cooldown"?/冷却/:kind==="pause"?/暂停/:/封禁/);
});

for(const mode of ["normal","already","revoked","timer","newPause"])
  test("late staff album is scoped to its original pause: "+mode,async t=>{
    const h=setup(t);
    await h.send(h.admin(0,mode==="timer"?"/pause 1":"/pause",44));await h.tick(2100);
    if(mode==="already")await h.send(h.admin(81,"during"));
    const old=Array.from({length:3},()=>{
      const p=h.admin(81,"",33,"late");
      p.message.photo=[{}];p.message.date=Math.floor(h.now()/1000);return p;
    });
    await h.tick(mode==="timer"?61000:2500);
    if(mode!=="timer")await h.send(h.admin(0,"/resume",44));
    await h.tick(2100);
    if(mode==="newPause")await h.send(h.admin(0,"/pause",44));
    if(mode==="revoked")h.roles.delete(33);
    h.restart();
    for(const msg of old)assert.equal((await h.cold(msg)).status,200);
    await h.tick(5000);h.restart();await h.cold(old[0]);await h.tick(2500);
    assert.deepEqual(h.copied(),[]);assert.equal(h.notes(44).length,0);
    assert.equal(h.notes(33).length,mode==="revoked"?0:1);
    if(!["already","revoked"].includes(mode))assert.match(h.notes(33)[0].text,/未发送.*发送时服务已暂停/);
    if(mode==="newPause"){
      await h.send(h.admin(81,"new"));await h.tick(1500);assert.equal(h.notes(33).length,2);
    }
  });

for(const stop of ["history","headroom"])
  test("history stop preserves live intake, dedup and boundary checks across UTC: "+stop,async t=>{
    const h=setup(t);h.seed(12,82);
    await h.send(h.admin(0,"/pause"));await h.tick(2200);
    const old=h.fresh(10),other=h.fresh(11,"",12);
    await h.tick(2100);const boundary=h.fresh(12);await h.send(h.admin(0,"/resume"));
    await h.tick(2000);
    h.db.tx(m=>{if(stop==="history")m.historyCost=12800;else m.write=56000;});
    await h.cold(old);const before=h.meta().write;
    assert.ok(h.meta().historyThrough);assert.equal((await h.cold(other)).status,200);
    assert.equal(h.meta().write,before);assert.equal(h.notes().length,0);
    const response=await h.cold(boundary);
    if(stop==="history") assert.match((await response.json()).text,/刚恢复/);
    else {
      assert.equal(response.status,503);
      assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",boundary.update_id),undefined);
      assert.equal(h.meta().write,before);
    }
    await h.send(h.fresh(20,"",12));assert.deepEqual(h.sent(),[20]);
    await h.tick(86400000-h.now()%86400000+1100);h.restart();
    if(stop==="headroom") assert.match((await (await h.cold(boundary)).json()).text,/刚恢复/);
    assert.equal(await (await h.cold(boundary)).text(),"OK");
    await h.cold(old);await h.cold(other);
    await h.send(h.fresh(21));assert.deepEqual(h.sent(),[20,21]);
    assert.equal(h.notes().length,0);assert.equal(h.meta().historyCost,0);
    await h.send(h.admin(0,"/pause"));await h.tick(2100);
    const today=h.fresh(22);await h.tick(2100);await h.send(h.admin(0,"/resume"));
    await h.tick(2000);await h.cold(today);assert.equal(h.notes().length,1);
  });

for(const prior of ["ban","closed"])test("later pause respects "+prior+" refusals and earlier successful IDs",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,prior==="ban"?"/ban":"/close"));await h.tick(2000);
  const old=Array.from({length:34},(_,i)=>h.fresh(i+10));
  await h.tick(2500);await h.send(h.admin(81,prior==="ban"?"/unban":"/open"));
  if(prior==="ban")await h.send(h.admin(81,"/trust"));
  await h.tick(2000);
  for(const p of old)await h.send(p);
  await h.tick(65000);const gap=h.fresh(100);await h.send(gap);
  await h.tick(2500);await h.send(h.admin(0,"/pause"));await h.tick(2500);
  await h.send(h.admin(0,"/resume"));await h.tick(2000);h.restart();
  const before=h.meta().write;
  for(const p of [old[32],old[33],gap])assert.equal((await h.cold(p)).status,200);
  assert.equal(h.meta().write,before);
  await h.send(h.fresh(101));assert.deepEqual(h.sent(),[100,101]);
});

test("expired cooldown retains earlier ban before the next quiz succeeds",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/ban"));await h.tick(2200);
  const old=h.fresh(21);await h.tick(2200);await h.send(h.admin(81,"/unban"));await h.tick(2000);
  h.db.tx(()=>{
    const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+300000;h.db.save(u);
  });
  await h.tick(301000);h.restart();await h.cold(old);
  assert.match(h.notes().at(-1).text,/发送时已被封禁/);assert.deepEqual(h.sent(),[]);
});

async function banCycle(h) {
  await h.tick(2200);await h.send(h.admin(81,"/ban"));
  await h.tick(2300);await h.send(h.admin(81,"/unban"));
  await h.send(h.admin(81,"/trust"));await h.tick(2000);
}

for(const mode of ["before","gap","cooldown"])test("stale cutoff has bounded, accurate receipts: "+mode,async t=>{
  const h=setup(t);
  if(mode==="gap")await banCycle(h);
  const delivered=h.fresh(99);
  await h.send(delivered);
  const old=Array.from({length:35},(_,i)=>h.fresh(100+i));
  if(mode==="cooldown") {
    await h.tick(2100);
    h.db.tx(()=>{
      const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);
    });
    await h.tick(62000);
  } else await banCycle(h);
  h.calls.length=0;h.restart();
  await h.cold(delivered);
  await Promise.all([h.cold(old[0]),h.cold(old[0])]);
  assert.equal(h.notes().length,1);
  assert.equal(h.notes()[0].reply_parameters.message_id,100);
  assert.equal(h.notes()[0].text,"【未转发】接收状态已变更，请核对后补发。");
  for(const x of old.slice(1,32))await h.cold(x);
  await h.tick(62000);
  assert.equal(h.notes().length,2);
  assert.match(h.notes()[1].text,/不再逐条提醒/);
  assert.ok(h.notes()[1].text.includes(old.slice(1,32).map(p=>p.message.message_id).join("、")));
  assert.doesNotMatch(h.notes()[1].text,/99|132|封禁|冷却/);
  assert.ok(h.meta().historyCost>0 && h.meta().historyCost<=12800);
  await h.cold(old[32]);await h.send(h.fresh(150));await banCycle(h);
  await h.send(h.admin(0,"/pause"));await h.tick(2200);await h.send(h.admin(0,"/resume"));await h.tick(2200);
  // The latest cutoff now follows the pause, but a prior one predates it.
  await banCycle(h);
  await h.tick(86400000-h.now()%86400000+1100);h.restart();
  const write=h.meta().write,notes=h.notes().length;
  for(const p of [old[0],...old.slice(32)])assert.equal((await h.cold(p)).status,200);
  assert.equal(h.meta().write,write);assert.equal(h.notes().length,notes);
  await h.send(h.fresh(151));assert.deepEqual(h.sent(),[150,151]);
});

test("history cutoff never consumes transition seconds, new updates or uncertain confirmations",async t=>{
  const h=setup(t);h.seed(12,82);
  const old=h.fresh(11),other=h.fresh(12,"old");
  await h.tick(2100);
  const start=h.fresh(13);await h.send(h.admin(81,"/ban"));
  await h.tick(2100);const end=h.fresh(14);await h.send(h.admin(81,"/unban"));
  await h.send(h.admin(81,"/trust"));await banCycle(h);
  h.calls.length=0;
  h.db.tx(m=>{m.historyCost=12800;});
  await h.cold(old);assert.ok(h.meta().historyThrough);
  h.restart();const write=h.meta().write;
  const inspect=p=>h.bot.accept({type:"private",uid:11,botId:"555",update:p.update_id,
    mid:p.message.message_id,sent:p.message.date,edge:{inspect:true}});
  assert.equal((await inspect(other)).status,503);
  assert.equal((await h.cold(other)).status,200);
  assert.equal(h.meta().write,write);
  for(const p of [start,end]){
    await h.cold(p);await h.tick(62000);
    assert.equal(h.notes().at(-1).reply_parameters.message_id,p.message.message_id);
  }
  assert.equal(h.notes().length,2);
  const live=h.fresh(15);
  await h.send(live);assert.equal((await inspect(live)).status,200);
  await h.send(h.fresh(16,"",12));assert.deepEqual(h.sent(),[15,16]);
});

test("prior album rejection rolls back all charges, markers and reminders on error",async t=>{
  const h=setup(t);
  const old=h.fresh(51,"old"),part=h.fresh(52,"old");
  await banCycle(h);h.calls.length=0;
  const push=h.db.push;
  h.db.push=()=>{throw Error("rollback");};
  assert.equal(await h.send(old),503);h.db.push=push;
  assert.equal(h.db.run("SELECT value FROM rates WHERE id LIKE 'history:%' OR id LIKE 'reject:%'"),undefined);
  assert.equal(h.meta().historyCost||0,0);
  h.restart();await h.cold(old);await h.cold(part);await h.cold(old);
  assert.ok(h.meta().historyCost>0);
  assert.equal(h.notes().length,1);assert.equal(h.notes()[0].reply_parameters.message_id,51);
  await h.send(h.fresh(53,"new"));await h.tick(6000);
  assert.deepEqual(h.sent(),[53]);
});

test("a later cutoff cannot silently acknowledge an unresolved pre-pause message",async t=>{
  const h=setup(t);
  const p=h.fresh(77);
  await h.tick(2200);await h.send(h.admin(0,"/pause"));
  await h.tick(2200);await h.send(h.admin(0,"/resume"));
  await banCycle(h);h.calls.length=0;
  h.db.tx(m=>{m.historyCost=12800;m.rejectionsSent=200;m.firstAlerts=50;});
  assert.equal((await h.cold(p)).status,503);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",p.update_id),undefined);
  h.db.tx(m=>{m.firstAlerts=0;});
  // Restoring the notification pool alone cannot spend the live SQL reserve.
  h.restart();assert.equal((await h.cold(p)).status,503);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",p.update_id),undefined);
  await h.tick(86400000-h.now()%86400000+2000);
  h.restart();assert.equal((await h.cold(p)).status,200);
  await h.cold(p);assert.equal(h.notes().length,1);
  assert.match(h.notes()[0].text,/未转发.*暂停/);
  assert.deepEqual(h.sent(),[]);
});

test("mixed cutoff and transition reminders never claim a ban or include accepted IDs",async t=>{
  const h=setup(t);
  const older=h.fresh(41),other=h.fresh(42);
  await h.tick(2100);await h.send(h.admin(81,"/ban"));
  await h.tick(2100);const edge=h.fresh(43);
  await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));
  await h.tick(2100);h.calls.length=0;
  await h.cold(older);await h.cold(other);await h.send(h.fresh(44));await h.cold(edge);
  await h.tick(62000);
  assert.deepEqual(h.sent(),[44]);assert.equal(h.notes().length,2);
  assert.match(h.notes()[1].text,/未转发.*核对后补发.*42、43/);
  assert.doesNotMatch(h.notes()[1].text,/封禁|冷却|44/);
});

function photo(h,mid,uid=11) {
  const p=h.fresh(mid,"",uid);
  delete p.message.text;
  p.message.photo=[{file_id:"fixture"}];
  return p;
}

async function autoMute(h,base) {
  for(let i=0;i<8;i++)await h.cold(h.fresh(base+i));
  const v=h.db.flood(11);
  assert.equal(v.mutedAt,h.now());assert.ok(v.until>h.now());
  await h.tick(v.until-h.now()+1200);await h.tick(2200);
}

for(const mode of ["mute","personal","global"])test("automatic cutoff uses one original-day budget: "+mode,async t=>{
  const h=setup(t);h.seed(12,82);
  if(mode!=="mute")await h.tick(86400000-h.now()%86400000-60000);
  const make=i=>mode==="mute"?h.fresh(i):photo(h,i);
  const old=Array.from({length:36},(_,i)=>make(100+i));
  const good=make(99);await h.cold(good);await h.tick(6500);
  if(mode==="mute")await autoMute(h,200);
  else {
    h.db.tx(m=>{
      if(mode==="global")m.media=799;
      else {
        const v=h.db.flood(11);
        v.media.count=99;h.db.saveFlood(11,v,h.now());
      }
    });
    await h.cold(photo(h,200,mode==="global"?12:11));
    await h.tick(60000);
  }
  h.restart();h.calls.length=0;
  await h.cold(good);
  await Promise.all([h.cold(old[0]),h.cold(old[0])]);
  for(const p of old.slice(1))assert.equal((await h.cold(p)).status,200);
  await h.tick(62000);await h.tick(2100);
  assert.equal(h.meta().denials.late,32);
  assert.ok(h.meta().historyCost>0 && h.meta().historyCost<=12800);
  assert.equal(h.notes().length,2);
  assert.match(h.notes()[0].text,/未转发.*延迟/);
  assert.equal(h.notes()[0].reply_parameters.message_id,100);
  assert.match(h.notes()[1].text,/不再逐条提醒/);
  assert.doesNotMatch(h.notes()[1].text,/99|132/);
  assert.deepEqual(h.sent(),[]);
  if(mode==="mute") {
    await autoMute(h,300);
    await h.tick(86400000-h.now()%86400000+1100);
  }
  await h.send(h.admin(0,"/pause"));await h.tick(1100);
  await h.send(h.admin(0,"/resume"));await h.tick(2200);
  // A new restriction following the pause cannot erase an earlier decision.
  await banCycle(h);h.restart();
  const write=h.meta().write,notes=h.notes().length;
  for(const p of [old[0],...old.slice(32)])assert.equal((await h.cold(p)).status,200);
  assert.equal(h.meta().write,write);assert.equal(h.notes().length,notes);
  h.calls.length=0;
  await h.cold(make(400));await h.cold(h.fresh(401,"",12));
  assert.deepEqual(h.sent(),[400,401]);assert.equal(h.meta().pending,0);
});

for(const mode of ["mute","personal","global"])test("history stop protects real transition seconds: "+mode,async t=>{
  const h=setup(t);
  const now=h.now(),media=mode!=="mute";
  const make=i=>media?photo(h,i):h.fresh(i);
  const old=make(10);
  await h.tick(2200);const start=make(11);
  const stop=media?now+86400000-now%86400000:h.now()+60000;
  h.db.tx(m=>{
    const v={hits:[]};
    if(media)Object.assign(mode==="global"?m:v,{mediaStoppedAt:h.now(),mediaStop:stop});
    else Object.assign(v,{mutedAt:h.now(),until:stop});
    h.db.saveFlood(11,v,h.now());
  });
  await h.tick(2000);const inside=make(12);
  await h.tick(stop-h.now());const end=make(13);
  await h.tick(2000);h.db.tx(m=>{m.historyCost=12800;});
  h.restart();
  await h.cold(old);assert.ok(h.meta().historyThrough);
  const write=h.meta().write;
  await h.cold(inside);await h.cold(old);assert.equal(h.meta().write,write);
  await h.cold(start);await h.tick(62000);await h.cold(end);await h.tick(62000);
  assert.deepEqual(h.notes().map(n=>n.reply_parameters.message_id),media?[11]:[11,13]);
  assert.deepEqual(h.sent(),media?[13]:[]);
});

for(const mode of ["mute","ban","cooldown"])test("partial album across a cutoff requests only missing items: "+mode,async t=>{
  const h=setup(t);
  const [a,b,c]=[10,11,12].map(i=>h.fresh(i,"part"));
  await h.cold(a);await h.tick(4500);await h.tick(3000);
  if(mode==="mute")await autoMute(h,20);
  else if(mode==="ban")await banCycle(h);
  else {
    h.db.tx(()=>{const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);});
    await h.tick(62000);
  }
  h.restart();await h.cold(c);await h.cold(b);await h.cold(a);await h.cold(c);
  await h.tick(62000);
  const notes=h.notes().filter(n=>n.reply_parameters?.message_id<20);
  assert.deepEqual(h.sent().filter(id=>id<20),[10]);
  assert.equal(notes.length,1);assert.equal(notes[0].reply_parameters.message_id,12);
  assert.match(notes[0].text,/未转发.*核对整组.*只补发缺项/);
});

test("a failed automatic cutoff transaction remains retryable and cannot charge the reminder twice",async t=>{
  const h=setup(t);
  const p=h.fresh(10,"batch");
  await h.tick(2000);await autoMute(h,20);h.calls.length=0;
  const push=h.db.push;h.db.push=()=>{throw Error("rollback");};
  assert.equal((await h.cold(p)).status,503);h.db.push=push;
  assert.equal(h.db.run("SELECT 1 FROM rates WHERE id LIKE 'history:%' OR id LIKE 'reject:%'"),undefined);
  assert.equal(h.meta().historyCost||0,0);
  h.restart();await h.cold(p);const cost=h.meta().historyCost;
  assert.ok(cost>0);h.restart();await h.cold(p);
  assert.equal(h.meta().historyCost,cost);assert.equal(h.notes().length,1);
});

for(const mode of ["mute","personal","global"])test("missing limit start never justifies a silent cutoff: "+mode,async t=>{
  const h=setup(t);
  await h.tick(86400000-h.now()%86400000-20000);
  const p=mode==="mute"?h.fresh(11):photo(h,11);
  await h.tick(3100);
  h.db.tx(m=>{
    if(mode==="global")m.media=800;
    else if(mode==="personal")h.db.saveFlood(11,{hits:[],media:{day:m.day,count:100}},h.now());
    else h.db.saveFlood(11,{hits:[],until:h.now()+10000},h.now());
  });
  if(mode==="global")await h.cold(photo(h,12));
  await h.tick(21000);h.db.tx(m=>{m.historyCost=12800;});
  h.restart();await h.cold(p);await h.tick(61000);await h.cold(p);
  assert.equal(h.notes().filter(n=>n.reply_parameters?.message_id===11).length,1);
  assert.deepEqual(h.sent(),[]);assert.equal(h.meta().historyThrough,undefined);
});

test("a lost confirmation only resolves through an exact identity after automatic refusal",async t=>{
  const h=setup(t);
  const a=h.fresh(11),b=h.fresh(12);
  await h.tick(2500);await autoMute(h,20);h.calls.length=0;
  const inspect=async p=>(await h.bot.accept({type:"private",uid:11,botId:"555",mid:p.message.message_id,
    sent:p.message.date,update:p.update_id,edge:{inspect:true}})).status;
  await h.cold(a);h.db.tx(m=>{m.historyCost=12800;});
  await h.cold(b);h.restart();
  assert.equal(await inspect(a),200);assert.equal(await inspect(b),503);
  const write=h.meta().write;
  await h.cold(a);await h.cold(b);
  assert.equal(h.meta().write,write);assert.deepEqual(h.sent(),[]);
  assert.deepEqual(h.notes().map(n=>n.reply_parameters.message_id),[11]);
});

for(const mode of ["pause","ban","close"]) test("no buffering or replay across /"+mode,async t=>{
  const h=setup(t);h.seed(12,82);
  const global=mode==="pause",thread=global?0:81;
  await h.send(h.admin(thread,"/"+mode));await h.tick(2100);
  const old=[h.fresh(21),h.fresh(22,"pair"),h.fresh(23,"pair")];
  const late=h.fresh(24),start=h.fresh(25);start.message.text="/start";
  const response=await h.cold(old[0]);
  const text=global?(await response.json()).text:h.notes().at(-1).text;
  assert.match(text,/未转发.*不暂存.*不会自动/);
  assert.match(text,global?/恢复后/:mode==="ban"?/解封后/:/管理员重开后/);
  for(const p of [...old.slice(1),start])assert.equal((await h.cold(p)).status,200);
  await h.tick(2500);
  const u=h.db.user(11,true);
  assert.deepEqual(u.pending,[]);assert.deepEqual(u.albums,{});assert.ok(!u.challenge);
  assert.deepEqual(h.sent(),[]);assert.equal(h.meta().pending,0);
  h.restart();
  await h.send(h.admin(thread,global?"/resume":mode==="ban"?"/unban":"/open"));
  if(mode==="ban") {
    assert.equal(h.db.user(11).verified,0);
    await h.send(h.admin(81,"/trust"));
  }
  await h.tick(2200);
  for(const p of [...old,late,start])await h.cold(p);
  await h.tick(62000);await h.cold(h.fresh(26));await h.tick(5000);
  assert.deepEqual(h.sent(),[26]);assert.equal(h.meta().pending,0);
});

test("open, resume and unban only lift their own restriction",async t=>{
  const h=setup(t);h.seed(12,82);
  for(const [thread,cmd] of [[81,"/close"],[0,"/pause"],[0,"/resume"]])
    await h.send(h.admin(thread,cmd));
  await h.tick(2400);await h.cold(h.fresh(11));await h.cold(h.fresh(12,"",12));
  assert.deepEqual(h.sent(),[12]);
  await h.send(h.admin(0,"/pause"));await h.send(h.admin(81,"/ban"));await h.send(h.admin(81,"/open"));
  assert.equal(h.db.user(11).ban,true);assert.equal(h.db.service.until,-1);
  await h.tick(2400);await h.cold(h.fresh(13,"",12));await h.send(h.admin(0,"/resume"));
  await h.tick(2400);await h.cold(h.fresh(14));await h.cold(h.fresh(15,"",12));
  assert.deepEqual(h.sent(),[12,15]);
});

for(const kind of ["before","same","blocked","full","verified","album","legacy"])
  test("exhausted rejection budget returns only local retry for "+kind,async t=>{
    const h=setup(t);h.seed(12,82);
    const old=h.fresh(10,kind==="album"?"kept":"");
    if(kind==="before")await h.tick(2100);
    h.db.tx(m=>{
      const u=h.db.user(11);
      if(["full","verified","album"].includes(kind)){
        if(kind!=="verified"){u.verified=0;u.challenge={until:h.now()+180000};}
        u.pending=Array.from({length:kind==="verified"?10:5},(_,i)=>({mid:i+1,group:"kept"}));
      } else if(kind==="blocked")u.blockedUntil=h.now()+600000;
      else {u.closed=true;if(kind!=="legacy")u.closedAt=h.now();}
      h.db.save(u);m.historyCost=12800;
    });
    await h.tick(8000);const before=h.meta().write;
    for(let i=0;i<3;i++){
      const r=await h.bot.accept({type:"private",uid:11,botId:"555",update:old.update_id,
        mid:10,group:old.message.media_group_id,sent:old.message.date});
      assert.equal(r.status,503);assert.equal(r.headers.get("X-TP-Limit"),"local");
      assert.equal(r.headers.has("X-TP-Ack"),false);h.restart();
    }
    assert.equal((await h.cold(old)).status,503);
    assert.equal(h.meta().write,before);assert.ok(!h.db.flood(11));
    assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",old.update_id),undefined);
    assert.equal(h.db.run("SELECT 1 FROM rates WHERE id LIKE 'reject:%'"),undefined);
    assert.equal((await h.cold(h.fresh(20,"",12))).status,200);
    assert.deepEqual(h.sent(),[20]);assert.equal(h.meta().pending,0);
  });

test("an active closure shares its 32 delayed receipts through restart, pause, reopen and UTC",async t=>{
  const h=setup(t);
  await h.tick(86400000-h.now()%86400000-120000);
  await h.send(h.admin(81,"/close"));await h.tick(2100);
  const packets=Array.from({length:40},(_,i)=>h.fresh(10+i));
  for(const p of packets){await h.tick(2200);p.message.date=Math.floor(h.now()/1000)-2;}
  await h.tick(7000);
  for(const p of packets)await h.cold(p);
  assert.equal(h.db.user(11).closedCount,32);
  assert.equal(h.meta().denials.closed,32);assert.ok(!h.db.quiet(11));
  const notes=h.notes().length;
  h.restart();await h.send(h.admin(0,"/pause"));await h.cold(packets[37]);
  await h.send(h.admin(0,"/resume"));await h.send(h.admin(81,"/open"));
  await h.tick(65000);h.restart();const write=h.meta().write;
  for(const p of packets)await h.cold(p);
  assert.equal(h.meta().write,write);assert.equal(h.notes().length,notes);
  await h.cold(h.fresh(60));assert.deepEqual(h.sent(),[60]);
});

test("a closed partial album and a concurrent namesake keep separate outcomes",async t=>{
  const h=setup(t);h.seed(12,82);
  const photos=uid=>[10,11,12].map(mid=>h.fresh(mid,"same",uid));
  const [a,b,c]=photos(11),[d,e,f]=photos(12);
  await h.cold(a);await h.tick(8000);await h.send(h.admin(81,"/close"));
  await h.tick(65000);
  await Promise.all([c,e,b,a,d,c,f,f].map(h.cold));await h.tick(6500);await h.tick(3000);
  h.restart();await h.send(h.admin(81,"/open"));await h.tick(2100);
  for(const item of [a,b,c,d,e,f])await h.cold(item);
  await h.tick(62000);
  assert.equal(h.notes().length,1);assert.equal(h.notes()[0].reply_parameters.message_id,12);
  assert.match(h.notes()[0].text,/相册有未转发项.*已关闭.*不会自动补发.*重开后.*核对整组.*只补发缺项/);
  const forwarded=h.calls.filter(c=>c.method.startsWith("forward"));
  assert.deepEqual(forwarded.map(c=>[c.from_chat_id,c.message_thread_id,c.message_ids||[c.message_id]]),
    [[11,81,[10]],[12,82,[10,11,12]]]);
  assert.equal(h.meta().pending,0);
});

test("only a verified /open can release /close, including after a native reopen",async t=>{
  const h=setup(t);h.seed(12,82);
  await h.send(h.admin(81,"/close"));await h.tick(2300);h.restart();
  const event=h.admin(81,"");event.message.forum_topic_reopened={};
  await h.send(event);assert.equal(h.db.user(11).closed,true);
  await h.send(h.admin(81,"/open",99));await h.tick(2000);
  const start=h.fresh(11);start.message.text="/start";await h.cold(start);
  const album=h.fresh(12,"album");await h.cold(album);
  await h.send(h.admin(81,"ordinary reply"));await h.tick(2300);
  await h.cold(h.fresh(13,"",12));
  await h.cold(h.fresh(14,"",13));
  assert.ok(h.db.user(13).challenge);assert.equal(h.db.user(11).thread,81);
  assert.deepEqual(h.sent(),[13]);assert.deepEqual(h.copied(),[]);
  const late=h.fresh(15);await h.tick(2000);
  h.restart();await h.send(h.admin(81,"/open"));
  assert.equal(h.count("reopenForumTopic"),1);assert.equal(h.db.user(11).closed,false);
  await h.tick(2500);await h.cold(late);await h.cold(album);await h.cold(start);
  await h.cold(h.fresh(16));await h.tick(62000);
  assert.deepEqual(h.sent(),[13,16]);assert.equal(h.meta().pending,0);
});

test("failed closed-topic intake rolls back the active count, strike and receipt",async t=>{
  const h=setup(t);await h.send(h.admin(81,"/close"));await h.tick(2100);
  const p=h.fresh(10);await h.tick(6500);
  const before=h.meta(),push=h.db.push;
  h.db.push=()=>{throw Error("uncommitted");};
  assert.equal((await h.cold(p)).status,503);h.db.push=push;
  assert.equal(h.meta().write,before.write);assert.equal(h.meta().historyCost,before.historyCost);
  assert.ok(!h.db.flood(11));assert.ok(!h.db.user(11).closedCount);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",p.update_id),undefined);
  h.restart();await h.cold(p);const cost=h.meta().historyCost;
  assert.equal(h.db.user(11).closedCount,1);
  assert.ok(cost>=h.meta().writeKinds.intake-before.writeKinds.intake+32);
  await h.cold(p);assert.equal(h.meta().historyCost,cost);assert.equal(h.notes().length,1);
  await h.send(h.admin(81,"/open"));await h.tick(2500);
  for(let i=0;i<33;i++) {
    const old=h.fresh(100+i);old.message.date=p.message.date;
    await h.cold(old);
  }
  assert.equal(h.meta().denials.late,31);assert.deepEqual(h.sent(),[]);
});

test("five-second active gate threshold does not widen and exact identities survive recovery",async t=>{
  const h=setup(t);await h.send(h.admin(81,"/close"));await h.tick(2000);
  const a=h.fresh(10),b=h.fresh(11);await h.tick(5000);
  await h.cold(a);assert.equal(h.db.user(11).closedCount,undefined);
  await h.tick(1);await h.cold(b);assert.equal(h.db.user(11).closedCount,1);
  await h.tick(1100);await h.send(h.admin(81,"/open"));await h.tick(2200);
  h.restart();await h.cold(a);await h.cold(b);await h.cold(h.fresh(12));
  assert.deepEqual(h.sent(),[12]);
});

for(const stop of ["history","headroom"])test("active ban protects live traffic without approving unrelated identities: "+stop,async t=>{
  const h=setup(t);h.seed(12,82);
  const before=h.fresh(21);await h.tick(2100);
  await h.send(h.admin(81,"/ban"));const boundary=h.fresh(22);
  await h.tick(2300);const inside=h.fresh(23,"pair");
  await h.tick(2000);
  h.db.tx(m=>{if(stop==="history")m.historyCost=12800;else m.write=56000;});
  const prior=h.meta().write;
  assert.equal((await h.cold(inside)).status,200);
  assert.ok(h.meta().historyThrough);
  assert.equal(h.meta().write,prior+2);
  // A confirmed active-ban hint cannot mask pending pre-ban submissions.
  for(const x of [before,boundary])assert.equal(await h.request(x),503);
  h.restart();assert.equal((await h.cold(inside)).status,200);
  assert.equal(h.meta().write,prior+2);
  const inspect=await h.bot.accept({type:"private",uid:11,mid:23,update:inside.update_id,
    botId:"555",sent:inside.message.date,edge:{inspect:true}});
  assert.equal(inspect.status,503);assert.ok(!inspect.headers.has("X-TP-Ack"));
  await h.cold(h.fresh(24,"",12));
  await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));
  await h.tick(2200);await h.cold(inside);
  await h.cold(h.fresh(25));assert.deepEqual(h.sent(),[24,25]);
  assert.equal(h.meta().pending,0);
});

test("ban warning persists once per hour, shortens on unban and never crosses accounts",async t=>{
  const h=setup(t);h.seed(12,82);
  await h.send(h.admin(81,"/ban"));await h.tick(2500);
  const x=h.fresh(31,"same");await h.cold(x);await h.tick(2000);
  const start=h.meta(),old=h.fresh(32);
  assert.ok(start.historyCost>=32);
  assert.equal(h.db.user(11).refusals.at(-1).kind,"ban");
  for(let i=0;i<20;i++){
    h.restart();await h.tick(62000);
    await h.cold(h.fresh(40+i,i%2?"set"+i:""));
  }
  assert.equal(h.meta().write,start.write);assert.equal(h.meta().historyCost,start.historyCost);
  await h.cold(h.fresh(31,"same",12));await h.tick(6500);
  await h.tick(3600000-20*62000);
  await h.cold(h.fresh(65));await h.tick(3000);
  const replies=()=>h.notes().filter(n=>n.reply_parameters);
  assert.deepEqual(replies().map(n=>n.reply_parameters.message_id),[31,65]);
  await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));
  await h.tick(2600);h.restart();await h.cold(x);await h.cold(old);await h.cold(h.fresh(66));
  assert.deepEqual(h.sent(),[31,66]);assert.equal(replies().length,2);
});

for(const kind of ["ban","pause"])test("rollback cannot commit a warning window, album marker or budget: "+kind,async t=>{
  const h=setup(t);const x=h.fresh(101,"album");
  await h.tick(2200);await h.send(h.admin(kind==="ban"?81:0,"/"+kind));await h.tick(3000);
  if(kind==="pause")await h.send(h.admin(0,"/resume"));
  else x.message.date=Math.floor(h.now()/1000);
  const prior=h.meta(),sql=h.ctx.storage.sql,exec=sql.exec;
  sql.exec=(s,...args)=>{if(s.startsWith("UPDATE config SET usage"))throw Error("rollback");return exec(s,...args);};
  assert.equal((await h.cold(x)).status,503);sql.exec=exec;
  assert.equal(h.meta().write,prior.write);assert.equal(h.meta().historyCost,prior.historyCost);
  assert.equal(h.db.user(11).refusals,undefined);
  assert.equal(h.db.run("SELECT 1 FROM rates WHERE id LIKE 'pauseAlbum:%' OR id LIKE 'reject:%'"),undefined);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",x.update_id),undefined);
  h.restart();await h.cold(x);await h.tick(3200);await h.cold(x);
  assert.equal(h.notes().filter(n=>n.reply_parameters).length,1);
  assert.ok(h.meta().historyCost>=32);assert.deepEqual(h.sent(),[]);
});

for(const mode of ["pause","ban","close"])for(const phase of ["album","split","replay","fresh","race","exact"])
  test("album delivery across "+mode+" with "+phase,async t=>{
    const h=setup(t);h.seed(12,82);
    const inline=[],post=async p=>{
      const r=await h.cold(p);assert.equal(r.status,200);
      if(r.headers.get("content-type")?.includes("json"))inline.push(await r.json());
    };
    const thread=mode==="pause"?0:81;
    const a=h.fresh(10,"g");await post(a);await h.tick(5500);await h.tick(2100);
    const pre=h.fresh(11,"g");await h.tick(1300);await post(h.admin(thread,"/"+mode));await h.tick(2500);
    const x=h.fresh(12,"g"),y=h.fresh(13,"g"),z=h.fresh(14);
    if(phase==="race")await post(pre);
    if(["fresh","replay"].includes(phase))await post(z);
    if(phase!=="fresh")await post(x);else await post(z);
    if(phase==="exact"){await h.tick(60500);h.restart();}
    if(["album","replay","exact"].includes(phase))await post(y);
    await h.tick(2500);h.restart();
    await post(h.admin(thread,({pause:"/resume",ban:"/unban",close:"/open"})[mode]));
    if(mode==="ban")await post(h.admin(81,"/trust"));
    await h.tick(2300);
    if(phase==="race")await post(pre);
    for(const item of phase==="fresh"?[z]:[x,y,x])await post(item);
    await h.tick(64000);h.restart();await post(h.fresh(20));await h.tick(3000);
    await post(h.fresh(21,"",12));await h.tick(3000);
    const album=[...inline,...h.notes()].filter(c=>c.reply_parameters?.message_id<14);
    assert.ok(album.length<=1);
    if(mode==="pause" && phase!=="fresh") {
      assert.equal(album.length,1);assert.match(album[0].text,/未转发.*暂停.*核对整组.*只补发缺项/);
    }
    assert.deepEqual(h.sent(),[10,20,21]);assert.equal(h.meta().pending,0);
  });

const orders=a=>a.length?a.flatMap(x=>orders(a.filter(y=>x!==y)).map(r=>[x,...r])):[[]];
const controls=orders(["close","ban","pause"]);
for(const order of controls)for(const release of controls)
  test("independent controls "+order+" then release "+release,async t=>{
    const h=setup(t);h.seed(12,82);
    const delayed=[],expected=[];
    const post=async x=>assert.equal((await h.cold(x)).status,200);
    const undo={ban:"unban",pause:"resume",close:"open"};
    for(const [i,name] of [...order,...release.map(x=>undo[x])].entries()) {
      await post(h.admin(["pause","resume"].includes(name)?0:81,"/"+name));await h.tick(2500);
      const u=h.db.user(11),paused=h.db.service.until===-1;
      assert.equal(!!(u.ban || u.closed || paused),i<5);
      if(i<5){
        const old=h.fresh(100+i);delayed.push(h.fresh(200+i));
        await post(old);await post(old);
      } else await post(h.admin(81,"/trust"));
      if(!paused)expected.push(300+i);
      await post(h.fresh(300+i,"",12));await h.tick(2400);h.restart();
    }
    for(const item of delayed.reverse()){await post(item);await h.tick(1500);}
    await h.tick(61000);h.restart();
    const fresh=h.fresh(401);await post(fresh);await post(fresh);await h.tick(8500);
    const out=h.calls.filter(c=>c.method.startsWith("forward")).map(c=>[c.from_chat_id,c.message_thread_id,c.message_id]);
    assert.deepEqual(out,[...expected.map(i=>[12,82,i]),[11,81,401]]);
    assert.equal(h.meta().pending,0);
  });

test("inline pause markers are atomic, sender scoped and never block a new item",async t=>{
  const h=setup(t);h.seed(12,82);
  await h.send(h.admin(0,"/pause"));await h.tick(3000);
  const x=h.fresh(11,"same"),sql=h.ctx.storage.sql,exec=sql.exec;
  sql.exec=(s,...args)=>{if(s.startsWith("UPDATE config SET usage"))throw Error("rollback");return exec(s,...args);};
  assert.equal((await h.cold(x)).status,503);sql.exec=exec;
  assert.equal(h.db.run("SELECT 1 FROM rates WHERE id LIKE 'pauseAlbum:%'"),undefined);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",x.update_id),undefined);
  h.restart();
  for(const item of [x,h.fresh(11,"same",12)]){
    const notice=await (await h.cold(item)).json();
    assert.equal(notice.chat_id,item.message.from.id);
    assert.match(notice.text,/只补发缺项/);
  }
  await h.tick(61000);h.restart();
  assert.equal(await (await h.cold(h.fresh(12,"same"))).text(),"OK");
  await h.tick(2000);await h.send(h.admin(0,"/resume"));await h.tick(2200);
  await h.cold(h.fresh(13,"same"));await h.tick(7200);
  assert.deepEqual(h.sent(),[13]);assert.equal(h.meta().pending,0);
});

for(const kind of ["ban","pause","inherited"])test("concurrent refusal and live delivery at the reserve: "+kind,async t=>{
  const h=setup(t);h.seed(12,82);
  const before=h.fresh(11);
  await h.tick(2400);
  if(kind==="inherited") h.db.tx(()=>{
    const u=h.db.user(11);u.ban=true;delete u.bannedAt;h.db.save(u);
  });
  else await h.send(h.admin(kind==="ban"?81:0,"/"+kind));
  await h.tick(2400);
  const inside=h.fresh(12,"g");
  await h.tick(2400);
  if(kind==="pause") await h.send(h.admin(0,"/resume"));
  await h.tick(2400);h.db.tx(m=>m.write=56000);
  const live=h.fresh(13,"",12);
  const responses=await Promise.all([before,inside,live,before,live].map(h.cold));
  assert.deepEqual(responses.map(r=>r.status),[503,kind==="inherited"?503:200,200,503,200]);
  await h.tick(3200);h.restart();await h.cold(live);await h.tick(4100);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",before.update_id),undefined);
  assert.deepEqual(h.sent(),[13]);assert.equal(h.meta().pending,0);
});

test("a pause at the write reserve distinguishes the current millisecond from a confirmed refusal",async t=>{
  const h=setup(t);
  await h.send(h.admin(0,"/pause"));await h.tick(3000);
  h.db.tx(m=>m.write=56000);
  const prior=h.meta().write,x=h.fresh(21,"same");
  assert.equal((await h.cold(x)).status,503);
  await h.tick(1200);
  assert.equal((await h.cold(x)).status,200);
  assert.equal(h.meta().write,prior);
  assert.equal(h.meta().pauseNotices||0,0);
  h.restart();await h.send(h.admin(0,"/resume"));await h.tick(2100);
  await h.cold(x);await h.cold(h.fresh(22));await h.tick(3000);
  assert.deepEqual(h.sent(),[22]);assert.equal(h.meta().pending,0);
});

for(const group of ["","pair"])for(const load of ["late","headroom","history"])
  test("reopen never accepts unresolved previous-session messages: "+load+" "+group,async t=>{
    const h=setup(t);h.seed(12,82);
    const old=group?[h.fresh(2,group),h.fresh(1,group)]:[h.fresh(1)];
    await h.tick(4100);await h.send(h.admin(81,"/close"));await h.tick(2100);
    if(load!=="late") {
      h.db.tx(m=>{if(load==="headroom")m.write=56000;else m.historyCost=12800;});
      for(const p of old) assert.equal((await h.cold(p)).status,503);
    }
    await h.tick(7200000);await h.send(h.admin(81,"/open"));
    assert.equal(h.db.user(11).reopenedSecond,Math.floor(h.now()/1000));
    await h.tick(2100);h.restart();
    const live=h.fresh(4,"",12),fresh=h.fresh(3);
    const responses=await Promise.all([...old,live,fresh].map(h.cold));
    assert.deepEqual(responses.map(r=>r.status),[...old.map(()=>load==="late"?200:503),200,200]);
    await h.tick(7500);
    if(load!=="late"){
      assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",old[0].update_id),undefined);
      await h.tick(86400000-h.now()%86400000+2000);
    }
    h.restart();
    for(const p of [...old,...old,live,fresh])assert.equal((await h.cold(p)).status,200);
    await h.tick(9000);
    assert.deepEqual(h.sent().sort(),[3,4]);assert.equal(h.meta().pending,0);
    const notes=h.notes().filter(n=>n.reply_parameters);
    assert.equal(notes.length,1);
    assert.match(notes[0].text,/原会话已结束/);
    if(group)assert.match(notes[0].text,/只补发缺项/);
  });

for(const mode of ["close","pause","ban"])for(const tight of [false,true])
  test("an exact manual release second cannot revive an old item: "+mode+" tight="+tight,async t=>{
    const h=setup(t);const thread=mode==="pause"?0:81;
    await h.send(h.admin(thread,"/"+mode));await h.tick(3000);
    const p=h.fresh(81);
    if(tight)h.db.tx(m=>m.write=56000);
    assert.equal((await h.cold(p)).status,tight?503:200);
    await h.send(h.admin(thread,"/"+({close:"open",ban:"unban",pause:"resume"})[mode]));
    if(mode==="ban")await h.send(h.admin(81,"/trust"));
    const same=h.fresh(82);h.restart();await h.tick(1000);
    for(const item of [same,p,p])await h.cold(item);
    const fresh=h.fresh(83);await h.cold(fresh);await h.tick(7000);
    assert.deepEqual(h.sent(),[83]);assert.equal(h.meta().pending,0);
    if(tight){
      await h.tick(86400000-h.now()%86400000+2000);h.restart();
      for(const item of [p,fresh,same])await h.cold(item);
      await h.tick(6000);assert.deepEqual(h.sent(),[83]);
    }
  });

test("old queued private jobs and duplicate /open cannot advance the confirmed session",async t=>{
  const h=setup(t);const old=h.fresh(31);
  await h.tick(3500);await h.send(h.admin(81,"/close"));await h.tick(2200);
  h.override=m=>m==="reopenForumTopic"?{rejected:true}:undefined;
  await h.send(h.admin(81,"/open"));assert.ok(h.db.user(11).closed);
  assert.equal(h.db.user(11).reopenedSecond,undefined);
  h.override=undefined;await h.tick(2000);await h.send(h.admin(81,"/open"));
  const start=h.db.user(11).reopenedSecond;
  await h.tick(2400);const next=h.fresh(32);await h.tick(2000);
  await h.send(h.admin(81,"/open"));assert.equal(h.db.user(11).reopenedSecond,start);
  h.db.tx(()=>h.db.push({type:"private",uid:11,mid:31,update:old.update_id,sent:old.message.date}));
  h.restart();await h.tick(3000);await h.cold(next);await h.tick(5000);
  assert.deepEqual(h.sent(),[32]);
  assert.ok(h.notes().some(n=>n.reply_parameters?.message_id===31 && /未转发/.test(n.text)));
});

test("first partial pause second never invents a pre-pause send time",async t=>{
  const h=setup(t);await h.tick(310);await h.send(h.admin(0,"/pause"));
  await h.tick(250);const p=h.fresh(7);
  await h.tick(3000);await h.send(h.admin(0,"/resume"));await h.tick(2300);
  await h.cold(p);await h.cold(p);await h.tick(6000);
  assert.equal(h.notes().length,1);
  assert.match(h.notes()[0].text,/未转发.*状态已变化/);
  assert.doesNotMatch(h.notes()[0].text,/暂停前/);assert.deepEqual(h.sent(),[]);
});

for(const mode of ["pause","ban","close"])for(const early of [false,true])
  test("one album cancellation with task number and no sibling replay: "+mode+" early="+early,async t=>{
    const h=setup(t);h.seed(12,82);
    const photo=h.fresh(10,"same");
    await h.cold(photo);await h.tick(200);
    const thread=mode==="pause"?0:81;
    await h.send(h.admin(thread,"/"+mode));
    await h.tick(early?1100:4800);h.restart();
    const sibling=h.fresh(11,"same");
    const result=await h.cold(sibling);
    assert.equal(await result.text(),"OK");
    await h.tick(6500);h.restart();
    await h.send(h.admin(thread,"/"+({close:"open",pause:"resume",ban:"unban"})[mode]));
    if(mode==="ban")await h.send(h.admin(81,"/trust"));
    await h.tick(2400);await h.cold(sibling);await h.cold(photo);
    await h.cold(h.fresh(12,"same",12));await h.tick(6600);
    await h.cold(h.fresh(13,"new"));await h.tick(6200);
    const notes=h.notes().filter(n=>n.reply_parameters);
    assert.equal(notes.length,1);assert.equal(notes[0].reply_parameters.message_id,10);
    assert.match(notes[0].text,/1 项已取消.*任务 [0-9]+.*只补发缺项/);
    assert.deepEqual(h.sent(),[12,13]);assert.equal(h.meta().pending,0);
    assert.equal(await h.ctx.storage.getAlarm(),null);
  });

for(const mode of ["pause","close","ban"])
  test("separately queued photos keep all task numbers in one cancellation: "+mode,async t=>{
    const h=setup(t);h.seed(12,82);
    h.bot.drain=async()=>{};
    await h.cold(h.fresh(9,"",12));
    const photos=[13,11,12].map(mid=>h.fresh(mid,"q"));
    for(const p of photos)await h.cold(p);
    await h.cold(h.admin(mode==="pause"?0:81,"/"+mode));
    h.restart();for(let n=0;n<8;n++)await h.tick(2000);
    h.restart();for(const p of photos)await h.cold(p);
    await h.tick(4000);
    const quoted=h.notes().filter(c=>c.reply_parameters);
    assert.equal(quoted.length,1);
    assert.match(quoted[0].text,/3 项已取消.*任务 2、3、4.*只补发缺项/);
    assert.deepEqual(h.sent(),mode==="pause"?[]:[9]);
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

test("native topic events alone do not create an administrative session boundary",async t=>{
  const h=setup(t),p=h.fresh(1);
  for(const event of ["forum_topic_closed","forum_topic_reopened"]){
    await h.tick(2200);const update=h.admin(81,"");
    update.message[event]={};update.message.date=Math.floor(h.now()/1000);
    await h.send(update);
  }
  assert.equal(h.db.user(11).reopenedSecond,undefined);
  h.restart();await h.tick(2000);await h.cold(p);await h.tick(3000);
  assert.deepEqual(h.sent(),[1]);
});

// Hold Telegram role verification without stopping the real admission path.
async function holdRole(h,cmd) {
  const started=Promise.withResolvers(), role=Promise.withResolvers();
  h.override=method=>{
    if(method==="getChatMember") {
      h.override=undefined;
      started.resolve();
      return role.promise;
    }
  };
  assert.equal(await h.request(h.admin(cmd==="/ban"?81:0,cmd)),200);
  await started.promise;
  return ()=>role.resolve({ok:true,result:{user:{id:33},status:"administrator"}});
}

for(const trust of [false,true])for(const album of [false,true])
  test("ban and release ahead of queued private content: trust="+trust+" album="+album,async t=>{
    const h=setup(t);h.seed(12,82);
    const old=album?[h.fresh(101,"a"),h.fresh(102,"a")]:[h.fresh(101)];
    h.advance(2200);
    const release=await holdRole(h,"/ban");
    h.advance(1200);
    await h.request(h.admin(81,"/unban"));
    if(trust) await h.request(h.admin(81,"/trust"));
    h.advance(200);
    for(const p of old) assert.equal(await h.request(p),200);
    assert.equal(h.meta().pending,old.length+(trust?3:2));
    release();await h.tick(200);await h.tick(7000);h.restart();
    const u=h.db.user(11);
    assert.equal(u.ban,false);assert.equal(u.banVersion,1);
    assert.equal(u.challenge,undefined);assert.deepEqual(u.pending,[]);
    assert.deepEqual(h.sent(),[]);
    for(const p of old)await h.cold(p);
    const receipts=h.notes().filter(n=>n.reply_parameters);
    assert.equal(receipts.length,1);
    assert.match(receipts[0].text,/未转发.*会话状态已变更.*任务/);
    if(album)assert.match(receipts[0].text,/2 项已取消.*任务 \d+、\d+.*只补发缺项/);
    await h.cold(h.fresh(105));await h.tick(2000);
    if(!trust)await h.send(h.answer(11,h.db.user(11).challenge));
    await h.tick(4000);await h.cold(h.fresh(120,"",12));await h.tick(6000);
    assert.deepEqual(h.sent(),[105,120]);assert.equal(h.meta().pending,0);
    assert.equal(await h.ctx.storage.getAlarm(),null);
  });

for(const date of ["absent","ahead","normal"])
  test("delayed private load retry cannot outlive an unban: "+date,async t=>{
    const h=setup(t),release=await holdRole(h,"/status");
    const p=h.fresh(20);
    if(date==="absent")delete p.message.date;
    if(date==="ahead")p.message.date+=4;
    const load=h.bot.load.bind(h.bot);
    h.bot.load=async(uid,thread)=>{
      if(uid===11){h.bot.load=load;throw Error("temporary read failure");}
      return load(uid,thread);
    };
    await h.request(p);release();await h.pump();
    assert.equal(h.db.next().tries,1);
    await h.tick(500);await h.send(h.admin(81,"/ban"));
    await h.tick(700);await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));
    h.restart();await h.tick(5500);await h.cold(p);await h.tick(4000);
    assert.deepEqual(h.sent(),[]);
    assert.equal(h.notes().filter(n=>n.reply_parameters?.message_id===20).length,1);
    await h.send(h.fresh(21));assert.deepEqual(h.sent(),[21]);
    assert.equal(h.meta().pending,0);
  });

test("legacy tasks use both clocks and a no-op unban preserves new work",async t=>{
  const h=setup(t),old=Math.floor(h.now()/1000);
  h.db.tx(()=>h.db.push({type:"private",uid:11,mid:1},9000));
  await h.tick(1500);await h.send(h.admin(81,"/ban"));
  await h.tick(2100);await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));
  await h.tick(1500);
  h.db.tx(()=>h.db.push({type:"private",uid:11,mid:2,sent:old},5000));
  const release=await holdRole(h,"/status");
  await h.request(h.admin(81,"/unban"));await h.request(h.fresh(3));
  release();await h.pump();h.restart();await h.tick(9000);await h.tick(3200);
  assert.equal(h.db.user(11).banVersion,1);
  assert.deepEqual(h.sent(),[3]);assert.equal(h.meta().pending,0);
});

test("a pre-upgrade quiz after unban cannot release unproven references alongside fresh items",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/ban"));await h.tick(2000);
  await h.send(h.admin(81,"/unban"));await h.tick(2000);
  await h.send(h.fresh(10));
  h.db.tx(()=>{
    const u=h.db.user(11);delete u.banVersion;delete u.pending[0].banVersion;h.db.save(u);
  });
  h.restart();await h.tick(2500);await h.send(h.fresh(11));
  await h.send(h.answer(11,h.db.user(11).challenge));await h.tick(4500);
  assert.deepEqual(h.sent(),[11]);
  assert.equal(h.notes().filter(n=>n.reply_parameters?.message_id===10 && /未转发.*编号 10/.test(n.text)).length,1);
  assert.equal(h.meta().pending,0);
});

for(const lag of [0,2400])for(const other of [false,true])
  test("pause while album tasks await role lookup: lag="+lag+" distinct="+other,async t=>{
    const h=setup(t);h.advance(240);
    const a=h.fresh(10,"q"),b=h.fresh(11,"q"),last=h.fresh(12,other?"other":"q");
    h.advance(lag);
    const release=await holdRole(h,"/pause");
    await h.request(a);await h.request(b);
    const sending=Promise.withResolvers(),done=Promise.withResolvers();
    h.override=(m,body)=>{
      if(m==="sendMessage" && body.chat_id===-100123){sending.resolve();return done.promise;}
    };
    release();await sending.promise;h.advance(1300);
    assert.equal(h.db.service.until,-1);
    assert.equal(await h.request(last),200);
    const inline=h.lastResponse.headers.get("content-type")?.includes("json")?[await h.lastResponse.json()]:[];
    h.override=undefined;done.resolve({ok:true,result:{message_id:85,chat:{id:-100123}}});
    await h.tick(100);await h.tick(6100);h.restart();await h.cold(last);await h.tick(3100);
    const notes=[...inline,...h.notes()];
    assert.equal(notes.length,other?2:1);
    assert.equal(notes.filter(n=>/2 项已取消.*任务 2、3.*只补发缺项/.test(n.text)).length,1);
    assert.deepEqual(h.sent(),[]);assert.equal(h.meta().pending,0);
    assert.equal(await h.ctx.storage.getAlarm(),null);
  });

// Use two administrators. A reply ID newer than the command does not prove
// that the command has passed authorization or Telegram has reopened the topic.
function staffReply(h,group="",file=false) {
  const p=h.admin(81,group||file?"":"reply",44,group);
  p.message.date=Math.floor(h.now()/1000);
  if(group) p.message.photo=[{file_id:"sample"}];
  if(file) p.message.document={file_id:"sample"};
  return p;
}

async function holdRecovery(h,gate) {
  await h.send(h.admin(81,"/"+gate));
  await h.tick(2100);
  if(gate==="ban") {
    const started=Promise.withResolvers(),role=Promise.withResolvers();
    h.override=m=>{
      if(m==="getChatMember"){h.override=undefined;started.resolve();return role.promise;}
    };
    await h.request(h.admin(81,"/unban"));await started.promise;
    return ()=>role.resolve({ok:true,result:{user:{id:33},status:"administrator"}});
  }
  const started=Promise.withResolvers(),open=Promise.withResolvers();
  h.override=m=>{
    if(m==="reopenForumTopic"){h.override=undefined;started.resolve();return open.promise;}
  };
  await h.request(h.admin(81,"/open"));await started.promise;
  return ()=>open.resolve({ok:true,result:true});
}

for(const gate of ["ban","close"])for(const arrival of ["queued","late","tie"])
  for(const kind of ["text","file","album"])
    test("staff reply waits for confirmed recovery: "+[gate,arrival,kind].join(" "),async t=>{
      const h=setup(t),finish=await holdRecovery(h,gate);
      h.advance(1200);
      const old=kind==="album"?[staffReply(h,"old"),staffReply(h,"old")]:[staffReply(h,"",kind==="file")];
      assert.ok(h.db.user(11)[gate==="ban"?"ban":"closed"]);
      if(arrival==="queued")for(const p of old)assert.equal(await h.request(p),200);
      h.advance(2200);
      if(arrival==="tie")for(const p of old)p.message.date=Math.floor(h.now()/1000);
      finish();await h.pump();await h.tick(5100);h.restart();
      for(const p of old)await h.cold(p);
      await h.tick(5000);h.restart();
      for(const p of old)await h.cold(p);
      await h.tick(2000);
      assert.deepEqual(h.copied(),[]);
      const reports=h.notes(44);
      assert.equal(reports.length,1);
      assert.match(reports[0].text,/未发送.*取消.*话题 81/);
      assert.ok(reports[0].text.includes("消息编号 "+old.map(p=>p.message.message_id).join("、")));
      assert.equal(reports[0].protect_content,true);
      const live=staffReply(h);
      await h.send(live);await h.cold(live);await h.tick(4300);
      assert.deepEqual(h.copied(),[live.message.message_id]);
      assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
    });

for(const gate of ["ban","close"])for(const reverse of [false,true])
  test("mixed staff album keeps only new photos across restart "+gate+" reverse="+reverse,async t=>{
    const h=setup(t),finish=await holdRecovery(h,gate);
    h.advance(1100);
    const old=[staffReply(h,"same"),staffReply(h,"same")];
    h.advance(1400);finish();await h.pump();await h.tick(2000);
    const live=[staffReply(h,"same"),staffReply(h,"same")];
    const items=[old[0],live[1],old[1],live[0]];
    if(reverse)items.reverse();
    for(const p of items){await h.cold(p);h.restart();}
    await h.tick(5100);await h.tick(5000);
    for(const p of items)await h.cold(p);
    await h.tick(4000);
    assert.deepEqual(h.copied(),live.map(p=>p.message.message_id));
    assert.equal(h.count("copyMessages"),1);
    const notes=h.notes(44);
    assert.equal(notes.length,1);
    assert.match(notes[0].text,/相册有项目未发送.*消息编号 3、4。.*只补发缺项/);
    assert.equal(h.meta().pending,0);
  });

test("old waiting staff album cannot absorb the next session's first item",async t=>{
  const h=setup(t);
  await h.send(staffReply(h,"same"));
  await h.send(h.admin(81,"/close"));await h.send(h.admin(81,"/open"));
  await h.tick(1200);
  const fresh=staffReply(h,"same");
  await h.send(fresh);h.restart();await h.tick(5500);await h.tick(5000);
  assert.deepEqual(h.copied(),[fresh.message.message_id]);
  assert.equal(h.notes(44).length,1);
  assert.match(h.notes(44)[0].text,/消息编号 1。/);
  assert.equal(h.meta().pending,0);
});

test("revoked staff cannot receive a merged recovery report",async t=>{
  const h=setup(t),finish=await holdRecovery(h,"ban");
  const a=staffReply(h,"old"),b=staffReply(h,"old");
  h.advance(2300);finish();await h.pump();await h.tick(2100);
  await h.send(a);await h.send(b);h.roles.delete(44);h.restart();await h.tick(4100);
  assert.deepEqual(h.copied(),[]);assert.equal(h.notes(44).length,0);
  assert.equal(h.meta().staffUnreported,1);assert.equal(h.meta().pending,0);
});

for(const date of ["missing","zero","ahead","normal"])for(const group of ["","a"])
  test("private retry cannot cross a confirmed /open: "+date+" group="+group,async t=>{
    const h=setup(t),release=await holdRole(h,"/status");
    const p=h.fresh(41,group);
    if(date==="missing")delete p.message.date;
    if(date==="zero")p.message.date=0;
    if(date==="ahead")p.message.date+=4;
    const load=h.bot.load.bind(h.bot);
    h.bot.load=async(uid,thread)=>{
      if(uid===11){h.bot.load=load;throw Error("temporary read failure");}
      return load(uid,thread);
    };
    await h.request(p);release();await h.pump();
    assert.equal(h.db.next().tries,1);
    await h.tick(500);await h.send(h.admin(81,"/close"));
    await h.tick(700);await h.send(h.admin(81,"/open"));
    assert.equal(h.db.user(11).reopenVersion,1);
    h.restart();await h.tick(5900);await h.cold(p);await h.tick(4200);
    assert.deepEqual(h.sent(),[]);
    assert.equal(h.notes().filter(n=>n.reply_parameters?.message_id===41 && /未转发/.test(n.text)).length,1);
    await h.send(h.fresh(42));assert.deepEqual(h.sent(),[42]);
    assert.equal(h.meta().pending,0);
  });

test("legacy admission time backs up missing dates, failed and no-op opens do not advance the version",async t=>{
  const h=setup(t);
  h.db.tx(()=>h.db.push({type:"private",uid:11,mid:75},8000));
  await h.tick(1100);await h.send(h.admin(81,"/close"));
  h.override=m=>m==="reopenForumTopic"?{rejected:true}:undefined;
  await h.send(h.admin(81,"/open"));assert.equal(h.db.user(11).reopenVersion,undefined);
  h.override=undefined;await h.tick(1500);await h.send(h.admin(81,"/open"));
  await h.tick(1600);
  const release=await holdRole(h,"/status");
  await h.request(h.admin(81,"/open"));await h.request(h.fresh(76));
  release();await h.pump();h.restart();await h.tick(8500);
  assert.equal(h.db.user(11).reopenVersion,1);assert.deepEqual(h.sent(),[76]);
  assert.equal(h.meta().pending,0);
});

// A group can contain both a late refusal and a valid continuation. Even
// the Worker which saw the refusal must recheck the later Telegram second.
for(const gate of ["ban","close","pause"])for(const order of ["early","late","newFirst","interleaved","prior"])
  for(const cold of [false,true])test("private album across recovery: "+[gate,order,cold].join(" "),async t=>{
    const h=setup(t);h.seed(12,82);
    const send=async p=>{
      if(cold) {
        h.restart();
        assert.equal((await h.cold(p)).status,200);
      } else assert.equal(await h.send(p),200);
    };
    const before=h.fresh(100,"same"),thread=gate==="pause"?0:81;
    await h.tick(2100);await h.cold(h.admin(thread,"/"+gate));await h.tick(1200);
    const a=h.fresh(101,"same"),b=h.fresh(102,"same");
    if(order==="early")await send(a);
    await h.tick(1300);
    await h.cold(h.admin(thread,"/"+({ban:"unban",close:"open",pause:"resume"})[gate]));
    if(gate==="ban")await h.cold(h.admin(thread,"/trust"));
    await h.tick(1200);
    const c=h.fresh(104,"same"),d=h.fresh(105,"same");
    const items=order==="prior"?[before,c,d]:order==="newFirst"?[d,c,a,b]:
      order==="interleaved"?[d,a,c,b]:[a,b,c,d];
    for(const p of items)await send(p);
    await h.tick(6200);h.restart();
    for(const p of items)await h.cold(p);
    await send(h.fresh(106,"same",12));await h.tick(6200);
    assert.deepEqual(h.sent(),[104,105,106]);
    assert.equal(h.count("forwardMessages"),1);
    assert.equal(h.meta().media,3);assert.equal(h.meta().mediaGroups,2);
    const reports=h.notes().filter(m=>m.reply_parameters);
    assert.ok(reports.length<=1);
    for(const m of reports)assert.ok(m.reply_parameters.message_id<104);
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

test("a session rejection cannot weaken a subsequent hard album limit",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/close"));await h.tick(2100);
  const old=h.fresh(1,"same");await h.tick(1800);
  await h.send(h.admin(81,"/open"));await h.tick(2100);
  await h.send(old);
  const key="reject:11:same";
  const marker=()=>h.db.run("SELECT value FROM rates WHERE id=?",key).value;
  assert.equal(marker(),-old.message.date);
  for(let i=2;i<=11;i++)await h.send(h.fresh(i,"same"));
  await h.tick(3000);await h.send(h.fresh(12,"same"));
  assert.equal(marker(),1);h.restart();
  await h.tick(34000);await h.cold(h.fresh(13,"same"));await h.tick(4500);
  assert.deepEqual(h.sent(),Array.from({length:10},(_,i)=>i+2));
  assert.equal(h.meta().media,10);assert.equal(h.meta().pending,0);
});

test("a closed album refusal shares the exact second only, including after rollback",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/close"));await h.tick(1300);
  const a=h.fresh(10,"same"),b=h.fresh(11,"same");
  const remember=h.db.remember.bind(h.db);
  h.db.remember=()=>{throw Error("no commit")};
  assert.equal(await h.send(a),503);
  h.db.remember=remember;
  assert.equal(await h.send(a),200);
  const calls=h.stubCalls;
  assert.equal(await h.send(b),200);
  assert.equal(h.stubCalls,calls);
  await h.tick(1600);await h.cold(h.admin(81,"/open"));await h.tick(1200);
  await h.send(h.fresh(12,"same"));await h.tick(4500);
  h.restart();await h.cold(a);await h.cold(b);await h.tick(6200);
  assert.deepEqual(h.sent(),[12]);assert.equal(h.meta().pending,0);
});

for(const count of [3,4,6,7,8])for(const group of ["","pair"])
  test("private read failure stops exactly once, never replays "+count+" "+group,async t=>{
    const h=setup(t,false),load=h.bot.load.bind(h.bot);
    let errors=0;
    h.bot.load=async(uid,thread)=>{
      if(uid===11 && errors++<count)throw Error("temporary read");
      return load(uid,thread);
    };
    const msgs=group?[h.fresh(101,group),h.fresh(102,group)]:[h.fresh(101)];
    for(const p of msgs)assert.equal(await h.send(p),200);
    for(let i=0;i<5;i++)await h.tick(5500);
    const c=h.db.user(11)?.challenge;
    if(c)await h.send(h.answer(11,c));
    await h.tick(6200);h.restart();
    for(const p of msgs)await h.cold(p);
    await h.tick(6200);
    const failed=group?Math.max(0,count-6):Number(count>=4);
    assert.deepEqual(h.sent(),msgs.slice(failed).map(p=>p.message.message_id));
    const notes=h.notes().filter(n=>n.reply_parameters);
    assert.equal(notes.length,failed?1:0);
    if(failed) {
      assert.equal(notes[0].reply_parameters.message_id,101);
      assert.match(notes[0].text,/未转发.*处理失败.*任务/);
      if(group)assert.match(notes[0].text,/只补发缺项/);
      if(failed===2)assert.match(notes[0].text,/101、102/);
      if(failed===1)assert.doesNotMatch(notes[0].text,/102/);
    }
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

function general(h,text,actor=33) {
  const x=h.admin(0,text,actor);x.message.date=Math.floor(h.now()/1000);return x;
}
for(const mode of ["ban","close","both"])for(const reverse of [false,true])
  test("recover only confirmed missing topic restrictions "+mode+" "+reverse,async t=>{
    const h=setup(t);h.seed(12,82);
    if(mode!=="ban")await h.send(h.admin(81,"/close"));
    if(mode!=="close")await h.send(h.admin(81,"/ban"));
    await h.tick(2000);
    const old=h.fresh(100);
    const delayed=general(h,mode==="ban"?"/unban 11":"/open 11");
    h.override=m=>m==="sendChatAction"?{missing:true,issue:"E201",rejected:true}:undefined;
    await h.send(general(h,"/cleanup"));
    h.override=undefined;
    const flags=()=>{const u=h.db.user(11);return [u.closed,u.ban,u.thread,u.verified];};
    const before=[mode!=="ban",mode!=="close",null,0];
    assert.deepEqual(flags(),before);
    assert.equal(h.notes().filter(x=>/原话题不可用|重新发送消息并验证/.test(x.text)).length,0);
    assert.ok(h.notes(-100123).some(x=>/失效/.test(x.text)&&x.text.includes("11")));
    const tie=general(h,mode==="ban"?"/unban 11":"/open 11");
    await h.tick(2200);h.restart();await h.cold(delayed);await h.cold(tie);
    h.roles.delete(44);
    for(const cmd of ["/open 11","/unban 11"]){
      await h.send(general(h,cmd,44));
      await h.send(h.admin(82,cmd));
      const via=general(h,cmd);via.message.forward_date=via.message.date;await h.send(via);
    }
    assert.deepEqual(flags(),before);
    await h.tick(2500);
    const actions=reverse?["/open","/unban"]:["/unban","/open"];
    for(const cmd of actions) {
      const was=flags(),p=general(h,cmd+" 11");
      await h.cold(p);h.restart();await h.cold(p);
      was[cmd==="/open"?0:1]=false;
      assert.deepEqual(flags(),was);
      if(was[0]||was[1]) {
        await h.send(h.fresh(110));assert.equal(h.db.user(11).challenge,undefined);
      }
      await h.tick(2100);
    }
    assert.equal(h.count("reopenForumTopic"),0);
    await h.cold(old);await h.tick(2400);
    assert.equal(h.db.user(11).challenge,undefined);
    await h.send(h.fresh(200));await h.tick(2400);
    await h.send(h.answer(11,h.db.user(11).challenge));await h.tick(2100);
    assert.deepEqual(h.sent(),[200]);assert.equal(h.db.user(11).thread,101);
    await h.send(h.fresh(201,"",12));await h.tick(3000);
    assert.deepEqual(h.sent(),[200,201]);assert.equal(h.meta().pending,0);
  });

for(const mode of ["linked","legacy","unknown","closed","stale"])
  test("General cannot unlock unproven or linked restrictions "+mode,async t=>{
    const h=setup(t);
    await h.send(h.admin(81,"/close"));await h.send(h.admin(81,"/ban"));
    if(mode==="legacy")h.db.tx(()=>{const u=h.db.user(11);u.thread=null;h.db.save(u);});
    if(mode==="unknown"||mode==="closed"){
      h.override=m=>m==="sendChatAction"?(mode==="unknown"?{unknown:true}:{issue:"E202",rejected:true}):undefined;
      await h.send(general(h,"/cleanup"));
    }
    if(mode==="stale") {
      h.override=m=>m==="sendChatAction"?{missing:true,issue:"E201"}:undefined;
      await h.send(general(h,"/cleanup"));
      h.db.tx(()=>{const u=h.db.user(11);u.thread=83;h.db.save(u);});
    }
    await h.tick(2000);
    for(const c of ["/open 11","/unban 11"])await h.send(general(h,c));
    const u=h.db.user(11);assert.ok(u.closed && u.ban);
    assert.equal(h.count("reopenForumTopic"),0);
  });

for(const mode of ["late","retry","timer","revoked","accepted"])for(const group of ["","pair"])
  test("pre-pause staff refusal checks prior receipt and role "+mode+" "+group,async t=>{
    const h=setup(t);
    const items=Array.from({length:group?2:1},()=>{
      const x=h.admin(81,group?"":"reply",44,group);
      x.message.date=Math.floor(h.now()/1000);
      if(group)x.message.photo=[{}];return x;
    });
    if(mode==="retry"){
      const get=h.env.BOT.get;
      h.env.BOT.get=()=>({fetch:async()=>new Response(null,{status:503})});
      for(const p of items)assert.equal(await h.send(p),503);
      h.env.BOT.get=get;
    }
    if(mode==="accepted")for(const p of items)await h.send(p);
    await h.tick(6800);await h.send(general(h,mode==="timer"?"/pause 1":"/pause"));
    await h.tick(mode==="timer"?63000:2500);
    if(mode!=="timer")await h.send(general(h,"/resume"));
    await h.tick(2000);
    if(mode==="revoked")h.roles.delete(44);
    for(let i=0;i<2;i++){h.restart();for(const p of items)await h.cold(p);await h.tick(4200);}
    assert.deepEqual(h.copied(),mode==="accepted"?items.map(p=>p.message.message_id):[]);
    const notes=h.notes(44);
    assert.equal(notes.length,["revoked","accepted"].includes(mode)?0:1);
    if(notes.length){assert.match(notes[0].text,/回复未发送.*暂停前.*补发/);assert.ok(notes[0].protect_content);}
    assert.equal(h.meta().pending,0);
  });

for(const timer of [false,true])test("old quiz after pause explains cancellation once "+timer,async t=>{
  const h=setup(t,false);
  await h.send(h.fresh(601));await h.tick(2000);
  const c=h.db.user(11).challenge;
  await h.send(general(h,timer?"/pause 1":"/pause"));
  await h.tick(timer?64000:2200);if(!timer)await h.send(general(h,"/resume"));await h.tick(2100);
  h.restart();
  for(const bad of [{...c,token:"a".repeat(32)},{...c,mid:c.mid+1}]){
    const invalid=await h.cold(h.answer(11,bad));assert.equal(await invalid.text(),"OK");
  }
  const before=h.meta(),reply=await h.cold(h.answer(11,c));
  assert.match(reply.headers.get("content-type")||"",/json/);
  const body=await reply.json();assert.equal(body.method,"answerCallbackQuery");
  assert.match(body.text,/失效.*未转发.*重发/);assert.equal(h.meta().api,before.api+1);
  assert.equal(h.meta().received,before.received);
  h.restart();const again=await h.cold(h.answer(11,c));assert.equal(await again.text(),"OK");
  assert.equal(h.db.user(11,true).pending.length,0);
  await h.send(h.fresh(602));await h.tick(2000);
  await h.send(h.answer(11,h.db.user(11).challenge));await h.tick(3200);
  assert.deepEqual(h.sent(),[602]);
  assert.equal(h.notes().filter(n=>n.reply_parameters?.message_id===601).length,0);
});

test("a pre-pause album cannot consume a later pause alert",async t=>{
  const h=setup(t);
  const pair=[staffReply(h,"group"),staffReply(h,"group")];
  await h.tick(2200);await h.send(general(h,"/pause"));await h.tick(2000);
  await h.send(general(h,"/resume"));await h.tick(2000);
  await h.cold(pair[0]);await h.tick(2400);
  assert.equal(h.notes(44).length,1);
  h.restart();await h.send(general(h,"/pause"));await h.tick(2000);
  await h.cold(pair[1]);await h.tick(2200);
  assert.equal(h.notes(44).length,1);
  await h.cold(staffReply(h));await h.tick(2100);
  assert.equal(h.notes(44).length,2);
  assert.match(h.notes(44)[1].text,/服务暂停期间/);
  assert.deepEqual(h.copied(),[]);
});

test("a rollback at the last private attempt cannot lose or double the receipt",async t=>{
  const h=setup(t,false),p=h.fresh(310);
  h.bot.load=async()=>{throw Error("unavailable")};
  await h.send(p);await h.tick(5500);await h.tick(5500);
  const push=h.db.push.bind(h.db);let attempts=0;
  h.db.push=(x,...args)=>{
    if(x.type==="receipt"&&++attempts===1)throw Error("storage");
    return push(x,...args);
  };
  await h.tick(5500);await h.tick(5500);
  h.restart();await h.cold(p);await h.tick(6000);
  assert.equal(attempts,2);assert.deepEqual(h.failures(),["exhausted"]);
  assert.equal(h.notes().length,1);
  assert.equal(h.notes()[0].reply_parameters.message_id,310);
  assert.deepEqual(h.sent(),[]);assert.equal(h.meta().pending,0);
});

test("a paused quiz never spends the admin reserve or consumes a new quiz",async t=>{
  const h=setup(t,false);
  await h.send(h.fresh(701));const c=h.db.user(11).challenge;
  await h.tick(2200);await h.send(general(h,"/pause"));await h.tick(2000);
  await h.send(general(h,"/resume"));await h.tick(2100);
  const before=h.meta().api;
  h.db.tx(m=>{m.api=7560;});
  const blocked=await h.cold(h.answer(11,c));
  assert.equal(blocked.status,503);assert.equal(h.meta().api,7560);
  assert.equal(h.db.user(11,true).pending.length,1);
  h.db.tx(m=>{m.api=before;});h.restart();
  await h.send(h.fresh(702));await h.tick(2000);
  const newer=h.db.user(11).challenge;
  assert.notEqual(newer.token,c.token);
  assert.equal(await (await h.cold(h.answer(11,c))).text(),"OK");
  await h.send(h.answer(11,newer));await h.tick(3200);
  assert.deepEqual(h.sent(),[702]);
  assert.equal(h.notes().filter(n=>n.reply_parameters?.message_id===701).length,1);
});

test("a failed cleanup write never authorizes recovery by user ID",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/ban"));await h.tick(1500);
  const save=h.db.save.bind(h.db);
  h.db.save=u=>{if(u.lostTopic)throw Error("rollback");return save(u);};
  h.override=m=>m==="sendChatAction"?{missing:true,issue:"E201"}:undefined;
  await h.send(general(h,"/cleanup"));await h.tick(2100);
  await h.send(general(h,"/unban 11"));
  const u=h.db.user(11);assert.ok(u.ban);assert.equal(u.thread,81);
  assert.equal(u.lostTopic,undefined);
  assert.ok(h.notes(-100123).every(m=>!m.text.includes("已失效")));
});

async function invalidate(h,via="cleanup") {
  const missing={rejected:true,missing:true,issue:"E201"};
  h.override=(m,b)=>{
    if(via==="cleanup" && m==="sendChatAction")return missing;
    if(m==="forwardMessage" && b.message_id===105)return via==="ambiguous"?
      {ok:true,result:{message_id:99,chat:{id:-100123},message_thread_id:555}}:missing;
  };
  await h.send(via==="cleanup"?general(h,"/cleanup"):h.fresh(105));
  h.override=undefined;
  assert.equal(h.db.user(11).thread,null);
}

for(const via of ["cleanup","E201","ambiguous"])for(const group of ["","album"])
  test("lost topic fences late, 503 and same-second private items "+via+" "+group,async t=>{
    const h=setup(t);h.seed(12,82);
    const late=h.fresh(100,group),retry=h.fresh(101,group);
    const get=h.env.BOT.get;
    h.env.BOT.get=()=>({fetch:async()=>new Response(null,{status:503})});
    assert.equal((await h.cold(retry)).status,503);h.env.BOT.get=get;
    await h.tick(2500);await invalidate(h,via);
    const tie=h.fresh(106,group);
    assert.equal(h.db.user(11).reopenVersion,1);
    assert.equal(h.db.user(11).reopenedSecond,tie.message.date);
    h.restart();await h.tick(2400);
    await h.cold(retry);await h.cold(tie);
    assert.equal(h.db.user(11).challenge,undefined);
    await h.send(h.fresh(110,group));await h.tick(2200);
    const u=h.db.user(11);
    assert.deepEqual(u.pending.map(p=>p.mid),[110]);
    await h.send(h.answer(11,u.challenge));await h.tick(6500);
    h.restart();await h.cold(late);await h.cold(retry);await h.cold(tie);
    await h.tick(65000);await h.send(h.fresh(120,"",12));await h.tick(6500);
    const sent=h.calls.filter(c=>c.method.startsWith("forward") && c.message_thread_id!==81);
    assert.deepEqual(sent.map(c=>[c.from_chat_id,c.message_thread_id,c.message_id]),[[11,101,110],[12,82,120]]);
    const notes=h.notes().filter(c=>[100,101,106].includes(c.reply_parameters?.message_id));
    assert.ok(notes.length && notes.every(c=>/未转发/.test(c.text)&&!/刚重开/.test(c.text)));
    if(group) {assert.equal(notes.length,1);assert.match(notes[0].text,/只补发缺项/);}
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

for(const group of ["","a"])test("topic loss invalidates unpaced retries and legacy rows "+group,async t=>{
  const h=setup(t),release=await holdRole(h,"/status");
  const p=h.fresh(61,group);p.message.date+=7;
  const load=h.bot.load.bind(h.bot);
  h.bot.load=async(uid,thread)=>{
    if(uid===11){h.bot.load=load;throw Error("temporary read failure");}
    return load(uid,thread);
  };
  await h.request(p);release();await h.pump();
  const before=h.db.next();
  assert.equal(before.tries,1);assert.equal(JSON.parse(before.data).pacedEpoch,undefined);
  h.db.tx(()=>h.db.push({type:"private",uid:11,mid:62},6000));
  await h.tick(1250);await invalidate(h);h.restart();
  await h.tick(6500);await h.cold(p);await h.tick(2400);
  assert.equal(h.db.user(11).challenge,undefined);
  assert.ok(h.notes().some(c=>c.reply_parameters?.message_id===61 && /未转发/.test(c.text)));
  await h.send(h.fresh(63));await h.send(h.answer(11,h.db.user(11).challenge));
  await h.tick(6500);assert.deepEqual(h.sent(),[63]);assert.equal(h.meta().pending,0);
});

test("loss cancels the pending quiz, no undated or stale references reach the replacement",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/reset"));await h.send(h.fresh(71));
  const old=h.answer(11,h.db.user(11).challenge);
  await h.tick(1500);await invalidate(h);await h.tick(3000);
  h.restart();await h.cold(old);await h.cold(h.pm(11,72));await h.tick(2500);
  assert.equal(h.db.user(11).challenge,undefined);
  assert.equal(h.notes().filter(c=>c.reply_parameters?.message_id===71 && /已取消/.test(c.text)).length,1);
  assert.ok(h.notes().some(c=>c.reply_parameters?.message_id===72 && /未转发/.test(c.text)));
  await h.send(h.fresh(73));
  h.db.tx(()=>{const u=h.db.user(11);u.pending.push({mid:74});h.db.save(u);});
  await h.send(h.answer(11,h.db.user(11).challenge));await h.tick(6200);
  assert.deepEqual(h.sent(),[73]);assert.equal(h.meta().pending,0);
});

for(const via of ["cleanup","E201"])for(const kind of ["text","file","album","split"])
  test("only the original admin receives one private former-topic notice "+via+" "+kind,async t=>{
    const h=setup(t),album=kind==="album"||kind==="split";
    const a=staffReply(h,album?"old":"",kind==="file"),b=staffReply(h,"old");
    if(kind==="split")await h.send(a);
    await h.tick(100);await invalidate(h,via);h.restart();await h.tick(1300);
    await h.cold(a);await h.tick(6100);await h.tick(1300);
    if(album)await h.cold(b);
    await h.tick(4600);h.restart();await h.cold(a);if(album)await h.cold(b);
    await h.tick(3000);
    assert.deepEqual(h.copied(),[]);assert.equal(h.notes(44).length,1);
    const alert=h.notes(44)[0];
    assert.equal(alert.protect_content,true);
    assert.match(alert.text,/未发送.*话题 81.*失效.*新话题/);
    if(album)assert.match(alert.text,/只补发缺项/);
    assert.equal(h.notes(33).length,0);assert.equal(h.meta().staffReports,1);
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

for(const kind of ["unlinked","expired","revoked","budget","generation","rollback"])
  test("former-topic report requires scoped recent proof, live role and budget "+kind,async t=>{
    const h=setup(t);
    if(kind==="rollback") {
      assert.throws(()=>h.db.tx(()=>{
        const u=h.db.user(11);h.bot.lost(u,false);h.db.save(u);throw Error("abort");
      }),/abort/);
      assert.equal(h.db.user(11).thread,81);assert.equal(h.db.user(11).reopenVersion,undefined);
      h.db.tx(()=>{const u=h.db.user(11);u.thread=null;h.db.save(u);});
    } else if(kind==="unlinked")h.db.tx(()=>{const u=h.db.user(11);u.thread=null;h.db.save(u);});
    else await invalidate(h);
    if(kind==="expired")h.advance(86400000);
    if(kind==="revoked")h.roles.delete(44);
    if(kind==="budget")h.db.tx(m=>m.staffReports=60);
    if(kind==="generation")h.db.tx(m=>m.service={generation:1});
    h.restart();await h.send(staffReply(h));await h.send(staffReply(h,"old"));await h.tick(6200);
    assert.deepEqual(h.copied(),[]);assert.deepEqual(h.notes(44),[]);
    if(kind==="budget"){assert.equal(h.meta().staffReports,60);assert.equal(h.meta().staffUnreported,2);}
    if(!["revoked","budget"].includes(kind))assert.equal(h.meta().staffReports||0,0);
    assert.equal(h.meta().pending,0);
  });

for(const via of ["waiting","flushed","E201","buffer","queued"])
  test("lost topic fences a split private album with a single reminder "+via,async t=>{
    const h=setup(t);
    if(via==="buffer")await h.send(h.admin(81,"/reset"));
    const a=h.fresh(91,"split"),b=h.fresh(92,"split");
    if(via==="queued") {
      h.db.tx(()=>h.db.push({type:"private",uid:11,mid:91,sent:a.message.date,group:"split",reopenVersion:0},4000));
    } else await h.send(a);
    await h.tick(100);
    if(via==="E201") {
      h.override=m=>m==="forwardMessage"?{rejected:true,missing:true,issue:"E201"}:undefined;
      await h.tick(5200);h.override=undefined;
      assert.equal(h.db.user(11).thread,null);
    } else await invalidate(h);
    if(via==="flushed")await h.tick(5400);
    h.restart();await h.cold(b);await h.tick(6500);h.restart();await h.cold(b);await h.tick(6200);
    const notes=h.notes().filter(n=>n.reply_parameters);
    assert.equal(notes.length,1);assert.match(notes[0].text,/未转发.*只补发缺项/);
    assert.equal(h.db.user(11).challenge,undefined);
    await h.send(h.fresh(93,"split"));await h.tick(2300);
    await h.send(h.answer(11,h.db.user(11).challenge));await h.tick(6200);
    assert.deepEqual(h.calls.filter(c=>c.method.startsWith("forward") && c.message_thread_id===101)
      .map(c=>c.message_id),[93]);
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

test("former-topic album markers isolate actors and topics and recheck roles after 429",async t=>{
  const h=setup(t);await invalidate(h);h.seed(12,82);await h.tick(1300);
  h.override=m=>m==="sendChatAction"?{rejected:true,missing:true,issue:"E201"}:undefined;
  await h.send(general(h,"/cleanup"));assert.equal(h.db.user(12).thread,null);
  const photo=(thread,actor)=>{
    const p=h.admin(thread,"",actor,"same");p.message.photo=[{}];
    p.message.date=Math.floor(h.now()/1000);return p;
  };
  h.override=(m,b)=>m==="sendMessage" && b.chat_id===44?{retry:4}:undefined;
  await h.send(photo(81,44));await h.send(photo(81,33));await h.tick(1500);
  await h.send(photo(82,33));h.restart();h.roles.delete(44);h.override=undefined;
  await h.tick(5200);await h.send(photo(81,44));await h.tick(5200);
  assert.deepEqual(h.copied(),[]);
  assert.equal(h.notes(44).length,1);assert.equal(h.meta().staffUnreported,1);
  assert.deepEqual(h.notes(33).map(x=>x.text.match(/话题 (\d+)/)[1]),["81","82"]);
  assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("former-topic replies cannot resurrect a frozen legacy mapping",async t=>{
  const h=setup(t,true,true);
  h.env.TOPIC_MAP={get:async key=>({"thread:81":"11","user:11":'{"thread_id":81}'}[key]??null)};
  const a=staffReply(h,"old"),b=staffReply(h,"old"),old=h.fresh(601);
  await h.tick(1200);await invalidate(h);h.restart();await h.tick(1300);
  await h.cold(a);await h.tick(1600);await h.cold(b);await h.cold(old);await h.tick(2300);
  assert.equal(h.db.user(11).challenge,undefined);
  assert.equal(h.notes(44).length,1);assert.match(h.notes(44)[0].text,/相册.*未发送.*只补发缺项/);
  await h.send(h.fresh(602));await h.send(h.answer(11,h.db.user(11).challenge));await h.tick(3200);
  assert.deepEqual(h.sent(),[602]);assert.deepEqual(h.copied(),[]);
  assert.equal(h.db.user(11).thread,101);assert.equal(h.meta().pending,0);
});

test("former-topic reports combine only eligible replies and never execute old controls",async t=>{
  const h=setup(t),a=staffReply(h),b=staffReply(h);
  await invalidate(h);await h.tick(1300);
  await h.send(a);await h.send(b);await h.send(h.admin(81,"/ban",44));
  const event=h.admin(81,"",44);event.message.forum_topic_closed={};await h.send(event);
  await h.tick(1600);h.restart();await h.cold(a);await h.cold(b);await h.tick(1300);
  assert.equal(h.notes(44).length,1);assert.match(h.notes(44)[0].text,/未发送.*消息编号 1、2/);
  const u=h.db.user(11);assert.ok(!u.ban && !u.closed && !u.thread);
  assert.deepEqual(h.copied(),[]);assert.equal(h.meta().pending,0);
});

for(const first of ["ban","unban","pause","resume"])for(const cold of [false,true])
  test("429 confirmation cannot outlive a newer "+first+" decision cold="+cold,async t=>{
    const h=setup(t),next=({ban:"unban",unban:"ban",pause:"resume",resume:"pause"})[first];
    const thread=["ban","unban"].includes(first)?81:0;
    const cmd=name=>h.send(h.admin(thread,"/"+name));
    if(["unban","resume"].includes(first)){await cmd(next);await h.tick(2200);}
    const delivered=[];
    let retry=true;
    h.override=(m,b)=>{
      if(m==="sendMessage" && b.chat_id===-100123) {
        if(retry){retry=false;return {retry:12};}
        delivered.push(b.text);
      }
    };
    await cmd(first);await h.tick(1500);await cmd(next);await h.tick(1500);
    if(cold)h.restart();
    await h.tick(14000);
    assert.equal(delivered.length,1);
    assert.ok(delivered[0].includes(thread?"/"+next:next==="pause"?"已暂停":"服务已开启"));
    assert.equal(h.db.user(11).ban,next==="ban");
    assert.equal(h.db.service.until===-1,next==="pause");
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

for(const cmd of ["ban","pause","status"])test("429 confirmation still arrives for current /"+cmd,async t=>{
  const h=setup(t);
  h.override=(m,b)=>m==="sendMessage" && b.chat_id===-100123?{retry:7}:null;
  await h.send(h.admin(cmd==="ban"?81:0,"/"+cmd));h.override=undefined;
  if(cmd==="ban")await h.send(h.admin(81,"/reset"));
  if(cmd==="status")await h.send(h.admin(0,"/pause"));
  const n=h.notes(-100123).length;
  h.restart();await h.tick(9000);
  assert.equal(h.notes(-100123).length,n+1);
  assert.match(h.notes(-100123).at(-1).text,cmd==="ban"?/已更新 .*ban/:/已暂停/);
  assert.equal(h.meta().pending,0);
});

async function pendingRetry(h) {
  const a=h.fresh(101,"retry"),b=h.fresh(102,"retry"),late=h.fresh(103,"retry");
  h.override=m=>m==="forwardMessages"?{retry:30}:undefined;
  await h.send(b);await h.send(a);await h.tick(5300);h.override=undefined;
  const task=h.db.next();
  assert.equal(task.tries,1);assert.equal(JSON.parse(task.data).type,"send");
  return {a,b,late,task};
}

for(const gate of ["pause","ban","close"])for(const lost of [true,false])for(const cold of [true,false])
  test("429 album across "+gate+" loss="+lost+" cold="+cold,async t=>{
    const h=setup(t),thread=gate==="pause"?0:81;
    const {a,b,late,task}=await pendingRetry(h);
    await h.send(h.admin(thread,"/"+gate));await h.tick(1300);
    if(lost)await invalidate(h);
    if(cold)h.restart();
    await h.tick(1300);await h.cold(late);await h.tick(2400);
    const undo=({pause:"/resume",ban:"/unban",close:"/open"})[gate];
    await h.send(lost && thread?general(h,undo+" 11"):h.admin(thread,undo));
    await h.tick(1400);if(cold)h.restart();
    await h.tick(35000);await h.cold(b);await h.cold(a);await h.cold(late);await h.tick(2300);
    const notes=h.notes().filter(n=>n.reply_parameters);
    assert.equal(notes.length,1);
    assert.match(notes[0].text,/未转发.*101、102、103.*只补发缺项/);
    assert.ok(notes[0].text.includes("任务 "+task.id+"。"));
    assert.match(notes[0].text,gate==="pause"?/暂停/:gate==="ban"?/封禁/:/关闭/);
    assert.equal(h.count("forwardMessages"),1);
    assert.equal(h.raw.prepare("SELECT phase FROM tasks WHERE id=?").get(task.id).phase,"cancelled");
    await h.send(h.fresh(104,"retry"));await h.tick(2200);
    const c=h.db.user(11).challenge;if(c)await h.send(h.answer(11,c));
    await h.tick(6500);
    assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id),[104]);
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

test("429 album rejection rolls back cancellation and receipt together",async t=>{
  const h=setup(t),{late,task}=await pendingRetry(h);
  await h.send(h.admin(81,"/close"));await h.tick(1500);
  const sql=h.ctx.storage.sql,exec=sql.exec;
  sql.exec=(s,...args)=>{if(s.startsWith("UPDATE config SET usage"))throw Error("rollback");return exec(s,...args);};
  assert.equal((await h.cold(late)).status,503);sql.exec=exec;
  assert.equal(h.db.next().id,task.id);assert.equal(h.db.next().phase,"ready");
  assert.equal(h.db.unseenSignature({type:"private",uid:11,mid:103,update:late.update_id}),"u:11:103");
  h.restart();await h.cold(late);await h.tick(35000);
  assert.equal(h.notes().length,1);assert.match(h.notes()[0].text,/101、102、103/);
  assert.equal(h.meta().pending,0);
});

test("429 album from a valid session survives an older rejected sibling and a namesake",async t=>{
  const h=setup(t);h.seed(12,82);
  const late=h.fresh(98,"retry");
  await h.send(h.admin(81,"/close"));await h.tick(1700);
  await h.send(h.admin(81,"/open"));await h.tick(2000);
  const {task}=await pendingRetry(h);
  await h.send(h.admin(82,"/close"));await h.tick(1300);
  await h.cold(h.fresh(103,"retry",12));await h.cold(late);await h.tick(34000);
  assert.equal(h.count("forwardMessages"),2);
  assert.deepEqual(h.calls.filter(c=>c.method==="forwardMessages").at(-1).message_ids,[101,102]);
  assert.equal(h.raw.prepare("SELECT id FROM tasks WHERE id=?").get(task.id),undefined);
  assert.equal(h.meta().pending,0);
});

for(const gate of ["ban","close","pause"])
  test("429 album meets the rejected sibling only after "+gate+" was lifted",async t=>{
    const h=setup(t),{late,task}=await pendingRetry(h),thread=gate==="pause"?0:81;
    await h.send(h.admin(thread,"/"+gate));await h.tick(1500);
    await h.send(h.admin(thread,({ban:"/unban",close:"/open",pause:"/resume"})[gate]));
    await h.tick(2200);h.restart();await h.cold(late);await h.tick(36000);await h.tick(2500);
    const notes=h.notes().filter(n=>n.reply_parameters);
    assert.equal(notes.length,1);assert.match(notes[0].text,/未转发.*101、102、103/);
    assert.ok(notes[0].text.includes("任务 "+task.id+"。"));
    assert.equal(h.count("forwardMessages"),1);assert.equal(h.meta().pending,0);
  });

test("429 album sent before pause, same-second sibling leaves the cancellation to the task",async t=>{
  const h=setup(t),{task}=await pendingRetry(h);
  await h.send(h.admin(0,"/pause"));
  const p=h.fresh(103,"retry"),res=await h.cold(p);
  assert.equal(await res.text(),"OK");h.restart();await h.tick(36000);await h.tick(2200);
  assert.equal(h.notes().length,1);
  assert.ok(h.notes()[0].text.includes("任务 "+task.id+"。"));
  assert.equal(h.meta().pending,0);
});

test("429 album pointer cannot cancel a send which is already in progress",async t=>{
  const h=setup(t),{late,task}=await pendingRetry(h);
  h.db.tx(()=>h.db.run("UPDATE tasks SET phase='sending' WHERE id=?",task.id));
  await h.send(h.admin(81,"/close"));await h.tick(1300);await h.cold(late);
  await h.tick(39000);await h.tick(2200);
  assert.equal(h.raw.prepare("SELECT phase FROM tasks WHERE id=?").get(task.id).phase,"unknown");
  assert.ok(h.notes().some(c=>c.text.includes("未能确认投递") && c.text.includes("任务 "+task.id)));
  assert.equal(h.count("forwardMessages"),1);assert.equal(h.meta().pending,0);
});

test("429 confirmation does not revive an obsolete no-op or a pre-upgrade ban notice",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/ban"));await h.tick(1400);
  h.override=(m,b)=>m==="sendMessage" && b.chat_id===-100123?{retry:6}:null;
  await h.send(h.admin(81,"/ban"));h.override=undefined;
  h.db.tx(()=>h.db.push({type:"notice",chat:-100123,thread:81,text:"本地状态已更新 /ban"},5000));
  await h.send(h.admin(81,"/unban"));h.restart();await h.tick(8300);
  assert.equal(h.notes(-100123).at(-1).text,"本地状态已更新 /unban");
  assert.equal(h.db.user(11).ban,false);assert.equal(h.meta().pending,0);
});

test("429 confirmation for a recovered user cannot report a restriction already lifted",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/ban"));await h.send(h.admin(81,"/close"));await h.tick(2000);
  await invalidate(h);await h.tick(1500);
  h.override=(m,b)=>m==="sendMessage" && b.chat_id===-100123?{retry:8}:null;
  await h.send(general(h,"/unban 11"));h.override=undefined;await h.tick(2000);
  await h.send(general(h,"/open 11"));h.restart();await h.tick(10000);
  assert.match(h.notes(-100123).at(-1).text,/用户须重新发消息并验证/);
  assert.equal(h.meta().pending,0);
});

// Delivery retries must validate advice without replaying the command.
function delayStatus(h,chat) {
  const sent=[];
  let first=true;
  h.override=(method,body)=>{
    if(method!=="sendMessage" || body.chat_id!==chat) return;
    if(first) { first=false;return {retry:12}; }
    sent.push(body.text);
  };
  return sent;
}
async function finishStatus(h) {
  h.restart();await h.tick(14000);await h.tick(2100);
  assert.equal(h.meta().pending,0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
}

for(const [first,second,expected] of [
  ["/open","/close",/本地会话已关闭/],
  ["/reset","/trust",/已更新 \/trust/],
  ["/trust","/reset",/已更新 \/reset/],
  ["/trust","/ban",/已更新 \/ban/],
  ["/reset","/ban",/已更新 \/ban/]
]) test("status retry drops superseded "+first+" after "+second,async t=>{
  const h=setup(t),sent=delayStatus(h,-100123);
  await h.send(h.admin(81,first));await h.tick(1500);
  await h.send(h.admin(81,second));await finishStatus(h);
  assert.equal(sent.length,1);assert.match(sent[0],expected);
  assert.equal(h.count("getChatMember"),second==="/close"?3:2);
});

test("status retry regenerates /info with current restrictions without repeating the command",async t=>{
  const h=setup(t),sent=delayStatus(h,-100123);
  await h.send(h.admin(81,"/info"));await h.send(h.admin(81,"/ban"));
  await finishStatus(h);
  assert.deepEqual(sent,["本地状态已更新 /ban","UID 11 · 话题 81 · 已封禁 · 未验证"]);
  assert.equal(h.count("getChatMember"),2);
});

test("status retry never reports an unlinked topic or a different user",async t=>{
  const h=setup(t);delayStatus(h,-100123);
  await h.send(h.admin(81,"/info"));await invalidate(h);await finishStatus(h);
  assert.equal(h.notes(-100123).filter(n=>n.text.startsWith("UID ")).length,1);
});

for(const cmd of ["/open","/info","/trust","/reset"]) test("status retry preserves a current "+cmd,async t=>{
  const h=setup(t),sent=delayStatus(h,-100123);
  await h.send(h.admin(81,cmd));await finishStatus(h);
  assert.deepEqual(sent,[h.notes(-100123)[0].text]);
  assert.equal(h.count("getChatMember"),1);
});

test("status retry drops a trust refusal after unban",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/ban"));await h.tick(1600);
  const sent=delayStatus(h,-100123);
  await h.send(h.admin(81,"/trust"));await h.send(h.admin(81,"/unban"));
  await finishStatus(h);assert.deepEqual(sent,["本地状态已更新 /unban"]);
});

for(const cmd of ["/close","/reset","/ban","/pause","cycle","expiry","unchanged"])
  test("status retry rechecks private /start after "+cmd,async t=>{
    const h=setup(t);
    if(cmd==="expiry")h.db.tx(()=>{const u=h.db.user(11);u.verified=h.now()+7000;h.db.save(u);});
    const sent=delayStatus(h,11);
    await h.send(h.pm(11,100,"","/start"));await h.tick(1500);
    if(cmd==="cycle"){
      await h.send(h.admin(81,"/close"));await h.tick(1500);await h.send(h.admin(81,"/open"));
    }else if(cmd.startsWith("/"))await h.send(h.admin(cmd==="/pause"?0:81,cmd));
    await finishStatus(h);
    assert.equal(sent.filter(s=>s.includes("可以发送消息")).length,cmd==="unchanged"?1:0);
    assert.deepEqual(h.sent(),[]);
  });

test("status retry checks legacy templates and keeps independent outcomes",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/close"));await h.send(h.admin(81,"/reset"));
  h.db.tx(()=>{
    for(const text of ["话题 81 · 本地会话已开启，未重复操作。","状态未变 /trust","UID 11 · 话题 81 · 永久信任"])
      h.db.push({type:"notice",chat:-100123,thread:text.startsWith("话题")?undefined:81,text},5000);
    h.db.push({type:"notice",chat:11,text:"验证有效，可以发送消息。"},5000);
    h.db.push({type:"receipt",chat:11,uid:11,kind:"outcome",text:"未能确认投递，任务 202"},5000);
  });
  await finishStatus(h);
  assert.deepEqual(h.notes().map(n=>n.text),["未能确认投递，任务 202"]);
  assert.ok(h.notes(-100123).every(n=>!/(已开启|永久信任|状态未变)/.test(n.text)));
});

// A retry belongs to the original restriction or verification, even after restart.
for(const release of ["none","open","unban","both","replaced"]) test("notice cycle: lost topic "+release,async t=>{
  const h=setup(t),sent=[];
  await h.send(h.admin(81,"/ban"));await h.send(h.admin(81,"/close"));await h.tick(1500);
  let first=true;
  h.override=(method,b)=>{
    if(method==="sendChatAction")return {missing:true,issue:"E201",rejected:true};
    if(method==="sendMessage" && b.text.includes("仍受限")){
      if(first){first=false;return {retry:9};}
      sent.push(b.text);
    }
  };
  await h.send(general(h,"/cleanup"));assert.equal(first,false);await h.tick(1500);
  if(release==="open" || release==="both")await h.send(general(h,"/open 11"));
  if(release==="unban" || release==="both")await h.send(general(h,"/unban 11"));
  if(release==="replaced")h.db.tx(()=>{const u=h.db.user(11);u.lostTopic.mid++;h.db.save(u);});
  await finishStatus(h);
  const u=h.db.user(11);
  assert.equal(sent.length,Number(release!=="both" && release!=="replaced"));
  if(sent.length){
    assert.equal(sent[0].includes("/open 11"),u.closed);
    assert.equal(sent[0].includes("/unban 11"),u.ban);
  }
  assert.equal(h.count("sendChatAction"),1);
  assert.equal(u.thread,null);
});

for(const method of ["editMessageText","answerCallbackQuery"])
  for(const change of ["reset","cycle","newQuiz","same","expiry"])
    test("notice cycle: verification "+method+" "+change,async t=>{
      const h=setup(t),sent=[];
      h.env.VERIFIED_DAYS="7";
      await h.send(h.admin(81,"/reset"));await h.send(h.pm(11,101,"","/start"));
      const c=h.db.user(11).challenge;
      let first=true;
      h.override=(m,b)=>{
        if(m!==method)return;
        if(first){first=false;return {retry:9};}
        sent.push(m==="editMessageText"?b.message_id:b.callback_query_id);
      };
      const answer=h.answer(11,c);
      await h.send(answer);assert.equal(first,false);
      assert.equal(h.db.user(11).verified,h.now()+7*86400000);
      await h.tick(1300);
      if(change==="cycle"){
        await h.send(h.admin(81,"/close"));await h.tick(1200);await h.send(h.admin(81,"/open"));
      }else if(change==="expiry"){
        h.db.tx(()=>{const u=h.db.user(11);u.verified=h.now()+86400000;h.db.save(u);});
      }else if(change!=="same")await h.send(h.admin(81,"/reset"));
      if(change==="newQuiz"){
        await h.send(h.pm(11,102,"","/start"));await h.tick(10000);
        const next=h.db.user(11).challenge;
        assert.ok(next?.mid);await h.send(h.answer(11,next));
      }
      await finishStatus(h);
      assert.equal(sent.includes(method==="editMessageText"?c.mid:answer.callback_query.id),change==="same");
      assert.equal(sent.length,Number(change==="same" || change==="newQuiz"));
      assert.deepEqual(h.sent(),[]);
    });

for(const change of ["repeat","reban","lift","legacy"])test("notice cycle: active ban "+change,async t=>{
  const h=setup(t),sent=[];
  let first=true;
  h.override=(m,b)=>{
    if(m!=="sendMessage" || b.chat_id!==11)return;
    if(first){first=false;return {retry:90};}
    sent.push(b);
  };
  await h.send(h.admin(81,"/ban"));assert.equal(first,false);
  if(change==="legacy")h.db.tx(()=>h.db.run("UPDATE tasks SET data=json_remove(data,'$.banVersion') WHERE due IS NOT NULL"));
  await h.tick(1500);await h.send(h.admin(81,change==="repeat"?"/ban":"/unban"));
  await h.tick(62000);
  if(change==="reban" || change==="legacy")await h.send(h.admin(81,"/ban"));
  h.restart();await h.tick(27000);await h.tick(2200);
  assert.equal(sent.filter(b=>b.text.includes("管理员已封禁你")).length,Number(change!=="lift"));
  if(change!=="lift"){
    await h.send(h.fresh(100));await h.tick(2000);
    assert.equal(sent.filter(b=>b.reply_parameters?.message_id===100 && b.text.includes("未转发")).length,1);
  }
  assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("notice cycle: legacy recovery and quiz notices cannot override current state",async t=>{
  const h=setup(t);
  h.db.tx(()=>{
    h.db.push({type:"notice",chat:-100123,text:"话题 81 已失效，用户 11 仍受限。请核对，等一秒后在 General 按需执行 /open 11。"},5000);
    h.db.push({type:"answered",uid:11,mid:40},5000);
    h.db.push({type:"answerNotice",uid:11,cb:"1",text:"验证通过"},5000);
    h.db.push({type:"receipt",uid:11,kind:"outcome",text:"未能确认投递，任务 202"},5000);
  });
  await finishStatus(h);
  assert.deepEqual(h.notes(-100123),[]);
  assert.equal(h.count("editMessageText"),0);assert.equal(h.count("answerCallbackQuery"),0);
  assert.deepEqual(h.notes().map(n=>n.text),["未能确认投递，任务 202"]);
});

// A retryable wrong-answer popup belongs only to the latest live attempt.
for(const change of ["correct","reset","trust","retry","newer","cooldown","expired","newQuiz","newSession"])
  for(const cold of [false,true])test("wrong callback retry: "+change+" cold="+cold,async t=>{
    const h=setup(t),sent=[];
    await h.send(h.admin(81,"/reset"));
    await h.send(h.fresh(101));
    const c=h.db.user(11).challenge, wrong=(c.correct+1)%4;
    const first=h.answer(11,c,wrong), id=first.callback_query.id;
    let retries=cold?2:1;
    h.override=(m,b)=>{
      if(m!=="answerCallbackQuery")return;
      if(b.callback_query_id===id && retries>0){retries--;return {retry:2};}
      sent.push([b.callback_query_id,b.text]);
    };
    await h.send(first);
    if(cold){h.restart();await h.tick(2000);h.restart();}
    assert.equal(retries,0);
    await h.tick(250);
    if(change==="correct")await h.send(h.answer(11,c));
    if(change==="reset" || change==="trust")await h.send(h.admin(81,"/"+change));
    if(change==="newer" || change==="cooldown"){
      const next=h.answer(11,c,wrong);
      await h.send(next);
      assert.deepEqual(sent,[[next.callback_query.id,"答案错误，请重试。"]]);
      if(change==="cooldown")await h.send(h.answer(11,c,wrong));
    }
    if(change==="expired")await h.tick(c.until-h.now());
    if(change==="newQuiz" || change==="newSession")h.db.tx(()=>{
      const u=h.db.user(11);
      if(change==="newQuiz")u.challenge.mid++;
      else u.epoch++;
      h.db.save(u);
    });
    await h.tick(2500);await h.cold(first);await h.tick(3000);
    assert.equal(sent.filter(([cb])=>cb===id).length,Number(change==="retry"));
    if(change==="retry"){
      assert.equal(h.db.user(11).challenge.fail,1);
      assert.deepEqual(sent,[[id,"答案错误，请重试。"]]);
    }
    if(change==="correct")assert.equal(sent[0][1],"验证通过");
    if(change==="cooldown"){
      assert.match(sent.at(-1)[1],/5 分钟后/);
      assert.equal(h.db.user(11).strikes,1);
      assert.equal(h.notes().filter(n=>n.text.includes("未转发")).length,1);
    }
    assert.deepEqual(h.sent(),change==="correct"?[101]:[]);
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });

test("wrong callback retry: suppress only unprovable legacy advice",async t=>{
  const h=setup(t);
  h.db.tx(()=>{
    for(const [cb,text] of [["1","答案错误，请重试。"],["2","验证无效或已过期，请重发消息。"],
      ["3","请在 5 分钟后重试并重发消息。"],["4","请在 15 分钟后重试并重发消息。"],
      ["5","请在 30 分钟后重试并重发消息。"],["6","请在 60 分钟后重试并重发消息。"]])
      h.db.push({type:"answerNotice",uid:11,cb,text},2000);
  });
  h.restart();await h.tick(3000);
  assert.deepEqual(h.calls.filter(c=>c.method==="answerCallbackQuery").map(c=>c.callback_query_id),["2"]);
  assert.equal(h.meta().pending,0);
});

for(const change of ["live","trust","reset","close","reopen","ban","unban","expired","replaced"])
  for(const cold of [false,true])test("cooldown callback retry: "+change+" cold="+cold,async t=>{
    const h=setup(t),sent=[];
    await h.send(h.admin(81,"/reset"));
    await h.send(h.fresh(101));
    const c=h.db.user(11).challenge,wrong=()=>h.answer(11,c,(c.correct+1)%4);
    await h.send(wrong());await h.send(wrong());
    const third=wrong(),id=third.callback_query.id;
    let retries=cold?2:1;
    h.override=(m,b)=>{
      if(m!=="answerCallbackQuery" || b.callback_query_id!==id)return;
      if(retries>0){retries--;return {retry:2};}
      sent.push(b.text);
    };
    await h.send(third);
    if(cold){h.restart();await h.tick(2000);h.restart();}
    assert.equal(retries,0);
    const end=h.db.user(11).cooldown;
    await h.tick(250);
    if(["trust","reset","ban","close"].includes(change))await h.send(h.admin(81,"/"+change));
    if(change==="reopen"){await h.send(h.admin(81,"/close"));await h.send(h.admin(81,"/open"));}
    if(change==="unban"){await h.send(h.admin(81,"/ban"));await h.send(h.admin(81,"/unban"));}
    if(change==="replaced")h.db.tx(()=>{
      const u=h.db.user(11);u.cooldown=end+60000;h.db.save(u);
    });
    if(change==="expired")await h.tick(end-h.now());
    else await h.tick(1750);
    await h.cold(third);await h.tick(3000);
    assert.deepEqual(sent,change==="live"?["请在 4 分钟 "+(cold?56:58)+" 秒后重试并重发消息。"]:[]);
    assert.deepEqual(h.sent(),[]);
    assert.equal(h.notes().filter(r=>r.text.includes("验证未通过") && r.text.includes("未转发")).length,1);
    assert.equal(h.meta().pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });
