import { rejection, validGroup, validAdmins } from "./issues.js";
import { protectedCommand } from "./service.js";
import { setup, recoveryPage, destination } from "./setup.js";

// Best effort only, scoped to one environment. The DO remains authoritative.
// Never acknowledge a duplicate here until its earlier admission succeeded.
const recent = new WeakMap();
const MAX_BODY = 256 * 1024;
const id = n => Number.isSafeInteger(n) && n > 0;
const commands = new Set(["/open","/close","/ban","/unban","/reset","/trust","/info","/cleanup","/usage"]);
const ok = () => new Response("OK");
const reject = status => new Response(null, {status});
export function configured(env,skipGroup=false) {
  return env.FREE_PLAN_CONFIRMED === "yes" && env.BOT &&
    /^[1-9]\d*:[\w-]{20,}$/.test(env.BOT_TOKEN || "") &&
    (skipGroup || validGroup(env.SUPERGROUP_ID)) &&
    /^[\w-]{32,256}$/.test(env.WEBHOOK_SECRET || "") &&
    validAdmins(env.ADMIN_IDS) &&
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
  if (!m || !id(m.message_id) || !m.chat || (!q && m.has_protected_content)) return;
  const actor = q ? q.from : m.from;
  if (!actor || actor.is_bot || !id(actor.id) || m.sender_chat) return;
  const priv = m.chat.type === "private" && m.chat.id === actor.id;
  const mid = m.message_id, uid = actor.id;
  const sent = id(m.date) ? m.date : undefined;
  if (q) {
    const stop=typeof q.data==="string" && /^(sd|mg):([yn]):([0-9a-f]{32})$/.exec(q.data);
    if(stop) {
      if(!priv || !env.ADMIN_IDS.split(",").includes(String(uid)) ||
         m.from?.id!==Number(env.BOT_TOKEN.split(":")[0]) || typeof q.id!=="string" ||
         !/^[\w-]{1,128}$/.test(q.id)) return;
      return {type:"admin",cmd:stop[1]==="mg"?"/migrate":"/shutdown",uid,mid,cb:q.id,action:stop[2],nonce:stop[3]};
    }
    const match = typeof q.data === "string" && /^v:([0-9a-f]{32}):([0-3])$/.exec(q.data);
    if (m.has_protected_content || !priv || !match || typeof q.id !== "string" || !/^[\w-]{1,128}$/.test(q.id) ||
        m.from?.id !== Number(env.BOT_TOKEN.split(":")[0])) return;
    return {type:"answer", uid, mid, cb:q.id, token:match[1], choice:Number(match[2])};
  }
  if (!priv && (m.chat.type !== "supergroup" || String(m.chat.id) !== env.SUPERGROUP_ID)) return;
  const text = typeof m.text === "string" ? m.text.trim() : "";
  const group = m.media_group_id ?? "";
  if (typeof group !== "string" || !/^[\w-]{0,128}$/.test(group)) return;
  const content = text || ["photo","video","voice","audio","document","animation","sticker",
    "video_note","contact","location","venue","poll","dice"].some(k => m[k]);
  const help=text==="/" || text==="/help";
  const probe=priv && /^\/diagnose(?: ([1-9]\d{0,15}))?$/.exec(text);
  const indirect=m.forward_origin || m.is_automatic_forward || m.forward_date || m.forward_from ||
    m.forward_from_chat || m.forward_sender_name || m.via_bot || m.sender_business_bot || m.business_connection_id;
  if(help || probe) {
    if(!sent || !env.ADMIN_IDS.split(",").includes(String(uid)) || group || indirect ||
       (probe?.[1] && !id(Number(probe[1])))) return;
    return {type:"diagnose",help,uid,mid,sent,task:probe?.[1]?Number(probe[1]):undefined};
  }
  if (priv) {
    if (!content || (text.startsWith("/") && text !== "/start")) return;
    return {type:"private",uid,mid,sent,group,start:text === "/start"};
  }
  if (!env.ADMIN_IDS.split(",").includes(String(uid))) return;
  const thread = m.message_thread_id ?? 0;
  const recovery = /^\/recover ([1-9]\d{0,15})$/.exec(text);
  const pause = /^\/pause(?: ([1-9]\d{0,5}))?$/.exec(text);
  if (pause && Number(pause[1])>525600) return;
  const cmd = pause ? "/pause" : recovery ? "/recover" : text.startsWith("/") ? text : "";
  if(cmd && indirect) return;
  if (thread !== 0 && !id(thread)) return;
  const migration=/^\/migrate(?: ([1-9]\d{0,15}))?$/.exec(text);
  if(migration) {
    const nextBot=migration[1] ? Number(migration[1]) : null;
    if(thread>1 || env.LEGACY_MODE!=="fresh" ||
       (nextBot!==null && (!id(nextBot) || nextBot===Number(env.BOT_TOKEN.split(":")[0])))) return;
    return {type:"admin",uid,mid,sent,cmd:"/migrate",nextBot};
  }
  if (cmd==="/shutdown" || cmd==="/usage" || pause || cmd==="/resume" || cmd==="/status") {
    if(thread>1) return;
    return {type:"admin",uid,mid,sent,cmd,minutes:pause ? Number(pause[1]||0) : undefined};
  }
  const unban=/^\/unban ([1-9]\d{0,15})$/.exec(text);
  if(unban) {
    if(thread>1 || !id(Number(unban[1]))) return;
    return {type:"admin",uid,mid,sent,cmd:"/unban",inherited:Number(unban[1])};
  }
  if (recovery) {
    if (thread > 1 || !id(Number(recovery[1]))) return;
    return {type:"admin",uid,mid,sent,cmd,task:Number(recovery[1])};
  }
  if (cmd && !commands.has(cmd)) return;
  if (cmd !== "/cleanup" && (!id(thread) || thread === 1)) return;
  const event = m.forum_topic_closed ? "closed" : m.forum_topic_reopened ? "opened" : "";
  if (!content && !event) return;
  return {type:"admin",uid,mid,sent,thread,cmd,event,group};
}

export async function webhook(request, env) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/restore/") || url.pathname.startsWith("/migrate/")) return recoveryPage(request,url,env,configured(env));
  if (url.pathname === "/setup" || (url.pathname === "/" && request.method === "GET")) {
    return setup(request, url, env, configured(env));
  }
  if (url.pathname !== "/webhook") return reject(404);
  if (request.method !== "POST") return reject(405);
  if (!configured(env,true)) return reject(503);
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
  const text=typeof u.message?.text==="string" ? u.message.text.trim() : "";
  const addressed=/^(\/[a-z]+)@([a-zA-Z0-9_]{5,32})(?= |$)/.exec(text);
  if(addressed) u.message.text=addressed[1]+text.slice(addressed[0].length);
  const item = normalize(u, env);
  if(item?.type!=="diagnose" && !validGroup(env.SUPERGROUP_ID)) return reject(503);
  if (!item) return ok();
  if(addressed) item.recipient=addressed[2].toLowerCase();
  if(item.type==="diagnose") {
    const now=Date.now();
    if(item.sent*1000>now+5000 || item.sent*1000<=now-60000) return ok();
    item.target=destination(url,env);
  }
  if(item.cmd==="/shutdown" || item.cmd==="/migrate") {
    item.target=destination(url,env);
    if(!item.target || url.search) return ok();
  }
  try {
    let cache=recent.get(env);
    const botId=env.BOT_TOKEN.split(":")[0];
    if(cache?.botId!==botId) {
      cache={botId,ids:new Map(),buckets:new Map(),until:0};
      recent.set(env,cache);
    }
    const now=Date.now();
    if(cache.ids.get(u.update_id)>now) return ok();
    // Only cache a *confirmed* empty DO bucket. Never cache access grants.
    // Private messages, answers and usage queries have independent refill times.
    const bucket=item.type==="diagnose" ? (item.help?"help":"diagnose") : item.type==="admin" ? (item.cmd==="/usage"?"usage:"+item.uid:null) : item.type+":"+item.uid;
    if((item.type==="private" || item.type==="answer") && cache.buckets.get("mute:"+item.uid)>now) return ok();
    if(bucket && cache.buckets.get(bucket)>now) return ok();
    if(cache.until>now && !protectedCommand(item)) return reject(503);
    const stub = env.BOT.get(env.BOT.idFromName("singleton"));
    const result=await stub.fetch("https://internal/accept", {method:"POST",
      body:JSON.stringify({...item,botId,update:u.update_id})});
    if(result.status===200) {
      if(protectedCommand(item)) cache.until=0;
      const wait=Number(result.headers.get("X-Bucket-Wait"));
      const muted=wait>60000 && (item.type==="private" || item.type==="answer");
      if(bucket && wait>0 && wait<=(muted?600000:60000) && now+wait>Date.now()) {
        if(cache.buckets.size>=512) cache.buckets.delete(cache.buckets.keys().next().value);
        cache.buckets.set(muted?"mute:"+item.uid:bucket,now+wait);
      }
      if(cache.ids.size>=256) cache.ids.delete(cache.ids.keys().next().value);
      cache.ids.set(u.update_id,Date.now()+60000);
      if(item.type!=="admin" && result.headers.get("content-type")?.includes("application/json"))
        return new Response(result.body,{headers:{"content-type":"application/json"}});
      return ok();
    } else if(result.status===503) {
      const seconds=Number(result.headers.get("Retry-After"));
      if(!protectedCommand(item) && seconds>0) cache.until=Date.now()+Math.min(60,seconds)*1000;
    }
    return result;
  } catch { return reject(503); }
}

async function apiResponse(r) {
  const max=512*1024;
  if(Number(r.headers.get("content-length"))>max) {
    r.body?.cancel().catch(()=>{});
    throw Error("response size");
  }
  const reader=r.body.getReader(), decoder=new TextDecoder("utf-8",{fatal:true});
  let bytes=0, data="";
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done) return JSON.parse(data+decoder.decode());
      bytes+=value.byteLength;
      if(bytes>max) throw Error("response size");
      data+=decoder.decode(value,{stream:true});
    }
  } catch(e) {
    reader.cancel().catch(()=>{});
    throw e;
  }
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
    if (r.status >= 300 && r.status < 400) {
      r.body?.cancel().catch(()=>{});
      return {blocked:true};
    }
    if (r.status>=500 || r.status===408) {
      r.body?.cancel().catch(()=>{});
      return {unknown:true};
    }
    const j=await apiResponse(r);
    if (r.ok && j.ok === true) return {ok:true, result:j.result};
    if (j.ok!==false || j.error_code>=500) return {unknown:true};
    if (r.status === 429 || j.error_code === 429) {
      const seconds=Number(j.parameters?.retry_after ?? 5);
      return Number.isSafeInteger(seconds) && seconds>0 && seconds<=86400 ?
        {retry:seconds} : {unknown:true};
    }
    const issue=rejection(method,body,r.status,j);
    return {rejected:true,issue,missing:issue==="E201"};
  } catch { return {unknown:true}; }
  finally { clearTimeout(timer); }
}
