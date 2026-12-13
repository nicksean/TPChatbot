const privateMenu=[
  ["help","查看全部指令并刷新个人菜单，无参数"],
  ["diagnose","检查配置，可加任务号，例如 /diagnose 6"],
  ["start","以用户身份开始私聊验证，无参数"]
];
const general=[
  ["status","General 查看接收状态，无参数"],
  ["usage","General 查看用量和媒体额度，无参数"],
  ["pause","General 暂停，可加分钟数 1–525600，省略则不限时"],
  ["resume","General 恢复暂停，无参数"],
  ["shutdown","General 申请完全停服，需私聊确认，无参数"],
  ["migrate","General 申请换机，可加新机器人数字 ID，禁止填 Token"],
  ["cleanup","检查映射或清理过期数据，无参数"],
  ["recover","General 核对后重置建话题任务，必填任务号"]
];
const topics=[
  ["info","用户话题内查看会话信息，无参数"],
  ["close","关闭当前话题及双向会话，无参数"],
  ["open","重新开启当前话题，无参数"],
  ["ban","封禁当前话题的用户，无参数"],
  ["unban","解封当前话题的用户，无参数。General 可加用户 ID 解除继承封禁"],
  ["reset","重置当前用户的验证和信任，无参数"],
  ["trust","永久信任当前未封禁用户，无参数"]
];
const entries=items=>items.map(([command,description])=>({command,description}));
const lines=items=>items.map(([name,text])=>"/"+name+"  "+text).join("\n");

// Scoped hints never confer authority. The edge allowlist and live Telegram
// role check are still mandatory when executing a command.
export async function menus(call,uid,group,legacy) {
  const controls=legacy?general.filter(([name])=>name!=="migrate"):general;
  const personal=await call("setMyCommands",{scope:{type:"chat",chat_id:uid},commands:entries(privateMenu)});
  const shared=await call("setMyCommands",{
    scope:{type:"chat_member",chat_id:group,user_id:uid},
    commands:entries([privateMenu[0],...controls,...topics])});
  return ["TPChatbot 管理员指令",personal.ok && personal.result===true && shared?.ok && shared.result===true?
    "个人菜单已更新。输入 / 查看建议。":"菜单未完全更新，请稍后重试。","机器人私聊",lines(privateMenu),
    "管理群 General",lines(controls),"用户话题",lines(topics),
    "示例  /pause 30  ·  /recover 6  ·  /unban 123456789",
    "话题内直接发指令，不附用户名、用户 ID 或话题编号。"].join("\n");
}
