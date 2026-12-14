// One circuit per environment and traffic class. Nothing here authorizes a user,
// stores message content, or schedules a synthetic probe.
const TIMEOUT=5000;
const DAY=86400000;

export const confirmation=(bot,x)=>[bot,x.update,x.type,x.uid,x.mid].join("/");

export function circuit() {
  return {generation:0,until:0,failures:0,last:0,delay:0,reason:"",leases:new Set()};
}

function trip(c,now,seconds,reason) {
  c.generation++;
  c.until=now+seconds*1000;
  c.delay=seconds;
  c.reason=reason;
}

// Requests may be cancelled by the runtime. Expire abandoned leases too.
function enter(c,now) {
  if(c.until>now) return;
  for(const lease of c.leases) {
    if(lease.expires>now) break;
    c.leases.delete(lease);
  }
  if(c.leases.size>=16) return;
  if(c.until) { // exactly one real probe, even after cancellation
    c.generation++;
    c.until=now+TIMEOUT+1000;
  }
  const lease={generation:c.generation,expires:now+TIMEOUT+1000};
  c.leases.add(lease);
  return lease;
}

function failed(c,lease,r,overloaded) {
  if(lease.generation!==c.generation) return;
  const now=Date.now();
  const retry=Number(r?.headers?.get("Retry-After"));
  const hinted=(r?.status===503 || r?.status===429) && Number.isSafeInteger(retry) && retry>0;
  if(now-c.last>30000) c.failures=0;
  c.last=now;
  c.failures++;
  if(!hinted && !overloaded && r?.status!==429 && !c.until && c.failures<3) return;
  const reason=r?.status===503 && r.headers.get("X-TP-Limit");
  const delay=hinted ? Math.min(60,retry) : Math.min(60,Math.max(5,c.delay*2));
  const previous=c.reason;
  // Once the DO reports a binding mismatch, fail silently until a valid
  // confirmation. A later timeout cannot prove the new destination is safe.
  const kind=previous==="binding" || reason==="binding" ? "binding" :
    reason==="daily" ? "daily" : "temporary";
  trip(c,now,delay,kind);
  const notice=r?.headers?.get("X-TP-Notify");
  c.notify=notice==="1" || (notice!=="0" && previous!==c.reason);
}

export function unavailable(c) {
  const seconds=Math.max(1,Math.min(60,Math.ceil((c.until-Date.now())/1000)));
  return new Response(null,{status:503,headers:{"Retry-After":String(seconds),"Cache-Control":"no-store"}});
}

export async function admit(env,c,x) {
  const lease=enter(c,Date.now());
  if(!lease) return;
  const controller=new AbortController();
  let timer;
  try {
    const stub=env.BOT.get(env.BOT.idFromName("singleton"));
    // A timed-out call may still commit. Never retry it locally or let its
    // late response change the circuit or acknowledge a different update.
    const deadline=new Promise(resolve=>{
      timer=setTimeout(()=>{resolve(null);controller.abort();},TIMEOUT);
    });
    const r=await Promise.race([stub.fetch("https://internal/accept",{method:"POST",
      body:JSON.stringify(x),redirect:"manual",signal:controller.signal}),deadline]);
    if(r?.status===200 && r.headers.get("X-TP-Ack")===confirmation(x.botId,x)) {
      if(lease.generation===c.generation) {
        const busy=r.headers.get("X-TP-Limit");
        if(busy) trip(c,Date.now(),Math.min(60,Number(r.headers.get("Retry-After"))||1),busy);
        else {
          c.until=c.failures=c.delay=0;
          c.reason="";
          c.notify=false;
        }
      }
      return r;
    }
    r?.body?.cancel().catch(()=>{});
    if(r?.status===403) {
      if(c.generation===lease.generation) {
        trip(c,Date.now(),5,"binding");
        c.notify=false;
      }
      return new Response(null,{status:403});
    }
    failed(c,lease,r);
  } catch(e) {
    failed(c,lease,null,e?.overloaded===true);
  } finally {
    clearTimeout(timer);
    c.leases.delete(lease);
  }
}

// The DO cannot account for these calls during an outage. Reserve locally
// before the first await. Never retry an ambiguous send or issue a new DO call.
export function warn(ctx,env,cache,x,update,send) {
  const now=Date.now(), day=Math.floor(now/DAY);
  const c=cache.intake;
  if(c.reason==="binding" || !ctx?.waitUntil) return;
  const a=cache.alerts??={day,used:0,admin:0,times:[],quiet:0,users:new Map(),seen:new Map()};
  if(now<a.quiet) return;
  if(a.day!==day) { a.day=day; a.used=a.admin=0; }
  const reason=c.reason;
  const intro=reason==="daily" ? "今日处理额度已达上限，已暂停接收新消息。" :
    reason ? "服务暂时不可用，已暂停接收新消息。" : "服务出现异常。";
  if(c.notify) {
    c.notify=false;
    const daily=reason==="daily";
    if(daily ? a.daily!==day : a.admin<3 && !(a.next>now)) {
      if(daily) a.daily=day;
      else a.admin++;
      a.next=now+3600000;
      const help=daily ? "每日预算于北京时间 08:00 重置。" : "请检查 Cloudflare 用量和服务状态。";
      dispatch({chat_id:Number(env.SUPERGROUP_ID),protect_content:true,
        text:"【接收告警】"+intro+help+"可用 /status 和 /usage 核对。Telegram 可能重投，请勿手动批量重发。"});
    }
  }
  if(x.type!=="private" || x.recipient || !x.sent || x.sent*1000>now+5000 ||
     x.sent*1000<=now-300000 || a.users.get(x.uid)>now) return;
  const cap=Math.min(30,Math.max(1,Math.floor(Number(env.DAILY_API_LIMIT??8000)/100)));
  if(!(a.used<cap)) return;
  const key=x.uid+"/"+(x.group ? "g"+x.group : "m"+x.mid);
  if(a.seen.get(update)>now || a.seen.get(key)>now) return;
  while(a.times.length && a.times[0]<=now-60000) a.times.shift();
  if(a.times.length>=5 || a.times.at(-2)>now-1000) return;
  a.used++;
  a.times.push(now);
  // At most 30 sends per UTC day. Retain only recent numeric IDs/group keys.
  for(const [id,until] of a.users) if(until<=now) a.users.delete(id);
  for(const [id,until] of a.seen) if(until<=now) a.seen.delete(id);
  a.users.set(x.uid,now+300000);
  a.seen.set(update,now+DAY);
  a.seen.set(key,now+DAY);
  const text=intro+(x.group?"本相册部分消息的接收结果尚未确认。":"本条消息的接收结果尚未确认。")+
    "Telegram 可能重试，请暂勿重复发送。恢复后请先核对，再补发缺少的内容。";
  dispatch({chat_id:x.uid,disable_notification:true,protect_content:true,
    reply_parameters:{message_id:x.mid,allow_sending_without_reply:false},text});

  function dispatch(body) {
    const task=send(env,"sendMessage",body).then(r=>{
      const delay=r.retry || (r.issue==="E110" || r.blocked ? 3600 : r.unknown ? 60 : 0);
      if(delay) a.quiet=Math.max(a.quiet,Date.now()+delay*1000);
    }).catch(()=>{a.quiet=Math.max(a.quiet,Date.now()+60000);});
    try { ctx.waitUntil(task); } catch { /* response must remain retryable */ }
  }
}
