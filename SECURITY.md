# TPChatbot 管理员安全手册

**如怀疑凭据已经外泄，立即执行[应急处置](#凭据泄露应急处置)。** 请勿在公开 Issue 中粘贴密钥、完整请求、私聊内容或恢复链接。

## 凭据保管

- **严禁将真实凭据保存到 GitHub 仓库或部署日志。** 公开和私有仓库都适用，包括提交历史、分支、PR、工作流、构建产物和调试输出。`.env.example` 只保留空值。不要在 `wrangler.toml`、构建变量、命令行参数或截图中放入凭据。
- 在项目外使用可信密码管理器，分别为 `WEBHOOK_SECRET` 和 `SETUP_SECRET` 独立随机生成 **32 位小写十六进制字符串**，仅含 `0–9`、`a–f`。每次轮换使用新值，禁止跨机器人、跨环境或跨用途复用。`BOT_TOKEN` 由 [@BotFather](https://t.me/BotFather) 签发。
- 部署时只在 Cloudflare **生产 Worker → Settings → Variables and Secrets** 中使用 **Secret** 类型。不要打印环境变量、请求头或包含 Bot Token 的 Telegram API 地址。检查 CI 和调试工具的日志设置，不能依赖自动遮盖。
- 限制 GitHub 生产分支写权限和 Cloudflare 部署权限。可修改生产代码的人能影响运行时凭据的使用。Telegram、GitHub、Cloudflare 管理账号均开启双重验证。

## 验收后清理

1. 按[安装验收](./README.md#安装验收)确认私聊、管理群话题回复和 `/usage` 正常。
2. 进入 [Cloudflare 控制台](https://dash.cloudflare.com/) → **Workers & Pages → 生产 Worker → Settings → Variables and Secrets → Edit**，删除 `SETUP_SECRET` 并点击 **Deploy**。保留 `BOT_TOKEN`、`WEBHOOK_SECRET`、`ADMIN_IDS`、`SUPERGROUP_ID`。参见 [Cloudflare Secrets 管理](https://developers.cloudflare.com/workers/configuration/secrets/)。
3. 核对生产版本已生效、Secret 列表没有 `SETUP_SECRET`，再检查 `/` 和 `/setup` 返回 404，复测原话题收发。清除临时密钥副本和剪贴板。**入口自动锁定、返回 404 或设置禁用开关都不能代替删除。**

网页重新注册或部署者恢复后也执行以上清理。普通私聊恢复无需添加安装密钥。Worker 无需 Cloudflare 管理令牌。

## 密钥轮换

在更换管理员、可信设备丢失或怀疑泄露时检查相关凭据。操作前核对机器人数字 ID、管理群 ID、生产域名和原 `BOT` 绑定。保留原 DO 和 `LEGACY_MODE`，避免切换数据范围。仅记录操作人、时间、版本和验收结果。

### 运行中的机器人

| 轮换对象 | 操作 |
| --- | --- |
| `BOT_TOKEN` | 在官方 [BotFather](https://core.telegram.org/bots/features#botfather) 为**同一个机器人**撤销旧 Token 并通过 `/token` 获取新 Token。核对冒号前的机器人 ID 不变，将新值更新到生产 Secret。若旧 Token 已泄露，同时轮换 `WEBHOOK_SECRET`。 |
| `WEBHOOK_SECRET` | 在项目外独立生成新值，更新生产 Secret，部署后立即重新注册 Webhook。Telegram 要通过 [setWebhook 的 secret_token](https://core.telegram.org/bots/api#setwebhook) 接收新值。仅修改 Worker 会使旧请求认证失败。 |
| `SETUP_SECRET` | 平时保持删除。若注册前泄露，立即删除并部署，核对回调，再按需配置全新值。已经正常收发且无需重新注册时，保持删除即可。 |

**更换 Bot Token 或消息认证密钥时**，提前准备重新注册路径，安排短暂维护窗口。切换期间可能延迟投递。不要用 `/shutdown` 做常规轮换，完全停服会丢弃待处理更新。

- **网页注册**。将全新的 `SETUP_SECRET` 与待更新的 Secret 一并配置，移除 `DISABLE_WEBHOOK_SETUP=yes` 后部署。打开正式 HTTPS 首页，核对接收地址，按[一键注册步骤](./README.md#一键注册-webhook)完成。每个 UTC 日最多确认一次网页注册。
- **当日已注册或需要立即处理**。按 [README 备用注册说明](./README.md#一键注册-webhook)在可信设备使用配套脚本，先移除 `SETUP_SECRET` 并部署。PowerShell 适用正式 `workers.dev` 地址，自定义域名使用 Node.js 脚本。不要把凭据直接写进命令、脚本或终端历史。

任选上述一种方式后，确认回调为正式域名的 `/webhook`。回调地址相同也要实际测试双向收发，完成[验收后清理](#验收后清理)。失败时检查生效版本、域名、密钥和 Telegram 限流提示，避免回滚到含泄露凭据的版本。

### 已完全停服的机器人

- 每次 `/shutdown` 的私聊恢复链接和恢复码只适用于本次停服。60 秒是网页操作窗口，页面过期可刷新。**恢复成功后凭据失效**，重启或下次停服也无法复用。不要分享链接、恢复码或私聊截图。
- 若更换了 `WEBHOOK_SECRET`、恢复资料丢失或发起人失去权限，由可信部署者在项目外生成全新、从未使用的 `SETUP_SECRET`，与停服时的值不同。配置到生产环境，移除禁用开关并部署。访问正式域名的 `/restore/owner`，只输入该临时密钥。该密钥仅可成功恢复一次。
- 先确认允许恢复。恢复会丢弃停服期间的积压更新。若提示已有其他回调，先核实归属和账号安全，切勿盲目覆盖。普通注册脚本无法解除停服。恢复后测试 `/status` 和原话题收发，完成[验收后清理](#验收后清理)。详见[停服与恢复](./README.md#完全停服与网页恢复)。

## 凭据泄露应急处置

1. **先止损**。从可信设备操作，暂停可疑自动部署，撤销未经授权的会话和访问权限。若无法确认生产代码可信，先隔离受影响的公开入口，恢复可信版本后再注入新凭据。旧 Bot Token 应立即在 BotFather 撤销。不要依赖机器人指令作为唯一处置手段。
2. **按暴露范围处理**。若多项同时泄露，逐项执行。无法确认泄露范围时，按所有可接触的凭据均已暴露处理。

| 暴露项 | 管理员立即执行 |
| --- | --- |
| Bot Token 或消息认证密钥 | 按[密钥轮换](#密钥轮换)更换受影响的值，核对正式回调与近期管理操作。运行中立即重新注册。已停服则保持停服，按部署者恢复流程处理。 |
| 安装密钥 | 立即从 Cloudflare 删除并部署，核查注册和恢复记录、当前回调及实际收发。必要时用新值重新注册。 |
| 停服恢复链接或恢复码 | 未确认停服时取消请求。已停服时立即轮换 `WEBHOOK_SECRET` 使旧码失效，删除残留 `SETUP_SECRET`，部署后保持停服。确认安全后再走 `/restore/owner`。若已意外恢复，先隔离入口并核查回调。 |
| Telegram 管理账号 | 终止陌生设备会话，重设两步验证。由可信管理员撤销受影响账号的群权限并移出管理群，从 `ADMIN_IDS` 移除并部署，保留受信任管理员。检查新增群成员、邀请链接、封禁、信任和停服操作。 |
| GitHub 或 Cloudflare 权限 | 撤销相关令牌和会话，检查成员权限、GitHub App、工作流、生产提交、部署版本、绑定及域名。确认部署链可信后轮换所有可能接触的凭据。 |

3. **清理泄露副本**。先撤销或轮换，再限制并清理相关仓库内容、日志、构建产物和共享截图。删除当前文件无法收回历史提交、克隆或缓存。涉及历史改写时先协调协作者，参考 [GitHub 敏感数据清理指南](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)。
4. **复核并记录**。核对管理员名单、机器人和群权限、部署版本及回调地址。按预期保持停服或复测双向收发，确认临时凭据已删除。记录时间线、影响范围和处置结果，评估是否需要通知受影响用户。不得在事件记录中附真实凭据。
