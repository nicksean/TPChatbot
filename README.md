# TPChatbot · Telegram 双向私聊机器人

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sgipro/TPChatbot)

**TPChatbot 是一款适合个人收件、客服咨询和反馈收集的 Telegram 双向私聊机器人。** 用户私聊机器人，管理员在私密管理群中按话题回复。每位用户对应一个独立话题，管理员无需公开个人联系方式。

支持文字、图片、语音、文件与相册。机器人在 Cloudflare Workers 上完成答题验证、权限检查和消息转发，无需接入第三方大模型。全新安装使用 **Workers Free 和一个 SQLite 型 Durable Object（DO）**，无需 D1、KV 或自建服务器。

[普通用户使用说明](./USER_GUIDE.md) · [开始安装](#github-一键连接部署) · [安装验收](#安装验收) · [常见问题](#常见问题) · [管理员指令](#管理员指令) · [用量与隐私](#用量与隐私)

## 如何联系管理员

1. 用服务方提供的 Telegram 链接打开机器人私聊，点击「开始」或单独发送 `/start`。
2. 在 3 分钟内点击正确答案。看到「验证通过」后，发送你的问题。**只发 `/start` 不会联系管理员。**
3. 管理员的回复会出现在同一个私聊窗口。如果先发了问题再答题，验证通过后机器人会自动尝试转发，通常无需重发。

[查看完整使用说明](./USER_GUIDE.md) · [答题与投递问题](./USER_GUIDE.md#遇到问题怎么办)

## 近期更新

| 提交 | 使用上的变化 |
| --- | --- |
| [6ff3fd8](https://github.com/sgipro/TPChatbot/commit/6ff3fd854cafd60dbbe6ef2b422792482dec674f) | 管理员可在 General 发送 `/usage` 查询用量。Worker 缓存个人限流等待时间，常规消息减少中间任务和重复写入。 |
| [644e08e](https://github.com/sgipro/TPChatbot/commit/644e08ec666360fdc30fdfb6869f7adf264b9f62) | 队列清空后取消闹钟，异常任务分开处理。遇到限流按指定时间重试，结果不明的发送不会自动重放。 |
| [fed8b71](https://github.com/sgipro/TPChatbot/commit/fed8b713b12cc55eea65ed6e0c52ad68c15adb42) | 网页注册改用独立的 `SETUP_SECRET`，核对成功后自动关闭入口。答题失败后逐级延长等待时间。 |

## 核心功能

| 功能 | 使用方式 |
| --- | --- |
| 一次性安装助手 | 部署后在 Worker 首页输入独立安装密钥，一键注册 Webhook。核对成功后自动锁定，重启后仍有效。 |
| 双向私聊 | 用户首次发来消息并通过验证后，机器人会在管理群为该用户创建独立话题。管理员在话题内直接回复，机器人会把回复发回对应私聊。 |
| 本地答题验证 | 机器人随机抽取固定题或生成加减法题。算式第一项为两位数，第二项为一位数或两位数，减法结果不为负数。用户点击按钮作答。验证期间最多暂存 5 条消息的编号，答对后自动补发。正常通过后 30 天内免重复验证。 |
| 防骚扰与限流 | 每道题有效期 3 分钟。连续答错 3 次后等待 5 分钟，再次失败依次等待 15、30、60 分钟，最长 60 分钟。通过后重置。机器人还会限制消息、出题和答题频率。 |
| 多媒体与相册 | 支持文字、图片、视频、语音和文件等消息。相册按来源会话与目标话题分别处理，受保护的内容不会转发。 |
| 指令与权限 | 私聊中的 `/start` 用于开始验证或查看验证状态，其他以 `/` 开头的私聊指令不会转给管理员。管理员可按用户关闭会话、封禁或设置信任。 |
| 临时停服 | 在管理群 General 发送 `/pause 30` 暂停双向转发 30 分钟。可提前恢复，也可无限期暂停。 |
| 消息去重与恢复 | 机器人识别重复更新，遇到 Telegram 限流时按指定时间重试。发送结果不明时暂停自动重发，避免重复投递。 |

> **话题用于整理会话。** 能查看管理群话题的成员也能看到其中的私聊内容，请只邀请有权处理消息的人员。

## GitHub 一键连接部署

以下步骤用于**全新安装**。准备好 Telegram、GitHub 和 Cloudflare 账号。先确认目标账户使用 **Workers Free**。若提示升级付费套餐，请暂停并检查账户及资源类型。

| 阶段 | 在哪里操作 | 完成标志 |
| --- | --- | --- |
| [1. 准备机器人和管理群](#准备机器人和管理群) | Telegram | 已取得 Token、管理群 ID 和管理员个人 ID |
| [2. 生成两把密钥](#生成两把密钥) | 本地安装助手 | 已分别保存消息密钥和安装密钥 |
| [3. 部署 Worker](#部署-worker) | Cloudflare 与 GitHub | 生产部署成功，已配置 5 个 Secrets 和 `BOT` 绑定 |
| [4. 一键注册 Webhook](#一键注册-webhook) | 自己的 Worker 首页 | 显示注册成功，再次打开首页返回 404 |
| [5. 验收](#安装验收) | Telegram | 私聊消息进入话题，话题回复能送回私聊 |

### 准备机器人和管理群

**创建机器人**

1. 在 Telegram 打开官方 [@BotFather](https://t.me/BotFather)，发送 `/newbot`。按提示输入显示名称和以 `bot` 结尾的可用用户名。
2. 保存完整的 `BOT_TOKEN`，包括中间的英文冒号。记录机器人用户名，稍后用它添加群成员和打开私聊。请勿把 Token 发给其他机器人或写入网址。
3. 创建私密超级群，在群设置中开启 **Topics（话题）**。将新机器人加入群并提升为管理员，授予 **Manage Topics（管理话题）** 权限，确认它可以发消息。保留 BotFather 的 Group Privacy。
4. 把需要回复用户的人设为群管理员，关闭匿名发言，使用个人身份发送消息。群成员可以看到群内转发的内容，邀请前请核对权限。

**取得两个不同的数字 ID**

| 字段 | 操作 | 示例 |
| --- | --- | --- |
| `SUPERGROUP_ID` | 在私密管理群发一条普通消息，右键或长按该消息，选择「复制消息链接」。取 `t.me/c/` 后第一段数字，按下方方法换算 | 链接 `https://t.me/c/1234567890/42/76` 对应 `-1001234567890` |
| `ADMIN_IDS` | 每位管理员在 Telegram Desktop 打开 **设置 → 高级 → 导出 Telegram 数据**，选择个人信息，格式选 JSON。用本地文本编辑器打开 `result.json`，在 `personal_information` 下找到 `user_id` | 一人填 `123456789`，多人填 `123456789,987654321` |

群 ID 换算公式为 `-(1000000000000 + 第一段数字)`。不要取话题号或消息号。若已取得以 `-100` 开头的 Bot API 群 ID，直接使用。管理员 ID 为正整数，不填用户名、手机号或机器人的 ID。导出的文件包含个人资料，只在本机查看。

参考 [创建 Telegram 机器人](https://core.telegram.org/bots/tutorial)、[管理话题权限](https://core.telegram.org/bots/api#createforumtopic)、[群 ID 换算](https://core.telegram.org/api/bots/ids)和 [Telegram 导出字段](https://core.telegram.org/import-export)。

### 生成两把密钥

1. 在本仓库点击 **Code → Download ZIP**，解压后用浏览器打开根目录的 [Install.html](./Install.html)。GitHub 文件预览只显示源码。已有可信的密码管理器也可以直接生成密钥，跳过下载。
2. 点击 **本地生成两把独立的 32 位随机十六进制密钥**。每把使用 16 字节随机数，只含 `0–9` 和 `a–f`。按字段名分别保存，关闭页面前确认已保存。
3. 对照下表备齐 5 个值。所有示例仅说明格式，部署时换成自己的值。不要在 GitHub 仓库、构建变量或 `.env.example` 中填写真实值。

| Cloudflare 运行时 Secret | 填什么 | 部署后还要在哪里输入 |
| --- | --- | --- |
| `BOT_TOKEN` | BotFather 签发的完整 Token，不加 `bot` 前缀 | 无 |
| `SUPERGROUP_ID` | 管理超级群的负数 ID | 无 |
| `ADMIN_IDS` | 管理员个人数字 ID，逗号用英文且不留空格 | 无 |
| `WEBHOOK_SECRET` | 第一把密钥，用于验证 Telegram 发来的请求 | 无，Worker 注册时自动交给 Telegram |
| `SETUP_SECRET` | 第二把密钥，必须与第一把不同 | 仅在自己部署的 Worker 注册页输入 |

> **两个页面用途不同。** 本地 `Install.html` 用于生成密钥及打开部署入口。部署后的 Worker 首页用于注册 Webhook。两个页面都不需要输入 Bot Token。

### 部署 Worker

**路径 A · 从公开模板一键部署（推荐）**

1. 点击 [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/sgipro/TPChatbot)，确认来源仓库是 `sgipro/TPChatbot`。登录 Cloudflare，选择目标免费账户。
2. 在部署表单选择 GitHub。首次连接时完成 GitHub 授权，选定用于保存副本的个人账号或组织。填写可用的仓库名，自己使用时建议选私有。**这个仓库是你的独立副本**，上游仓库后续提交不会自动同步到副本。
3. Worker 名称建议保留 `tpchatbot`。核对存储资源为 `BOT`，非敏感变量 `FREE_PLAN_CONFIRMED=yes`、`LEGACY_MODE=fresh` 保持默认。若首次使用时提示创建 `workers.dev` 子域名，按页面提示完成。
4. 在表单的 Worker Secrets 区域按上表逐项粘贴。只填写值，不带变量名、等号或引号。若没有显示全部字段，可先完成部署，再按下方「补齐并核对运行时配置」添加。
5. 点击部署，等待构建结束。在 **Workers & Pages** 打开新创建的 Worker，确认生产版本已启用。**跳过路径 B**，继续核对运行时配置。

<details>
<summary>路径 B · 已有自己的 GitHub 仓库，直接连接生产分支</summary>

1. 准备包含本项目完整源码的仓库。若从 ZIP 创建仓库，上传解压目录里的文件，保留目录结构。根目录应直接看到 `worker.js`、`src/`、`wrangler.toml`、`package.json` 和空值模板 `.env.example`。不要上传整个 ZIP、额外外层目录或本地密钥文件。
2. 打开 [Cloudflare 控制台](https://dash.cloudflare.com/) → **Workers & Pages → Create application → GitHub**。按提示授权目标仓库并选中它。若列表中找不到，核对 GitHub 账号及 Cloudflare GitHub App 的仓库访问范围。
3. 按下表核对构建配置，点击 **Save and Deploy**。后续推送到所连接的生产分支会触发部署，建议限制有权向该分支写入的人员。

| 设置 | 本项目使用的值 |
| --- | --- |
| Worker 名称 | `tpchatbot`，与 `wrangler.toml` 的 `name` 一致。若改名，两处同时修改 |
| Production branch | `main` 或实际的生产分支 |
| Root directory | 仓库根目录 |
| Build command | 留空 |
| Deploy command | `npx wrangler deploy` |
| 非生产分支 | 建议关闭自动预览部署 |
| Build variables and secrets | 留空，机器人配置放在运行时 |

</details>

**补齐并核对运行时配置**

1. 在 [Cloudflare 控制台](https://dash.cloudflare.com/) 进入 **Workers & Pages → 你的 Worker → Settings → Variables and Secrets**。确认当前查看的是生产环境。
2. 对每个缺少的字段点击 **Add**，类型选择 **Secret**，按表填写 **Variable name** 和 **Value**。可用 **Add variable** 继续添加，最后点击 **Deploy**。已填过的 Secret 只需核对名称，值被隐藏属于正常现象。
3. 在 **Bindings** 确认 `BOT` 绑定到 Durable Object 类 `BotState`。项目通过 `wrangler.toml` 自动创建 SQLite 存储，不需要手动创建 D1、KV 或第二个 DO。
4. 检查两个普通变量仍是 `FREE_PLAN_CONFIRMED=yes` 和 `LEGACY_MODE=fresh`，不要添加同名 Secret。前者仅为配置开关，不能检测或更改账户套餐。
5. 在 **Deployments** 确认最新生产部署成功。在 Worker 概览找到 **Visit**，下一步从这里打开正式地址。

参考 [Cloudflare 部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)、[GitHub 连接部署](https://developers.cloudflare.com/workers/ci-cd/builds/)和 [运行时 Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

### 一键注册 Webhook

1. 点击 **Visit** 打开自己的生产地址，例如 `https://tpchatbot.example.workers.dev/`。同一域名的 `/setup` 也可使用。请勿使用预览地址、带查询参数的链接或他人部署的页面。
2. 核对页面的接收地址是自己的生产域名加 `/webhook`。**注册会替换该机器人的原有回调地址，并保留待处理更新。** 仅打开网页不会注册。
3. 在页面打开后 **60 秒内**粘贴 `SETUP_SECRET`，点击 **一键注册 Webhook**。浏览器在本地生成签名。等待页面显示「注册成功，安装入口已关闭」。
4. 此时 Telegram 已返回相同的回调地址。重新访问首页和 `/setup` 应返回 **404**。请继续测试真实消息，不要仅根据 404 判断成功。`/webhook` 只接收 Telegram 的 POST 请求，用浏览器直接打开会返回 405。

<details>
<summary>可选设置 · 自定义域名、禁用注册入口与免验证期</summary>

- 使用已绑定的自定义域名时，先设置 `WEBHOOK_ORIGIN` 为完整 HTTPS 来源，例如 `https://bot.example.com`，不含路径、端口或末尾斜杠。部署后仅从该域名注册。
- 验收通过后，可删除 **`SETUP_SECRET`** 并部署，或设置 `DISABLE_WEBHOOK_SETUP=yes`，让新实例直接跳过安装状态查询。**保留 `WEBHOOK_SECRET`**，消息接收仍需要它。
- `VERIFIED_DAYS` 可设为 7 至 30 的整数，默认 30。它控制下一次答题通过后的免验证天数。
- Git 自动部署时，将上述非敏感变量写入 `wrangler.toml` 的 `[vars]`。Token 和两把密钥始终保存在 Cloudflare Secrets。

</details>

<details>
<summary>备用方式 · 仅在不使用网页时运行本地脚本</summary>

备用脚本直接调用 Telegram，无法写入网页安装锁。使用此方式时请先删除 `SETUP_SECRET` 或设置 `DISABLE_WEBHOOK_SETUP=yes` 并部署。PowerShell 脚本仅适用于正式的 `workers.dev` 域名。在本地解压目录打开 **PowerShell 7**，执行以下命令。脚本只与 Telegram 官方 API 通信，不需要 Cloudflare API Token。

```powershell
pwsh -NoProfile -File ./tools/Register-Webhook.ps1
```

按提示输入生产域名，**不要加 /webhook**。确认域名属于自己的 Worker，输入 `YES`，再依次输入 Bot Token 与相同的 Webhook 密钥。输入会被遮挡。脚本自动添加 `/webhook`，保留待处理消息，并核对 Telegram 返回的地址。看到 `Registration verified` 后继续验收。

已有 Node.js 24 的环境也可通过可信的密钥管理器向本地进程注入 `BOT_TOKEN`、`WEBHOOK_SECRET`、`WORKER_ORIGIN`，再运行 `node tools/register-webhook.mjs`。二选一即可。不要把密钥写入浏览器地址栏、README、终端命令或 GitHub。

</details>

### 安装验收

| 操作 | 预期结果 |
| --- | --- |
| 用普通账号打开机器人，点击开始，发送文字「测试 1」，按提示答题 | 管理群出现独立话题和「测试 1」。如果只发了 `/start`，通过验证后再发一条普通消息才会建话题 |
| 白名单管理员进入该话题，以个人身份发送「已收到」 | 原私聊收到「已收到」。不要在 General 回复用户 |
| 管理员进入 General，直接发送 `/usage` | 收到当日汇总。60 秒内重复查询会被忽略 |
| 可选，用另一账号通过验证后发送相册 | 两个账号对应不同话题，相册与回复均发往各自会话 |
| 可选，在测试话题执行 `/ban`，测试拦截，再执行 `/unban` | 封禁期间停止转发，解封后重新验证 |

### 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 构建失败或找不到 `worker.js` | 核对仓库根目录、生产分支、Worker 名称和部署命令，查看构建日志中的第一条错误 |
| 首页首次打开就返回 404 | 确认访问的是正确 Worker，检查 `SETUP_SECRET` 是否为独立的 32 位小写十六进制字符串、是否已部署、是否设置了禁用开关。若曾注册，先测试收发 |
| 注册页返回 400 或 403 | 400 时改用正式 HTTPS 地址，移除参数。403 时刷新页面，60 秒内重新输入安装密钥 |
| 注册页返回 429 | 频繁刷新时等 10 秒。刚提交过注册时至少等 60 秒或按 Telegram 提示等待。若提示今日已完成，等到下一个 UTC 日 |
| 注册页返回 502 | 明确拒绝时先核对 Token 和域名。若提示结果未确认，入口会锁定，先测试收发，避免重复注册 |
| 注册页返回 503 | 核对运行时配置、生产版本、`BOT` 绑定和账户用量。确认 5 个字段都已作为运行时 Secret 发布 |
| 私聊无响应或答题后无话题 | 发送普通文字测试，检查管理群 ID、话题开关、机器人管理员及管理话题权限。确认注册后没有单独更换 `WEBHOOK_SECRET` |
| 管理员无法回复或查询用量 | 核对个人 ID、群内管理员身份和发言身份。回复要在用户话题，`/usage` 要在 General 直接发送。检查是否封禁、关闭或达到预算 |
| 收到建话题结果不明的通知 | 按通知核对对应话题，确认后在 General 使用 `/recover 任务编号`。请用户重新发送消息 |

**确需重新注册时**，先核实当前回调与收发情况。将 `SETUP_SECRET` 替换为全新随机值，移除禁用开关并部署，再从正式首页注册。旧安装密钥不能重复使用，每个 UTC 日最多确认一次网页注册。只更换安装密钥不会改变消息认证密钥。

## 管理员指令

操作者须同时列入 `ADMIN_IDS` 并具备当前管理群的管理员或群主身份。请使用个人身份发言，在对应用户的话题内单独发送以下指令。转发的指令和通过其他机器人发送的指令会被忽略。

| 指令 | 作用 |
| --- | --- |
| `/info` | 查看用户 ID、话题 ID、验证状态，以及是否已封禁或关闭会话。 |
| `/close`、`/open` | 关闭或重新开启当前会话。关闭期间暂停双向转发。 |
| `/ban`、`/unban` | 封禁或解封用户。封禁会清除验证状态，解封后用户需重新验证。 |
| `/trust` | 将未封禁的用户设为永久信任，免除常规答题验证。 |
| `/reset` | 清除验证或永久信任状态，用户下次发消息时需要重新答题。 |

### 临时维护、休假和异常流量

使用列入 `ADMIN_IDS` 的个人账号，在**管理群 General（常规）话题**直接发送。机器人会实时核验群主或管理员身份。私聊、用户话题、匿名身份及转发的命令均无效。

| 指令 | 作用 |
| --- | --- |
| `/pause` | 无限期暂停，适合休假或需要人工判断何时恢复的情况。 |
| `/pause 30` | 暂停 30 分钟，到时自动恢复。可将 `30` 换为 1 至 525600 的整数分钟数。 |
| `/resume` | 立即解除手动或定时暂停。 |
| `/status` | 查看服务开关。定时暂停时显示剩余分钟数及北京时间恢复时间。 |

**以机器人回复为准。** 再次发送暂停指令会重新设定期限。没有收到确认时，用 `/status` 核对。重启或跨天不清除暂停状态。无需注销 Webhook，也无需重新部署。

- 暂停生效后，私聊、话题内的普通回复、答题和新建话题都会停止。管理员仍可使用管理指令。已有的话题映射、验证有效期、信任和封禁记录保留。
- 暂停前尚未送出的普通消息、未合并的相册、旧验证题和暂停期间的消息不会在恢复后补发。已提交给 Telegram 的请求无法撤回。**恢复后请重新发送未送达的内容。**
- 暂停期间，机器人通过 Webhook 尝试发送停服提示。每人每分钟最多一次，全机器人每天最多 300 次，封禁用户不提示。未收到提示也不代表已送达。手动恢复后，其他 Worker 实例的个人暂停缓存最多再保留 3 秒。
- 暂停会减少转发、建话题和入队开销，Webhook 仍会接收请求，仍有 Worker 和 DO 用量。定时恢复按时间戳判断，无需额外闹钟或数据库。
- 服务控制每天有 50 次共享额度，另为 `/resume` 单独预留 10 次，优先使用专用额度。普通消息达到接收阈值后仍可尝试控制服务。SQL、存储和 Telegram API 总预算仍生效，`/resume` 无法解除资源限制。

### 其他维护指令

在管理群的 General 话题中使用。

- `/usage` 仅在 General 中直接发送。机器人核验管理员身份后，在 General 显示当天业务更新、服务控制与停服提示次数、Telegram API 预算、SQL 读写估算与暂停阈值、数据库大小和其他待处理任务数。群内有阅读权限的成员均可看到汇总。每位管理员每 60 秒可查询一次，重复查询不回复。
- `/cleanup` 每次检查一条用户记录，仅在确认话题已失效时重置映射。再次执行可继续检查。
- `/recover 任务编号` 仅用于创建话题结果不明的情况。先按机器人提示核对未关联的话题，再在 General 中执行。重置后用户需重新发消息，旧消息不会自动重发。

## 用量与隐私

**隐私与清理**　机器人按消息编号转发，不在数据库中保存聊天正文或附件。保留话题映射、封禁、信任及必要的任务记录。有业务活动时每小时最多扫描 24 条用户记录，逐批清理闲置满 30 天且无话题、无管理保护或建话题任务的临时用户。

**免费用量说明。** 每个机器人每天最多接收 2,000 条新业务更新、发起 8,000 次 Telegram API 调用。消息和按钮均计入更新。网页注册每次预留两次 API 调用。首页查询复用同一个 DO，错误签名在 Worker 边缘拒绝。SQL 读写预算分别为 300 万行与 7.8 万行，接收新消息在预算约 76% 处提前停止，为积压任务留余量。数据库超过 256 MiB 时暂停接收。以上均为应用侧保护，不能覆盖同一账户的其他项目、全部平台开销或账户改为付费计划后的账单。达到上限可能导致服务暂停，Telegram 重投也有时限。

**如何看用量**　`/usage` 显示本机器人的应用计数，包含本次指令和身份检查，快照生成于发出回复之前。SQL 写入预算包含预留量。实际 DO 请求次数、运行时长和账户总用量请在 Cloudflare 控制台查看。达到接收预算后，查询也会暂停。每日计数在 UTC 00:00（北京时间 08:00）重置，数据库占用和队列不清零。

**异常处理与 DO 用量**

- 注册前，同一 Worker 实例每 10 秒最多向 DO 查询 6 次安装状态。注册成功后，实例会缓存关闭状态。新实例仍可能查询一次，删除 `SETUP_SECRET` 可完全跳过安装查询。
- 同一实例会短暂记住最近 256 个已确认更新的编号，最长 60 秒。跨实例去重由 SQLite 负责。实例缓存和访问限制会随实例回收而重置。
- Worker 会缓存 DO 确认的个人限流等待时间和短暂的停服状态。私聊、答题和用量查询分别计时，封禁等管理指令仍交给 DO 检查。正常消息的去重和待投递任务一起保存，发送前再次检查会话状态。
- 过期记录按批次清理，通常每 5 分钟随业务触发，清理量较大时可缩短至 1 分钟。没有业务时不单独安排清理闹钟。
- 队列空闲时取消闹钟。遇到本地发送限速时暂停一秒，不消耗投递重试次数。异常任务最多重试 3 次，结果不明的写操作不会自动重发。Telegram 明确拒绝创建话题后，待发编号会清空，请核对情况后重新发送。
- 达到接收预算时，未接收的新请求返回 503，同一实例最多缓存 60 秒的暂停状态。已入队任务可使用预留预算。处理预算用尽时等待 UTC 次日恢复。持续性存储错误会延长等待时间，请在 Cloudflare 检查 DO 请求、存储读写和报错记录。

官方说明见 [免费 DO 额度](https://developers.cloudflare.com/durable-objects/platform/pricing/)和 [Telegram Webhook](https://core.telegram.org/bots/api#setwebhook)。

## 许可与来源

TPChatbot 基于 [Telegram Private Chatbot](https://github.com/jikssha/telegram_private_chatbot) 开发，保留原作者的 [MIT 许可及版权声明](./LICENSE)。
