        # issue提交区

站点展示名称为 **issue提交区**（项目与 Cloudflare 资源标识仍为 `JPGE` / `jpge`）。

一个部署在 Cloudflare Workers 上的论坛，使用 D1（SQLite）存储账号、帖子、回复、头像与资源元数据，使用 Cloudflare R2 存储头像、资源和图片，支持邮箱注册登录、议题、留言与多级回复、资源列表、成员公开资料和管理员权限控制。

线上地址：<https://jpgelcga.xyz/>

## 架构

```text
浏览器（单页应用，托管于 Workers Static Assets）
        │  HTTPS / 同源 fetch + HttpOnly 会话 Cookie
        ▼
Cloudflare Worker（src/worker.js）
        │  参数化 SQL                  │  HTTPS（仅发信）
        ▼
Cloudflare D1 数据库（jpge-forum）
                                      ▼
                              Resend（发信域名 jpgelcga.xyz）
```

- `index.html`：论坛前端（服务端分页列表、按议题异步加载回复、侧栏注册成员列表、全站自定义头像、资源列表与资源详情/上传）、独立账号管理页（`#/account`，含头像上传/移除与浏览器端自动压缩）及保留的「网站测试」功能。
- 「网站测试」保留功能自检、交互测试和设备信息，从顶部导航或移动端烧瓶图标进入；旧版本地「最简论坛」已移除，侧栏不再显示测试入口卡片。
- `src/worker.js`：REST API、注册登录、会话管理、账号资料、议题/留言、资源上传下载与权限/额度校验。
- `schema.sql`：D1 表结构和索引（含 R2 头像/资源元数据与用量护栏）。
- `wrangler.jsonc`：Worker、静态资源、D1 `DB` 与 R2 `AVATARS`（`jpge-avatars`）、`RESOURCES`（`jpge-resources`）绑定配置。
- `.assetsignore`：只把前端公开资源上传为静态资源，后端源码和配置不会被公开。

## 账号与权限

- 使用邮箱 + 密码注册；邮箱统一转小写后存储并唯一约束。注册后先输入邮件中的 **6 位验证码**，验证成功才创建登录会话；未验证账号不能登录或调用需要登录的接口。
- 验证码有效期 **15 分钟**，最多尝试 **5 次**；同一邮箱 **60 秒**内不能重复发送。重发后旧验证码立即失效。未验证账号输入正确密码登录时会重新发送验证码并进入验证页（冷却期内沿用已发送的验证码）。
- 验证邮件通过 Resend 从 `issue提交区 <no-reply@jpgelcga.xyz>` 发送。站点只保存验证码的加盐哈希（另有 Worker 密钥 pepper），不保存明文验证码。升级前已有的账号视为已验证，不受影响。
- **Resend 免费额度护栏**：免费层为每日 100 封、每月 3000 封；应用侧只使用 80%：**每日 80 封、每月 2400 封**，UTC 跨日/跨月自动重置。达到上限时拒绝发送并明确提示今日或本月已达上限；发送失败也保守计入已用次数。

## 资源列表

- 顶部入口和页面标题为「资源列表」，路由 `#/resources`（可分页）；每次上传有独立自增编号，详情页 `#/resource/<编号>`，包含标题、介绍、作者、时间、图片与文件。
- 登录且已验证邮箱的用户可上传：一个文件名以 `.vehicle` 结尾的文件，最大 **10 MiB（10,485,760 字节）**；可选多张 JPG/PNG/WebP/GIF 图片，总计最大 **5 MiB（5,242,880 字节）**，允许不传图片；标题最多 **20 字**，介绍最多 **100 字**。
- 图片选择后立即在按钮旁显示缩略图预览、数量与总大小；每个缩略图的移除按钮可删掉单个已选图片并同步底层文件选择。文件和图片选择区域都支持拖拽上传：拖到文件区的 `.vehicle` 作为资源文件，拖到图片区的图片追加到现有选择；拖到窗口其他位置时按 `.vehicle` 与图片自动归类。
- 上传者本人、网站管理员和被任命的普通管理员可在资源详情页删除整个资源（文件和全部图片）；其他登录用户与访客无权删除。删除后详情、图片（包括已缓存的）和文件地址均返回 `404`。
- 浏览器和服务端都校验大小/格式/字数。文件字节保存在私有 R2 桶 `jpge-resources` 的 `resources/<随机标识>/` 下，D1 仅存编号与元数据；原文件名只用于展示和下载响应头，不参与对象键。
- `GET /api/resources/:id/file` 强制以附件下载，使用 `application/octet-stream`、`nosniff`、`private, no-store` 和安全的 `Content-Disposition`。图片响应使用白名单 MIME、CSP sandbox、nosniff 和不可变缓存；图片读取使用边缘缓存，命中不消耗 R2 Class B。
- 资源文件与图片的存储、上传和读取计入与头像共用的 R2 免费额度护栏（总存储 8 GiB、Class A 80 万/月、Class B 800 万/月）；达到预算时拒绝新增写入或未命中缓存的读取。删除资源会删除 R2 中的文件与全部图片，并按实际成功删除的字节数释放存储计数；已发生的上传/读取操作次数不回退。
- 三级角色：**网站管理员 `site_admin` → 管理员 `admin` → 普通成员 `member`**。
- 首个注册的账号自动成为网站管理员；`users.role = 'admin'` 的唯一初始账号即网站管理员，后续注册账号为普通成员。由网站管理员任命的普通管理员记录在 `moderator_appointments` 表，不改变初始网站管理员唯一性。
- 登录后由服务端 `/api/auth/me` 返回有效角色，界面自动显示「网站管理员」「管理员」或普通成员身份。
- **网站管理员**可以关闭/重开议题、在已关闭议题下留言，还可以在成员公开资料中任命普通成员为管理员，或撤销已任命的管理员。
- **普通管理员**由网站管理员任命，拥有相同的议题管理权限，但**没有任命或撤销管理员的权利**；界面不显示任命操作，直接调用任命接口也会被服务端以 `403` 拒绝。撤销后其权限立即失效。
- **帖子治理**：网站管理员和普通管理员都可以在帖子详情页点击「隐藏帖子」或「删除帖子」。隐藏帖不会出现在普通成员和访客的列表、搜索、公开资料、统计与直链中，只有管理员可在列表的「已隐藏」筛选项和管理员详情接口中查看，并可「取消隐藏」恢复公开可见。隐藏状态与开放/关闭状态独立，隐藏不会删除内容。
- **永久删除**需要二次确认，会同时删除帖子下的全部留言与嵌套回复，无法恢复；普通成员和访客没有隐藏、恢复或删除权限，服务端对越权请求返回 `403`，对非管理员读取隐藏内容返回中性的 `404`。
- 普通成员和访客不能留言/回复已关闭的议题。上述权限均由 Worker 服务端强制校验。
- 侧栏「注册成员」卡片显示注册总人数和成员列表，支持超过 8 人时分页加载更多，展示昵称、公开角色和加入日期，不含邮箱；点击成员即可查看公开资料，网站管理员可在此执行任免。
- 账号管理页（`#/account`）支持查看身份与活动统计、修改显示昵称、修改密码、退出登录。
- **个人头像**：账号页支持上传 JPG、PNG、WebP、GIF；处理后的头像最大 **150 KiB（153,600 字节）**。原图不超过上限时保留原始字节直接上传；超过上限时在浏览器用 Canvas 自动调整质量和尺寸（起始最长边 1024px、优先 WebP）压缩到上限内再上传，并显示原图大小、压缩后大小、尺寸与格式。GIF 超限时按首帧转为静态头像；原图上限 20MB、像素上限 4000 万。移除头像后全站恢复为昵称首字头像。
- **头像大图预览**：在账号页点击左侧资料卡头像或「个人头像」预览，或打开成员公开个人资料后点击头像，会打开全屏遮罩的大图弹窗，按原始宽高比展示云端实际存储的图片并标注像素尺寸。大图可通过右上角关闭按钮、点击遮罩或按 Esc 关闭；支持键盘 Enter 打开，并适配移动端视口。没有自定义头像或已移除头像时入口禁用，不打开空弹窗。
- 头像图片以原始二进制存入 Cloudflare R2 Standard 桶 `jpge-avatars`，对象键为 `avatars/<userId>/<version>.<ext>`；D1 的 `avatar_objects` 仅保存对象键、MIME、字节数和版本。更新头像时上传新对象、失效边缘缓存、提交元数据并清理旧对象；删除头像会清理 R2 对象、边缘缓存和存储计数。旧的 `user_avatars` D1 BLOB 表保留用于迁移/降级回退，正常上传不再写入大字段。
- 公开读取接口为 `GET /api/users/:id/avatar?v=<版本>`；版本号变化会立即更新 URL，带正确版本的响应可长期缓存并支持 ETag / 304。Worker 使用 Cache API 缓存头像字节：边缘缓存命中、HEAD 元数据请求和匹配 ETag 的 304 都不消耗 R2 读取操作；缓存未命中才读取 R2 并计入 Class B。
- **R2 免费额度护栏**：免费层为 10 GB-month Standard 存储、每月 100 万次 Class A、1000 万次 Class B。Worker 只使用其中 80%：存储总预算 **8 GiB**、Class A **80 万次/月**、Class B **800 万次/月**。D1 的 `avatar_r2_usage` 记录存储字节、UTC 月份与读写计数，达到预算时主动返回 `429`（上传次数）、`507`（存储空间）或 `503`（未命中缓存的读取）；缓存命中的读取继续可用，跨月自动重置操作计数。月度次数为 Worker 应用层计数，控制台/其他脚本直接操作 R2 仍应留意用量。
- Worker 只接受白名单图片 MIME，并通过文件魔数独立验证；SVG、HTML、伪装格式、超限文件与跨站上传均被拒绝。
- 每条留言/回复旁有「回复」按钮，可针对指定留言进行回复，多级回复嵌套展示并显示被回复人；回复同样保存在 D1 的 `comments` 表（`parent_comment_id` 自关联）。
- 点击议题列表、议题详情或留言旁的任意账号头像，可查看该成员的公开资料：昵称、角色、加入时间、发布议题数、留言与回复数、最近议题和最近参与讨论。公开资料接口不返回邮箱、密码或会话信息；自己的头像资料弹窗还提供进入账号管理的入口。

## 安全设计

- 密码：每账号随机 128 位盐 + PBKDF2-HMAC-SHA256（100,000 次迭代），仅保存派生值；不保存明文。
- 会话：256 位随机会话令牌，通过 `HttpOnly; SameSite=Lax; Secure` Cookie 传递；D1 只保存令牌的 SHA-256 摘要，30 天过期。修改密码会撤销该账号的其他会话。
- 输入：客户端与服务端双重校验邮箱、昵称、密码、标题、留言长度；用户内容一律用 DOM `textContent` 写入页面，防止脚本注入。
- SQL：全部使用预编译参数绑定。
- 邮箱验证：验证码为密码学随机 6 位数字，只保存加盐 SHA-256 哈希；校验采用恒定时间比较。验证码、重发冷却、尝试次数及邮件额度均由 D1/Worker 服务端强制执行。
- 写接口：要求 `application/json` 并校验同源 `Origin`，降低 CSRF 风险；错误信息不会泄露密码、邮箱注册状态之外的敏感数据（登录统一返回“邮箱或密码不正确”）。
- 数据库结构：外键约束 + 唯一索引保证邮箱唯一，并限制并发引导时最多只有一个初始网站管理员；任命的普通管理员通过独立关联表管理。

## API 摘要

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | Worker 与 D1 健康检查 |
| POST | `/api/auth/register` | 邮箱注册并发送 6 位验证码；不创建会话，验证成功后才能登录 |
| POST | `/api/auth/verify-email` | 提交 `email` 与 `code` 验证邮箱；成功后标记已验证并创建会话 |
| POST | `/api/auth/resend-verification` | 重新发送验证码，60 秒冷却；未知或已验证邮箱返回通用响应且不发信 |
| POST | `/api/auth/login` | 邮箱密码登录；未验证邮箱返回 `403`、`EMAIL_VERIFICATION_REQUIRED` 并重新发送验证码 |
| POST | `/api/auth/logout` | 退出登录并撤销当前会话 |
| GET | `/api/auth/me` | 当前登录账号及角色 |
| PATCH | `/api/account/profile` | 修改显示昵称 |
| POST | `/api/account/password` | 验证当前密码后更新密码 |
| POST | `/api/account/avatar` | 登录后上传头像，请求体为图片原始二进制，`Content-Type` 为 `image/jpeg`、`image/png`、`image/webp` 或 `image/gif`；最大 153,600 字节，校验魔数后写入 R2 与 `avatar_objects` 元数据；成功响应 `storage: "r2"`，受月度额度护栏保护 |
| DELETE | `/api/account/avatar` | 登录后移除自己的头像，恢复默认首字头像 |
| GET / HEAD | `/api/users/:id/avatar` | 公开读取头像二进制；支持 `?v=<avatarVersion>` 长期缓存、ETag / If-None-Match / 304；不存在返回 404 |
| GET | `/api/issues` | 服务端分页议题列表。支持 `page`（默认 1）、`limit`（默认 8，最大 50）、`status=all\|open\|closed`、`sort=newest\|updated\|comments`、`q` 搜索；管理员另支持 `visibility=hidden\|all`（默认 `visible`）。只返回当前页摘要、`commentCount`、分页元数据和公开统计；管理员响应额外包含隐藏数量与 `hiddenAt/hiddenBy`，不返回回复内容 |
| GET | `/api/issues/:id` | 按 ID 加载单个议题详情（正文、作者、状态、关闭者、隐藏信息），不附带回复；隐藏帖仅管理员可读，其他访客得到 `404` |
| GET | `/api/issues/:id/comments` | 按议题按需加载该议题的留言与多级回复；隐藏帖的回复仅管理员可读 |
| POST | `/api/issues` | 登录账号提交议题 |
| POST | `/api/issues/:id/comments` | 留言或回复，可选 `parentId` 指向同一议题下的留言；关闭后的议题仅管理员可写 |
| POST | `/api/issues/:id/close` | 管理员关闭议题 |
| POST | `/api/issues/:id/reopen` | 管理员重新开启议题 |
| POST | `/api/issues/:id/hide` | 管理员隐藏帖子；重复调用幂等，返回 `hiddenAt` |
| POST | `/api/issues/:id/unhide` | 管理员取消隐藏，恢复公开可见 |
| DELETE | `/api/issues/:id` | 管理员永久删除帖子并级联删除其留言与嵌套回复；兼容 `POST /api/issues/:id/delete` |
| GET | `/api/users/:id/profile` | 公开成员资料与最近动态（不含私有字段） |
| GET | `/api/members` | 公开注册成员目录，支持 `page`、`limit`（默认 8）；返回昵称、公开角色、加入时间与总注册人数，不含邮箱 |
| GET | `/api/resources` | 公开资源列表，支持 `page`（默认 1）、`limit`（默认 12，最大 50）；返回编号、标题、介绍、文件大小、作者公开昵称/角色、封面图片 ID 与图片数量，不返回邮箱或对象键 |
| POST | `/api/resources` | 登录后以 `multipart/form-data` 上传资源：字段 `title`、`description`、一个 `file`（`.vehicle`，≤10 MiB）及可选多个 `images`（合计≤5 MiB）；成功返回新资源编号 `201` |
| GET | `/api/resources/:id` | 公开资源详情，包含全部图片元数据与文件下载地址；不存在返回 `404` |
| DELETE | `/api/resources/:id` | 仅资源上传者、网站管理员或已任命管理员可删除；清理 R2 文件与全部图片、D1 元数据并释放对应存储计数，其他用户返回 `403` |
| GET / HEAD | `/api/resources/:id/file` | 下载资源原文件，强制附件；HEAD 只返回元数据不读取 R2 |
| GET / HEAD | `/api/resource-images/:id` | 公开读取资源图片，支持 ETag / 304 / HEAD；不存在的资源或图片返回 `404` |
| POST | `/api/admin/users/:id/role` | 仅网站管理员可调用；`role` 为 `admin` 任命普通管理员，为 `member` 撤销任命的普通管理员。普通管理员调用返回 `403`，网站管理员身份不可通过此接口修改 |

`GET /api/forum` 保留为 `/api/issues` 的兼容别名，同样只返回分页列表，不再返回全量议题与回复。

前端列表页每页 8 条；筛选、搜索、排序均在服务端执行并写入 URL 状态，刷新或从详情返回时会恢复页码与条件。列表阶段只调用 `/api/issues`；打开某个议题时才并行请求 `/api/issues/:id` 与 `/api/issues/:id/comments`。管理员登录后新增「已隐藏」筛选，隐藏帖子使用专门的徽标和管理员可见提示。

`/api/auth/me`、登录/注册响应、公开资料、注册成员目录、议题列表/详情/评论作者对象均包含 `avatarVersion`（未设置为 `null`）。前端头像组件在有头像时加载版本化的头像 URL，加载失败则回退为昵称首字头像。

## 本地开发与部署

需要 Node.js 20+ 和 Wrangler 4。

```bash
# 1. 初始化本地 D1
npx wrangler d1 execute jpge-forum --local --file schema.sql

# 2. 启动完整本地 Worker（含静态资源、API、本地 D1）
npx wrangler dev

# 3. 首次部署前初始化远程 D1 并创建 R2 桶
npx wrangler d1 execute jpge-forum --remote --file schema.sql
npx wrangler r2 bucket create jpge-avatars --location apac
npx wrangler r2 bucket create jpge-resources --location apac

# 4. 部署 Worker 与静态资源
# RESEND_API_KEY、EMAIL_CODE_PEPPER 通过 `wrangler secret put` 配置，不写入仓库
npx wrangler deploy
```

注册接口按邮箱唯一。普通访客可浏览议题；提交议题和留言必须先登录并完成邮箱验证。修改密码需要输入当前密码。
