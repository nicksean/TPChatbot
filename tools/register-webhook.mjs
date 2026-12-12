// Run explicitly from a trusted environment. Never print Telegram request URLs.
const {BOT_TOKEN, WEBHOOK_SECRET, WORKER_ORIGIN}=process.env;
async function run() {
  if (!/^[1-9]\d*:[\w-]{20,}$/.test(BOT_TOKEN||"") ||
      !/^[\w-]{32,256}$/.test(WEBHOOK_SECRET||"")) throw Error();
  const url=new URL(WORKER_ORIGIN);
  if(url.protocol!=="https:" || url.origin!==WORKER_ORIGIN) throw Error();
  const webhook=url.origin+"/webhook";
  const call=async(method,params)=>{
    const result=await fetch("https://api.telegram.org/bot"+BOT_TOKEN+"/"+method,{
      method:"POST",headers:{"content-type":"application/json"},redirect:"error",
      body:JSON.stringify(params),signal:AbortSignal.timeout(10000)
    });
    const json=await result.json();
    if(!result.ok || !json.ok) throw Error();
    return json.result;
  };
  await call("setWebhook",{url:webhook,secret_token:WEBHOOK_SECRET,
    allowed_updates:["message","callback_query"],max_connections:4,drop_pending_updates:false});
  const info=await call("getWebhookInfo",{});
  if(info.url!==webhook) throw Error();
  console.log("Webhook 地址已核对。仍需验证实际收发。待处理更新数",info.pending_update_count);
}
run().catch(()=>{
  console.error("无法确认 Webhook 注册结果。请检查本地环境变量、网络和 Telegram 后台状态。");
  process.exitCode=1;
});
