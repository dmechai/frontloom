# Front Loom

**把已有前端代码梳理成页面功能文档、统一视觉基准和可确认的设计稿。** Front Loom 是开源、自托管的前端设计工作台。它归纳页面类型、控制逐页生图成本，并把功能需求、设计方向、提示词和设计版本关联起来。

**Turn an existing frontend codebase into page briefs, a shared visual direction, and reviewable designs.** Front Loom is an open-source, self-hosted design workspace that groups routes into representative page types and keeps briefs, prompts, design versions, and approvals together.

## 功能 / Features

- **中英文界面**：右上角切换语言，记住浏览器选择。
- **代码只读接入**：连接服务器允许目录下的仓库；不要求上传整个项目。
- **AI 页面盘点**：分析代码并归纳代表性页面类型，展示用途、功能和证据；用户决定哪些页面生图。
- **可编辑功能文档**：按页面生成实现中立的 Markdown 文档并允许修改。
- **共享视觉方向**：先生成可复用的视觉方向提示词与方向板，再用于页面设计。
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

访问 `http://127.0.0.1:8080`。

Requires Python 3.11+. Configure `.env`, then run the commands above and open `http://127.0.0.1:8080`.

## 工作流程 / Workflow

1. **连接代码项目**。只读挂载仓库，通过 `ALLOWED_PROJECT_ROOTS` 设置允许目录。点击「选择目录」浏览这些服务器目录。连接成功后显示实际读取到的一个源文件路径，文件内容不会发送到浏览器。
2. **页面与功能文档**。让文本模型归纳代表性页面，或者手动添加。选中页面后，可调用 AI 起草或手写、修改并保存 Markdown。
3. **生图与审稿**。为已保存功能文档的页面出图。可以在画布上并排比较版本、拖动稿件、滚轮缩放或点击放大预览。选一版作为底稿，填写改稿要求并重新出图。细修会把底稿发给图片编辑 API，新稿会自动加入画布。也可导入 PNG、JPEG 或 WebP（最多 10 MiB、2000 万像素）。每页可确认一张图。
4. **实现参考**。页面内一起展示确认稿和对应的功能文档。功能文档改动后，原确认稿会标为待复审，重新确认后才会纳入确认稿 ZIP。ZIP 下载只在 04 的「下载 ZIP（可选）」中提供，可下载已确认的设计图和对应功能文档，也可下载全部版本。

## 模型与隐私 / Models and privacy

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DATA_DIR` | `./data` | 项目元数据与生成图片的持久化目录 |
| `ALLOWED_PROJECT_ROOTS` | `/workspace` | 冒号分隔的允许目录；务必最小化授权 |
| `MODEL_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API 根地址 |
| `MODEL_API_KEY` | 空 | 服务端模型密钥，不会发送给浏览器 |
| `MODEL_NAME` | `gpt-4o-mini` | 文本模型 |
| `IMAGE_MODEL` | `gpt-image-1` | 图片模型 |
| `ISOLATE_BROWSER_WORKSPACES` | `false` | 开启后通过 HTTPS 会话 Cookie 区分各浏览器的工作区数据 |
| `ALLOW_BROWSER_IMAGE_KEY` | `false` | 允许访客用本人的 OpenAI API Key 生图和细修，使用 OpenAI 的 `gpt-image-1` |

模型未配置时，界面会提示所需环境变量，手写文档、整理提示词、导入图片和导出仍可用。文本模型使用 `/chat/completions`，初次生图使用 `/images/generations`，基于底稿细修需要图片服务支持 `/images/edits`。细修会将选中的图片和改稿要求发给图片服务商。

源码不会整体上传；扫描忽略常见依赖/构建目录与疑似环境密钥文件，文本请求最多选取 80 个文件、每个最多 5,000 字符。**选中的源码片段、页面提示词和设计需求会发送给你配置的模型服务商**；请查看其数据策略。图片生成可能产生上游费用，所有生图均由用户显式触发。

> **部署安全：应用本身没有登录页面或账户系统。** 公开共享实例使用独立示例目录及数据，挂载的项目目录应只读。私有工作区和持有运营者模型 Key 的实例应有外部访问控制。

Source is not uploaded wholesale, but selected excerpts and prompts are sent to your configured model provider. Review its policies. Image generation may incur charges and is always explicitly user-triggered.

> **Deployment security:** Front Loom has no login screen. Host the public sample with separate data and read-only sample code. Use external access controls for private projects and deployments using an operator-funded API key.

## Docker 自托管 / Docker self-hosting

仓库内的 `compose.yaml` 仅以只读方式挂载 `/root/code/web3alpha` 到容器 `/workspace/web3alpha`，并把允许根目录限制到该项目。编辑路径以适配你的主机，然后设置 `.env`：

```sh
cd /root/code/frontloom
cp .env.example .env
# 设置 MODEL_API_KEY、模型名称和 ALLOWED_PROJECT_ROOTS
# 确认公网访问控制已由外部代理保护

docker compose up -d --build
```

应用默认仅绑定 `127.0.0.1:8793`。远程使用可以通过 SSH 转发（`ssh -N -L 8793:127.0.0.1:8793 <服务器>`），然后打开 `http://127.0.0.1:8793`。使用公网反向代理时，需要限制谁有权访问工作区 API。持久化数据保存在 `./data`。

## 公网示例工作区 / Public sample workspace

使用 `docker compose --profile public up -d --build public-workspace` 启动独立的示例工作区，再通过 HTTPS 反向代理到 `127.0.0.1:8794`。它只读挂载仓库自带的 `examples/sample-store`，可在线选择目录、编辑页面文档、整理提示词、导入与确认图片、下载 ZIP。各浏览器的数据由会话 Cookie 区分，容器停止后临时数据会清空，请及时导出。打开公网示例后，点击「打开示例工作区」，其中已预置示例首页的功能文档。03 会显示画布，可依次点击「模拟出图」、选作底稿、填写细修要求并点击「模拟细修出图」，然后确认稿件。模拟使用本机生成的两种固定样稿，按初稿和细修区分，无需 API Key，也不会调用模型。03 的「配置 OpenAI API Key」在连接项目之前即可打开，填写有效密钥后可调用真实模型。

## Infinite Canvas 源码授权

03 内置画布的视口交互改编自 Infinite Canvas 的 MIT 源码。Front Loom 将其缩放和平移交互接入自己的图片版本、选稿和模型接口。画布布局保留至页面刷新。[上游视口源码](https://github.com/basketikun/infinite-canvas/blob/a848b4694c81409992bff6950a188a8c97ec6e1b/packages/workbench/src/components/canvas/use-image-editor-viewport.ts) · [上游许可证](frontloom/static/licenses/infinite-canvas.txt)

## 开发与测试 / Development and tests

```sh
pip install -r requirements.txt
python3 -m unittest discover -s tests -v
```

## 当前范围 / Scope

- 当前是单实例工作区，无用户账户、多人协作和多租户隔离。
- 目录必须在应用服务器/容器内可访问；浏览器本地连接器还未实现。
- 页面分析受代码结构和模型判断影响，须人工核对。
- 视觉稿是参考图，不会自动生成可运行网页代码。

## License

MIT. See [LICENSE](LICENSE).
