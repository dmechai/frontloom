<div align="center">

# Front Loom｜界面焕新

**让 AI 写的前端也能拥有清晰、有依据、可落地的设计。**

把现有前端梳理成页面说明、统一设计方向、可审阅的设计稿，以及经过人工把关的代码改动。

</div>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white" alt="Python 3.11+">
  <img src="https://img.shields.io/badge/FastAPI-API-009688?style=flat-square&logo=fastapi" alt="FastAPI">
  <img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="MIT License">
  <img src="https://img.shields.io/github/stars/dmechai/frontloom?style=flat-square" alt="GitHub stars">
  <img src="https://img.shields.io/github/forks/dmechai/frontloom?style=flat-square" alt="GitHub forks">
  <img src="https://img.shields.io/github/issues/dmechai/frontloom?style=flat-square" alt="GitHub issues">
</p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> · <a href="README.md">English</a> · <a href="https://github.com/dmechai/frontloom">GitHub 仓库</a> · <a href="LICENSE">MIT 许可证</a>
</p>

## 项目介绍

Front Loom 是一个可自托管的 AI 辅助前端改版工作台，面向希望改进现有网站的产品与开发团队。它不要求 AI 一步到位、黑箱式地重写整个项目，而是先盘点真实页面，梳理页面用途与交互，再建立团队共享的设计方向，并逐页生成和审阅设计稿。准备实施时，它还能结合已确认的设计和可读取的源码，提出代码改动方案供团队审阅。

Front Loom 让改版过程更有章法、可追溯：页面范围、设计稿和写回代码都由人选择并确认，AI 则协助分析、探索设计和准备实现方案。

<!-- featured-highlights:start -->
- 根据真实源码盘点页面，并生成可编辑的页面说明。
- 确认页面设计稿后，先审阅实现差异，再应用改动。
<!-- featured-highlights:end -->

**项目名称 —** Front Loom｜AI 辅助前端改版工作台

**项目描述 —** 面向现有网站的自托管改版流程，从基于源码的页面盘点到人工确认的实现方案。

**技能 —** Python、FastAPI、JavaScript、HTML、CSS、Docker Compose，以及文本与图片模型集成。

**交付成果 —** 可编辑的页面说明、共享设计总纲、已确认的页面设计稿，以及可审阅的实现差异。

## 技术栈

- **后端：** Python 3.11+、FastAPI、Pydantic Settings、HTTPX
- **前端：** HTML、CSS、JavaScript，含交互式设计画布
- **AI 接口：** OpenAI 兼容的文本与图片接口、Anthropic Messages、Gemini 文本与图片接口
- **部署与配置：** Docker Compose 或 Uvicorn，使用环境变量配置
- **测试：** Python `unittest`

## 功能清单

- **连接项目并盘点源码：** 连接服务器可访问的前端项目，依据源码证据归纳有代表性的页面类型。
- **编辑页面说明：** 创建和修改 Markdown 页面文档，描述页面目标、内容层级、交互及状态。
- **制定共享设计方向：** 建立项目级设计总纲，并与页面专属背景共同用于设计请求。
- **AI 辅助探索设计：** 使用配置的图片模型生成或细化页面设计，导入已有图片并比较不同版本。
- **明确确认设计稿：** 由用户选择并批准设计稿，再将其作为后续实现的参考。
- **规划并审阅代码改动：** 结合已批准的设计、页面说明和可读取源码生成改动方案。独立页面可并行起草，共用源码文件的页面按顺序处理。审阅差异后再应用。
- **导出及可选部署：** 导出项目资料与图片；项目具备部署配方时，可提交部署请求。
- **连接多种模型渠道：** 在服务端配置文本和图片模型；启用后也可在浏览器端设置模型渠道。

## 快速开始

### 环境要求

- Python 3.11 或更新版本
- Front Loom 服务进程可访问的前端项目目录
- 文本和/或图片模型服务，可通过环境变量或工作区设置配置

### 本地运行

```sh
git clone https://github.com/dmechai/frontloom.git
cd frontloom
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn frontloom.app:app --host localhost --port 8080
```

打开 <http://localhost:8080>。在 `.env` 中将 `ALLOWED_PROJECT_ROOTS` 设置为目标项目所在的父目录，再配置模型访问方式。请只向服务账户授予必要的文件权限。

### 使用 Docker Compose

无需 `.env` 即可启动并浏览工作台。默认只启动 `frontloom`，访问 <http://localhost:8793>。

```sh
docker compose up -d --build
```

默认只挂载 `./data` 和 `./projects`。例如，将项目放入 `./projects/demo`，在工作台中选择 `/workspace/projects/demo`。`FRONTLOOM_PORT` 控制端口，`FRONTLOOM_PROJECTS_DIR` 指定项目目录。项目默认可写；可用 `FRONTLOOM_WRITABLE_ROOTS` 限定可写的容器内子目录。

可选的 `public-workspace` 按浏览器隔离工作区记录，但共享挂载的项目文件。它默认仅监听 `localhost:8794`，使用浏览器渠道，数据保存在 `./data/public`，项目挂载到 `/host/projects`。若指定 `FRONTLOOM_DOMAIN_PROJECTS_DIR`，请使用绝对路径，例如 `/srv/projects` 在容器中为 `/host/srv/projects`。升级前用仓库外的 Compose 覆盖文件核对原有路径、权限与[部署配方](scripts/deployment-recipes/README.md)。

```sh
docker compose --profile public up -d --build public-workspace
```

## 配置与模型支持

原生 Python 和默认 Compose 服务可将 [`.env.example`](.env.example) 复制为 `.env`，按需选择一种方式：

- **服务端配置**：填写 `MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME` 和 `IMAGE_MODEL`。示例模型名请换成服务商支持的值。
- **浏览器配置**：设置 `ALLOW_BROWSER_CHANNEL=true`，重启后在「模型设置」填写文本和图片渠道的接口地址、密钥及模型。

修改 `.env` 后重启 Uvicorn 或重新执行上面的 Compose 启动命令。Front Loom 支持 OpenAI 兼容的 Chat Completions、Anthropic Messages 和 Gemini 文本接口；图片生成支持 OpenAI Images 与 Gemini 图片输出。具体可用能力取决于服务商和模型。

不要提交真实 API 密钥、令牌或包含密钥的环境文件。浏览器渠道凭据保存在该浏览器的站点存储中，请勿在共享设备保存。

## 安全与限制

- Front Loom **没有内置用户账户或身份验证**。非本机部署必须通过 VPN、访问网关或带身份验证的反向代理等外部方式保护。
- 将允许访问的项目根目录和容器挂载范围限制为可信且必要的目录。仅向可信用户开放写入权限，并严格限定可写路径。
- 源码不会整体上传，但选取的源码片段和项目上下文可能会发送给你配置的模型服务商。使用前请审阅服务商的数据处理政策。
- 模型调用和图片生成可能产生费用；生成结果应由人工检查。
- 代码改动方案必须经人工审阅后才能应用。语法检查不能代替对目标项目的构建与测试。
- 目标项目必须能从运行 Front Loom 的服务器或容器访问；目前不支持直接连接用户浏览器所在设备的本地目录。

## 开发

安装依赖并运行测试：

```sh
pip install -r requirements.txt
python3 -m unittest discover -s tests -v
```

欢迎贡献。提交 Pull Request 时，请说明改动目的、验证方式及安全影响；不要提交凭据、私有源码或其他敏感信息。

## 许可证

Front Loom 以 [MIT License](LICENSE) 发布。内置画布视口交互包含依据 MIT 许可证改编的 Infinite Canvas 源码，详见[上游许可证副本](frontloom/static/licenses/infinite-canvas.txt)。
