# Front Loom

Front Loom is an open-source, self-hosted workspace for turning an existing frontend codebase into reviewed page briefs and a coherent visual design direction. It discovers representative page types, lets you choose what to design, and keeps prompts, generated images, and approval state together.

## Quick start

Requires Python 3.11+.

```sh
cd /root/code/f-design
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# Set ALLOWED_PROJECT_ROOTS to the parent directory containing your project.
uvicorn frontloom.app:app --host 127.0.0.1 --port 8080
```

Open `http://127.0.0.1:8080`. Connect a project directory under `ALLOWED_PROJECT_ROOTS`, analyze its structure, choose representative pages, draft a visual-direction prompt, and generate a design only when you choose to. Image generation and analysis use the configured OpenAI-compatible provider.

## Workflow

1. **Connect** a local directory on the server. The directory is accessed read-only by this app; it is not uploaded wholesale.
2. **Analyze** routes, source files, and components. The app excludes common dependency/build folders and likely secret/environment files. A limited selection of source excerpts is sent to the configured chat model. Review provider policies and configure the model you trust.
3. **Select** representative page types from the AI-generated inventory, or add a page manually. Analysis is a proposal, not authority; do not generate designs for every discovered route by default.
4. **Set direction** by drafting a reusable visual-direction prompt from the inferred design system. Use it in an image model or canvas of your choice.
5. **Design and approve** selected pages. Generated images are stored in the app data directory, versioned per page, and explicitly marked approved by you. Export Markdown briefs, a JSON project manifest, and design images together as a ZIP.

Front Loom does not currently integrate with Infinite Canvas/canvas.best. It generates prompts and stores visual outputs. External canvas import/export or API integration depends on capabilities and terms offered by those services; no such support is assumed.

## Configuration

Settings can be supplied as environment variables (or in `.env` in the working directory):

| Variable | Default | Purpose |
|---|---|---|
| `ALLOWED_PROJECT_ROOTS` | `/workspace` | Colon-separated allowlist of directories the app may access. Keep this narrow. |
| `DATA_DIR` | `./data` | Project metadata and generated images. Persist this directory. |
| `MODEL_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible API base URL. |
| `MODEL_API_KEY` | empty | API key used for text and image requests. |
| `MODEL_NAME` | `gpt-4o-mini` | Chat model used for analysis and briefs. |
| `IMAGE_MODEL` | `gpt-image-1` | Image generation model. |
| `ACCESS_USERNAME` / `ACCESS_PASSWORD` | empty | Optional built-in HTTP Basic Auth. Set both before public exposure; HTTPS is required. |

Chat requests use `/chat/completions`; image requests use `/images/generations`. Provider/model compatibility varies. Image generation is an explicit user action and may incur provider charges. Source excerpts sent to the provider are capped at 80 files and 5,000 characters per file; the file inventory is capped at 5,000 paths.

## Self-hosting

For a repository at `/root/code/web3alpha`, the included Compose config mounts only that project read-only at `/workspace/web3alpha`, with the allowlist narrowed to the same path. Edit those two paths if you intentionally want to connect other repositories.

```sh
cp .env.example .env
# Edit .env: ALLOWED_PROJECT_ROOTS=/workspace and set model credentials.
docker compose up -d --build
```

Put the service behind HTTPS before exposing it publicly. This initial release has optional HTTP Basic Auth but does not include user accounts or multi-tenant authorization; set both `ACCESS_USERNAME` and a strong `ACCESS_PASSWORD`, or protect it with an authenticated reverse proxy. Anyone with access can use its project and model features. Bind the service to localhost and restrict project roots. Never commit `.env` or expose an API key in browser code. Data is stored in `DATA_DIR`.

## Development

```sh
pip install -r requirements.txt
python -m unittest discover -s tests
```

## Current limitations

- This is a self-hosted, single-instance workspace, not a hosted multi-user SaaS.
- Project directories must be visible to the server/container and inside the configured allowlist. Browser-based local folder access and the local connector are future work.
- The model analysis is heuristic and can miss routes or misclassify pages; verify the proposed inventory before using it.
- Images are visual references, not implementation-ready UI code. Functional briefs capture behavior that a screenshot cannot show.
- No direct canvas.best/Infinite Canvas integration is implemented yet.

## License

MIT. See [LICENSE](LICENSE).
