// All feedback is private. Only Telegram message IDs, never quoted content,
// enter our jobs. Telegram supplies the visible quote in the source chat.
export const quote=mid=>mid ? {reply_parameters:{message_id:mid,allow_sending_without_reply:true}} : {};
export const feedbackLimit=db=>Math.min(200,Math.floor(db.limits.api/10));

// Charge in the current transaction. Keep room for essential API operations
// and never create an alarm, durable receipt task or platform request for a denial.
function reserve(db,key,period,capacity=1) {
  const m=db.meter, ceiling=db.limits.api;
  if(m.api>=ceiling-Math.ceil(ceiling/10) ||
     (m.rejectionsSent||0)>=feedbackLimit(db)) return false;
  const before={...m.buckets};
  if(!db.take("feedbackOut",5,1000) || !db.take("out",24,1000) || !db.take(key,capacity,period)) {
    m.buckets=before;
    return false;
  }
  m.api++;
  m.rejectionsSent=(m.rejectionsSent||0)+1;
  return true;
}

const reasons={
  pace:"请与上一条普通消息间隔至少 1 秒再发。",
  tokens:"短时间内发送过多，请稍后重发。",
  items:"每 60 秒最多发送 30 项媒体，请稍后补发。",
  groups:"每 60 秒最多发送 3 组相册，请稍后补发。",
  oversize:"同一相册最多接收 10 项。",
  unverified:"验证前相册之间需间隔 10 秒，请先完成验证。"
};

export function rejection(db,x,kind,wait,scope,reason) {
  if(x.type!=="private") return;
  let text, period=60000, capacity=1;
  if(kind==="banned") {
    period=3600000;
    text="【封禁（BAN）】这条消息未转发。管理员已禁止你使用本机器人，解封前的消息都不会转发。";
  } else if(kind==="muted") {
    text="【限流】这条消息未转发。因连续超速，已暂停接收 "+Math.ceil(wait/60000)+" 分钟。期间消息不会转发。";
  } else if(kind==="cooldown") {
    text="【验证冷却】这条消息未转发。请约 "+Math.ceil(wait/60000)+" 分钟后重新验证。";
  } else if(scope==="all" || scope==="user") {
    kind="daily";
    text="【媒体限流】这项未转发。"+(scope==="all"?"机器人":"你的")+"今日媒体额度已满，北京时间 08:00 重置。仍可发文字。";
  } else {
    capacity=x.group?2:4;
    if(x.group) kind="album";
    text=(x.group?"【相册限流】这项未转发。":"【限流】这条消息未转发。")+(reasons[reason]||reasons.tokens);
  }
  if(x.group && kind!=="banned") text+="同组可能有多项未转发，请核对后只补发缺项。";
  if(!reserve(db,"ack:"+kind+":"+x.uid,period,capacity)) return;
  return {method:"sendMessage",chat_id:x.uid,disable_notification:true,...quote(x.mid),text};
}

export function banNotice(db,uid) {
  if(!reserve(db,"ack:control:"+uid,60000)) return;
  return {chat_id:uid,disable_notification:true,text:"【封禁（BAN）】管理员已禁止你使用本机器人。解封前的消息都不会转发。"};
}
