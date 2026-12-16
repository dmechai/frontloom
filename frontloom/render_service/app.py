"""Independent, network-isolated browser geometry check service."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path, PurePosixPath
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
from playwright.async_api import async_playwright

MAX_FILES = 128
MAX_FILE_BYTES = 2_000_000
MAX_TOTAL_BYTES = 8_000_000
MAX_REQUEST_SECONDS = 75
VIEWPORTS = ((1440, 900), (390, 844), (1023, 900), (1024, 900), (1025, 900))
WORK_ROOT = Path(os.environ.get("RENDER_WORK_ROOT", "/tmp/frontloom-render"))
TOKEN = os.environ.get("RENDER_SERVICE_TOKEN", "")
SLOTS = asyncio.Semaphore(1)


class CheckRequest(BaseModel):
    files: dict[str, str] = Field(min_length=1, max_length=MAX_FILES)
    entries: list[str] = Field(min_length=1, max_length=32)
    candidate_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


def _safe_files(files: dict[str, str]) -> dict[str, str]:
    safe: dict[str, str] = {}
    total = 0
    for raw_name, text in files.items():
        path = PurePosixPath(raw_name)
        if (path.is_absolute() or not path.parts or any(part in (".", "..") or part.startswith(".") for part in path.parts)
                or "\\" in raw_name or len(path.parts) > 12 or path.suffix.lower() not in {".html", ".css", ".js", ".mjs", ".json", ".xml", ".txt", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".woff", ".woff2", ".ttf"}):
            raise HTTPException(422, "候选包含不支持或不安全的文件路径。")
        if not isinstance(text, str):
            raise HTTPException(422, "候选文件必须是 UTF-8 文本。")
        size = len(text.encode("utf-8"))
        total += size
        if size > MAX_FILE_BYTES or total > MAX_TOTAL_BYTES:
            raise HTTPException(413, "候选文件超出浏览器体检大小限制。")
        safe[raw_name] = text
    for entry in safe:
        if entry.endswith(".html") and "\\" not in entry:
            continue
    return safe


async def _inspect_page(page, url: str, width: int, height: int) -> dict[str, Any]:
    await page.set_viewport_size({"width": width, "height": height})
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append("page_error"))
    await page.goto(url, wait_until="networkidle", timeout=12_000)
    await page.wait_for_timeout(100)
    return await page.evaluate("""() => {
      const vw = document.documentElement.clientWidth || innerWidth;
      const vh = document.documentElement.clientHeight || innerHeight;
      const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el);
        return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden' && Number(s.opacity)>0; };
      const primary = [...document.querySelectorAll('main,[role=main],article,#app,#root')].filter(visible)
        .sort((a,b)=>b.getBoundingClientRect().width*b.getBoundingClientRect().height-a.getBoundingClientRect().width*a.getBoundingClientRect().height)[0];
      const r = primary?.getBoundingClientRect();
      const parent = primary?.parentElement;
      const parentStyle = parent ? getComputedStyle(parent) : null;
      const gridColumns = parentStyle?.display.includes('grid') ? parentStyle.gridTemplateColumns : '';
      const hasText = !!(primary?.innerText || '').trim();
      const controls = [...document.querySelectorAll('button,a[href],input,select,textarea,[role=button]')].filter(visible);
      const narrowText=[];
      const walker=document.createTreeWalker(primary || document.body, NodeFilter.SHOW_TEXT);
      while(walker.nextNode()){
        const node=walker.currentNode, value=(node.nodeValue||'').trim();
        if(value.length<6) continue;
        const range=document.createRange(); range.selectNodeContents(node);
        const rects=[...range.getClientRects()];
        const font=parseFloat(getComputedStyle(node.parentElement).fontSize)||16;
        if(rects.some(box=>box.width<font*1.45 && box.height>font*4)) narrowText.push(value.slice(0,40));
      }
      const collapsed=[...(primary || document.body).querySelectorAll('section,article,form,[role=region]')]
        .filter(el=>visible(el) && (el.getBoundingClientRect().width<2 || el.getBoundingClientRect().height<2))
        .map(el=>el.tagName.toLowerCase()).slice(0,8);
      const blocked=[];
      for(const el of controls){ const b=el.getBoundingClientRect();
        if(b.bottom<=0||b.top>=vh||b.right<=0||b.left>=vw) continue;
        const x=Math.max(0,Math.min(vw-1,b.left+b.width/2)), y=Math.max(0,Math.min(vh-1,b.top+b.height/2));
        const hit=document.elementFromPoint(x,y);
        if(hit && hit!==el && !el.contains(hit)) blocked.push((el.innerText||el.getAttribute('aria-label')||el.tagName).slice(0,60));
      }
      const narrow=!!(r && r.width < vw*.35 && hasText && (vw-r.right) > vw*.35 && r.left < vw*.1);
      const overflow=document.documentElement.scrollWidth > vw+2 || document.body.scrollWidth > vw+2;
      const visibleText=(document.body.innerText||'').trim();
      return {viewport:{width:vw,height:vh}, title:document.title, bodyTextLength:visibleText.length,
        primary: r ? {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)} : null,
        gridColumns, horizontalOverflow:overflow, narrowPrimary:narrow, narrowText:narrowText.slice(0,8), collapsedElements:collapsed,
        blockedControls:blocked.slice(0,12), emptyPage:visibleText.length===0, pageWidth:document.documentElement.scrollWidth};
    }""") | {"pageErrors": errors}


async def _serve(directory: Path):
    from aiohttp import web
    async def file_response(request):
        raw = request.match_info.get("path", "") or "index.html"
        path = (directory / raw).resolve()
        if not path.is_relative_to(directory) or not path.is_file():
            raise web.HTTPNotFound()
        suffix = path.suffix.lower()
        content_type = {".html":"text/html", ".css":"text/css", ".js":"text/javascript", ".mjs":"text/javascript",
                        ".svg":"image/svg+xml", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg",
                        ".webp":"image/webp", ".woff":"font/woff", ".woff2":"font/woff2", ".ttf":"font/ttf"}.get(suffix, "application/octet-stream")
        return web.Response(body=path.read_bytes(), content_type=content_type.split(";")[0])
    app = web.Application()
    app.router.add_route("GET", "/{path:.*}", file_response)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    return runner, port


def _auth(authorization: str | None):
    if TOKEN and authorization != f"Bearer {TOKEN}":
        raise HTTPException(401, "渲染体检服务鉴权失败。")


def _probe_directories():
    for directory in (WORK_ROOT, Path(os.getenv("TMPDIR") or "/tmp")):
        with tempfile.NamedTemporaryFile(dir=directory) as probe:
            probe.write(b"ok")
            probe.flush()


@asynccontextmanager
async def lifespan(_: FastAPI):
    WORK_ROOT.mkdir(parents=True, exist_ok=True)
    _probe_directories()
    yield


app = FastAPI(title="Front Loom isolated render check", docs_url=None, redoc_url=None, lifespan=lifespan)


@app.get("/health")
@app.get("/healthz")
async def healthz():
    try:
        _probe_directories()
    except OSError as exc:
        raise HTTPException(503, "渲染工作目录或临时目录不可写。") from exc
    return {"status": "ok", "capacity": 1, "browser": "chromium"}


@app.post("/v1/check")
async def check(payload: CheckRequest, authorization: str | None = Header(default=None)):
    _auth(authorization)
    files = _safe_files(payload.files)
    entries = payload.entries
    if any(e not in files or not e.endswith(".html") for e in entries):
        raise HTTPException(422, "体检入口必须是候选中的 HTML 文件。")
    digest = hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if digest != payload.candidate_sha256:
        raise HTTPException(409, "候选版本摘要不匹配。")
    async with SLOTS:
        directory = WORK_ROOT / uuid4().hex
        directory.mkdir(mode=0o700)
        runner = None
        started = time.monotonic()
        try:
            for name, text in files.items():
                target = directory / name
                target.parent.mkdir(parents=True, exist_ok=True)
                data = text.encode("utf-8")
                if target.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".woff", ".woff2", ".ttf"}:
                    if not text.startswith("base64:"):
                        raise HTTPException(422, "二进制静态资源编码无效。")
                    data = base64.b64decode(text[7:], validate=True)
                target.write_bytes(data)
            runner, port = await _serve(directory)
            results = []
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    headless=True, chromium_sandbox=True,
                    args=["--disable-background-networking", "--disable-extensions", "--disable-sync"],
                )
                try:
                    for entry in entries:
                        for width, height in VIEWPORTS:
                            remaining = MAX_REQUEST_SECONDS - (time.monotonic() - started)
                            if remaining <= 0:
                                raise asyncio.TimeoutError()
                            context = await browser.new_context(viewport={"width": width, "height": height}, service_workers="block", accept_downloads=False)
                            await context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(f"http://127.0.0.1:{port}/") else route.abort())
                            page = await context.new_page()
                            result = await asyncio.wait_for(_inspect_page(page, f"http://127.0.0.1:{port}/{entry}", width, height), timeout=min(15, remaining))
                            result.update(entry=entry)
                            results.append(result)
                            await context.close()
                finally:
                    await browser.close()
            issues = []
            for result in results:
                if result["emptyPage"]: issues.append({"kind":"empty_page", "entry":result["entry"], "viewport":result["viewport"]})
                if result["horizontalOverflow"]: issues.append({"kind":"horizontal_overflow", "entry":result["entry"], "viewport":result["viewport"]})
                if result["narrowPrimary"]: issues.append({"kind":"narrow_primary", "entry":result["entry"], "viewport":result["viewport"], "geometry":result["primary"]})
                if result["narrowText"]: issues.append({"kind":"single_character_column", "entry":result["entry"], "viewport":result["viewport"]})
                if result["collapsedElements"]: issues.append({"kind":"collapsed_content", "entry":result["entry"], "viewport":result["viewport"]})
                if result["blockedControls"]: issues.append({"kind":"blocked_controls", "entry":result["entry"], "viewport":result["viewport"], "controls":result["blockedControls"]})
                if result["pageErrors"]: issues.append({"kind":"page_error", "entry":result["entry"], "viewport":result["viewport"]})
            return {"candidate_sha256":digest, "status":"blocked" if issues else "passed", "checked":results, "issues":issues,
                    "elapsed_ms":round((time.monotonic()-started)*1000)}
        except asyncio.TimeoutError as exc:
            raise HTTPException(504, "页面在体检时超时，未放行写回或发布。") from exc
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(503, f"浏览器体检暂不可用（{type(exc).__name__}），未放行写回或发布。") from exc
        finally:
            if runner:
                await runner.cleanup()
            shutil.rmtree(directory, ignore_errors=True)
