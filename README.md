# TPChatbot · Telegram 双向私聊机器人

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sgipro/TPChatbot)

这是一款基于 Cloudflare Workers 的 Telegram 双向私聊机器人，适合个人收件、客服咨询和用户反馈。用户直接私聊机器人，管理员在一个私密群里按话题回复，无需向用户公开个人联系方式。

[核心功能](#核心功能) · [管理员指令](#管理员指令) · [GitHub 一键连接部署](#github-一键连接部署)

## 核心功能

| 功能 | 使用方式 |
| --- | --- |
| 一次性安装助手 | 部署后在 Worker 首页输入独立安装密钥，一键注册 Webhook。核对成功后自动锁定，重启后仍有效。 |
| 双向私聊 | 用户首次发来消息并通过验证后，机器人会在管理群为该用户创建独立话题。管理员在话题内直接回复，机器人会把回复发回对应私聊。 |
| 本地答题验证 | 机器人随机抽取常识题或生成算术题，用户点击按钮作答。验证期间最多暂存 5 条消息的编号，答对后自动补发。正常通过后 30 天内免重复验证。 |
| 防骚扰与限流 | 每道题有效期 3 分钟。连续答错 3 次后等待 5 分钟，再次失败依次等待 15、30、60 分钟，最长 60 分钟。通过后重置。机器人还会限制消息、出题和答题频率。 |
| 多媒体与相册 | 支持文字、图片、视频、语音和文件等消息。相册按来源会话与目标话题分别处理，受保护的内容不会转发。 |
| 指令与权限 | 私聊中的 `/start` 用于开始验证或查看验证状态，其他以 `/` 开头的私聊指令不会转给管理员。管理员可按用户关闭会话、封禁或设置信任。 |
| 消息去重与恢复 | 机器人识别重复更新，遇到 Telegram 限流时按指定时间重试。发送结果不明时暂停自动重发，避免重复投递。 |

> **话题用于整理会话。** 能查看管理群话题的成员也能看到其中的私聊内容，请只邀请有权处理消息的人员。

## 管理员指令

操作者须同时列入 `ADMIN_IDS` 并具备当前管理群的管理员或群主身份。请使用个人身份发言，在对应用户的话题内单独发送以下指令。转发的指令和通过其他机器人发送的指令会被忽略。

| 指令 | 作用 |
| --- | --- |
| `/info` | 查看用户 ID、话题 ID、验证状态，以及是否已封禁或关闭会话。 |
| `/close`、`/open` | 关闭或重新开启当前会话。关闭期间暂停双向转发。 |
| `/ban`、`/unban` | 封禁或解封用户。封禁会清除验证状态，解封后用户需重新验证。 |
| `/trust` | 将未封禁的用户设为永久信任，免除常规答题验证。 |
| `/reset` | 清除验证或永久信任状态，用户下次发消息时需要重新答题。 |

**维护指令**可在管理群的 General 话题中使用。

- `/usage` 仅在 General 中直接发送。机器人核验管理员身份后，在 General 显示当天业务更新、Telegram API 预算、SQL 读写估算与暂停阈值、数据库大小和其他待处理任务数。群内有阅读权限的成员均可看到汇总。每位管理员每 60 秒可查询一次，重复查询不回复。
- `/cleanup` 每次检查一条用户记录，仅在确认话题已失效时重置映射。再次执行可继续检查。
- `/recover 任务编号` 仅用于创建话题结果不明的情况。先按机器人提示核对未关联的话题，再在 General 中执行。重置后用户需重新发消息，旧消息不会自动重发。

## GitHub 一键连接部署

**全新安装** · Cloudflare Workers Free · 一个 SQLite 型 Durable Object · 无需 D1、KV 或自建服务器

[打开 Cloudflare 控制台](https://dash.cloudflare.com/)　｜　[创建 GitHub 仓库](https://github.com/new)　｜　[下载或查看安装助手](./Install.html)

解压后双击 **Install.html**。安装助手可以在本地生成两把独立密钥，也能根据你实际发布的 GitHub 地址生成一键部署按钮。GitHub 文件预览不会执行 HTML，请在本机打开下载的文件。

| 使用场景 | 选哪条路径 |
| --- | --- |
| 自己使用，推荐私有仓库 | 按 A 连接自己的 GitHub 仓库，之后推送到生产分支自动部署 |
| 直接部署公开模板 | 按 B 点击页面顶部的 **Deploy to Cloudflare** 按钮，创建自己的副本 |

> 一键部署负责导入代码、构建 Worker 和创建存储绑定。Telegram 首次授权和 Webhook 注册仍需单独完成。不要将 Bot Token、密钥或真实账号配置提交到 GitHub。

## 1　准备机器人与群组

1. 确认 Cloudflare 账户使用 **Workers Free**。如提示付费或升级，请停止。此项目使用一个名为 `BOT` 的 SQLite 型 DO 绑定，所有会话共用一个实例，D1 用量为零。
2. 在 [@BotFather](https://t.me/BotFather) 创建新机器人，保存 Token。保留 Group Privacy，创建私密超级群并开启话题，将机器人设为管理员，授予管理话题所需的权限。仅邀请有权阅读私聊的工作人员。
3. 在 Telegram 桌面版复制私密超级群内的消息链接。对于 `https://t.me/c/1234567890/…`，群 ID 是 `-1001234567890`。从可信的 Telegram 账号资料或本地数据导出中核实管理员个人数字 ID。群 ID 和个人 ID 不能混用。
4. 使用安装助手或密码管理器分别生成 `WEBHOOK_SECRET` 与 `SETUP_SECRET`，每把均为 32 位随机小写十六进制字符串（16 字节，128 比特）。请分开保存，禁止复用。

## 2　把源码连接到 Cloudflare

使用顶部一键部署按钮时可直接跳到 B。如需手动连接自己的仓库，请先在 GitHub 创建空仓库，上传解压目录**里面的全部文件**。确认默认分支根目录直接包含 `worker.js`、`src/`、`package.json`、`wrangler.toml` 和隐藏文件 `.env.example`。不要只上传 ZIP 或单独上传 worker.js。若浏览器略过隐藏文件，可在 GitHub 用 **Add file → Create new file** 创建同名文件，复制空白模板，保持值为空。

### A　连接自己的仓库

1. 打开 [Cloudflare 控制台](https://dash.cloudflare.com/) → **Workers & Pages → Create application → GitHub**。部分界面显示 **Import a repository** 或 **Connect to Git**。选择 Worker 项目。
2. 仅授权目标仓库，选择刚上传源码的仓库，按下表核对设置。
3. 点击 **Save and Deploy**。首次构建完成后，在该 Worker 的设置中按第 3 步配置运行时 Secrets。配置完成前，入口默认拒绝业务请求。

| 设置 | 填写值 |
| --- | --- |
| Worker 名称 | `tpchatbot`，必须与 wrangler.toml 的 name 一致。名称冲突时同时修改两处 |
| Production branch | `main`，或实际保存本版代码的默认分支 |
| Root directory | 仓库根目录，保留默认值 |
| Build command | 留空 |
| Deploy command | `npx wrangler deploy` |
| Preview / 非生产分支 | 建议关闭自动预览部署。对生产分支启用合并审核 |
| Build variables and secrets | 留空。不要把机器人凭据交给构建脚本 |

连接后，向生产分支推送会触发部署。首次验收时在 **Deployments** 核对提交版本和发布结果。

### B　直接部署 TPChatbot 公开模板

1. 点击 [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/sgipro/TPChatbot)，核对来源为 `sgipro/TPChatbot`，选择自己的 GitHub 账户和 Workers Free 账户。
2. Cloudflare 会复制模板并配置存储绑定。在部署表单中填写第 3 步的 5 个 Secrets。若未显示某个字段，部署后再到 Worker 设置中补齐。
3. 部署成功后直接打开生产 Worker 首页，按第 4 步注册 Webhook。无需下载源码或安装命令行工具。

## 3　填写运行时 Secrets

进入 **Workers & Pages → 你的 Worker → Settings → Variables and Secrets → Add**，选择 **Secret** 类型。逐项添加，保存并部署。已在一键表单填过的项目无需重复录入。

| 名称 | 值 |
| --- | --- |
| `BOT_TOKEN` | BotFather 签发的完整 Token，不加 bot 前缀 |
| `WEBHOOK_SECRET` | 消息认证密钥，只填入 Cloudflare，Worker 注册时交给 Telegram |
| `SETUP_SECRET` | 单独生成的一次性安装密钥，首次注册时只在自己的正式 Worker 页面输入 |
| `SUPERGROUP_ID` | 管理群数字 ID，格式为 `-100…` |
| `ADMIN_IDS` | 管理员个人数字 ID。多人用英文逗号隔开，不留空格。每人还须为当前群管理员或群主 |

本安装包按已确认的 Workers Free 账户配置。`FREE_PLAN_CONFIRMED` 已在 wrangler.toml 中设为 `yes`，保留默认值即可，无需添加同名 Secret。这个标记无法检测或更改 Cloudflare 套餐。若将模板分享给其他人，提醒对方先核实目标账户套餐。

保存后确认 **Bindings** 中 `BOT` 指向 `BotState`，配置中的 `LEGACY_MODE` 保留默认 `fresh`。复制生产域名，例如 `https://tpchatbot.example.workers.dev`。

## 4　在 Worker 网页一键注册 Webhook

1. 在 Cloudflare 的 Worker 概览点击 **Visit**，或打开正式地址，例如 `https://tpchatbot.example.workers.dev/`。也可访问同一域名的 `/setup`。请勿使用预览链接。
2. 确认页面上的接收地址是自己的正式域名加 `/webhook`，粘贴 `SETUP_SECRET`，点击 **一键注册 Webhook**。请勿在网页输入 `BOT_TOKEN` 或 `WEBHOOK_SECRET`。
3. 出现 **注册成功** 表示 Telegram 已接受注册并返回相同的回调地址。首页和 `/setup` 会自动关闭并返回 404，重启或重新部署相同配置不会解锁。继续第 5 步测试收发。页面打开超过 60 秒时，请刷新后再提交。

浏览器用安装密钥在本地生成绑定回调地址和时间的 HMAC 签名。Worker 向 Telegram 提交消息认证密钥，安装密钥不会交给 Telegram。仅打开网页不会更改配置。注册会替换该机器人的旧 Webhook，并保留待处理更新。

**失败与重新注册**

- Telegram 明确拒绝时，核对配置，等待至少 60 秒或 Telegram 指定的更长时间，刷新页面获取新签名。
- 网络超时、核对失败或注册中断时，入口会保持锁定。先测试机器人收发，避免重复注册。
- 确需再次注册时，在 Cloudflare 将 `SETUP_SECRET` 换成全新的随机值并部署，不要复用旧值。每个 UTC 日最多确认一次注册。更换安装密钥不会更改消息认证密钥。

**可选设置**　使用自定义域名时，添加 Worker 运行时变量 `WEBHOOK_ORIGIN`，值为完整的 HTTPS 来源（例如 `https://bot.example.com`，不带路径或末尾斜杠），然后从该地址打开网页。设置后仅此域名可用于网页注册。要完全禁用安装入口并跳过安装状态查询，可删除 `SETUP_SECRET` 或将 `DISABLE_WEBHOOK_SETUP` 设为 `yes`，不影响 `/webhook` 接收消息。使用 Git 自动部署时，请将这些非敏感变量同步到 wrangler.toml 的 `[vars]`。

<details>
<summary>备用方式 · 仅在不使用网页时运行本地脚本</summary>

备用脚本直接调用 Telegram，无法写入网页安装锁。使用此方式时请先删除 `SETUP_SECRET` 或设置 `DISABLE_WEBHOOK_SETUP=yes` 并部署。然后在本地解压目录打开 **PowerShell 7**，执行以下命令。脚本只与 Telegram 官方 API 通信，不需要 Cloudflare API Token。

```powershell
pwsh -NoProfile -File ./tools/Register-Webhook.ps1
```

按提示输入生产域名，**不要加 /webhook**。确认域名属于自己的 Worker，输入 `YES`，再依次输入 Bot Token 与相同的 Webhook 密钥。输入会被遮挡。脚本自动添加 `/webhook`，保留待处理消息，并核对 Telegram 返回的地址。看到 `Registration verified` 后继续验收。

已有 Node.js 24 的环境也可通过可信的密钥管理器向本地进程注入 `BOT_TOKEN`、`WEBHOOK_SECRET`、`WORKER_ORIGIN`，再运行 `node tools/register-webhook.mjs`。二选一即可。不要把密钥写入浏览器地址栏、README、终端命令或 GitHub。

</details>

## 5　安装验收

- 普通账号私聊机器人并发送一条测试消息。答题后，管理群应出现一个独立话题和一条转发。
- 名单内的管理员在该话题回复，确认用户收到。普通成员不能代发消息。用另一账号发送相册，确认各自的话题和收件人正确。
- 在测试话题执行 `/ban`，确认新消息不转发。再执行 `/unban`，确认重新验证后能正常通信。

| 常见现象 | 先检查 |
| --- | --- |
| 构建失败 | 检查 Worker 名称、分支、根目录和 src 文件夹。选择 Worker 服务 |
| 首页未显示注册页面 | 注册后 404 属正常现象。首次安装检查 `SETUP_SECRET` 是否独立且为 32 位小写十六进制，再核对正式域名和禁用开关 |
| 网页注册失败 | 检查两把密钥是否填反，按第 4 步的失败提示处理 |
| Telegram 无响应 | 检查消息认证密钥、Bot Token、管理员 ID、群 ID、生产域名和绑定。403 优先检查两端密钥，503 检查配置和预算。修正后重新注册 |
| 管理员不能回信 | 检查用户数字 ID、当前管理员角色、是否匿名发送及话题状态 |
| 免费额度不足 | 暂停新增流量并检查 Dashboard。每日配额按 UTC 00:00 重置，存储空间不会每天重置 |

**隐私与清理**　机器人按消息编号转发，不在数据库中保存聊天正文或附件。保留话题映射、封禁、信任及必要的任务记录。有业务活动时每小时最多扫描 24 条用户记录，逐批清理闲置满 30 天且无话题、无管理保护或建话题任务的临时用户。设置可选变量 `VERIFIED_DAYS` 可指定答题免验证期（7 至 30 天，默认 30 天）。

**免费用量说明。** 每个机器人每天最多接收 2,000 条新业务更新、发起 8,000 次 Telegram API 调用。消息和按钮均计入更新。网页注册每次预留两次 API 调用。首页查询复用同一个 DO，错误签名在 Worker 边缘拒绝。SQL 读写预算分别为 300 万行与 7.8 万行，接收新消息在预算约 76% 处提前停止，为积压任务留余量。数据库超过 256 MiB 时暂停接收。以上均为应用侧保护，不能覆盖同一账户的其他项目、全部平台开销或账户改为付费计划后的账单。达到上限可能导致服务暂停，Telegram 重投也有时限。

**如何看用量**　`/usage` 显示本机器人的应用计数，包含本次指令和身份检查，快照生成于发出回复之前。SQL 写入预算包含预留量。实际 DO 请求次数、运行时长和账户总用量请在 Cloudflare 控制台查看。达到接收预算后，查询也会暂停。每日计数在 UTC 00:00（北京时间 08:00）重置，数据库占用和队列不清零。

**异常处理与 DO 用量**

- 注册前，同一 Worker 实例每 10 秒最多向 DO 查询 6 次安装状态。注册成功后，实例会缓存关闭状态。新实例仍可能查询一次，删除 `SETUP_SECRET` 可完全跳过安装查询。
- 同一实例会短暂记住最近 256 个已确认更新的编号，最长 60 秒。跨实例去重由 SQLite 负责。实例缓存和访问限制会随实例回收而重置。
- Worker 仅缓存 DO 确认的个人限流等待时间。私聊、答题和用量查询分别计时，封禁等管理指令仍交给 DO 检查。正常消息的去重和待投递任务一起保存，发送前再次检查会话状态。
- 过期记录按批次清理，通常每 5 分钟随业务触发，清理量较大时可缩短至 1 分钟。没有业务时不单独安排清理闹钟。
- 队列空闲时取消闹钟。遇到本地发送限速时暂停一秒，不消耗投递重试次数。异常任务最多重试 3 次，结果不明的写操作不会自动重发。Telegram 明确拒绝创建话题后，待发编号会清空，请核对情况后重新发送。
- 达到接收预算时，未接收的新请求返回 503，同一实例最多缓存 60 秒的暂停状态。已入队任务可使用预留预算。处理预算用尽时等待 UTC 次日恢复。持续性存储错误会延长等待时间，请在 Cloudflare 检查 DO 请求、存储读写和报错记录。

官方说明见 [GitHub 连接部署](https://developers.cloudflare.com/workers/ci-cd/builds/)、[部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)、[免费 DO 额度](https://developers.cloudflare.com/durable-objects/platform/pricing/)和 [Telegram Webhook](https://core.telegram.org/bots/api#setwebhook)。

## 许可与来源

TPChatbot 基于 [Telegram Private Chatbot](https://github.com/jikssha/telegram_private_chatbot) 开发，保留原作者的 [MIT 许可及版权声明](./LICENSE)。
