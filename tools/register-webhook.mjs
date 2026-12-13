// Run explicitly from a trusted environment. Never print Telegram request URLs.
import {telegram} from "../src/edge.js";
import {preflight} from "../src/diagnostics.js";
import {describe,validAdmins,validGroup} from "../src/issues.js";

const {BOT_TOKEN,WEBHOOK_SECRET,WORKER_ORIGIN,SUPERGROUP_ID,ADMIN_IDS}=process.env;
async function run() {
  if(!/^[1-9]\d*:[\w-]{20,}$/.test(BOT_TOKEN||"") ||
     !/^[\w-]{32,256}$/.test(WEBHOOK_SECRET||"")) throw Error();
  const url=new URL(WORKER_ORIGIN);
  if(url.protocol!=="https:" || url.origin!==WORKER_ORIGIN || url.port) throw Error();
  const webhook=url.origin+"/webhook";
  const call=(method,params)=>telegram({BOT_TOKEN},method,params);
  const issue=!validGroup(SUPERGROUP_ID)?"E101":!validAdmins(ADMIN_IDS)?"E107":
    await preflight({env:{BOT_TOKEN,ADMIN_IDS},group:Number(SUPERGROUP_ID)},call);
  if(issue) {
    console.error(describe(issue)+" 未注册 Webhook。");
    process.exitCode=1;
    return;
  }
  const result=await call("setWebhook",{url:webhook,secret_token:WEBHOOK_SECRET,
    allowed_updates:["message","callback_query"],max_connections:4,drop_pending_updates:false});
  if(!result.ok || result.result!==true) throw Error();
  const info=await call("getWebhookInfo",{});
  if(!info.ok || info.result?.url!==webhook) throw Error();
  console.log("Webhook 地址已核对。仍需验证实际收发。");
}
await run().catch(()=>{
  console.error("无法确认 Webhook 注册结果。请检查本地环境变量、网络和 Telegram 后台状态。");
  process.exitCode=1;
});
