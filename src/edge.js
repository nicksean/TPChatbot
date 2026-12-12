import { setup } from "./setup.js";

const MAX_BODY = 256 * 1024;
const id = n => Number.isSafeInteger(n) && n > 0;
const commands = new Set(["/open","/close","/ban","/unban","/reset","/trust","/info","/cleanup"]);
const ok = () => new Response("OK");
const reject = status => new Response(null, {status});
function configured(env) {
  return env.FREE_PLAN_CONFIRMED === "yes" && env.BOT &&
    /^[1-9]\d*:[\w-]{20,}$/.test(env.BOT_TOKEN || "") &&
    /^-100\d+$/.test(env.SUPERGROUP_ID || "") && Number.isSafeInteger(Number(env.SUPERGROUP_ID)) &&
    /^[\w-]{32,256}$/.test(env.WEBHOOK_SECRET || "") &&
    /^[1-9]\d*(,[1-9]\d*)*$/.test(env.ADMIN_IDS || "") &&
    env.ADMIN_IDS.split(",").every(x => id(Number(x))) &&
    (env.LEGACY_MODE === "fresh" || (env.LEGACY_MODE === "import" && env.TOPIC_MAP));
}

function matches(a, b) {
  if (!a || a.length !== b.length || !/^[\w-]+$/.test(a)) return false;
  const enc = new TextEncoder(), x = enc.encode(a), y = enc.encode(b);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(x,y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Only pass identifiers and the small set of supported control fields to storage.
function normalize(u, env) {
  const q = u.callback_query, m = q ? q.message : u.message;
  if (!m || !id(m.message_id) || !m.chat || m.has_protected_content) return;
  const actor = q ? q.from : m.from;
  if (!actor || actor.is_bot || !id(actor.id) || m.sender_chat) return;
  const priv = m.chat.type === "private" && m.chat.id === actor.id;
  const mid = m.message_id, uid = actor.id;
  if (q) {
    const match = typeof q.data === "string" && /^v:([0-9a-f]{32}):([0-3])$/.exec(q.data);
    if (!priv || !match || typeof q.id !== "string" || !/^[\w-]{1,128}$/.test(q.id) ||
        m.from?.id !== Number(env.BOT_TOKEN.split(":")[0])) return;
    return {type:"answer", uid, mid, cb:q.id, token:match[1], choice:Number(match[2])};
  }
  if (!priv && (m.chat.type !== "supergroup" || String(m.chat.id) !== env.SUPERGROUP_ID)) return;
  const text = typeof m.text === "string" ? m.text.trim() : "";
  const group = m.media_group_id ?? "";
  if (typeof group !== "string" || !/^[\w-]{0,128}$/.test(group)) return;
  const content = text || ["photo","video","voice","audio","document","animation","sticker",
    "video_note","contact","location","venue","poll","dice"].some(k => m[k]);
  if (priv) {
    if (!content || (text.startsWith("/") && text !== "/start")) return;
    return {type:"private",uid,mid,group,start:text === "/start"};
  }
  if (!env.ADMIN_IDS.split(",").includes(String(uid))) return;
  const thread = m.message_thread_id ?? 0;
  const recovery = /^\/recover ([1-9]\d{0,15})$/.exec(text);
  const cmd = recovery ? "/recover" : text.startsWith("/") ? text : "";
  if (cmd && (m.forward_origin || m.is_automatic_forward || m.forward_date || m.forward_from ||
      m.forward_from_chat || m.forward_sender_name || m.via_bot || m.sender_business_bot)) return;
  if (cmd && !commands.has(cmd) && !recovery) return;
  if (thread !== 0 && !id(thread)) return;
  if (recovery) {
    if (thread > 1 || !id(Number(recovery[1]))) return;
    return {type:"admin",uid,mid,cmd,task:Number(recovery[1])};
  }
  if (cmd !== "/cleanup" && (!id(thread) || thread === 1)) return;
  const event = m.forum_topic_closed ? "closed" : m.forum_topic_reopened ? "opened" : "";
  if (!content && !event) return;
  return {type:"admin",uid,mid,thread,cmd,event,group};
}

export async function webhook(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/setup" || (url.pathname === "/" && request.method === "GET")) {
    return setup(request, url, env, configured(env));
  }
  if (url.pathname !== "/webhook") return reject(404);
  if (request.method !== "POST") return reject(405);
  if (!configured(env)) return reject(503);
  if (!matches(request.headers.get("x-telegram-bot-api-secret-token"),env.WEBHOOK_SECRET)) return reject(403);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) return reject(415);
  if (Number(request.headers.get("content-length")) > MAX_BODY) return reject(413);
  let u;
  try {
    const reader = request.body.getReader(), decoder = new TextDecoder("utf-8",{fatal:true});
    let bytes = 0, body = "";
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > MAX_BODY) {
        reader.cancel().catch(()=>{});
        return reject(413);
      }
      body += decoder.decode(value,{stream:true});
    }
    u = JSON.parse(body + decoder.decode());
  } catch { return reject(400); }
  if (!Number.isSafeInteger(u?.update_id) || u.update_id < 0 || (u.message && u.callback_query)) return reject(400);
  const item = normalize(u, env);
  if (!item) return ok();
  try {
    const stub = env.BOT.get(env.BOT.idFromName("singleton"));
    return await stub.fetch("https://internal/accept", {method:"POST",
      body:JSON.stringify({...item, update:u.update_id})});
  } catch { return reject(503); }
}

// Never follow redirects, log URLs or retry a write with an ambiguous outcome.
export async function telegram(env, method, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
      method:"POST",redirect:"manual",headers:{"content-type":"application/json"},
      body:JSON.stringify(body),signal:controller.signal
    });
    if (r.status >= 300 && r.status < 400) return {blocked:true};
    const j = await r.json();
    if (r.ok && j.ok === true) return {ok:true, result:j.result};
    if (r.status === 429 || j.error_code === 429) {
      return {retry:Math.max(1, Math.ceil(Number(j.parameters?.retry_after) || 5))};
    }
    if (j.ok!==false || r.status >= 500 || r.status === 408 || j.error_code >= 500) return {unknown:true};
    return {missing: /(?:message thread|forum topic|thread|topic) (?:not found|deleted)/i.test(j.description || "")};
  } catch { return {unknown:true}; }
  finally { clearTimeout(timer); }
}
