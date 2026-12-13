import {recoveryCode,setupDigest,digestOf} from "./setup.js";
import {LIMITS} from "./store.js";

const general=(bot,row,text)=>bot.db.tx(()=>{
  bot.db.finish(row);
  bot.notify(bot.group,text);
});

// Runs in the same serial pump as moderation, after a fresh role check.
// Only a private button on the actual message returned by sendMessage works.
async function prompt(bot,row,x) {
  const {db,env}=bot;
  const migrating=x.cmd==="/migrate",kind=migrating?"mg":"sd";
  if(bot.now()-row.born>60000 || (x.sent && bot.now()-x.sent*1000>60000))
    return general(bot,row,"请求已过期，请重新发送 "+x.cmd+"。");
  const info=await bot.call("getWebhookInfo",{});
  if(!info.ok || info.result?.url!==x.target)
    return general(bot,row,"未能核对本机器人的正式 Webhook，未停服。");
  const nonce=crypto.randomUUID().replaceAll("-","");
  const code=await recoveryCode(env,x.target,nonce);
  const url=new URL("/restore/"+nonce,x.target).href;
  const migrationUrl=new URL("/migrate/"+nonce,x.target).href;
  const sent=await bot.call("sendMessage",{
    chat_id:x.uid,protect_content:true,link_preview_options:{is_disabled:true},
    text:migrating ?
      "更换机器人确认 · 60 秒内有效\n目标机器人 ID "+(x.nextBot||"由部署者在 Cloudflare 指定")+
      "\n确认后立即注销旧 Webhook 并丢弃待处理任务和更新。换机成功后仅继承封禁，旧话题隔离，所有人重新验证。"+
      "\n请先保存两个地址及恢复码，切勿分享。等待群内确认注销后再更新部署。\n换机页 "+migrationUrl+
      "\n切换前恢复旧机器人 "+url+"\n旧机器人恢复码 "+code :
      "完全停服确认 · 60 秒内有效\n将注销 Webhook，清空未处理任务及待收更新，保留用户、封禁、验证和话题映射。停服后 /resume 无效。\n\n请先保存恢复页和一次性恢复码，勿分享。恢复时将丢弃停服期间的消息。\n"+url+"\n恢复码 "+code,
    reply_markup:{inline_keyboard:[
      [{text:"复制恢复码",copy_text:{text:code}}],
      [{text:migrating?"确认注销并更换":"确认完全停服",callback_data:kind+":y:"+nonce},
        {text:"取消",callback_data:kind+":n:"+nonce}]
    ]}
  },row);
  const mid=sent.result?.message_id;
  if(!sent.ok || sent.result?.chat?.id!==x.uid || !Number.isSafeInteger(mid) || mid<=0)
    return general(bot,row,"无法确认私聊送达，未停服。请发起人先私聊机器人点击「开始」，再发送 "+x.cmd+"。");
  db.tx(m=>{
    db.finish(row);
    if(x.mid<=(m.shutdownMid||0) || x.mid<=(m.service?.mid||0)) return;
    m.shutdownMid=x.mid;
    m.shutdownRequest={cmd:x.cmd,nextBot:x.nextBot,uid:x.uid,mid,nonce,source:x.mid,target:x.target,expires:bot.now()+60000};
    bot.notify(bot.group,"请发起人查看机器人私聊，保存恢复资料后在 60 秒内确认。未确认不会停服。");
  });
}

function matches(p,x,now) {
  return p && (p.cmd||"/shutdown")===x.cmd && p.uid===x.uid && p.mid===x.mid && p.nonce===x.nonce &&
    p.target===x.target && p.expires>now;
}
export async function shutdown(bot,row,x) {
  if(!x.cb) return prompt(bot,row,x);
  const {db,env}=bot;
  const request=JSON.parse(db.run("SELECT usage FROM config WHERE id=1").usage).shutdownRequest;
  if(!matches(request,x,bot.now())) return db.tx(()=>db.finish(row));
  if(x.action!=="y") {
    db.tx(m=>{
      db.finish(row);
      if(matches(m.shutdownRequest,x,bot.now())) delete m.shutdownRequest;
    });
    await bot.call("answerCallbackQuery",{callback_query_id:x.cb,text:"已取消停服。"});
    return;
  }
  const migrating=x.cmd==="/migrate";
  const digest=await setupDigest(env);
  const hook=migrating ? await digestOf(env.WEBHOOK_SECRET) : "";
  const info=await bot.call("getWebhookInfo",{});
  if(!info.ok || info.result?.url!==x.target)
    return general(bot,row,"Webhook 地址未能核对，停服请求未执行。");
  const state=db.tx(m=>{
    const p=m.shutdownRequest,now=bot.now();
    if(!matches(p,x,now) || p.source!==m.shutdownMid || p.source<=(m.service?.mid||0)) {
      db.finish(row);
      return;
    }
    delete m.shutdownRequest;
    // Never erase an interrupted delivery which still needs reconciliation.
    if(bot.installing || m.api+4>db.limits.api || m.write>LIMITS.writes-1500 ||
       m.read>LIMITS.reads-2000 || db.run("SELECT 1 FROM tasks WHERE due IS NOT NULL AND phase='sending' LIMIT 1")) {
      db.finish(row);
      bot.notify(bot.group,"注册、投递核对或用量限制尚未解除，未停服。请稍后重新申请。");
      return;
    }
    // Prepay the confirmation, deletion, verification and final notification
    // together. Do not enter the stopped state without outbound capacity.
    for(let i=0;i<4;i++) {
      if(!db.take("out",24,1000)) {
        db.finish(row);
        bot.notify(bot.group,"发送受限，未停服。请稍后重新发送 "+x.cmd+"。");
        return;
      }
    }
    m.api+=4;
    const offline={id:p.nonce,uid:p.uid,target:p.target,setup:digest,phase:"stopping",since:now,next:now+60000};
    if(migrating) offline.migration={from:env.BOT_TOKEN.split(":")[0],to:p.nextBot,hook};
    const service={...m.service,mid:p.source,epoch:(m.service?.epoch||0)+1,until:-1,offline};
    // Commit the stop before external I/O. Keep failure records and all users.
    db.run("DELETE FROM tasks WHERE due IS NOT NULL");
    m.pending=0;
    m.service=service;
    return service;
  });
  if(!state) return;
  db.serviceCache=state;
  bot.installStatus=null;
  // These four calls are prepaid. Never queue or retry a destructive operation
  // whose outcome is unknown. The recovery page survives an interrupted stop.
  const call=async(method,body)=>{
    try { return await bot.api(env,method,body); } catch { return {unknown:true}; }
  };
  await call("answerCallbackQuery",{callback_query_id:x.cb,text:"正在注销 Webhook，请保留恢复资料。"});
  const deleted=await call("deleteWebhook",{drop_pending_updates:true});
  const status=await call("getWebhookInfo",{});
  const confirmed=deleted.ok && deleted.result===true && status.ok && status.result?.url==="";
  const updated=db.tx(m=>{
    const stop=m.service.offline;
    if(stop?.id!==x.nonce) throw Error("stop changed");
    stop.phase=confirmed?"stopped":"uncertain";
    stop.next=bot.now()+Math.max(deleted.retry||0,status.retry||0)*1000;
    return m.service;
  });
  db.serviceCache=updated;
  const text=confirmed ? "已完全停服，已核对 Webhook 注销。用户资料已保留。" :
    "本地已停止收发，未能确认 Webhook 注销，Telegram 仍可能推送。请检查配置和用量。";
  const tip=migrating && confirmed ?
    "可更新生产环境的 BOT_TOKEN、WEBHOOK_SECRET、SETUP_SECRET，再打开私聊中的换机页。" :
    "恢复请使用发起人私聊中的专用网页和恢复码。";
  await call("sendMessage",{chat_id:bot.group,text:text+tip});
}
