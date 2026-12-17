"""Independent, network-isolated browser geometry check service."""
from __future__ import annotations

import asyncio
import base64
from urllib.parse import quote, urlsplit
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
    navigation: bool = False
    selectors: list[str] = Field(default_factory=list, max_length=16)
    widths: list[int] = Field(default_factory=list, max_length=12)
    capture: bool = False
    workspace: bool = False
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


STAGES = {'setup': 'setup', 'inventory': 'inventory', 'spec': 'spec', 'design': 'design',
          'design-review': 'review', 'implementation': 'write'}
DEMO = dict(id='demo', name='示例项目', path='/demo', writable=True, source={'readable': True},
            pages=[dict(id='home', title='首页', path='/', selected=True, purpose='展示项目概览',
                        evidence=[], document='首页概览', design_notes='')], artifacts=[],
            analysis=dict(scope='full', inventory_confirmed=True, confirmed_page_ids=['home']))


async def _route(route, origin, workspace):
    url = route.request.url
    if workspace and url.startswith('https://fonts.googleapis.com/css2?'):
        return await route.fulfill(body='', content_type='text/css')
    if not url.startswith(origin + '/') or route.request.method != 'GET':
        return await route.abort()
    path = urlsplit(url).path
    if workspace and path.startswith('/api/'):
        return await route.fulfill(json={'/api/projects': [DEMO], '/api/projects/demo': DEMO,
                                         '/api/config': {'ai_configured': False}}.get(path, {}))
    if workspace and path.startswith('/static/'):
        return await route.continue_(url=origin + url[len(origin + '/static'):])
    await route.continue_()


async def _inspect_page(page, url: str, width: int, height: int, stage='') -> dict[str, Any]:
    await page.set_viewport_size({"width": width, "height": height})
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append("page_error"))
    if stage and stage != 'home':
        await page.add_init_script("localStorage.setItem('frontloom-last-project','demo')")
    page.on('response', lambda res: errors.append('missing_resource') if res.status >= 400 and
            res.request.resource_type in ('document', 'image', 'stylesheet', 'script', 'font') else None)
    page.on('requestfailed', lambda req: errors.append('missing_resource') if
            req.resource_type in ('document', 'image', 'stylesheet', 'script', 'font') else None)
    await page.goto(url, wait_until="networkidle", timeout=12_000)
    await page.evaluate('document.fonts.ready.then(()=>true)')
    if stage == 'home':
        await page.wait_for_selector('body[data-workspace-stage="setup"][data-project-connected="false"]', timeout=2500)
    elif stage:
        await page.wait_for_selector(f'body[data-workspace-stage="{stage}"][data-project-connected="true"]', timeout=2500)
    if page.url != url:
        raise ValueError('入口发生跳转')
    await page.wait_for_timeout(100)
    result = await page.evaluate("""() => {
      const vw = document.documentElement.clientWidth || innerWidth;
      const vh = document.documentElement.clientHeight || innerHeight;
      const visible = el => { const r=el.getBoundingClientRect(), s=getComputedStyle(el);
        return el.checkVisibility({opacityProperty:true,visibilityProperty:true}) && r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden' && Number(s.opacity)>0; };
      const stageMain = document.querySelector('body[data-workspace-stage="inventory"] #pagesPanel .briefs-main,body[data-workspace-stage="spec"] #pagesPanel .briefs-main');
      const primary = (stageMain && visible(stageMain) ? stageMain : null) || [...document.querySelectorAll('main,[role=main],article,#app,#root,#pagesPanel,#designPanel,#implementation')].filter(visible)
        .sort((a,b)=>b.getBoundingClientRect().width*b.getBoundingClientRect().height-a.getBoundingClientRect().width*a.getBoundingClientRect().height)[0];
      const r = primary?.getBoundingClientRect();
      const parent = primary?.parentElement;
      const parentStyle = parent ? getComputedStyle(parent) : null;
      const gridColumns = parentStyle?.display.includes('grid') ? parentStyle.gridTemplateColumns : '';
      const hasText = !!(primary?.innerText || '').trim();
      const controls = [...document.querySelectorAll('button,a[href],input,select,textarea,[role=button]')].filter(visible);
      // 只记录异常元素和近邻容器的短标识，不传正文、属性值或整棵 DOM。
      const anchors=new Set();
      function locate(el){
        for(let depth=0; el && depth<3 && anchors.size<16; depth++,el=el.parentElement){
          for(const name of ['#'+el.id,...Array.from(el.classList).slice(0,4).map(c=>'.'+c)]){
            if(anchors.size<16 && /^[.#][a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(name)) anchors.add(name);
          }
        }
      }
      const narrowText=[];
      const walker=document.createTreeWalker(primary || document.body, NodeFilter.SHOW_TEXT);
      while(walker.nextNode()){
        const node=walker.currentNode, value=(node.nodeValue||'').trim();
        if(value.length<6 || !node.parentElement.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
           node.parentElement.closest('details:not([open])') && !node.parentElement.closest('summary')) continue;
        const range=document.createRange(); range.selectNodeContents(node);
        const rects=[...range.getClientRects()];
        const font=parseFloat(getComputedStyle(node.parentElement).fontSize)||16;
        if(rects.some(box=>box.width<font*1.45 && box.height>font*4) ||
            (rects.length>=6 && rects.every(box=>box.width<font*1.45) &&
             node.parentElement.getBoundingClientRect().height>font*4)) { narrowText.push(value.slice(0,40)); locate(node.parentElement); }
      }
      const collapsed=[...(primary || document.body).querySelectorAll('section,article,form,[role=region]')]
        .filter(el=>visible(el) && (el.getBoundingClientRect().width<2 || el.getBoundingClientRect().height<2))
        .slice(0,8).map(el=>{ locate(el); return el.tagName.toLowerCase(); });
      const blocked=[];
      for(const el of controls){ const b=el.getBoundingClientRect();
        if(el.matches(':disabled') || el.closest('[inert]') || b.bottom<=0||b.top>=vh||b.right<=0||b.left>=vw) continue;
        let left=Math.max(0,b.left), right=Math.min(vw,b.right), top=Math.max(0,b.top), bottom=Math.min(vh,b.bottom);
        for(let parent=el.parentElement;parent;parent=parent.parentElement){
          const style=getComputedStyle(parent), box=parent.getBoundingClientRect();
          if(style.overflowX!=='visible'){left=Math.max(left,box.left);right=Math.min(right,box.right);}
          if(style.overflowY!=='visible'){top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom);}
        }
        if(right<=left || bottom<=top) continue;
        const x=(left+right)/2, y=(top+bottom)/2;
        const hit=document.elementFromPoint(x,y);
        if(hit && hit!==el && !el.contains(hit)) {
          blocked.push((el.innerText||el.getAttribute('aria-label')||el.tagName).slice(0,60));
          locate(el); locate(hit);
        }
      }
      const available = parent?.getBoundingClientRect();
      const narrow=!!(r && hasText && ((r.width < vw*.35 && (vw-r.right) > vw*.35 && r.left < vw*.1) ||
        (primary===stageMain && r.width<available.width*.35 && available.right-r.right>available.width*.35 &&
          ![...parent.children].some(el=>el!==primary && visible(el) && el.getBoundingClientRect().left>=r.right))));
      const overflow=document.documentElement.scrollWidth > vw+2 || document.body.scrollWidth > vw+2;
      if(narrow) locate(primary);
      if(overflow){
        for(const el of document.body.querySelectorAll('*')){
          if(anchors.size>=16) break;
          if(el.getBoundingClientRect().right>vw+2 && visible(el)) locate(el);
        }
      }
      if(!anchors.size) locate(primary);
      const visibleText=(document.body.innerText||'').trim();
      return {viewport:{width:vw,height:vh}, title:document.title, bodyTextLength:visibleText.length,
        primary: r ? {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)} : null,
        controls:controls.length, regions:document.querySelectorAll('main,section,article,aside,nav').length,
        repairAnchors:[...anchors], gridColumns, horizontalOverflow:overflow, narrowPrimary:narrow, narrowText:narrowText.slice(0,8), collapsedElements:collapsed,
        blockedControls:blocked.slice(0,12), emptyPage:visibleText.length===0, pageWidth:document.documentElement.scrollWidth};
    }""")
    result['pageErrors'] = errors
    return result


async def _probe(page, selectors, url, navigation=False):
    # Isolated Playwright actions, never DOM.click(): disabled/covered buttons must fail.
    async def snapshot():
        state = await page.evaluate("""([selectors, navigation]) => {
          const visible = el => el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
            el.getBoundingClientRect().width>0 && el.getBoundingClientRect().height>0;
          const rail = navigation && document.querySelector(selectors[0]);
          const root = rail && document.querySelector(selectors[0].match(/^#[\\w-]+/)[0]);
          const toggles = root ? [...root.querySelectorAll('button[aria-expanded][aria-controls]')]
            .filter(el => visible(el) && document.getElementById(el.getAttribute('aria-controls'))?.matches('nav,[role=navigation]')) : [];
          if (toggles.length > 1) throw Error('ambiguous navigation controls');
          const controls = [...document.querySelectorAll('button,input,select,textarea,a[href],[role=button]')]
            .filter(visible).filter(el => !(rail && rail.contains(el) && el.matches('a[href]')) && !toggles.includes(el))
            .map(el=>[el.tagName,el.id,el.name,el.disabled,el.tabIndex,
              ...(navigation ? [getComputedStyle(el).pointerEvents,!!el.closest('[inert],[aria-hidden=true]')] : [])]);
          const hits = (navigation ? [] : selectors).map(s=>[...document.querySelectorAll(s)].map(el=>{
            if (!el.matches('span,small,p') || el.childElementCount || el.closest('button,a,[role],[tabindex]') ||
                [...el.attributes].some(a=>!['class','data-en','aria-hidden'].includes(a.name)) ||
                !['sourceStart','scratchStart'].every(id=>el.parentElement.querySelector(':scope > button#'+id)))
              throw Error('unknown target');
            const style=getComputedStyle(el);
            return [visible(el),style.display==='none',style.visibility==='hidden'];
          }));
          const options=document.querySelector('#sourceStart')?.parentElement;
          const alternative=options && [...options.children].some(el=>{
            if (!el.matches('span,small,p') || !visible(el) || !el.textContent.trim() ||
                el.closest('[aria-hidden=true],[inert]')) return false;
            const box=el.getBoundingClientRect();
            if (box.width<8 || box.height<8 || box.left<0 || box.right>innerWidth) return false;
            el.scrollIntoView({block:'nearest'});
            const r=el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
          });
          return {hits,controls,alternative:!!alternative,overflow:document.documentElement.scrollWidth>innerWidth+2,
            ...(navigation ? {toggle: toggles[0]?.getAttribute('aria-controls') || null} : {})};
        }""", [selectors, navigation])
        if navigation:
            if __package__:
                from .navigation import _navigation
            else:
                from navigation import _navigation
            selector, = selectors
            state['navigation'] = await _navigation(page, selector, url)
        return state

    states = [await snapshot()]
    if await page.locator('#sourceStart').is_visible():
        form = page.locator('#scratchDesignForm')
        if await form.is_visible():
            raise ValueError('unexpected initial panel')
        for keyboard in (False, True):
            for opening in (True, False):
                button = page.locator('#scratchStart' if opening else '#sourceStart')
                if (not (await button.inner_text()).strip() or
                        await button.evaluate('el=>el.tabIndex<0 || !!el.closest("[aria-hidden=true],[inert]")')):
                    raise ValueError('missing action')
                if keyboard:
                    await button.focus(timeout=1200)
                    await page.keyboard.press('Enter')
                else:
                    await button.click(timeout=1500)
                field = page.locator('#scratchTitle' if opening else '#projectPath')
                await field.click(trial=True, timeout=1200)
                if (page.url != url or await form.is_visible() != opening or
                        not await field.evaluate('el=>document.activeElement===el && !el.readOnly') or
                        await page.locator('#scratchStart').get_attribute('aria-expanded') != str(opening).lower() or
                        await page.locator('#sourceStart').get_attribute('aria-pressed') != str(not opening).lower()):
                    raise ValueError('unreachable interaction')
                states.append(await snapshot())
    return states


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
    if any(e.partition('#')[0] not in files or not e.partition('#')[0].endswith('.html')
           or ('#' in e and (not payload.workspace or e.split('#', 1)[1] not in STAGES)) for e in entries):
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
            image_bytes = 0
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    headless=True, chromium_sandbox=True,
                    args=["--disable-background-networking", "--disable-extensions", "--disable-sync"],
                )
                try:
                    for entry in entries:
                        for width, height in (*VIEWPORTS, *((w, 812 if w == 375 else 900) for w in payload.widths if 320 <= w <= 1600)):
                            remaining = MAX_REQUEST_SECONDS - (time.monotonic() - started)
                            if remaining <= 0:
                                raise asyncio.TimeoutError()
                            context = await browser.new_context(viewport={"width": width, "height": height}, service_workers="block", accept_downloads=False)
                            origin = f'http://127.0.0.1:{port}'
                            await context.route('**/*', lambda route: _route(route, origin, payload.workspace))
                            page = await context.new_page()
                            path, _, fragment = entry.partition('#')
                            url = origin + '/' + quote(path) + ('#' + fragment if fragment else '')
                            stage = STAGES.get(fragment, 'home') if payload.workspace else ''
                            result = await asyncio.wait_for(_inspect_page(page, url, width, height, stage), timeout=min(15, remaining))
                            result['viewport'] = dict(width=width, height=height)
                            if payload.capture:
                                png = await page.screenshot(animations='disabled', timeout=4000)
                                image_bytes += len(png)
                                if image_bytes > 12_000_000:
                                    raise HTTPException(413, '截图总量超限。')
                                result['png'] = base64.b64encode(png).decode('ascii')
                            if payload.selectors:
                                page.set_default_timeout(1500)
                                result['states'] = await asyncio.wait_for(
                                    _probe(page, payload.selectors, url, payload.navigation),
                                    min(remaining, 20 if payload.navigation else 8))
                            if time.monotonic() - started > MAX_REQUEST_SECONDS:
                                raise asyncio.TimeoutError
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
            raise HTTPException(503, '浏览器体检暂不可用，未放行写回或发布。') from exc
        finally:
            if runner:
                await runner.cleanup()
            shutil.rmtree(directory, ignore_errors=True)
