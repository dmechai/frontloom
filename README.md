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

访问 `http://127.0.0.1:8080`，连接项目，分析页面，勾选要设计的页面，再按需生成视觉方向板与页面设计。

Requires Python 3.11+. Configure `.env`, then run the commands above and open `http://127.0.0.1:8080`.

## 工作流程 / Workflow

1. 将服务器上项目目录挂载到容器可见的位置，并通过 `ALLOWED_PROJECT_ROOTS` 限定读取范围。
2. 连接项目后，AI 会根据文件结构和选中的代码片段归纳页面类型。检查分析结果与证据，不要把它当作完整事实。
3. 选择值得设计的代表页面；重复路由可共用页面类型，避免不必要的图片生成成本。也可手工添加页面。
4. 生成并确认视觉方向板。它用于统一色彩、字体气质、组件和整体风格，不等同于某个页面稿。
5. 生成页面功能文档，检查并编辑；补充视觉提示词后，手动生成设计稿并确认。
6. 导出 ZIP，交给后续实现工具使用。图片是视觉参考，功能文档表达截图不能涵盖的行为和状态。

## 模型与隐私 / Models and privacy

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DATA_DIR` | `./data` | 项目元数据与生成图片的持久化目录 |
| `ALLOWED_PROJECT_ROOTS` | `/workspace` | 冒号分隔的允许目录；务必最小化授权 |
| `MODEL_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API 根地址 |
| `MODEL_API_KEY` | 空 | 服务端模型密钥，不会发送给浏览器 |
| `MODEL_NAME` | `gpt-4o-mini` | 文本模型 |
| `IMAGE_MODEL` | `gpt-image-1` | 图片模型 |

源码不会整体上传；扫描忽略常见依赖/构建目录与疑似环境密钥文件，文本请求最多选取 80 个文件、每个最多 5,000 字符。**选中的源码片段、页面提示词和设计需求会发送给你配置的模型服务商**；请查看其数据策略。图片生成可能产生上游费用，所有生图均由用户显式触发。

> **部署安全：应用本身没有登录页面或账户系统。** 不要把未受保护的实例直接暴露到公网。公开部署前必须在反向代理或 Cloudflare Access 等基础设施层加访问控制、HTTPS 和限流；在外部访问控制启用前，不要配置真实模型 Key。挂载的项目目录应只读并严格限制范围。

Source is not uploaded wholesale, but selected excerpts and prompts are sent to your configured model provider. Review its policies. Image generation may incur charges and is always explicitly user-triggered.

> **Deployment security:** Front Loom intentionally has no login screen or account system. Do not expose an unprotected instance to the public internet. Before public deployment, enforce access control, HTTPS, and rate limits at the reverse proxy or infrastructure layer (for example, Cloudflare Access). Do not configure a real model key until the external access gate is active. Mount only required project directories, read-only.

## Docker 自托管 / Docker self-hosting

仓库内的 `compose.yaml` 仅以只读方式挂载 `/root/code/web3alpha` 到容器 `/workspace/web3alpha`，并把允许根目录限制到该项目。编辑路径以适配你的主机，然后设置 `.env`：

```sh
cd /root/code/frontloom
cp .env.example .env
# 设置 MODEL_API_KEY、模型名称和 ALLOWED_PROJECT_ROOTS
# 确认公网访问控制已由外部代理保护

docker compose up -d --build
```

应用默认仅绑定 `127.0.0.1:8793`，反向代理通过 HTTPS 转发。持久化数据保存在 `./data`。

## Infinite Canvas / canvas.best

目前没有宣称已完成 Infinite Canvas 或 canvas.best 的 API / 嵌入集成。Front Loom 会生成可复制的提示词、保存模型返回的设计图；你可以用外部画布编辑后再导入/使用。未来集成取决于服务实际提供的 API、导入导出能力与使用条款。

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
- Infinite Canvas/canvas.best 尚无直接 API 集成。

## License

MIT. See [LICENSE](LICENSE).
