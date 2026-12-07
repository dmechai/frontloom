# Front Loom

**把已有前端代码梳理成页面功能文档、统一视觉基准和可确认的设计稿。** Front Loom 是开源、自托管的前端设计工作台。它归纳页面类型、控制逐页生图成本，并把功能需求、设计方向、提示词和设计版本关联起来。

**Turn an existing frontend codebase into page briefs, a shared visual direction, and reviewable designs.** Front Loom is an open-source, self-hosted design workspace that groups routes into representative page types and keeps briefs, prompts, design versions, and approvals together.

## 功能 / Features

- **中英文界面**：右上角切换语言，记住浏览器选择。
- **项目源码接入**：连接服务器允许目录下的仓库；不要求上传整个项目。
- **AI 页面盘点**：分析代码并归纳代表性页面类型，展示用途、功能和证据；用户决定哪些页面生图。
- **可编辑功能文档**：按页面生成实现中立的 Markdown 文档并允许修改。
- **共享视觉系统**：从源码分析得到的产品说明与设计系统出发，并参考已确认的其他页面稿；不再单独生成全局“整体视觉风格”稿，每页设计直接沿用共同的配色、字体、间距与组件语言。
- **设计版本审核**：每次手动触发生图，保存提示词与图片，人工确认版本。
- **可移植导出**：ZIP 包含项目 JSON、Markdown 功能文档和设计图片。
- **模型可配置**：支持 OpenAI-compatible chat completions 和 image generations API。

## 快速开始 / Quick start

需要 Python 3.11+：

```sh
cd /root/code/frontloom
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# 设置 ALLOWED_PROJECT_ROOTS 与模型服务参数
uvicorn frontloom.app:app --host 127.0.0.1 --port 8080
```

访问 `http://127.0.0.1:8080`。公网实例把宿主机文件系统只读挂载为 `/host`，打开「选择目录…」即从服务器根目录开始浏览，不需要先填写设置页。

Requires Python 3.11+. Configure `.env`, then run the commands above and open `http://127.0.0.1:8080`.

## 工作流程 / Workflow

1. **连接代码项目**。通过 `ALLOWED_PROJECT_ROOTS` 设置可浏览目录。连接时可勾选「允许将审阅后的改动写入此项目」，项目须位于 `WRITABLE_PROJECT_ROOTS`。点击「选择目录」浏览这些服务器目录。连接成功后显示扫描到的源码文件数量；盘点时会按需读取并使用代码片段。
2. **页面与功能文档**。选择「重新设计整个前端」或「只设计/修改一个页面」。整体模式会整理全局产品说明和有证据支持的代表性页面类型；局部模式要求描述目标，分析相关页面并只标记最匹配页面，其他页面与产品设计系统作为上下文。分析完成时显示 100% 及代表性页面类型数量（不是网站真实页面总数）。总纲根据全部页面类型起草，不受设计勾选范围限制；总纲会按固定章节形成共享视觉契约：共享不变量、基于证据的 token、控件契约、响应式与无障碍规则、页面专属构成及一致性检查。现有值优先依据源码，推测值必须标注为建议。先审阅并保存总纲，再可逐页起草功能文档；逐页文档只定义功能、内容层级、交互与状态，不另行发明或覆盖共享控件样式。需要整组设计时，点击页面清单的「选择全部页面类型」，再到 03 用批量生图为队列中的所有缺少当前稿页面逐页生成；批量生图也可自动补齐缺失的逐页文档，但不会代替你起草共享总纲。每页生图请求都会同时收到共享视觉契约和本页专属功能文档；总纲是颜色、字体、间距、导航及通用控件的权威来源，页面图只定义页面自己的布局与内容差异。修改总纲或逐页功能文档会将受影响的旧设计稿标记为需复审。02 会按页面列出旧稿，并提供「复审旧稿」与「前往 03 处理设计」入口；03 页面设置中，只要本页已有设计稿，就会显示独立的「按最新文档重新生成」按钮：按当前功能文档与共享总纲全新生成、不以旧图为底稿；「换一种风格再生成」仍是添加风格要求的另一项操作。新稿须用户审阅确认。03 还会列出关联到已移除页面 ID 的历史稿件；先预览，再由用户明确选择一个已选且有文档的当前页面关联。此操作只恢复页面关联，不自动确认旧稿。没有任何稿件的页面应在 03 的待补稿队列中生成。
3. **模型设置**。文本 API 用于源码分析和功能文档。图片生成默认复用相同接口地址与 API Key，可单独选择生图模型；只有图片接口或 Key 不同时，勾选「单独配置图片 API」再填写。API Key 只保存在当前浏览器的站点存储（`localStorage`），刷新或重新打开仍可使用。Front Loom 只在对应请求期间转发 Key，不将其保存到服务端项目数据；中转站计费自理。
4. **生图与审稿**。点击「批量生成所选页面缺少的设计」可连续出图并查看处理进度，失败页可再次批量生成。多页时默认进入总览画布，逐页查看确认稿或最新稿；点击设计图打开不离开总览的浮动页面设置，「放大预览」单独查看大图。可拖动稿件、缩放或选择底稿；每页可确认一张图，也可导入 PNG、JPEG 或 WebP（最多 10 MiB、2000 万像素）。等待期间显示已等待时间，但无法预估上游剩余时长。
5. **实现代码**。确认所有选中页面的最新版设计后，点击「按确认稿生成前端代码改动」。支持图片输入的文本模型会收到逐页目标设计、功能文档及项目盘点到的完整可读前端源码文件；不按应用自设的字节预算截断或省略文件，页面引用的证据源码会随每页上下文提供。模型服务商本身的上下文/token 上限仍可能拒绝超大请求。系统逐页生成、检查并累积修改，要求每页方案说明共享控件/设计 token 的一致性检查及页面专属差异，04 会把这项说明与逐页覆盖记录一并展示。若页面证据文件未提供给模型，或修改未触及该页证据指向的文件，方案会被拒绝；全部页面完成后才生成一份完整差异供审阅。只有你确认后才一次性原子写入所有改动，再由你选择是否部署。任一页方案失败，不会写入部分页面。每次模型生成最多等待 10 分钟，并按需重试；前端不会在固定 6 分钟后放弃轮询，直到任务完成、失败或服务重启中断。中继服务商或反向代理仍可能有自己的超时限制。方案审阅除逐页覆盖说明外，还会展示模型对共享控件和页面差异的一致性说明；它是审阅线索而非视觉验收证明，仍需对照确认稿检查差异。服务重启会中断正在生成的任务。Docker 内置 Node.js，原生安装需要安装 Node.js 才能检查 JavaScript。界面会标明未自动检查的文件，检查不会执行项目构建或脚本。若确认稿、选中范围或源文件已变更，需重新生成方案。写入成功后，04 会显示逐页处理记录、文件清单和写入时间；写入按钮禁用时，其下方会说明具体阻塞条件。ZIP 是可选设计包。


## 模型与隐私 / Models and privacy

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DATA_DIR` | `./data` | 项目元数据与生成图片的持久化目录 |
| `WRITABLE_PROJECT_ROOTS` | 空（本地 Compose 见下文） | 冒号分隔的可写项目目录范围，且项目连接时仍需勾选写入权限 |
| `ALLOWED_PROJECT_ROOTS` | `/workspace` | 冒号分隔的允许目录；务必最小化授权 |
| `MODEL_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API 根地址 |
| `MODEL_API_KEY` | 空 | 服务端模型密钥，不会发送给浏览器 |
| `MODEL_NAME` | `gpt-4o-mini` | 文本模型 |
| `IMAGE_MODEL` | `gpt-image-1` | 图片模型 |
| `ISOLATE_BROWSER_WORKSPACES` | `false` | 开启后通过 HTTPS 会话 Cookie 区分各浏览器的工作区数据 |
| `ALLOW_BROWSER_CHANNEL` | `false` | 允许每个浏览器在「模型设置」分别填写文本中转与图片中转（接口地址 + API Key + 模型），优先于服务端配置 |
| `ALLOW_PRIVATE_RELAY` | `false` | 允许中转地址使用 `http` 或解析到内网/回环地址；仅在自托管且信任访问者时开启 |

`ALLOW_BROWSER_CHANNEL=true` 时，浏览器可在「模型设置」填写 https 中转地址（经 DNS 解析检查，拒绝内网/回环地址）。文本请求通过 `X-Frontloom-Text-Base-Url`、`X-Frontloom-Text-Key`、`X-Frontloom-Text-Model` 请求头取用文本中转；图片请求通过 `X-Frontloom-Image-Base-Url`、`X-Frontloom-Image-Key`、`X-Frontloom-Image-Model` 取用图片中转。两类地址相互独立，未填写的类回落到服务端配置，且仅用于当前这一次请求。服务端 `MODEL_API_KEY` 为空且浏览器未填对应中转时，界面提示在「模型设置」填写；手写文档、整理提示词、导入图片和导出仍可用。请求头 `X-Frontloom-Text-Protocol` 和 `X-Frontloom-Image-Protocol` 指定调用协议。细修会将选中的图片和改稿要求发给图片服务商。中转渠道的接口地址和 Key 不会存入项目数据或导出包。

- **模型路由**。备选列表与当前模型保存在浏览器中。02 可切换用于源码盘点、共享设计总纲和功能文档的文本模型；03 的缺失页面文档由文本模型起草，页面设计稿由图片模型生成或细修。
- **文本调用**支持 OpenAI、Anthropic Messages (`/messages`) 和 Gemini `generateContent`。选择 OpenAI 后先使用 `/chat/completions`，若上游明确提示接口不支持或要求使用 Responses，则改用 `/responses`。
- **图片调用**支持 OpenAI Images（初稿 `/images/generations`、细修 `/images/edits`）和 Gemini `generateContent`（使用支持图片输出的模型）。填写域名时，Front Loom 根据调用协议补上 `/v1` 或 `/v1beta`；填写含路径的接口地址时，使用该路径作为基地址。

源码不会整体上传；扫描忽略常见依赖/构建目录与疑似环境密钥文件，文本请求最多选取 80 个文件、每个最多 5,000 字符。**选中的源码片段、页面盘点、共享设计总纲、页面提示词和设计需求会发送给你配置的模型服务商**；请查看其数据策略。图片生成可能产生上游费用，所有生图均由用户显式触发。

> **部署安全：应用本身没有登录页面或账户系统。** 公开工作区和私有部署都应由外部访问控制保护。仅给受信任的自部署用户开放写入。

Source is not uploaded wholesale, but selected excerpts and prompts are sent to your configured model provider. Review its policies. Image generation may incur charges and is always explicitly user-triggered.

> **Deployment security:** Front Loom has no login screen. Public and private deployments should be protected by external access controls. Enable write access only for trusted self-hosted users.

## Docker 自托管 / Docker self-hosting

Docker 部署时，Front Loom 无法自动浏览宿主机的任意路径。部署者只需指定一个**项目父目录**，用户启动网页后再自行浏览并选择其中的项目；不必预先指定单个仓库。先创建父目录，将可用项目放在其下，然后在 `.env` 设置 `FRONTLOOM_PROJECTS_DIR`：

```sh
mkdir -p /srv/frontloom-projects
# 将一个或多个项目检出/放入 /srv/frontloom-projects
cp .env.example .env
# 编辑 .env：FRONTLOOM_PROJECTS_DIR=/srv/frontloom-projects
```

Compose 会把这个父目录映射到容器 `/workspace/projects`，并将其加入目录选择器允许范围。用户在 Front Loom 里打开「选择目录…」，再浏览并连接所需项目。只把可信项目放在该父目录中；不要将 `/`、`/root`、包含密钥的家目录或其他宽泛路径设为项目根目录。需要读取子目录时，可以连接父目录下相应的项目或源码文件夹。

Docker Compose 默认把 `./projects` 映射为 `/workspace/projects`；可通过 `FRONTLOOM_PROJECTS_DIR` 改成服务器上的其他位置。本地 Compose 默认允许写入 `/workspace/projects` 和预配置的 `/workspace/web3alpha` 下明确授权的项目。可用 `FRONTLOOM_WRITABLE_ROOTS` 缩小写入范围。原生 Python 部署需将项目加入 `ALLOWED_PROJECT_ROOTS` 和 `WRITABLE_PROJECT_ROOTS`，并给予服务账号相应目录及文件的读写权限。

配置 `.env` 中的模型渠道，并确认私有实例由 Cloudflare Access 等外部访问控制保护：

```sh
cd /root/code/frontloom
cp .env.example .env
# 设置 ALLOWED_PROJECT_ROOTS；如需在页面里填中转渠道，设置 ALLOW_BROWSER_CHANNEL=true
# 也可设置 MODEL_API_KEY / MODEL_BASE_URL / IMAGE_MODEL 作为服务端默认渠道
# 确认公网访问控制已由外部代理保护

docker compose up -d --build
```

应用默认仅绑定 `127.0.0.1:8793`。远程使用可以通过 SSH 转发（`ssh -N -L 8793:127.0.0.1:8793 <服务器>`），然后打开 `http://127.0.0.1:8793`。使用公网反向代理时，需要限制谁有权访问工作区 API。持久化数据保存在 `./data`。

## 公网工作区 / Public workspace

使用 `docker compose --profile public up -d --build public-workspace` 启动公网工作区，再通过 HTTPS 反向代理到 `127.0.0.1:8794`。公网镜像内置只读的 Front Loom 源码；宿主机文件系统通过 `/host` 只读浏览。域名实例单独将 `/root/code/web3alpha`、`/root/code/frontloom` 和 `/root/code/frontloom/projects` 映射为可写项目目录，选择项目时仍须勾选写入权限。可通过 `FRONTLOOM_DOMAIN_PROJECTS_DIR` 指定其他绝对项目目录。打开 Front Loom 后，目录选择器直接从服务器根目录开始浏览，不需要先进入 `code` 或其他中间目录。进入 01 后，点击「选择目录…」打开单面板文件夹浏览器，顶部面包屑可返回或跳到任一上级，当前层列表保持紧凑；可逐级进入，选择项目后点「连接此目录」。连接状态显示扫描到的源码文件数量，并说明分析时按需读取片段，不再用单个源码路径表示读取范围。公网域名前应配置 Cloudflare Access 等外部访问控制；不要把包含私有项目的目录暴露给未授权访客。需要在域名实例写回时，选择位于上述可写目录内的项目。各浏览器的数据由会话 Cookie 区分，容器停止后临时数据会清空，请及时导出。

## Infinite Canvas 源码授权

03 内置画布的视口交互改编自 Infinite Canvas 的 MIT 源码。Front Loom 将其缩放和平移交互接入自己的图片版本、选稿和模型接口。画布布局保留至页面刷新。[上游视口源码](https://github.com/basketikun/infinite-canvas/blob/a848b4694c81409992bff6950a188a8c97ec6e1b/packages/workbench/src/components/canvas/use-image-editor-viewport.ts) · [上游许可证](frontloom/static/licenses/infinite-canvas.txt)

## 开发与测试 / Development and tests

```sh
pip install -r requirements.txt
python3 -m unittest discover -s tests -v
```

- **AI 盘点**在整站模式下会提取 HTML 主区域和标题作为补充证据。仅返回弹窗且源码有明确主区域时，会补充主界面候选。盘点扫描筛选后的源码路径，并根据发送给模型的代码片段归纳有代表性的页面类型；不是单纯统计页面数量，也不会把每个 URL 都当成独立设计页。AI 可尝试识别有源码证据支持的跨页流程，但不等于完整观察运行时行为。
- **跨页面优化**：在「分析要求（可选）」中描述目标流程（例如搜索 → 详情 → 加入购物车 → 结账，以及错误恢复）。分析结果会尝试列出相关页面和步骤，供你核对；可调整候选页，再批量起草缺失文档并生成设计，在总览中审阅。
- `打开该页设计`：选择对应页面并跳到 03。该操作只打开当前页面的设计工作区，不会自动生成或查看设计稿；若没有已保存的功能文档，会提示先保存。
- 03 上方的「设计要求（可选）」用于描述当前选中页面的具体设计/改稿目标，例如“突出库存与加入购物车按钮”“改进空购物车状态”。首次设计时可留空，系统会参考功能文档；改稿时写清要调整和保留的内容。
- **跨页面优化**：在 02「分析要求（可选）」写完整目标流程（例如搜索商品 → 查看详情 → 加入购物车 → 结账，以及失败恢复）。检查分析摘要和页面清单，再逐页完善文档与设计。Front Loom 当前不自动把旅程变成多页面任务，也没有独立流程编辑器。

- 目录必须在应用服务器/容器内可访问；浏览器本地连接器还未实现。
- 页面分析受代码结构和模型判断影响，须人工核对。
- 代码方案修改上下文范围内的现有源文件。04 提供代码差异审阅，实际运行效果需在目标项目中验证。

## License

MIT. See [LICENSE](LICENSE).

### 从 Front Loom 重新部署域名实例

通过 `FRONTLOOM_DEPLOYMENT_PROJECTS` 为各项目配置部署任务，格式为 `容器项目路径=任务名:另一个容器项目路径=任务名`。例如 `/host/root/code/frontloom=frontloom:/host/root/code/web3alpha=web3alpha`。将 `FRONTLOOM_DEPLOYMENT_QUEUE` 设为宿主机的专用队列目录。管理员将 `scripts/deploy-domain.sh` 与所需的 `scripts/deployment-recipes/` 任务安装到项目目录之外，由 systemd 定时调用。脚本的两个参数依次为宿主机任务目录和队列目录。任务文件名应与配置映射一致，并带执行权限。Front Loom 任务更新域名服务并恢复工作区，Web3Alpha 任务更新 `web` 服务并检查 `/healthz`。应用容器无需访问 Docker socket。部署入口仅应向有权部署对应项目的受信任用户开放。

在 04 成功写入配置的项目后，可以点「重新部署当前项目」并等待结果。部署失败时检查宿主机部署服务日志，其中会记录排查信息和工作区归档路径。

Front Loom 的首页按静态资源内容生成版本号。部署后，变更的 CSS 和 JavaScript 会使用新地址，浏览器可直接加载新版。


代码实施方案向文本中继请求流式响应。遇到连接错误、HTTP 502/503/504/524 时自动重试最多三次；模型编辑无法匹配源码或未通过 Python/JavaScript 语法检查时，会把具体错误反馈给模型，最多重新生成四次，且修复请求继续携带当前逐页确认稿及完整对话上下文。只有成功匹配并通过适用的语法检查后才提供写入方案；达到上限则在 04 显示最后错误和下一步建议，不改动项目源码。其他文件类型会注明未自动检查。模型请求包含已确认设计图。

已勾选页面的三个功能文档操作始终可见；Markdown 编辑框默认折叠，点击「查看/编辑 Markdown 功能文档」再展开。多个「AI 写功能文档」请求会立即并发发给文本模型。03 的队列多选生成时，每页缺少文档会先调用文本模型起草，缺稿不会跳过。02 的「进入设计阶段」保持紧凑按钮尺寸；全站 details/summary 控件隐藏浏览器默认三角标记，保留原生键盘操作和展开状态。多页画布中直接点击设计图或选作细修底稿，会在画布内打开浮动设置，并保持所有页面仍在同一张画布；「放大预览」单独打开大图。设计要求按页保存。批量按钮为队列中每个缺少当前设计的页面生成一张图；浮窗单页按钮只对当前页生成一张或按所选底稿细修。04 中，03 里逐页确认的全部勾选页面会一起交给模型，并生成一份统一方案；检查后确认一次即可把改动一并写回。模型会联合分析所有已确认设计、页面功能文档和筛选出的源码：设计图提供视觉布局，源码和文档决定真实路由、标签、内容与行为；对图中样例内容不一致的情况按源码归并，保留各页真实差异。模型仍可能出错，确认前需审核方案。

文本分析同样使用流式输出。若上游发送 SSE 错误事件中断生成，Front Loom 会保留上游返回的错误原因，并最多重新发起 3 次生成尝试。若错误来自外部模型服务或中继过载/限流，Front Loom 无法修复外部服务本身；应根据具体错误检查服务商状态、限额和兼容性，必要时换用兼容模型。
