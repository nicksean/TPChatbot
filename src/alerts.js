// Emergency sends use permits charged before dispatch. Healthy intake can
// prepay a small number for an isolated Worker. No credit survives UTC rollover.
import {apiCeiling} from "./feedback.js";
import {DAY,LIMITS,ScopeError} from "./store.js";

export const privateCap=max=>Math.min(30,Math.floor(max/100));
export const alertKey=x=>x.uid+"/"+(x.group?"g"+x.group:"m"+x.mid);
export const fresh=(x,now)=>x.type==="private" && !x.recipient && x.sent &&
  x.sent*1000<=now+5000 && x.sent*1000>now-300000;

function ledger(m) {
  if(m.alerts?.day!==m.day) m.alerts={day:m.day,users:0,offline:0,admins:0,issued:0};
  return m.alerts;
}

// Called only inside a successful intake transaction. No additional SQL.
export function prepay(db,m,owner) {
  const userLimit=Math.ceil(privateCap(db.limits.api)/3);
  if(!userLimit || m.api+4+(m.pending||0)>=apiCeiling(db.limits)) return;
  const a=ledger(m);
  // Never give two isolates overlapping offline permits. Only an edge
  // which received the original grant can replenish its spent user slots.
  if(a.offlineAdmin && !owner) return;
  const users=Math.max(0,Math.min(2,userLimit-a.offline,privateCap(db.limits.api)-a.users));
  const admin=a.offlineAdmin ? 0 : 2; // one initial call, one explicit 429 retry
  if(!users && !admin) return;
  a.users+=users;
  a.offline+=users;
  if(admin) a.offlineAdmin=true;
  a.issued+=users+admin;
  m.api+=users+admin;
  return [m.day,users,admin].join("/");
}

export function intro(kind) {
  return kind==="daily" ? "今日处理额度已达上限，已暂停接收新消息。" :
    kind ? "服务暂时不可用，已暂停接收新消息。" : "服务出现异常。";
}
export function general(env,kind) {
  const help=kind==="daily" ? "每日预算于北京时间 08:00 重置。" : "请检查 Cloudflare 用量和服务状态。";
  return {chat_id:Number(env.SUPERGROUP_ID),protect_content:true,
    text:"【接收告警】"+intro(kind)+help+"可用 /status 和 /usage 核对。Telegram 可能重投，请勿手动批量重发。"};
}

function deliver(bot,send,ticket) {
  // Dispatch from the singleton itself. Losing the DO response cannot lose
  // this send. Unknown outcomes stay terminal, even after a cold restart.
  const body=general(bot.env,ticket.kind);
  const task=send(bot.env,"sendMessage",body).then(r=>{
    const confirmed=r.ok && r.result?.chat?.id===body.chat_id &&
      Number.isSafeInteger(r.result.message_id) && r.result.message_id>0;
    const now=bot.now();
    bot.db.tx(m=>{
      const record=m.alerts?.[ticket.kind];
      if(m.day!==ticket.day || record?.id!==ticket.id || record.state!=="sending") return;
      if(r.retry && ticket.attempt<3 && now+r.retry*1000<(m.day+1)*DAY) {
        record.state="retry";
        record.next=now+r.retry*1000;
        m.alerts.quiet=Math.max(m.alerts.quiet||0,record.next);
      } else record.state=confirmed?"sent":r.rejected||r.retry?"failed":"unknown";
    },false,bot.db.scope,true);
    if(r.retry) bot.busyChecks?.clear();
  }).catch(()=>console.warn("alert_result_unconfirmed"));
  try { bot.ctx.waitUntil(task); }
  catch { console.warn("alert_result_unconfirmed"); }
}

// One bounded ledger for all isolates. Only actual permits change the SQL
// meter. A rejected/duplicate request never needs a dedicated DO write.
export function coordinate(bot,x,kind,send,edge) {
  const db=bot.db, now=bot.now(), daily=kind==="daily";
  try {
    const permit=db.tx(m=>{
      if(m.service?.offline || m.read>LIMITS.reads-16 || m.write>LIMITS.writes-8) throw Error("no alert budget");
      const a=ledger(m);
      const old=a[kind], retry=old?.state==="retry";
      if(retry && old.next>now) edge.retry=old.next;
      const plan=retry ? old.next<=now : daily ? !old && m.alertDay!==m.day :
        !(a.nextAdmin>now) && a.admins<3;
      if(m.api>=db.limits.api && plan && !(a.quiet>now)) throw Error("no alert budget");
      const blocked=a.quiet>now || m.api>=db.limits.api;
      let admin,user=false;
      if(!blocked && plan && (a.attempts||0)<8 && db.take("out",24,1000)) {
        if(!retry && !daily) { a.admins++; a.nextAdmin=now+3600000; }
        if(daily) m.alertDay=m.day; // compatible with earlier deployments
        a.attempts=(a.attempts||0)+1;
        admin=a[kind]={day:m.day,kind,id:a.attempts,attempt:retry?old.attempt+1:1,state:"sending"};
        m.api++;
      }
      // The user grant is bound to this exact attempted update, not a
      // transferable allowance. Deduplicate across isolates and restarts.
      if(!blocked && edge.user && fresh(x,now) && a.users<privateCap(db.limits.api) &&
         m.api<apiCeiling(db.limits,"outcome") && bot.env.LEGACY_MODE!=="import") {
        const key=alertKey(x);
        const recent=(a.recent||[]).filter(e=>e.at>now-300000);
        const times=recent.filter(e=>e.at>now-60000);
        if(!recent.some(e=>e.uid===x.uid || e.key===key || e.update===x.update) &&
           times.length<5 && times.filter(e=>e.at>now-1000).length<2) {
          const u=db.user(x.uid);
          const album=x.group && "alertGroup:"+db.seenPrefix+key;
          if(!u?.ban && !(u?.cooldown>now) && !db.quiet(x.uid) &&
             (!album || !db.run("SELECT 1 FROM rates WHERE id=? AND stamp>?",album,now-DAY)) &&
             db.take("out",24,1000)) {
            if(album) db.run("INSERT OR REPLACE INTO rates(id,value,stamp) VALUES(?,?,?)",album,1,now);
            user=true;
            a.users++;
            m.api++;
            a.recent=[...recent,{uid:x.uid,key,update:x.update,at:now}];
          }
        }
      }
      if(!admin && !user) return "limited";
      return {admin,user};
    },false,db.scope,true);
    if(permit.admin) deliver(bot,send,permit.admin);
    return permit.user ? "private" : "shared";
  } catch(e) {
    if(e instanceof ScopeError) throw e;
    return "offline";
  }
}
