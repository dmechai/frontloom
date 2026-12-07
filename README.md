<div align="center">

# Front Loom

**Turn an existing frontend codebase into page briefs, a shared visual direction, and reviewable designs.**

</div>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white" alt="Python 3.11+">
  <img src="https://img.shields.io/badge/FastAPI-API-009688?style=flat-square&logo=fastapi&logoColor=white" alt="FastAPI">
  <img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="MIT License">
</p>

**导航：** [GitHub 仓库](https://github.com/dmechai/frontloom) · [许可证](LICENSE)

Front Loom 面向需要梳理既有网站并规划改版的产品与前端团队：它从可访问的源码中整理页面类型和功能文档，帮助团队统一设计方向、逐页审阅设计，并可选地生成代码改动方案。

## 界面预览

> 截图待补：请手动添加一张真实的 Front Loom 工作区界面截图，并将下方占位路径替换为图片路径。
>
> `docs/images/frontloom-workspace.png`

## 核心功能

- **源码页面盘点**：分析服务器可访问项目中的前端源码，归纳有证据支持的代表性页面类型；不会把每个 URL 都当作独立设计页面。
- **页面功能文档**：按页面起草并编辑 Markdown 文档，描述功能、内容层级、交互和状态。
- **共享设计方向**：建立可审阅的共享设计总纲，并将其与页面专属文档一起用于设计请求。
- **逐页设计审阅**：调用配置的图片模型生成或细修设计稿，导入图片，并由用户选择和确认版本。
- **代码方案与审阅**：依据确认稿、文档和可读源码生成差异方案；用户审阅并明确确认后才写回项目。
- **导出与多模型接口**：导出项目资料和图片；支持兼容接口的文本与图片模型（具体协议见下文）。

## 快速开始

### 环境要求

- Python 3.11 或更新版本；
- 可访问的前端项目目录；
- 用于 AI 分析/文档或设计生成的兼容模型服务及其 API 密钥（也可在界面中配置）。

### 本地运行

```sh
git clone https://github.com/dmechai/frontloom.git
cd frontloom
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn frontloom.app:app --host 127.0.0.1 --port 8080
```

打开 <http://127.0.0.1:8080>。在 `.env` 中将 `ALLOWED_PROJECT_ROOTS` 设为包含目标项目的服务器目录；配置模型参数后，在工作区连接项目并按需开始分析。服务启动后应能看到 Front Loom 页面。首次使用请确认服务账户对项目有读取权限；仅在确有需要时授予写入权限。

### Docker Compose

复制 `.env.example` 为 `.env`，设置 `FRONTLOOM_PROJECTS_DIR` 指向可信项目父目录，再运行：

```sh
cp .env.example .env
# 编辑 .env：设置 FRONTLOOM_PROJECTS_DIR=/srv/frontloom-projects
docker compose up -d --build
```

默认服务只绑定本机 `127.0.0.1:8793`，访问 <http://127.0.0.1:8793>。Compose 将项目目录挂载到容器 `/workspace/projects`。不要把不可信或含密钥的宽泛目录放入可访问项目范围。

## 配置说明

配置文件示例见 [`.env.example`](.env.example)。以下是常用服务端配置：

```dotenv
DATA_DIR=./data
ALLOWED_PROJECT_ROOTS=/workspace/projects
WRITABLE_PROJECT_ROOTS=
MODEL_BASE_URL=https://api.openai.com/v1
MODEL_API_KEY=
MODEL_NAME=gpt-4o-mini
IMAGE_MODEL=gpt-image-1
ALLOW_BROWSER_CHANNEL=false
ALLOW_PRIVATE_RELAY=false
```

| 变量 | 用途 |
|---|---|
| `DATA_DIR` | 项目元数据和生成图片的持久化目录。 |
| `ALLOWED_PROJECT_ROOTS` | 允许浏览/连接的目录，使用冒号分隔；仅授权必要路径。 |
| `WRITABLE_PROJECT_ROOTS` | 可写目录范围；留空表示不配置原生部署写入范围。连接项目时仍需明确授权写入。 |
| `MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME` | 服务端文本模型接口、密钥和模型名。 |
| `IMAGE_MODEL` | 图片模型名。图片默认复用文本 API 的地址和密钥，也可在界面单独配置图片渠道。 |
| `ALLOW_BROWSER_CHANNEL` | 设为 `true` 后允许在浏览器的模型设置中填写模型中转配置。 |
| `ALLOW_PRIVATE_RELAY` | 仅限受信任的自托管环境；允许 HTTP 或内网中转地址。 |

Front Loom 支持 OpenAI-compatible Chat Completions、Anthropic Messages 和 Gemini 文本接口；图片生成支持 OpenAI Images 与 Gemini 图片输出。实际可用模型及能力取决于服务商。浏览器填写的密钥保存在该浏览器站点存储中；服务端密钥只应放在未纳入版本控制的 `.env` 或安全的部署密钥管理中。**绝不要提交真实 API 密钥、令牌或含密钥的环境文件。**

## 安全与限制

- Front Loom **没有内置登录或账户系统**。公开部署必须由反向代理、VPN、访问网关等外部访问控制保护；不要直接向不可信用户开放。
- 将 `ALLOWED_PROJECT_ROOTS` 和 Docker 挂载范围限制为必要目录。仅对可信用户开放写入，并同时配置窄范围的可写目录。
- 源码不会整体上传，但被选取的源码片段、页面盘点、文档、设计要求及设计图可能发送给你配置的模型服务商。使用前请审查服务商的数据处理政策。
- 图片生成和模型调用可能产生费用；模型调用受服务商额度、上下文和超时限制影响。生成内容须人工核对。
- 代码方案需经人工审阅后才写入；语法检查不等于项目构建、测试或运行验证。请在目标项目中自行验证实际效果。
- 项目源码必须能被运行 Front Loom 的服务器或容器访问；浏览器本机目录连接器尚未实现。

## 开发与贡献

欢迎提交问题和改进建议。提交改动前请运行测试：

```sh
pip install -r requirements.txt
python3 -m unittest discover -s tests -v
```

请在 Pull Request 中说明改动目的、验证方式及相关安全影响。不要在提交内容或问题报告中包含密钥、私有源码或其他敏感信息。

## 许可证

Front Loom 以 MIT License 发布，详见 [`LICENSE`](LICENSE)。内置画布视口交互包含依据 MIT 许可证改编的 Infinite Canvas 源码，详见[上游许可证副本](frontloom/static/licenses/infinite-canvas.txt)。
