// Registration is a separate, authenticated operation. Never accept a destination
// URL from form data, query parameters, forwarded headers or the browser.
const production = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;
const encoder = new TextEncoder();
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
};

function reply(message, status) {
  return new Response(message, {status, headers:{...headers,"Content-Type":"text/plain; charset=utf-8"}});
}

function destination(url, env) {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (env.WEBHOOK_ORIGIN) {
    if (url.origin !== env.WEBHOOK_ORIGIN || !/^[a-z0-9.-]+$/.test(url.hostname)) return null;
  } else if (!production.test(url.origin) || url.hostname.split(".")[0].includes("--")) {
    return null;
  }
  return url.origin + "/webhook";
}

// Display a public, short-lived challenge. The input has no form action or
// name. Only the domain-bound HMAC travels from the browser to the Worker.
function page(target) {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const issued = Date.now();
  const html = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Webhook 注册 · TPChatbot</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;color:#152e3b;background:#eff5f5;font:16px/1.65 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:580px;margin:8vh auto;padding:20px}header{display:flex;gap:10px;align-items:center;font-weight:700;letter-spacing:.04em;color:#08675d}
svg{width:34px;height:34px}section{margin-top:22px;border:1px solid #d6e1e5;border-radius:20px;background:white;padding:clamp(20px,5vw,36px);box-shadow:0 12px 42px #15343f0a}
h1{font-size:26px;line-height:1.3;margin:0 0 12px}p{color:#49616d;margin:8px 0 18px}
label,small{display:block;font-size:14px}label{font-weight:650}small{color:#536874;margin:8px 0 18px}
code{display:block;overflow-wrap:anywhere;background:#eff6f6;padding:12px;border-radius:8px;color:#04554e;font-size:14px;margin:6px 0 22px}
input,button{display:block;border-radius:9px;width:100%;padding:13px;font:inherit}
input{margin-top:6px;border:1px solid #9fb1b9}input:focus{outline:2px solid #008579}
button{border:0;background:#006b60;color:#fff;font-weight:650;cursor:pointer}button:hover{background:#00584d}
button:disabled{opacity:.7;cursor:default}#result:empty{display:none}#result{padding:14px;margin:16px 0 0;border-radius:9px;background:#fff2e6;color:#813800}
#result.good{background:#e9f8ef;color:#12543a}
</style></head><body><main>
<header><svg viewBox="0 0 36 36" aria-hidden="true"><rect width="36" height="36" rx="10" fill="#006b60"/><path d="M7 9h22v15H17l-6 5v-5H7z" fill="white"/><path d="M12 14h12M12 19h8" stroke="#006b60" stroke-width="2"/></svg>TPChatbot</header>
<section><h1>注册 Telegram Webhook</h1>
<p>请核对下方地址属于你的正式 Worker。注册会替换此机器人的原有 Webhook，并保留待处理的更新。</p>
<label for="target">接收地址</label><code id="target">${target}</code>
<label for="secret">Webhook 密钥</label>
<input type="password" id="secret" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="256" placeholder="粘贴部署时设置的 WEBHOOK_SECRET">
<small>仅在本页生成短时签名。无需输入 Bot Token。</small>
<button type="button" id="register" disabled>一键注册 Webhook</button>
<noscript>请开启 JavaScript 后刷新页面。</noscript>
<p id="result" role="status" aria-live="polite"></p></section>
</main><script nonce="${nonce}">
const field = document.getElementById("secret");
const button = document.getElementById("register");
const result = document.getElementById("result");
const target = document.getElementById("target").textContent;
const issued = "${issued}";
button.disabled = false;
button.onclick = async () => {
  if (button.disabled) return;
  const secret = field.value.trim();
  field.value = "";
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) {
    result.textContent = "请填写部署时配置的 WEBHOOK_SECRET。";
    field.focus();
    return;
  }
  button.disabled = true;
  button.textContent = "正在注册并核对…";
  result.textContent = "";
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
    const payload = "tpchatbot:register:v1|" + target + "|" + issued;
    const mac = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
    const proof = Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2,"0")).join("");
    const response = await fetch("/setup", {method:"POST", mode:"same-origin", credentials:"same-origin",
      redirect:"error", cache:"no-store", headers:{"X-Setup-Time":issued,"X-Setup-Proof":proof}});
    const message = await response.text();
    if (!response.headers.get("content-type")?.startsWith("text/plain")) throw Error();
    result.textContent = message;
    if (response.ok) {
      result.className = "good";
      field.disabled = true;
      button.textContent = "注册成功";
      return;
    }
  } catch {
    result.textContent = "无法确认注册结果。请核对网络和 Worker 状态后刷新页面。";
  }
  button.textContent = "一键注册 Webhook";
  button.disabled = false;
};
</script></body></html>`;
  return new Response(html,{headers:{...headers,"Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":headers["Content-Security-Policy"]+
      "; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'"}});
}

async function authorized(request, secret, target) {
  const time=request.headers.get("X-Setup-Time");
  const proof=request.headers.get("X-Setup-Proof");
  if (!/^\d{13}$/.test(time) || !/^[0-9a-f]{64}$/.test(proof)) return false;
  const age=Date.now()-Number(time);
  if (age< -10000 || age>5*60*1000) return false;
  const key=await crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
  const mac=Uint8Array.from(proof.match(/../g), pair=>parseInt(pair,16));
  return crypto.subtle.verify("HMAC",key,mac,encoder.encode("tpchatbot:register:v1|"+target+"|"+time));
}

// Best-effort double-click guard within this isolate. No new database or binding.
let lastRegistration=0;
export async function setup(request,url,env,ready,api) {
  if (env.DISABLE_WEBHOOK_SETUP==="yes") return reply("Not found",404);
  if (request.method!=="GET" && request.method!=="POST") return reply("Method not allowed",405);
  const target=destination(url,env);
  if (!target || url.search) return reply("请从正式的 HTTPS Worker 地址打开注册页，不要附加参数。",400);
  if (!ready) return reply("服务尚未就绪。请核对 Worker 运行时设置和存储绑定。",503);
  if (request.method==="GET") return page(target);
  if (request.headers.get("Origin")!==url.origin ||
      (request.body!==null && request.headers.get("Content-Length")!=="0") ||
      !await authorized(request,env.WEBHOOK_SECRET,target)) {
    return reply("验证失败或页面已过期。请刷新后使用正确的 Webhook 密钥。",403);
  }
  if (Date.now()-lastRegistration<15000) return reply("刚刚已提交注册请求，请稍后再试。",429);
  lastRegistration=Date.now();
  const r=await api(env,"setWebhook",{url:target,secret_token:env.WEBHOOK_SECRET,
    allowed_updates:["message","callback_query"],drop_pending_updates:false,max_connections:4});
  if (r.retry) return reply("Telegram 暂时限流，请稍后再试。",429);
  if (!r.ok || r.result!==true) return reply("未能确认注册。请核对 Bot Token、Worker 地址和网络。",502);
  const info=await api(env,"getWebhookInfo",{});
  if (!info.ok || info.result?.url!==target) {
    return reply("已提交注册，但未能核实回调地址。请检查 Telegram 配置后再试。",502);
  }
  return reply("已核对 Telegram 回调地址。请私聊机器人发送一条消息，完成答题后在管理群中测试回复。",200);
}
