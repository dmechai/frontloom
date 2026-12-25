<div align="center">

# Front Loom

**Give AI-built frontends a design direction worth shipping.**

Turn an existing frontend into page briefs, a shared visual system, reviewable designs, and carefully reviewed implementation changes.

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
  <a href="README.zh-CN.md">简体中文</a> · <a href="README.md">English</a> · <a href="https://github.com/dmechai/frontloom">GitHub</a> · <a href="LICENSE">MIT License</a>
</p>

## What is Front Loom?

Front Loom is a self-hosted AI-assisted frontend redesign workspace for teams improving an existing website. Instead of asking an AI to redesign a whole codebase in one opaque step, it helps you inventory the site's real pages, document their purpose and behavior, agree on a shared visual direction, and review designs page by page. When you are ready, it can prepare implementation changes grounded in the confirmed designs and accessible source code.

The result is a more deliberate, traceable redesign process: people stay in control of what is selected, approved, and written back, while AI helps with analysis, design exploration, and implementation proposals.

<!-- featured-highlights:start -->
- Inventory real pages from source and turn the findings into editable page briefs.
- Approve page designs, then review the proposed implementation diff before applying it.
<!-- featured-highlights:end -->

**Project title —** Front Loom | AI-assisted frontend redesign workspace

**Description —** A self-hosted workflow for redesigning an existing website, from source-backed page discovery to human-approved implementation proposals.

**Skills —** Python, FastAPI, JavaScript, HTML, CSS, Docker Compose, and text/image model integration.

**Deliverables —** Editable page briefs, a shared visual brief, approved design artifacts, and reviewable implementation diffs.

## Technology

- **Backend:** Python 3.11+, FastAPI, Pydantic Settings, HTTPX
- **Frontend:** HTML, CSS, and JavaScript; an interactive design canvas
- **AI providers:** OpenAI-compatible Chat Completions and Images, Anthropic Messages, and Gemini text/image interfaces
- **Operations:** Docker Compose or direct Uvicorn deployment; configuration through environment variables
- **Tests:** Python `unittest`

## Features

- **Project connection and source inventory:** Connect a server-accessible frontend project and identify representative page types with source evidence.
- **Editable page briefs:** Create and refine Markdown briefs describing page goals, content hierarchy, interactions, and states.
- **Shared design brief:** Define a project-wide visual direction and use it alongside page-specific context.
- **AI-assisted design exploration:** Generate or refine page designs with a configured image model, import existing images, and compare versions.
- **Explicit design approval:** Select and approve artifacts before treating them as implementation references.
- **Implementation planning and review:** Produce proposed code changes based on approved designs, briefs, and readable source. Draft independent pages in parallel and process pages that share source files in order. Review the diff before applying it.
- **Export and optional deployment workflow:** Export project materials and images, and request deployment where a project deployment recipe is available.
- **Multiple model channels:** Configure text and image providers on the server, with optional browser-side channels when enabled.

## Quick start

### Requirements

- Python 3.11 or newer
- A frontend project directory accessible to the Front Loom process
- A compatible text and/or image model service, configured in the environment or workspace settings

### Run locally

```sh
git clone https://github.com/dmechai/frontloom.git
cd frontloom
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn frontloom.app:app --host localhost --port 8080
```

Open <http://localhost:8080>. Set `ALLOWED_PROJECT_ROOTS` in `.env` to the parent directory of the project you want to connect, then configure model access. Give the service account only the filesystem permissions it needs.

### Run with Docker Compose

No `.env` is needed to browse the workspace. By default only `frontloom` starts. Open <http://localhost:8793>.

```sh
docker compose up -d --build
```

Only `./data` and `./projects` are mounted by default. Place a project in `./projects/demo` and select `/workspace/projects/demo` in the workspace. Set `FRONTLOOM_PORT` to change the port or `FRONTLOOM_PROJECTS_DIR` to change the host projects directory. Projects are writable by default; restrict writes to container subdirectories with `FRONTLOOM_WRITABLE_ROOTS`.

The optional `public-workspace` isolates workspace records by browser but shares mounted project files. It binds to `localhost:8794` by default, uses browser channels, stores data in `./data/public` and mounts projects at `/host/projects`. If setting `FRONTLOOM_DOMAIN_PROJECTS_DIR`, use an absolute path: `/srv/projects` maps to `/host/srv/projects`. Before upgrading, check existing paths, permissions and [deployment recipes](scripts/deployment-recipes/README.md) against a private Compose override outside the repository.

```sh
docker compose --profile public up -d --build public-workspace
```

## Configuration and model support

For native Python or the default Compose service, copy [`.env.example`](.env.example) to `.env` and choose one option:

- **Server configuration:** set `MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_NAME` and `IMAGE_MODEL`. Replace the sample model names with values supported by your provider.
- **Browser configuration:** set `ALLOW_BROWSER_CHANNEL=true`, restart, then enter the endpoint, key and model for each text and image channel in Model settings.

After editing `.env`, restart Uvicorn or rerun the Compose startup command above. Front Loom supports OpenAI-compatible Chat Completions, Anthropic Messages, and Gemini text interfaces; image generation supports OpenAI Images and Gemini image output. Available capabilities depend on the provider and model.

Never commit real API keys, tokens, or secret-bearing environment files. Browser channel credentials are stored in that browser's site storage. Avoid saving them on shared devices.

## Security and limitations

- Front Loom does **not** include built-in user accounts or authentication. Protect any non-local deployment with an external access control such as a VPN, gateway, or authenticated reverse proxy.
- Restrict allowed project roots and container mounts to trusted, necessary directories. Enable write access only for trusted users and only to narrowly scoped paths.
- Source code is not uploaded wholesale, but selected source excerpts and project context may be sent to the model provider you configure. Review that provider's data policies before use.
- Model and image-generation requests may incur provider charges. Review generated output yourself.
- Proposed code changes require human review before application. A syntax check is not a substitute for building and testing the target project.
- The project must be accessible from the server or container running Front Loom; connecting a directory from the user's browser machine is not currently supported.

## Development

Install dependencies and run the test suite:

```sh
pip install -r requirements.txt
python3 -m unittest discover -s tests -v
```

Contributions are welcome. In pull requests, describe the change, how it was verified, and any security impact. Do not include credentials, private source code, or other sensitive information.

## License

Front Loom is released under the [MIT License](LICENSE). The built-in canvas viewport interaction includes Infinite Canvas source adapted under MIT; see the [upstream license copy](frontloom/static/licenses/infinite-canvas.txt).
