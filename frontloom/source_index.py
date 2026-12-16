"""源码结构索引。索引不存源码；只有由准入清单确认的路径才可以回读。"""
from __future__ import annotations

import fnmatch
import json
import os
import posixpath
import re
from collections import defaultdict, deque
from dataclasses import dataclass, field
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
from urllib.parse import unquote
from uuid import uuid4

IGNORE_DIRS = {".git", "node_modules", ".venv", "venv", "dist", "build", ".next", "coverage", "__pycache__", ".cache", "vendor", "assets"}
LOCK_FILES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "composer.lock", "Gemfile.lock"}
from . import route_evidence

MAX_RESOURCE_BYTES = 2 * 1024 * 1024
MAX_FIRST_LINE_BYTES = 1000
CODE_EXTENSIONS = {".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".html", ".css", ".scss", ".json", ".md", ".py"}
SCRIPT = {".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte"}
STYLE = {".css", ".scss"}
VERSION = 18
INVENTORY_STRATEGY_VERSION = "inventory-v2"

# 旧版工作区导航没有别名标记，这几个入口由同一工作区的 hashchange 分派到已有阶段。
LEGACY_WORKSPACE_ALIASES = {
    "#projectHistory": "#setup",
    "#project": "#setup", "#briefs": "#inventory", "#design-review": "#design", "#implementationReview": "#implementation",
}


def source_paths(root, *, exclude=None, probe=False, excluded=None, metadata_only=False):
    for current, dirs, names in os.walk(root):
        base = Path(current)
        if excluded is not None:
            excluded.update((base / d).relative_to(root).as_posix() for d in dirs
                            if d in IGNORE_DIRS and not (base / d).is_symlink())
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in IGNORE_DIRS
                         and not (base / d).is_symlink() and base / d != exclude)
        for name in sorted(names):
            path = base / name
            if (name.startswith(".") or path.is_symlink() or not path.is_file()
                    or any(term in name.lower() for term in ("secret", "credential", ".env", "id_rsa"))):
                continue
            relative = path.relative_to(root).as_posix()
            if name in LOCK_FILES:
                if excluded is not None:
                    excluded.add(relative)
                continue
            suffix = path.suffix.lower()
            if suffix not in CODE_EXTENSIONS or (probe and suffix in {".md", ".json"}):
                continue
            if metadata_only:
                yield relative
                continue
            try:
                if suffix in SCRIPT | STYLE and path.stat().st_size > MAX_RESOURCE_BYTES:
                    if excluded is not None:
                        excluded.add(relative)
                    continue
                with path.open("rb") as source:
                    first_line = source.readline(MAX_FIRST_LINE_BYTES + 2)
                if len(first_line.removesuffix(b"\r\n").removesuffix(b"\n")) > MAX_FIRST_LINE_BYTES:
                    if excluded is not None:
                        excluded.add(relative)
                    continue
            except OSError:
                # 保留索引对不可读取文件的现有报错行为。
                pass
            yield relative


def read_bytes(root, name):
    path = root / name
    if not path.is_relative_to(root) or path.resolve(strict=True) != path or not path.is_file():
        raise OSError("路径不再是索引中的普通文件")
    return path.read_bytes()


def save_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{uuid4().hex}.tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def load_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def distinct(values):
    return list(dict.fromkeys(values))


def route(value):
    """只规范化路径部分；哈希路由、面板大小写及查询串保持不变。"""
    base, sep, fragment = value.strip().partition("#")
    path, query, search = base.partition("?")
    path = posixpath.normpath("/" + path.lstrip("/"))
    return path + query + search + sep + fragment


def address(path, panel=""):
    return route(path) + ("#" + panel if panel and not path.endswith("#" + panel) else "")


def file_route(name):
    p = PurePosixPath(name)
    parts = list(p.parts)
    if p.suffix.lower() == ".html":
        prefix = next((i + 1 for i in reversed(range(len(parts)-1)) if parts[i] in {"static", "public", "templates"}), 0)
        tail = "/".join(parts[prefix:])
        return route(tail.removesuffix("index.html") if p.name == "index.html" else tail)
    if p.suffix.lower() not in SCRIPT or p.stem in {"layout", "+layout", "_layout", "_app", "_document"}:
        return ""
    roots = [i for i, d in enumerate(parts[:-1]) if d in {"pages", "views", "routes", "app"}]
    if not roots:
        return ""
    start = roots[-1]
    if parts[start] == "app" and p.stem not in {"page", "+page"}:
        return ""
    tail = [part for part in parts[start+1:-1] if not part.startswith("(")]
    if p.stem not in {"page", "+page", "index"}:
        tail.append(re.sub(r"(?:Page|View)$", "", p.stem) or p.stem)
    return route("/".join(tail))


@dataclass
class StepLink:
    href: str
    current: bool
    label: str
    text: list[str] = field(default_factory=list)


@dataclass
class StepNavigation:
    legacy_workspace: bool
    links: list[StepLink] = field(default_factory=list)


class Markup(HTMLParser):
    void = set("area base br col embed hr img input link meta param source track wbr".split())

    def __init__(self, text):
        super().__init__(convert_charrefs=True)
        self.source = text
        self.lines = [0] + [m.end() for m in re.finditer('\n', text)]
        self.nodes = []
        self.open_nodes = []
        self.anchors = []
        self.default = ''
        self.stack = []
        self.headings, self.panels, self.links, self.refs = [], {}, [], []
        self.ids, self.handlers, self.inline = [], [], []
        self.hash_routes = {}
        self.hash_aliases = {}
        self.home_label = self.home_region = ''
        self.subviews = {}
        self.subview_parents = {}
        self.notes = []
        self.step_navigation = []
        self.panel_scopes = {}
        self.panel_in_main = {}
        self.panel_label_refs = {}
        self.id_label_refs = {}
        self.id_aria_labels = {}
        self.id_text = defaultdict(list)
        self.label_stack = []
        self.control_stack = []
        self.control_labels = defaultdict(list)
        self.route_controls = {}
        self.ref_scopes = defaultdict(set)
        self.title = ""
        self.main = False

    def handle_starttag(self, tag, attrs):
        a = dict((key, val or "") for key, val in attrs)
        identifier = a.get("id", "")
        line, col = self.getpos()
        start = self.lines[line-1] + col
        node = [start, start + len(self.get_starttag_text()), tag, identifier, a.get('class', '').split()]
        self.nodes.append(node)
        if a.get('data-inventory-home'):
            self.home_label = a['data-inventory-home']
            self.home_region = a.get('data-inventory-home-region', '')
        if identifier:
            if a.get('data-inventory-parent'):
                self.subview_parents[identifier] = a['data-inventory-parent']
            if tag == 'dialog' or a.get('role') in ('dialog', 'alertdialog') or 'popover' in a:
                self.subviews[identifier] = 'dialog'
            elif 'data-inventory-state' in a or a.get('role') == 'alert':
                self.subviews[identifier] = 'state'
            elif tag in ('details', 'aside', 'summary') or a.get('role') == 'note':
                self.notes.append(identifier)
        if a.get('data-default-route'):
            self.default = a['data-default-route']
        panel = a.get("data-panel-id") or a.get("panelid") or (
            identifier if (a.get("role") == "tabpanel" or "data-panel" in a or
                           (tag in {"section", "main", "article", "div"} and identifier.lower().endswith("panel"))) else "")
        if identifier:
            self.ids.append(identifier)
            self.id_text.setdefault(identifier, [])
            if a.get("aria-labelledby"):
                self.id_label_refs[identifier] = a["aria-labelledby"].split()
            if a.get("aria-label"):
                self.id_aria_labels[identifier] = a["aria-label"].strip()
        if panel and a.get("aria-labelledby"):
            self.panel_label_refs[panel] = a.get("aria-labelledby", "").split()
        scope = next((p for _, p, _, _ in self.stack if p), panel)
        if panel:
            self.panels.setdefault(panel, a.get("aria-label", ""))
            self.panel_scopes[panel] = scope
            self.panel_in_main[panel] = self.panel_in_main.get(panel, True) and (
                tag != "main" and a.get("role") != "main" and
                any(parent == "main" or role == "main" for parent, _, role, _ in self.stack))
        if tag == "main" or a.get("role") == "main":
            self.main = True
        href = a.get("href", "") or a.get("to", "") or a.get("routerlink", "")
        entry = None
        if tag == "nav" or a.get("role") == "navigation":
            entry = StepNavigation(identifier == "workspaceStages" and "workspace-stages" in a.get("class", "").split())
            self.step_navigation.append(entry)
        if tag in {"a", "router-link", "navlink"} and re.fullmatch(r"#[\w/-]+", href):
            label = a.get("data-inventory-route", "").strip()
            if a.get("aria-controls"):
                self.route_controls[href] = a["aria-controls"].split()
            if label or href.startswith("#/"):
                self.hash_routes[href] = label or self.hash_routes.get(href, '')
            else:
                canonical = a.get("data-inventory-alias-for", "").strip()
                if canonical != href and re.fullmatch(r"#[\w/-]+", canonical):
                    self.hash_aliases[href] = canonical
            nav = next((item for _, _, _, item in reversed(self.stack) if isinstance(item, StepNavigation)), None)
            current = a.get('aria-current')
            entry = StepLink(href, current == 'step' or bool(nav and nav.legacy_workspace and current == 'location'),
                             a.get('aria-label', '').strip())
            self.anchors.append((entry, a.get('aria-labelledby', '').split()))
            if nav is not None:
                nav.links.append(entry)
        if tag in {"a", "router-link", "link", "navlink"} and href and not external(href):
            if tag == "link" and ("stylesheet" in a.get("rel", "") or PurePosixPath(href.split("?")[0]).suffix in STYLE):
                self.add_ref(href, scope)
            elif tag != "link" or "to" in a:
                self.links.append(href)
        if tag == "script" and a.get("src") and not external(a["src"]):
            self.add_ref(a["src"], scope)
        for attr, value in attrs:
            if attr.startswith("on") and value:
                self.handlers.extend(re.findall(r"\b([\w$]+)\s*\(", value))
        if tag not in self.void:
            self.open_nodes.append(node)
            self.stack.append((tag, panel, a.get("role", ""), entry))
            self.label_stack.append((tag, identifier))
            self.control_stack.append((tag, a.get("aria-controls", "").split()))

    def collect_step_routes(self):
        for nav in self.step_navigation:
            if not any(link.current for link in nav.links):
                continue
            # 普通目录的 location 不提供路由证据；旧版工作区的阶段导航曾用它代替 step。
            for link in nav.links:
                if link.href.lower().endswith("panel") or link.href in self.hash_aliases:
                    continue
                self.hash_routes.setdefault(link.href, '')
            if nav.legacy_workspace:
                targets = {link.href for link in nav.links} & self.hash_routes.keys()
                for alias, canonical in LEGACY_WORKSPACE_ALIASES.items():
                    # 旧书签仍能定位内容区，即使工作台不再提供对应的隐藏链接。
                    if canonical in targets and alias not in targets and (alias in self.links or alias[1:] in self.ids):
                        self.hash_aliases.setdefault(alias, canonical)

    def add_ref(self, ref, scope):
        self.refs.append(ref)
        self.ref_scopes[ref].add(scope)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for i in range(len(self.stack)-1, -1, -1):
            if self.stack[i][0] == tag:
                line, col = self.getpos()
                end = self.source.find('>', self.lines[line-1] + col) + 1
                for node in self.open_nodes[i:]:
                    node[1] = max(node[1], end)
                del self.open_nodes[i:]
                del self.stack[i:]
                del self.label_stack[i:]
                del self.control_stack[i:]
                return

    def handle_data(self, data):
        tags = {frame[0] for frame in self.stack}
        if "script" in tags or "style" in tags:
            self.inline.append(data)
            return
        text = " ".join(data.split())
        if not text:
            return
        if "svg" not in tags:
            link = next((item for _, _, _, item in reversed(self.stack) if isinstance(item, StepLink)), None)
            if link is not None:
                link.text.append(text)
        for _, identifier in self.label_stack:
            if identifier:
                self.id_text[identifier].append(text)
        for _, controls in self.control_stack:
            for target in controls:
                self.control_labels[target].append(text)
        if "title" in tags and "svg" not in tags:
            self.title += text
        if tags & {"h1", "h2", "h3", "h4"} and "dialog" not in tags:
            panel = next((p for _, p, _, _ in reversed(self.stack) if p), "")
            if panel and not self.panels[panel]:
                self.panels[panel] = text
            if "main" in tags or any(role == "main" for _, _, role, _ in self.stack):
                self.headings.append(text)


def external(ref):
    return bool(re.match(r"^(?:[a-z][a-z\d+.-]*:|//)", ref, re.I))


# 只提取字面引用，不执行源码、配置或模板。
IMPORT = re.compile(r"""(?:\b(?:import|export)\s+(?:type\s+)?(?:[\w$*, {}\n\t]+?\s+from\s*)?|\b(?:import|require|import\.meta\.glob)\s*\(\s*)(["'`])([^"'`\n]+)\1""")
CSS_REF = re.compile(r"""(?:@(?:use|import|forward)\s+(?:url\(\s*)?|url\(\s*)["']?([^\s"');]+)""", re.I)
LAZY = re.compile(r"""\bimport\s*\(\s*([^"'\x60\s][^)]*|['"][^'"]*['"]\s*\+[^)]*)\)""")
LITERAL = r"""["'`]([^"'`]+)["'`]"""


def script_fields(text):
    refs = [m[2] for m in IMPORT.finditer(text)]
    for expr in LAZY.findall(text):
        parts = re.findall(r"""['"]([^'"]*)['"]|([^+\s]+)""", expr)
        refs.append("".join("*" if var else val for val, var in parts))
    imported = dict(re.findall(r"""\bimport\s+([\w$]+)(?:\s*,[^;]*?)?\s+from\s*""" + LITERAL, text))
    imported.update(re.findall(r"""\b(?:const|let)\s+([\w$]+)\s*=\s*(?:lazy|defineAsyncComponent)\s*\(\s*\(\s*\)\s*=>\s*import\(\s*""" + LITERAL, text))
    mounts = []
    for m in re.finditer(r"""\bpath\s*[:=]\s*["'](/[^"']*)["']""", text):
        tail = re.split(r"""\bpath\s*[:=]|\n\s*\}""", text[m.end():m.end()+700], maxsplit=1)[0]
        comp = re.search(r"(?:component\s*[:=]\s*\{?\s*|element\s*=\s*\{\s*<)([A-Z][\w$]*)", tail, re.I)
        imp = re.search(r"""\bimport\(\s*""" + LITERAL, tail)
        target = imported.get(comp[1]) if comp else None
        mounts.append((m[1], target or (imp[1] if imp else "")))
    nav = re.findall(r"""(?:\b(?:href|to|routerLink)\s*=\s*\{?\s*|\b(?:navigate|router\.push)\(\s*)""" + LITERAL, text)
    selectors = re.findall(r"""(?:getElementById|querySelector(?:All)?|\$)\(\s*["']#?([\w:-]+)["']""", text)
    functions = re.findall(r"\b(?:function|const)\s+([\w$]+)\s*[=(]", text)
    return refs, mounts, nav, selectors, functions


def structure(name, text):
    suffix = PurePosixPath(name).suffix.lower()
    info = {"length": len(text)}
    refs, mounts, links = [], [], []
    embedded = ""
    parser = None
    if suffix in {".html", ".jsx", ".tsx", ".vue", ".svelte"}:
        parser = Markup(text)
        # JSX 中的泛型不是 HTML；只分析看起来像标记的输入。
        try:
            parser.feed(text)
            parser.close()
        except (ValueError, AssertionError):
            pass
        info.update(title=parser.title, main=parser.main, headings=distinct(parser.headings),
                    panels=parser.panels, ids=distinct(parser.ids), handlers=distinct(parser.handlers))
        for panel, labels in parser.control_labels.items():
            if panel in parser.panels and not parser.panels[panel] and labels:
                parser.panels[panel] = " ".join(labels)
        for panel, label_refs in parser.panel_label_refs.items():
            label = " ".join(" ".join(parser.id_text.get(ref, [])) for ref in label_refs).strip()
            if label and (not parser.panels.get(panel) or len(parser.panels.get(panel, "")) < 4):
                parser.panels[panel] = label
        parser.collect_step_routes()
        for link, refs_for_label in parser.anchors:
            href = link.href
            targets = parser.route_controls.get(href, [href[1:]])
            if href not in parser.hash_routes and not (href in parser.route_controls and set(targets).intersection(parser.ids)):
                continue
            accessible = ' '.join(' '.join(parser.id_text[r]) for r in refs_for_label).strip()
            container = next((parser.panels.get(t) or parser.id_aria_labels.get(t) or
                              ' '.join(' '.join(parser.id_text[r]) for r in parser.id_label_refs.get(t, []))
                              for t in targets if t in parser.ids), '')
            parser.hash_routes[href] = (parser.hash_routes.get(href) or accessible or link.label or
                                        ' '.join(link.text) or container or href[1:])
        if parser.hash_routes:
            info.update(route_evidence.dom(parser))
        elif parser.panels or parser.subviews:
            panels = route_evidence.panel_regions(parser)
            if panels:
                info['panel_regions'] = panels
        if suffix == '.html':
            refs.extend(re.findall(r'''{%\s*(?:extends|include)\s+['"]([^'"]+\.html)['"]''', text))
        embedded = "\n".join(parser.inline)
    if suffix in SCRIPT or embedded:
        js = text if suffix in SCRIPT else embedded
        imports, mounts, nav, selectors, functions = script_fields(js)
        refs.extend(imports)
        links.extend(nav)
        info.update(selectors=distinct(selectors), functions=distinct(functions),
                    defaults=info.get('defaults', []) + route_evidence.defaults(js))
    if suffix in STYLE or embedded or suffix in {".vue", ".svelte"}:
        for ref in CSS_REF.findall(text if suffix != ".html" else embedded):
            if not external(ref) and not ref.startswith("#") and PurePosixPath(ref.split("?")[0]).suffix.lower() in STYLE | {""}:
                refs.append(ref)
    if suffix in SCRIPT:
        # 单文件组件的 src 引用、Svelte/Vue 的样式引用。
        refs.extend(re.findall(r"""<(?:style|template|script)\b[^>]*?\bsrc\s*=\s*""" + LITERAL, text))
    if suffix == ".py":
        # 页面模板挂载；纯数据 API 不当作可见页面。
        for m in re.finditer(r"""@\w+\.(?:get|route)\(\s*["'](/[^"']*)["'][^\n]*\n((?:[^@]|@(?!\w+\.))*?)(?=\n(?:@|def |class |async def )|\Z)""", text):
            tpl = re.search(r"""(?:render_template|TemplateResponse)\(\s*(?:[^,\n]*,\s*)?(?:name\s*=\s*)?["']([^"']+\.html)["']""", m[2])
            if tpl:
                refs.append(tpl[1])
                mounts.append((m[1], tpl[1]))
    if suffix in SCRIPT | STYLE:
        if suffix in STYLE:
            info['hidden_ids'] = re.findall(r'(?m)^\s*#([\w-]+)\s*\{\s*display:\s*none\b', text)
        info['blocks'] = route_evidence.blocks(text, suffix in STYLE)
        if suffix in STYLE:
            info['style_summary'] = route_evidence.style_summary(text, info['blocks'])
    if parser is not None:
        # 只有在标记中明确归属面板、且没有全局引用的字面引用才缩小范围。
        info["ref_scopes"] = {ref: sorted(scopes) for ref, scopes in parser.ref_scopes.items()
                              if "" not in scopes and ref not in refs}
        info['home_region'] = parser.home_region
        info['home_label'] = parser.home_label
        info['notes'] = parser.notes
        info['subview_parents'] = parser.subview_parents
        info['subviews'] = {}
        for key, kind in parser.subviews.items():
            label = parser.id_aria_labels.get(key) or ' '.join(
                ' '.join(parser.id_text[r]) for r in parser.id_label_refs.get(key, [])).strip()
            if not label and len(parser.id_text[key]) == 1:
                label = parser.id_text[key][0].strip()
            if label == key or len(label) > 64 or re.fullmatch(r'[\w$]*[_$][\w$]*|[a-z]+[A-Z]\w*', label):
                label = ''
            info['subviews'][key] = (kind, label)
        info["panel_scopes"] = parser.panel_scopes
        info["panel_in_main"] = parser.panel_in_main
        info["hash_routes"] = parser.hash_routes
        info["hash_aliases"] = {alias: canonical for alias, canonical in parser.hash_aliases.items()
                                if canonical in parser.hash_routes and alias not in parser.hash_routes}
        refs = parser.refs + refs
        links = parser.links + links
    info.update(raw_refs=distinct(v for v in refs if not external(v)), mounts=mounts,
                navigation=distinct(v for v in links if v and not external(v)))
    return {k: v for k, v in info.items() if v or k == "length"}


def aliases_for(name, text):
    base = posixpath.dirname(name)
    if PurePosixPath(name).name in {"tsconfig.json", "jsconfig.json"}:
        try:
            cleaned = re.sub(r"^\s*//[^\n]*|/\*.*?\*/", "", text, flags=re.M | re.S)
            opts = json.loads(re.sub(r",\s*([}\]])", r"\1", cleaned)).get("compilerOptions", {})
            return [(key, posixpath.join(base, opts.get("baseUrl", ""), value))
                    for key, values in opts.get("paths", {}).items() if isinstance(values, list)
                    for value in values if isinstance(value, str)]
        except (ValueError, TypeError, AttributeError):
            pass
    if PurePosixPath(name).stem in {"vite.config", "webpack.config"}:
        return [(key + "/*", posixpath.join(base, value, "*")) for key, value in
                re.findall(r"""["']([^"']+)["']\s*:\s*(?:path\.resolve\(\s*__dirname\s*,\s*|new URL\(\s*)?["'](\.[^"']*)["']""", text)]
    return []


class Index:
    def __init__(self, files, aliases=(), *, root_mount=""):
        self.root_mount = root_mount
        self.files = files
        self.aliases = list(aliases)
        self.web = distinct(posixpath.dirname(n) for n in files if PurePosixPath(n).name == "index.html")
        self.mounts = defaultdict(set)
        self.reverse = defaultdict(set)
        for name, info in files.items():
            for dep in info.get("deps", []):
                self.reverse[dep].add(name)
            for path, targets in info.get("routes", {}).items():
                for target in targets or [name]:
                    self.mounts[target].add(route(path))

    @classmethod
    def scan(cls, root, exclude=None):
        files, aliases, excluded = {}, [], set()
        for name in source_paths(root, exclude=exclude, excluded=excluded):
            try:
                raw = read_bytes(root, name)
                text = raw.decode("utf-8")
            except (OSError, UnicodeError, RuntimeError):
                files[name] = {"error": "文件不可读取或不是 UTF-8 文本"}
                continue
            aliases.extend(aliases_for(name, text))
            files[name] = structure(name, text) | {"sha256": sha256(raw).hexdigest()}
        idx = cls(files, aliases, root_mount=root.name)
        for name, info in files.items():
            deps, gaps, routes = [], [], {}
            ref_scopes = info.pop("ref_scopes", {})
            dep_scopes = defaultdict(set)
            for ref in info.pop("raw_refs", []):
                targets, gap = idx.resolve(name, ref, excluded=excluded)
                deps.extend(targets)
                for target in targets:
                    dep_scopes[target].update(ref_scopes.get(ref, [""]))
                if gap:
                    gaps.append(gap | ({"scopes": ref_scopes[ref]} if ref in ref_scopes else {}))
            for path, ref in info.pop("mounts", []):
                targets, _ = idx.resolve(name, ref) if ref else ([], None)
                routes.setdefault(route(path), []).extend(targets)
            if deps:
                info["deps"] = distinct(deps)
                scoped = {dep: sorted(scopes) for dep, scopes in dep_scopes.items() if "" not in scopes}
                if scoped:
                    info["dep_scopes"] = scoped
            if gaps:
                info["gaps"] = gaps
            if routes:
                info["routes"] = routes
        return cls(files, aliases, root_mount=root.name)

    def resolve(self, name, raw, *, excluded=()):
        ref = unquote(raw.split("?")[0].split("#")[0])
        if not ref or external(ref):
            return [], None
        ref = re.sub(r"\$\{[^}]*\}", "*", ref)
        ext = PurePosixPath(ref).suffix.lower()
        if ext and ext not in CODE_EXTENSIONS and "*" not in ref:
            return [], None  # 字体、图片等非源码资源
        bases = []
        for key, target in self.aliases:
            prefix, star, suffix = key.partition("*")
            if ref == key or (star and ref.startswith(prefix) and ref.endswith(suffix)):
                middle = ref[len(prefix):len(ref)-len(suffix) or None]
                bases.append(target.replace("*", middle))
        local = bool(bases) or ref.startswith((".", "/", "@/", "~/")) or "*" in ref
        if ref.startswith(("@/", "~/")):
            bases.extend(["src/" + ref[2:], ref[2:]])
        elif ref.startswith("/"):
            mount, _, tail = ref[1:].partition("/")
            if tail and mount == self.root_mount:
                bases.append(tail)
            bases.extend([ref[1:], "public/" + ref[1:], *(p + "/" + ref[1:] for p in self.web if p)])
            bases.extend(posixpath.join(p, tail) for p in self.web
                         if tail and p and PurePosixPath(p).name == mount)
        else:
            bases.extend([posixpath.join(posixpath.dirname(name), ref), ref, "src/" + ref, "templates/" + ref])
            local |= PurePosixPath(name).suffix.lower() in STYLE | {".html", ".py"}
        bases = distinct(posixpath.normpath(p) for p in bases)
        if "*" in ref:
            matches = sorted(n for n in self.files if any(fnmatch.fnmatchcase(n, p) for p in bases))
            gap = None if len(matches) == 1 or ("*" in raw and "${" not in raw and ref != "*") else "动态依赖待确认"
            return matches, ({"ref": raw, "reason": gap or "没有命中动态引用", "candidates": matches} if gap or not matches else None)
        skipped = False
        for p in bases:
            candidates = [p]
            if not ext:
                candidates += [p + e for e in sorted(CODE_EXTENSIONS)] + [p + "/index" + e for e in sorted(SCRIPT)]
                candidates += [posixpath.join(posixpath.dirname(p), "_" + posixpath.basename(p) + ".scss")]
            for candidate in candidates:
                if candidate in self.files:
                    return [candidate], None
                if excluded and not skipped:
                    skipped = candidate in excluded or any(parent.as_posix() in excluded
                                                           for parent in PurePosixPath(candidate).parents)
        # 有意跳过的资源不是页面源码缺口。
        if skipped:
            return [], None
        return [], ({"ref": raw, "reason": "缺失、不合规或无法解析的本地引用"} if local else None)

    def records(self):
        """第一步只序列化结构；ids、事件符号留给本地反向归属判断。"""
        for name, info in self.files.items():
            yield {"source": name, "file_route": file_route(name), **{k: info[k] for k in
                   ("title", "main", "headings", "panels", "routes", "hash_routes", "hash_aliases", "navigation", "deps", "error", "sha256") if k in info}}

    @staticmethod
    def interior_panel(info, panel):
        if not info.get("panel_in_main", {}).get(panel):
            return False
        # 顶层面板有明确的同文档导航入口时，保留为独立模块；嵌套面板的链接可以只是定位。
        return (info.get("panel_scopes", {}).get(panel) != panel or
                not any(link.partition("#")[2] == panel for link in info.get("navigation", [])))

    def entries(self):
        """必须对账的路由入口或独立面板。普通子标题只作结构证据。"""
        entries = []
        for name, info in self.files.items():
            own = file_route(name)
            routes = sorted(self.mounts.get(name, ())) or ([own] if own else [])
            if not self.mounts.get(name) and name.endswith('.html') and any(
                    parent.endswith('.html') for parent in self.reverse.get(name, ())):
                continue
            default = None if info.get('home_label') else route_evidence.canonical(self.files, name)
            panels = info.get("panels") or {"": ""}
            # 有标题及主内容区的文档提供主路由证据，即使本地索引也发现了页内面板。
            if info.get("title") and any(self.interior_panel(info, panel) for panel in panels):
                panels = {"": info["title"], **panels}
            if info.get('home_label'):
                panels = {'': info['home_label'], **{k: v for k, v in panels.items() if k}}
            for path in routes:
                for fragment, label in info.get("hash_routes", {}).items():
                    if "#" not in path:
                        item = {"route": path + fragment, "panelId": "", "title": label, "sources": [name]}
                        if fragment == default and path == '/':
                            item['aliases'] = [path]
                        entries.append(item)
                for panel, title in panels.items():
                    if default and path == '/' and not panel:
                        continue
                    semantic = title or info.get("panels", {}).get(panel)
                    if panel and not semantic:
                        semantic = next((value for key, value in info.get("panels", {}).items() if key == panel), "")
                    title = semantic or (info.get("title", "") if not panel else "") or (next(iter(info.get("headings", [])), "") if not panel else "") or panel or PurePosixPath(name).stem
                    entries.append({"route": path, "panelId": panel, "title": title, "sources": [name]})
        return entries

    def read(self, root, name):
        if name not in self.files or not self.files[name].get("sha256"):
            raise OSError("文件不在可读索引中")
        raw = read_bytes(root, name)
        if sha256(raw).hexdigest() != self.files[name]["sha256"]:
            raise OSError("源码指纹已变化")
        return raw.decode("utf-8")

    def selection(self, page, pages):
        """显式路由挂载是边界，而非把 router 的所有 import 都当作共享依赖。"""
        roots = set(page["sources"])
        reasons, gaps = route_evidence.Selection(), []
        route_key = page["route"]
        other_roots = {n for p in pages if p["route"] != route_key for n in p["sources"]} - roots
        foreign = set(other_roots)
        for n, paths in self.mounts.items():
            if paths and route_key not in paths and n not in roots:
                foreign.add(n)
        queue = deque((n, "路由、面板或已核实的证据") for n in sorted(roots))
        # 文件系统路由隐式挂载的共享布局，以及 SPA 的实际入口。
        for n in self.files:
            p = PurePosixPath(n)
            if p.suffix.lower() not in SCRIPT:
                continue
            if p.stem in {"layout", "+layout", "_layout", "_app"} and any(
                    PurePosixPath(s).is_relative_to(p.parent) for s in roots):
                queue.append((n, "祖先路由布局"))
            if p.stem in {"App", "main"} and str(p.parent) in {".", "src"} and n not in foreign:
                queue.append((n, "应用挂载入口"))
        ids = {page.get("panelId", "")} - {""}
        handlers = set()
        for n in roots:
            info = self.files.get(n, {})
            scope = info.get('regions', {}).get('#' + route_key.partition('#')[2], info)
            ids.update(scope.get('ids', []))
            handlers.update(scope.get('handlers', []))
        for n, info in self.files.items():
            if n not in foreign and (ids.intersection(info.get("selectors", [])) or handlers.intersection(info.get("functions", []))):
                queue.append((n, "反向事件绑定"))
        while queue:
            n, why = queue.popleft()
            if n in reasons:
                continue
            reasons[n] = why
            info = self.files.get(n, {})
            if not info.get("sha256"):
                gaps.append({"path": n, "reason": info.get("error", "必需文件不在准入清单中")})
                continue
            scope = info.get("panel_scopes", {}).get(page.get("panelId"))
            for gap in info.get("gaps", []):
                if not scope or not gap.get("scopes") or scope in gap["scopes"]:
                    gaps.append({"path": n, **{k: v for k, v in gap.items() if k != "scopes"}})
            dep_scopes = info.get("dep_scopes", {})
            for dep in info.get("deps", []):
                if dep not in foreign and (not scope or dep not in dep_scopes or scope in dep_scopes[dep]):
                    queue.append((dep, "引用：" + n))
            # 向上找挂载本页的入口；不沿共用库反向走到无关兄弟页。
            if n in roots or why.startswith("导航挂载"):
                for parent in sorted(self.reverse.get(n, ())):
                    if parent not in foreign and (parent in roots or file_route(parent) in {"", route_key, "/"}):
                        queue.append((parent, "导航挂载：" + n))
        if not roots:
            gaps.append({"path": route_key, "reason": "没有可核对的源文件"})
        route_evidence.restrict(self.files, roots, route_key, reasons, gaps)
        return reasons, gaps

    def inventory_selection(self, page, pages):
        """全站盘点专用取材：与文档精读 selection() 解耦，收敛跨模块依赖扩散。"""
        roots = set(page["sources"])
        reasons, gaps = route_evidence.Selection(), []
        route_key = page["route"]
        panel_id = page.get("panelId", "")
        other_roots = {n for p in pages if p["route"] != route_key for n in p["sources"]} - roots
        foreign = set(other_roots)
        for n, paths in self.mounts.items():
            if paths and route_key not in paths and n not in roots:
                foreign.add(n)

        primary, kind, region = route_evidence.inventory_scope(self.files, roots, route_key, panel_id=panel_id)
        has_static_body = bool(primary and kind in ("region", "panel") and region and region.get("ranges"))
        shared_document = any(p.get("path") != page.get("path") and roots.intersection(p.get("sources", ()))
                              for p in pages)

        queue = deque((n, "路由、面板或已核实的证据", 0) for n in sorted(roots))
        for n in self.files:
            p = PurePosixPath(n)
            if p.suffix.lower() not in SCRIPT:
                continue
            if p.stem in {"layout", "+layout", "_layout", "_app"} and any(
                    PurePosixPath(s).is_relative_to(p.parent) for s in roots):
                queue.append((n, "祖先路由布局", 1))
            if p.stem in {"App", "main"} and str(p.parent) in {".", "src"} and n not in foreign:
                queue.append((n, "应用挂载入口", 1))

        ids = {panel_id} - {""}
        handlers = set()
        if region and region.get("ranges"):
            ids.update(region.get("ids", []))
            handlers.update(region.get("handlers", []))
        else:
            for n in roots:
                info = self.files.get(n, {})
                scope = info.get("regions", {}).get("#" + route_key.partition("#")[2], info)
                ids.update(scope.get("ids", []))
                handlers.update(scope.get("handlers", []))

        for n, info in self.files.items():
            if n not in foreign and (ids.intersection(info.get("selectors", [])) or handlers.intersection(info.get("functions", []))):
                queue.append((n, "反向事件绑定", 2))

        while queue:
            n, why, depth = queue.popleft()
            if n in reasons:
                continue
            reasons[n] = why
            info = self.files.get(n, {})
            if not info.get("sha256"):
                gaps.append({"path": n, "reason": info.get("error", "必需文件不在准入清单中")})
                continue
            scope = info.get("panel_scopes", {}).get(panel_id)
            for gap in info.get("gaps", []):
                if not scope or not gap.get("scopes") or scope in gap["scopes"]:
                    gaps.append({"path": n, **{k: v for k, v in gap.items() if k != "scopes"}})
            # 富静态主体多路由页面只展开根文件直接依赖与薄入口桥接，禁止沿反向绑定脚本漫游整条模块链；
            # 动态空壳页面/独立路由组件保留常规依赖展开，避免漏掉纯 JS 页面入口。
            can_expand = (not has_static_body) or depth == 0 or (
                depth == 1 and info.get("length", 0) <= route_evidence.INVENTORY_THIN_ENTRY_BYTES
            )
            if can_expand:
                dep_scopes = info.get("dep_scopes", {})
                for dep in info.get("deps", []):
                    if dep not in foreign and (not scope or dep not in dep_scopes or scope in dep_scopes[dep]):
                        queue.append((dep, "引用：" + n, depth + 1))
            if n in roots or why.startswith("导航挂载"):
                for parent in sorted(self.reverse.get(n, ())):
                    if parent not in foreign and (parent in roots or file_route(parent) in {"", route_key, "/"}):
                        queue.append((parent, "导航挂载：" + n, 1))
        if not roots:
            gaps.append({"path": route_key, "reason": "没有可核对的源文件"})
        route_evidence.restrict_inventory(
            self.files, roots, route_key, reasons, gaps,
            panel_id=panel_id, shared_document=shared_document,
        )
        return reasons, gaps

    def neighbors(self, page, pages, paths):
        links = set()
        for n in paths:
            for link in self.files.get(n, {}).get("navigation", []):
                if link.startswith("#"):
                    links.add(address(page["route"], link[1:]))
                else:
                    links.add(route(posixpath.join(posixpath.dirname(page["route"]), link)))
        return [p["path"] for p in pages if p["path"] != page["path"] and
                (p["path"] in links or (p["route"] != page["route"] and p["route"] in links))]
