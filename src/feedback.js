// All feedback is private. Only Telegram message IDs, never quoted content,
// enter our jobs. Telegram supplies the visible quote in the source chat.
export const quote=mid=>mid ? {reply_parameters:{message_id:mid,allow_sending_without_reply:true}} : {};
export const feedbackLimit=db=>Math.min(200,Math.floor(db.limits.api/10));
export const firstLimit=db=>Math.min(50,Math.floor(db.limits.api/100));

// Leave space for one final outcome and for emergency commands even under
// custom ceilings. All actual sends, including retries, are charged at dispatch.
export function apiCeiling(limits,tier="ordinary") {
  const max=limits.api;
  const admin=Math.min(240,Math.floor(max/10));
  const outcomes=Math.min(200,Math.floor(max/10));
  return tier==="admin"?max:tier==="outcome"?max-admin:max-admin-outcomes;
}

const reasons={
  pace:"请与上一条普通消息间隔至少 1 秒再发。",
  tokens:"短时间内发送过多，请稍后重发。",
  items:"每 60 秒最多发送 30 项媒体，请稍后补发。",
  groups:"每 60 秒最多发送 3 组相册，请稍后补发。",
  oversize:"同一相册最多接收 10 项。",
  unverified:"验证前相册之间需间隔 10 秒，请先完成验证。"
};

export function rejection(db,x,kind,wait,scope,reason,detail) {
  if(x.type!=="private") return;
  let text, period=60000, capacity=1;
  if(detail) text=detail;
  else if(kind==="banned") {
    period=3600000;
    text="【封禁（BAN）】这条消息未转发。管理员已禁止你使用本机器人，解封前的消息都不会转发。";
  } else if(kind==="muted") {
    text="【限流】这条消息未转发。因连续超速，已暂停接收 "+Math.ceil(wait/60000)+" 分钟。期间消息不会转发。";
  } else if(kind==="cooldown") {
    text="【验证冷却】这条消息未转发。请约 "+Math.ceil(wait/60000)+" 分钟后重新验证。";
  } else if(scope==="all" || scope==="user") {
    kind="daily";
    text="【媒体限流】这项未转发。"+(reason==="global"?"机器人":"你的")+"今日媒体额度已满，北京时间 08:00 重置。仍可发文字。";
  } else {
    capacity=x.group?2:4;
    if(x.group) kind="album";
    text=(x.group?"【相册限流】这项未转发。":"【限流】这条消息未转发。")+(reasons[reason]||reasons.tokens);
  }
  if(x.group && kind!=="banned") text+="同组可能有多项未转发，请核对后只补发缺项。";
  const m=db.meter;
  // Each user gets an independent first warning. Reserve separate space for
  // moderation, final outcomes and first contacts after the normal pool fills.
  if((m.pending||0)>=240 || m.api>=apiCeiling(db.limits)) return false;
  const category=["limited","muted","album"].includes(kind)?"pace":kind;
  const key="alert:"+category+":"+x.uid;
  const pending=db.run("SELECT t.id,t.data FROM rates r JOIN tasks t ON t.id=r.value WHERE r.id=? AND t.phase='ready' AND t.tries=0 AND t.due IS NOT NULL",key);
  if(pending) {
    const job=JSON.parse(pending.data);
    if(job.type==="receipt" && job.key===key && job.uid===x.uid) {
      job.count++;
      if(job.refs.length<10) job.refs.push(x.mid);
      job.lastMid=x.mid;
      if(kind==="muted" || x.group) job.text=text;
      db.run("UPDATE tasks SET data=? WHERE id=?",JSON.stringify(job),pending.id);
      return "merged";
    }
  }
  const first=(m.rejectionsSent||0)>=feedbackLimit(db);
  if(first && ((m.firstAlerts||0)>=firstLimit(db) || !db.take("first:"+x.uid,1,86400000))) return false;
  if(!db.take("ack:"+kind+":"+x.uid,capacity,period)) return false;
  if(first) m.firstAlerts=(m.firstAlerts||0)+1;
  else m.rejectionsSent=(m.rejectionsSent||0)+1;
  const id=db.push({type:"receipt",uid:x.uid,mid:x.mid,text,count:1,refs:[x.mid],key,kind});
  db.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
    key,id,db.now());
  return true;
}

export function banNotice(db,u) {
  if((db.meter.pending||0)>=318 || !db.take("ack:control:"+u.uid,1,60000)) return;
  db.push({type:"receipt",uid:u.uid,kind:"ban",
    text:"【封禁（BAN）】管理员已禁止你使用本机器人。解封前的消息都不会转发。"});
}

// Only a trusted internal task may request a terminal notification.
// Never include the content of the source message, or forward it again.
export function outcome(db,uid,text,mid) {
  const m=db.meter;
  if((m.pending||0)>=319) {m.unreported=(m.unreported||0)+1;return;}
  db.push({type:"receipt",uid,kind:"outcome",text,mid});
}

export function receiptBody(x) {
  const refs=x.count>10?"首末编号 "+x.mid+"、"+x.lastMid:"消息编号 "+x.refs?.join("、");
  const suffix=x.count>1?" 另有 "+(x.count-1)+" 条未转发（合计 "+x.count+" 条，"+refs+"）。":"";
  return {chat_id:x.uid,...quote(x.mid),disable_notification:true,text:x.text+suffix};
}
