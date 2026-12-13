// Optional smoke test. Uses the local Workers runtime with all outbound traffic mocked.
const {Miniflare} = require("miniflare");
const {createHmac} = require("node:crypto");
const assert = require("node:assert/strict");
const path = require("node:path");
const {setTimeout:wait}=require("node:timers/promises");
const calls=[];
const origin="https://tpchatbot.example.workers.dev";
async function main() {
  const secret="e".repeat(32), setup="b".repeat(32);
  const convert = require("miniflare").convertV4MiniflareOptions || (x=>x);
  const mf=new Miniflare(convert({
    modules:["worker.js",...require("node:fs").readdirSync("src").map(f=>"src/"+f)]
      .map(f=>({type:"ESModule",path:path.resolve(f)})),compatibilityDate:"2025-10-01",
    durableObjects:{BOT:{className:"BotState",useSQLite:true}},
    bindings:{FREE_PLAN_CONFIRMED:"yes",ADMIN_IDS:"33",SUPERGROUP_ID:"-100123",WEBHOOK_SECRET:secret,SETUP_SECRET:setup,
      BOT_TOKEN:"555:"+"A".repeat(30),LEGACY_MODE:"fresh"},
    outboundService:async req=>{
      const url=new URL(req.url);
      assert.equal(url.origin,"https://api.telegram.org");
      const method=url.pathname.split("/").pop();
      calls.push([method,await req.json()]);
      const result=["setWebhook","closeForumTopic","reopenForumTopic"].includes(method)?true:
        method==="getChatMember"?{user:{id:33},status:"administrator"}:
        method==="getWebhookInfo"?{url:origin+"/webhook"}:
        method==="forwardMessages"?[{message_id:81},{message_id:82}]:
        method==="createForumTopic"?{message_thread_id:32}:
        {message_id:77,message_thread_id:32,chat:{id:-100123}};
      return Response.json({ok:true,result});
    }
  }));
  try {
    const setupPage=await mf.dispatchFetch(origin+"/");
    assert.equal(setupPage.status,200);
    const time=(await setupPage.text()).match(/const issued = "(\d+)"/)[1];
    const proof=createHmac("sha256",setup).update("tpchatbot:register:v2|"+origin+"/webhook|"+time).digest("hex");
    const registered=await mf.dispatchFetch(origin+"/setup",{method:"POST",
      headers:{Origin:origin,"X-Setup-Time":time,"X-Setup-Proof":proof}});
    assert.equal(registered.status,200,await registered.text());
    assert.deepEqual(calls.map(c=>c[0]),["setWebhook","getWebhookInfo"]);
    assert.equal(calls[0][1].url,origin+"/webhook");
    assert.equal(calls[0][1].secret_token,secret);
    assert.equal((await mf.dispatchFetch(origin+"/")).status,404);
    assert.equal((await mf.dispatchFetch(origin+"/setup")).status,404);
    calls.length=0;
    console.log("PASS workerd: setup page, signed registration and Telegram URL confirmation");
    const send=(data,auth=secret)=>mf.dispatchFetch("https://test.invalid/webhook",{
      method:"POST",headers:{"content-type":"application/json","x-telegram-bot-api-secret-token":auth},
      body:JSON.stringify(data)
    });
    const a={id:9},chat={id:9,type:"private"};
    const msg={update_id:1,message:{message_id:3,from:a,chat,text:"sample"}};
    assert.equal((await send(msg,"")).status,403);
    assert.equal((await send(msg)).status,200);
    assert.equal((await send(msg)).status,200);
    for(let i=0;i<100&&!calls.length;i++) await wait(50);
    assert.equal(calls.length,1);
    const buttons=calls[0][1].reply_markup.inline_keyboard.flat();
    const q=(await import("../src/questions.js")).questions.find(q=>calls[0][1].text.includes(q.question));
    let correct=q?.correct_answer;
    if(!q) {
      const [,a,op,b]=calls[0][1].text.match(/(\d{2}) (加|减) (\d{1,2}) 等于几？$/);
      correct=String(op==="加" ? Number(a)+Number(b) : Number(a)-Number(b));
    }
    const data=buttons.find(b=>b.text===correct).callback_data;
    assert.equal((await send({update_id:2,callback_query:{id:"9",data,from:a,
      message:{message_id:77,from:{id:555},chat}}})).status,200);
    for(let i=0;i<120&&!calls.some(c=>c[0]==="forwardMessage");i++) await wait(50);
    assert.equal(calls.filter(c=>c[0]==="forwardMessage").length,1);
    for (const mid of [4,5]) {
      assert.equal((await send({update_id:mid,message:{message_id:mid,from:a,chat,photo:[{}],media_group_id:"9"}})).status,200);
    }
    for(let i=0;i<120&&!calls.some(c=>c[0]==="forwardMessages");i++) await wait(50);
    assert.deepEqual(calls.find(c=>c[0]==="forwardMessages")?.[1].message_ids,[4,5]);
    const usage=mid=>send({update_id:mid,message:{message_id:mid,chat:{id:-100123,type:"supergroup"},
      from:{id:33},text:"/usage"}});
    assert.equal((await usage(10)).status,200);
    assert.equal((await usage(11)).status,200);
    const reports=()=>calls.filter(([method,b])=>method==="sendMessage" && b.text?.includes("TPChatbot"));
    for(let i=0;i<100&&!reports().length;i++) await wait(50);
    assert.equal(reports().length,1);
    assert.equal(reports()[0][1].chat_id,-100123);
    assert.equal(calls.filter(([method])=>method==="getChatMember").length,1);
    console.log("PASS workerd: admin usage report, live role check and rate limit");
    const control=async(mid,text,expected)=>{
      const before=calls.length;
      assert.equal((await send({update_id:mid,message:{message_id:mid,chat:{id:-100123,type:"supergroup"},
        from:{id:33},text}})).status,200);
      for(let i=0;i<100&&calls.length<before+2;i++) await wait(50);
      assert.equal(calls[before][0],"getChatMember");
      assert.equal(calls[before+1][0],"sendMessage");
      assert.match(calls[before+1][1].text,expected);
    };
    await control(12,"/pause 30",/30 分钟/);
    const stopped=await send({update_id:13,message:{message_id:13,from:a,chat,text:"paused"}});
    assert.equal((await stopped.json()).method,"sendMessage");
    await control(14,"/status",/已暂停/);
    await control(15,"/resume",/已开启/);
    for(const [mid,text,api] of [[16,"/close","closeForumTopic"],[17,"/open","reopenForumTopic"]]) {
      const before=calls.length;
      assert.equal((await send({update_id:mid,message:{message_id:mid,chat:{id:-100123,type:"supergroup"},
        from:{id:33},text,message_thread_id:32}})).status,200);
      for(let i=0;i<100&&calls.length<before+4;i++) await wait(50);
      assert.deepEqual(calls.slice(before).map(([m])=>m),["getChatMember","getChatMember",api,"sendMessage"]);
      assert.match(calls.at(-1)[1].text,/已确认/);
      assert.equal(calls.at(-1)[1].message_thread_id,undefined);
    }
    console.log("PASS workerd: authenticated topic close and reopen with Telegram confirmation");
    console.log("PASS workerd: timed pause, webhook notice, status, resume");
    console.log("PASS workerd + SQLite DO: webhook, duplicate, quiz, callback, topic, pending forward, album alarm");
  } finally { await mf.dispose(); }
}
main().catch(e=>{console.error(e);process.exitCode=1});
