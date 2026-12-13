// Allowlisted messages only. Never persist or reflect Telegram descriptions.
const messages=Object.freeze({
  E101:"SUPERGROUP_ID 格式错误，请填写管理超级群的负数 ID。",
  E102:"管理群 ID 不一致，请核对 SUPERGROUP_ID 与原绑定或 Telegram 返回的群 ID。",
  E103:"无法访问管理群，请核对群 ID、机器人是否已入群及访问权限。",
  E104:"目标不是超级群，请核对管理群类型。",
  E105:"管理群未开启话题。",
  E106:"机器人缺少管理员身份或管理话题权限。",
  E107:"请核对 ADMIN_IDS 中的个人 ID 和群主或管理员身份。",
  E108:"Telegram 已报告群组迁移，请核对新超级群 ID。不会自动切换。",
  E109:"机器人 ID 与绑定或 Telegram 返回的身份不一致，请核对 BOT_TOKEN。",
  E110:"无法认证机器人，请检查 BOT_TOKEN。",
  E111:"Webhook 地址不匹配，请核对正式域名和 WEBHOOK_ORIGIN。",
  E112:"数据模式与原绑定不一致，请核对 LEGACY_MODE。",
  E201:"话题不存在或已被删除，请核对话题映射。",
  E202:"话题已关闭，请核对会话状态。",
  E203:"无法向用户投递，请检查对方是否已开始私聊或屏蔽机器人。",
  E204:"原消息不可用或不允许转发，请检查消息是否已删除或受保护。",
  E205:"目标聊天限制发送或机器人权限不足。",
  E206:"未能核对消息投递位置，请检查群和话题映射。",
  E207:"批量投递结果不完整，请逐条核对，避免重复发送。",
  E208:"Telegram 拒绝请求，未能确定具体原因。",
  E209:"Telegram 响应异常或结果未确认，请先核对实际状态。",
  E210:"Telegram 限流，请稍后重试。",
  E211:"未找到有效的话题映射。",
  E212:"任务重试已停止，请核实投递结果。",
  E213:"权限检查未通过。",
  E214:"任务已过期。",
  E215:"队列空间不足。",
  E216:"本地记录无效，已隔离。",
  E217:"任务因会话状态变更或过期而取消。"
});
export const describe=code=>Object.hasOwn(messages,code) ? code+" "+messages[code] : "未记录具体原因。";
export const validGroup=value=>/^-100\d+$/.test(value||"") && Number.isSafeInteger(Number(value));
export const validAdmins=value=>/^[1-9]\d*(,[1-9]\d*)*$/.test(value||"") &&
  value.split(",").every(n=>Number.isSafeInteger(Number(n)));

export function scopeIssue(stored,current) {
  const [bot,group,mode]=stored.split(":"), parts=current.split(":");
  if(bot!==parts[0]) return "E109";
  if(group!==parts[1]) return "E102";
  if(mode!==parts[2]) return "E112";
}

export function rejection(method,body,status,j) {
  if(Number.isSafeInteger(j.parameters?.migrate_to_chat_id) && j.parameters.migrate_to_chat_id<0) return "E108";
  if(status===401 || j.error_code===401 || (method==="getMe" && status===404)) return "E110";
  const text=typeof j.description==="string"?j.description:"";
  if(/(?:message thread|forum topic|thread|topic) (?:not found|deleted)/i.test(text)) return "E201";
  if(/topic[_ ]closed|topic is closed/i.test(text)) return "E202";
  if(/message (?:to (?:copy|forward) not found|can.t be (?:forwarded|copied))|protected content/i.test(text)) return "E204";
  if(body.chat_id>0 && (status===403 || /chat not found|user is deactivated/i.test(text))) return "E203";
  if(body.chat_id<0) {
    if(/chat not found|bot (?:was kicked|is not a member)/i.test(text)) return "E103";
    if(/not a forum|topics? (?:are |is )?disabled/i.test(text)) return "E105";
    if(/not enough rights|chat_admin_required|administrator rights|manage topics/i.test(text) &&
      ["createForumTopic","closeForumTopic","reopenForumTopic"].includes(method)) return "E106";
    if(status===403 || /not enough rights|chat_write_forbidden|restricted/i.test(text)) return "E205";
  }
  return "E208";
}
export function failureCode(reason,code) {
  if(Object.hasOwn(messages,code)) return code;
  return ({misrouted:"E206",partial:"E207",failed:"E208",unknown:"E209",unmapped:"E211",
    exhausted:"E212",denied:"E213",expired:"E214",capacity:"E215",invalid:"E216",cancelled:"E217"})[reason];
}
