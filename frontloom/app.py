from __future__ import annotations

import base64
import io
import json
import os
import re
import secrets
import zipfile
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings


class Settings(BaseSettings):
    data_dir: Path = Path("./data")
    allowed_project_roots: str = "/workspace"
    model_base_url: str = "https://api.openai.com/v1"
    model_api_key: str = ""
    model_name: str = "gpt-4o-mini"
    image_model: str = "gpt-image-1"
    access_username: str = ""
    access_password: str = ""

    @property
    def roots(self) -> list[Path]:
        return [Path(item).expanduser().resolve() for item in self.allowed_project_roots.split(":") if item.strip()]


settings = Settings()
settings.data_dir.mkdir(parents=True, exist_ok=True)
app = FastAPI(title="Front Loom", version="0.1.0")


@app.middleware("http")
async def optional_basic_auth(request, call_next):
    if settings.access_username and settings.access_password:
        auth = request.headers.get("authorization", "")
        try:
            scheme, encoded = auth.split(" ", 1)
            username, password = base64.b64decode(encoded).decode().split(":", 1)
        except (ValueError, UnicodeDecodeError):
            username, password, scheme = "", "", ""
        valid = secrets.compare_digest(username, settings.access_username) and secrets.compare_digest(password, settings.access_password)
        if scheme.lower() != "basic" or not valid:
            from fastapi.responses import PlainTextResponse
            return PlainTextResponse("Authentication required", status_code=401, headers={"WWW-Authenticate": 'Basic realm="Front Loom"'})
    return await call_next(request)


app.mount("/static", StaticFiles(directory=Path(__file__).parent / "static"), name="static")

IGNORE_DIRS = {".git", "node_modules", ".venv", "venv", "dist", "build", ".next", "coverage", "__pycache__", ".cache"}
CODE_EXTENSIONS = {".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".html", ".css", ".scss", ".json", ".md", ".py"}


def projects_file() -> Path:
    return settings.data_dir / "projects.json"


def load_projects() -> dict[str, Any]:
    try:
        return json.loads(projects_file().read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def save_projects(data: dict[str, Any]) -> None:
    projects_file().parent.mkdir(parents=True, exist_ok=True)
    projects_file().write_text(json.dumps(data, ensure_ascii=False, indent=2))


def permitted_path(raw: str) -> Path:
    path = Path(raw).expanduser().resolve()
    if not path.is_dir() or not any(path == root or root in path.parents for root in settings.roots):
        raise HTTPException(400, "Project directory must be inside ALLOWED_PROJECT_ROOTS and exist.")
    return path


class ProjectInput(BaseModel):
    path: str
    name: str | None = None


class AnalyzeInput(BaseModel):
    project_id: str
    instructions: str = ""


class PageInput(BaseModel):
    project_id: str
    title: str = Field(min_length=1, max_length=120)
    path: str = ""
    description: str = ""


class GenerateInput(BaseModel):
    project_id: str
    page_id: str
    prompt: str = ""


async def chat(messages: list[dict[str, str]]) -> str:
    if not settings.model_api_key:
        raise HTTPException(503, "Configure MODEL_API_KEY and MODEL_NAME to enable AI features.")
    base = settings.model_base_url.rstrip("/")
    async with httpx.AsyncClient(timeout=180) as client:
        response = await client.post(f"{base}/chat/completions", headers={"Authorization": f"Bearer {settings.model_api_key}"}, json={"model": settings.model_name, "messages": messages, "temperature": 0.3})
    if response.is_error:
        raise HTTPException(502, f"Model provider returned {response.status_code}: {response.text[:500]}")
    return response.json()["choices"][0]["message"]["content"]


def project_record(project_id: str) -> dict[str, Any]:
    projects = load_projects()
    if project_id not in projects:
        raise HTTPException(404, "Project not found")
    return projects[project_id]


def project_path(project_id: str) -> Path:
    return permitted_path(project_record(project_id)["path"])


def inventory(root: Path) -> tuple[list[str], list[dict[str, str]]]:
    files: list[str] = []
    snippets: list[dict[str, str]] = []
    for current, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if d not in IGNORE_DIRS and not d.startswith(".")]
        for name in names:
            path = Path(current) / name
            rel = path.relative_to(root).as_posix()
            if path.suffix.lower() not in CODE_EXTENSIONS:
                continue
            files.append(rel)
            if len(snippets) < 80 and path.stat().st_size < 60_000:
                try:
                    text = path.read_text(errors="replace")
                    # Never transmit likely secret files or environment files.
                    if any(term in name.lower() for term in ("secret", "credential", ".env", "id_rsa")):
                        continue
                    snippets.append({"path": rel, "content": text[:5000]})
                except OSError:
                    pass
    return files[:5000], snippets


def store(project_id: str, record: dict[str, Any]) -> None:
    project = project_record(project_id)
    project.update(record)
    projects = load_projects()
    projects[project_id] = project
    save_projects(projects)


@app.get("/")
def home() -> FileResponse:
    return FileResponse(Path(__file__).parent / "static" / "index.html")


@app.get("/api/config")
def config() -> dict[str, Any]:
    return {"ai_configured": bool(settings.model_api_key), "roots": [str(p) for p in settings.roots]}


@app.get("/api/projects")
def list_projects() -> list[dict[str, Any]]:
    return [{"id": key, "name": value["name"], "path": value["path"], "pages": len(value.get("pages", []))} for key, value in load_projects().items()]


@app.post("/api/projects")
def add_project(payload: ProjectInput) -> dict[str, Any]:
    path = permitted_path(payload.path)
    projects = load_projects()
    existing = next((key for key, value in projects.items() if value["path"] == str(path)), None)
    project_id = existing or uuid4().hex[:12]
    projects[project_id] = projects.get(project_id, {"pages": [], "artifacts": []}) | {"name": payload.name or path.name, "path": str(path)}
    save_projects(projects)
    return {"id": project_id, **projects[project_id]}


@app.get("/api/projects/{project_id}")
def get_project(project_id: str) -> dict[str, Any]:
    project = project_record(project_id)
    return {"id": project_id, **project}


@app.post("/api/analyze")
async def analyze(payload: AnalyzeInput) -> dict[str, Any]:
    root = project_path(payload.project_id)
    files, snippets = inventory(root)
    tree = "\\n".join(files)
    result = await chat([
        {"role": "system", "content": "You are a frontend product analyst. Analyze only the supplied repository inventory and excerpts. Return valid JSON: {summary, pages:[{title,path,purpose,features,interactions,states,priority,confidence,evidence}], design_system:{...}}. Group routes into representative page types; do not enumerate every URL as a separate design. Do not invent unsupported functionality. Explain uncertainty. Exclude secrets."},
        {"role": "user", "content": f"Repository file list:\n{tree}\n\nSelected source excerpts (only these contents are being sent to the configured model provider):\n{json.dumps(snippets, ensure_ascii=False)}\n\nAdditional user instructions: {payload.instructions}"},
    ])
    try:
        data = json.loads(re.sub(r"^```(?:json)?\s*|\s*```$", "", result.strip(), flags=re.I))
    except json.JSONDecodeError:
        data = {"summary": result, "pages": [], "design_system": {}}
    project = project_record(payload.project_id)
    existing = {p.get("path"): p for p in project.get("pages", [])}
    for page in data.get("pages", []):
        item = {"id": uuid4().hex[:10], "document": "", "selected": False, **page}
        if item["path"] in existing:
            item["id"] = existing[item["path"]]["id"]
        existing[item["path"]] = item
    store(payload.project_id, {"analysis": data, "pages": list(existing.values())})
    return data


@app.post("/api/pages")
def add_page(payload: PageInput) -> dict[str, Any]:
    project = project_record(payload.project_id)
    pages = project.get("pages", [])
    page = {"id": uuid4().hex[:10], "title": payload.title, "path": payload.path, "purpose": payload.description, "features": [], "interactions": [], "states": [], "priority": "manual", "confidence": "user-defined", "selected": True, "document": ""}
    pages.append(page)
    store(payload.project_id, {"pages": pages})
    return page


@app.patch("/api/pages/{project_id}/{page_id}")
def update_page(project_id: str, page_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    project = project_record(project_id)
    page = next((p for p in project.get("pages", []) if p["id"] == page_id), None)
    if page is None:
        raise HTTPException(404, "Page not found")
    page.update({key: value for key, value in payload.items() if key in {"selected", "title", "document"}})
    store(project_id, {"pages": project["pages"]})
    return page


@app.post("/api/pages/{project_id}/{page_id}/document")
async def make_document(project_id: str, page_id: str) -> dict[str, str]:
    project = project_record(project_id)
    page = next((p for p in project.get("pages", []) if p["id"] == page_id), None)
    if page is None:
        raise HTTPException(404, "Page not found")
    content = await chat([
        {"role": "system", "content": "Write a concise implementation-neutral frontend page brief in Markdown, focused on purpose, information hierarchy, sections, interactions, states, responsive behavior and accessibility. Do not prescribe visual style. Mark assumptions."},
        {"role": "user", "content": json.dumps(page, ensure_ascii=False)},
    ])
    page["document"] = content
    store(project_id, {"pages": project["pages"]})
    return {"document": content}


@app.post("/api/design-directions/{project_id}")
async def design_directions(project_id: str) -> dict[str, str]:
    project_path(project_id)
    project = project_record(project_id)
    analysis = project.get("analysis", {})
    prompt = await chat([
        {"role": "system", "content": "Create an image-generation prompt for a frontend visual direction board, not a finished page. Specify cohesive palette, typography character, spacing, shape language, materials, component samples and mood. Avoid text-heavy mock copy. Return only the prompt."},
        {"role": "user", "content": json.dumps(analysis.get("design_system", {}), ensure_ascii=False)},
    ])
    store(project_id, {"direction_prompt": prompt})
    return {"prompt": prompt}


@app.post("/api/designs/generate")
async def generate_design(payload: GenerateInput) -> dict[str, Any]:
    project = project_record(payload.project_id)
    page = next((p for p in project.get("pages", []) if p["id"] == payload.page_id), None)
    if page is None:
        raise HTTPException(404, "Page not found")
    if not settings.model_api_key:
        raise HTTPException(503, "Configure MODEL_API_KEY to enable image generation.")
    direction = project.get("direction_prompt", "")
    user_prompt = payload.prompt.strip()
    prompt = "\\n\\n".join(part for part in [
        f"Design a frontend visual for {page.get('title')}: {page.get('purpose')}",
        f"Functional requirements:\\n{page.get('document', '')}",
        f"Shared visual direction (follow consistently):\\n{direction}",
        f"Page-specific art direction from user:\\n{user_prompt}" if user_prompt else "",
        "Produce one cohesive, implementation-oriented webpage mockup. Preserve the functional hierarchy; avoid adding unsupported features.",
    ] if part)
    base = settings.model_base_url.rstrip("/")
    async with httpx.AsyncClient(timeout=300) as client:
        response = await client.post(f"{base}/images/generations", headers={"Authorization": f"Bearer {settings.model_api_key}"}, json={"model": settings.image_model, "prompt": prompt, "size": "1536x1024"})
    if response.is_error:
        raise HTTPException(502, f"Image provider returned {response.status_code}: {response.text[:500]}")
    image_data = response.json()["data"][0]
    if "url" in image_data:
        async with httpx.AsyncClient(timeout=90) as client:
            image_response = await client.get(image_data["url"])
        image_response.raise_for_status()
        content = image_response.content
    elif "b64_json" in image_data:
        import base64
        content = base64.b64decode(image_data["b64_json"])
    else:
        raise HTTPException(502, "Image provider returned no image data")
    project_dir = settings.data_dir / "projects" / payload.project_id
    project_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{page['id']}-{secrets.token_hex(4)}.png"
    (project_dir / filename).write_bytes(content)
    artifact = {"id": uuid4().hex[:10], "page_id": page["id"], "filename": filename, "prompt": prompt, "approved": False}
    project.setdefault("artifacts", []).append(artifact)
    store(payload.project_id, {"artifacts": project["artifacts"]})
    return artifact | {"url": f"/api/artifacts/{payload.project_id}/{filename}"}


@app.post("/api/artifacts/{project_id}/{artifact_id}/approve")
def approve_artifact(project_id: str, artifact_id: str) -> dict[str, bool]:
    project = project_record(project_id)
    artifact = next((a for a in project.get("artifacts", []) if a["id"] == artifact_id), None)
    if not artifact:
        raise HTTPException(404, "Design not found")
    artifact["approved"] = True
    store(project_id, {"artifacts": project["artifacts"]})
    return {"approved": True}


@app.get("/api/artifacts/{project_id}/{filename}")
def artifact(project_id: str, filename: str) -> FileResponse:
    if not re.fullmatch(r"[a-f0-9]{12}", project_id) or not re.fullmatch(r"[a-zA-Z0-9_-]+\.png", filename):
        raise HTTPException(400, "Invalid filename")
    path = settings.data_dir / "projects" / project_id / filename
    if not path.is_file():
        raise HTTPException(404, "Design not found")
    return FileResponse(path, media_type="image/png")


@app.get("/api/export/{project_id}")
def export_project(project_id: str) -> StreamingResponse:
    project = project_record(project_id)
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        bundle.writestr("project.json", json.dumps(project, ensure_ascii=False, indent=2))
        for page in project.get("pages", []):
            document = page.get("document", "")
            if document:
                slug = re.sub(r"[^a-z0-9]+", "-", page.get("title", "page").lower()).strip("-") or page["id"]
                bundle.writestr(f"docs/{slug}.md", document)
        for artifact in project.get("artifacts", []):
            image = settings.data_dir / "projects" / project_id / artifact["filename"]
            if image.is_file():
                bundle.write(image, f"designs/{artifact['filename']}")
    archive.seek(0)
    return StreamingResponse(archive, media_type="application/zip", headers={"Content-Disposition": f'attachment; filename="frontloom-{project_id}.zip"'})
