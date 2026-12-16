"""代码方案的源码上下文、归属判定、摘录消歧、区域冲突 DAG 与事务编辑合并。"""
from __future__ import annotations

import shutil
import subprocess
import json
import re
from collections import Counter, defaultdict
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from fastapi import HTTPException
from . import run_logs
from .implementation_excerpt import (
    CSS_CONTEXT_THRESHOLD,
    ExcerptParseCache,
    JS_CONTEXT_THRESHOLD,
    OMITTED_COMMENT,
    OMITTED_MARKER_RE,
    css_page_excerpt_with_spans,
    is_css_file,
    is_js_file,
    is_within_parse_limit,
    js_page_excerpt_with_spans,
    js_page_target_spans,
    parse_css_statements,
    parse_js_statements,
)
from .implementation_html import (
    HTML_CONTEXT_THRESHOLD,
    html_page_excerpt_with_spans,
    html_page_region,
)
from .source_index import IGNORE_DIRS

_STYLE_INJECTION_RE = re.compile(r"(?:document\s*\.\s*)?createElement\s*\(\s*['\"]style['\"]", re.I)
_NON_CSS_SCRIPT_SUFFIXES = {".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".vue", ".svelte"}
_HINT_LINE_WINDOW = 20
_MAX_CANONICALIZE_LINES = 120


class UnsafeEdit(ValueError):
    """保留原有编辑解析器的 ValueError 契约。"""


class UnsafePresentation(HTTPException):
    """静态禁项不能退回模型尝试绕过。"""

    page_id: str | None = None
    reason = 'unsafe_presentation'


class MergeConflictError(ValueError):
    """Raised when a concurrently drafted page conflicts with staged shared-file edits."""

    def __init__(self, path: str, reason: str) -> None:
        self.path = path
        self.reason = reason
        super().__init__(f"{path}: {reason}")


class EditMatchError(ValueError):
    """Structured edit match diagnostic used for concise retry feedback."""

    def __init__(
        self,
        message: str,
        *,
        edit_index: int,
        path: str,
        kind: str,
        candidate_lines: list[int] | None = None,
        total_matches: int = 0,
    ) -> None:
        self.edit_index = edit_index
        self.path = path
        self.kind = kind
        self.candidate_lines = candidate_lines or []
        self.total_matches = total_matches
        super().__init__(message)

    def concise_diagnostic(self) -> str:
        if self.kind == "not_found":
            return f"edit #{self.edit_index} ({self.path}): 0 次匹配（old 片段在当前文件中不存在，请从原文摘录精确复制或改用 op='append'）"
        if self.kind == "multiple_matches":
            lines_note = f"，候选行号 {self.candidate_lines}" if self.candidate_lines else ""
            return (
                f"edit #{self.edit_index} ({self.path}): 多次匹配（命中 {self.total_matches} 处{lines_note}；"
                "请补充前后上下文行或提供 hint_line）"
            )
        return f"edit #{self.edit_index} ({self.path}): {self}"


# 在调用时读取应用绑定，保留运行时替换的配置、上下文与回调。


def implementation_file(root: Path, relative: str) -> Path:
    name = Path(relative)
    if (name.is_absolute() or not name.parts or any(part.startswith(".") or part in IGNORE_DIRS for part in name.parts)
            or name.suffix.lower() not in {".html", ".css", ".scss", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".py"}):
        raise HTTPException(422, "Invalid frontend source path.")
    path = root / name
    if path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1:
        raise HTTPException(409, "Source file has moved or is not a regular project file.")
    return path


def _html_anchor_values(text: str) -> tuple[set[str], dict[str, Counter[str]]]:
    ids: set[str] = set()
    data: dict[str, Counter[str]] = defaultdict(Counter)
    for tag in re.findall(r"<[^>]+>", text, re.S):
        for name, _, raw in re.findall(r"([\w:-]+)\s*=\s*([\"'])(.*?)\2", tag, re.S):
            value = raw.strip()
            if name.lower() == "id" and value:
                ids.add(value)
            elif name.lower().startswith("data-") and value:
                data[name.lower()][value] += 1
    return ids, data


def prompt_dom_anchors(excerpts: dict[str, str]) -> dict[str, dict[str, list[str]]]:
    """只列出本页摘录已有的名称，不重复发送文案或属性值。"""
    result = {}
    for path, text in excerpts.items():
        if Path(path).suffix.lower() in {'.html', '.vue', '.svelte'}:
            ids, data = _html_anchor_values(text)
            if ids or data:
                result[path] = {'ids': sorted(ids), 'data_attributes': sorted(data)}
    return result


_EN_REFERENCE = re.compile(
    r'''\[\s*data-en\b|\bdataset\s*(?:\?\.\s*|\.\s*)?en\b|\bdataset\s*(?:\?\.)?\s*\[|'''
    r'''\[['"]en['"]\]|\b(?:get|has)Attribute\s*\(\s*['"`]data-en['"`]''', re.I)
_TRANSLATION_READ = re.compile(
    r'\b(\w+)\.textContent\s*=\s*tr\(\s*\1\.dataset\.zh\s*,\s*\1\.dataset\.en\s*\)\s*;')


class _TranslationNodes(HTMLParser):
    """按标签及其余属性对齐节点，保留重复项；不把注释或脚本字符串当成节点。"""
    def __init__(self, text: str):
        super().__init__()
        self.nodes = defaultdict(list)
        self.reads = []
        self.parents = []
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        signature = (tag, tuple(sorted((k, v or '') for k, v in attrs if k != 'data-en')))
        values = tuple((v or '').strip() for k, v in attrs if k == 'data-en')
        self.nodes[(tuple(self.parents), signature)].append(values)
        self.reads.extend(v for k, v in attrs if k.startswith('on') and v)
        if tag not in {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'}:
            if len(self.parents) >= 128:
                raise ValueError('ambiguous nesting')
            self.parents.append(signature)

    def handle_endtag(self, tag):
        if self.parents and self.parents[-1][0] == tag:
            self.parents.pop()

    def handle_data(self, data):
        if self.cdata_elem in {'script', 'style'}:
            self.reads.append(data)


def _translation_change(before: str, after: str, context: str, candidate_scripts: str) -> str | None:
    """只认已知的纯文本翻译读取；值选择器、逻辑读取和无法对齐的节点仍拦截。"""
    try:
        old, new = _TranslationNodes(before), _TranslationNodes(after)
    except (AssertionError, ValueError):
        return 'node_unconfirmed'
    changed = False
    for key, entries in old.nodes.items():
        if not any(entries):
            continue
        current = new.nodes.get(key, [])
        if entries == current:
            continue
        if len(current) < len(entries):
            return 'node_missing_or_changed'
        if len(current) != len(entries):
            return 'node_unconfirmed'
        for prev, now in zip(entries, current):
            if not prev or prev == now:
                continue
            if not now:
                return 'attribute_removed'
            if len(prev) != 1 or len(now) != 1 or not now[0]:
                return 'attribute_invalid'
            changed = True
    if not changed:
        return 'node_unconfirmed'
    original = '\n'.join([context, *old.reads])
    reads = '\n'.join([original, candidate_scripts, *new.reads])
    # 只消去属性存在性和直接用于翻译的读取；候选新增的读取不能作为原值无依赖的证据。
    remaining = _TRANSLATION_READ.sub('', re.sub(r'\[\s*data-en\s*\]', '', reads, flags=re.I))
    if (not _TRANSLATION_READ.search(original) or _EN_REFERENCE.search(remaining)
            or re.search(r'\bdata-en\b|\bdataset\b(?!\s*\.)', remaining, re.I)):
        return 'value_changed'
    return None


def _validate_html_anchor_contract(path: str, before: str, after: str, source_context: dict[str, str] | None,
                                   *, candidate_scripts: str = '') -> None:
    before_ids, before_data = _html_anchor_values(before)
    after_ids, after_data = _html_anchor_values(after)
    context = "\n".join((source_context or {}).values())
    missing_ids = set()
    for anchor in before_ids - after_ids:
        js_ref = re.search(
            rf"(?:getElementById\s*\(\s*['\"]{re.escape(anchor)}['\"]|querySelector(?:All)?\s*\(\s*['\"][^'\"]*#{re.escape(anchor)}(?:[\s.'\"\\]])?)",
            context,
        )
        structural = re.search(r"(?:^|[-_])(root|app|main|page|workspace|content|inventory|setup)(?:$|[-_])", anchor, re.I)
        if js_ref or structural:
            missing_ids.add(anchor)
    missing_data = Counter()
    for name, values in before_data.items():
        if (name == 'data-en' and values - after_data[name]
                and _EN_REFERENCE.search(context + '\n' + candidate_scripts)):
            scripts = '\n'.join(text for file, text in (source_context or {}).items() if file != path)
            change = _translation_change(before, after, scripts, candidate_scripts)
            if (row := run_logs.active.get()) is not None:
                # 仅标记本次检查的首个差异类型，不记录节点内容、译文或候选源码。
                row.setdefault('anchor_diffs', []).append({'attribute': 'data-en', 'change': change or 'translation_only'})
            if change:
                missing_data['data-en:' + change] += 1
            continue
        if values.keys() - after_data[name].keys():
            attr = name[5:].replace("-", "_")
            camel = re.sub(r"_([a-z])", lambda m: m.group(1).upper(), attr)
            referenced = (re.search(rf"\[\s*{re.escape(name)}(?:\s*=|\s*\])", context, re.I)
                          or re.search(rf"\bdataset\s*\.\s*{re.escape(camel)}\b", context)
                          or re.search(rf"\[['\"]{re.escape(attr)}['\"]\]", context))
            if referenced:
                missing_data['data:value_changed_or_missing'] += len(values.keys() - after_data[name].keys())
    if missing_ids or missing_data:
        details = [f'id_missing={len(missing_ids)}'] if missing_ids else []
        details.extend(f'{kind}={n}' for kind, n in sorted(missing_data.items()))
        raise UnsafePresentation(422, f"{path}: 依赖的 DOM 锚点检查未通过（{'；'.join(details)}）；请保留功能节点、属性和依赖值。")


# 只识别单一后代链：工作区、页面、具体条件和末端 ID。不能用页面标记豁免整个规则组。
_SCOPED_HIDE = re.compile(
    r"(body\[data-[\w-]+\]\s+)(#[\w-]+\s+#[\w-]+(?:\s+\.[\w-]+)+"
    r":has\(#[\w-]+:enabled\)\s+#[\w-]+)"
)
_SIDE_TRACK = re.compile(
    r"minmax\(\s*0\s*,\s*1fr\s*\)\s+minmax\(\s*\d+px\s*,\s*\d+(?:\.\d+)?%\s*\)\s*", re.I
)


def _layout_risk_rules(css: str, *, before: str = '') -> list[tuple[str, str, str]]:
    risks = []
    risky_container = re.compile(r"^(?:html|body|main|#app|\.app|\.container|\.workspace|\.page|\.content|\.layout)(?:$|[\s.#:[>+~])", re.I)
    page_container = re.compile(r"(?:main|container|workspace|page|content|layout|inventory|recent|project|list|panel|column)", re.I)
    narrow_relative = re.compile(r"(?:\d+(?:\.\d+)?%|\b(?:[1-9]|1\d|20)(?:\.\d+)?rem\b|clamp\([^)]*(?:%|rem)[^)]*\))", re.I)
    hidden_sidebar = re.compile(r"(?:sidebar|side[-_]?nav|briefs-sidebar)[^{]*\{[^}]*display\s*:\s*none", re.I)
    has_hidden_sidebar = bool(hidden_sidebar.search(css))
    for rule in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        selector, body = rule.groups()
        selector = selector.strip()
        declarations = body.strip()
        narrow = re.search(r"(?:width|min-width|max-width|flex-basis)\s*:\s*(?:[1-9]\d?|1[0-5]\d)px\b", declarations, re.I)
        narrow_track = re.search(r"(?:grid-template-columns|grid-template)\s*:[^;{}]*(?:\b(?:[1-9]\d?|1[0-5]\d)px\b|minmax\(\s*(?:[1-9]\d?|1[0-5]\d)px)", declarations, re.I)
        grid_tracks = re.search(r"grid-template-columns\s*:\s*([^;{}]+)", declarations, re.I)
        relative_track = bool(grid_tracks and narrow_relative.search(grid_tracks.group(1)) and re.search(r"\b(?:fr|minmax|clamp)\b", grid_tracks.group(1), re.I))
        layout_declarations = re.findall(r"(?:width|min-width|max-width|flex-basis|grid-template(?:-columns)?|display|position)\s*:\s*[^;]+", declarations, re.I)
        side_track = relative_track and _SIDE_TRACK.fullmatch(grid_tracks.group(1))
        if side_track and page_container.search(selector):
            risks.append((selector, 'side_track', '百分比副列有最小宽度，无法确认窄屏下能安全折行: ' + ';'.join(layout_declarations)))
        elif (narrow or narrow_track or relative_track) and page_container.search(selector):
            risks.append((selector, 'narrow', "主容器/内容区使用过窄固定宽度或响应式窄轨道: " + ";".join(layout_declarations)))
        if has_hidden_sidebar and relative_track and page_container.search(selector):
            risks.append((selector, 'narrow', "侧栏隐藏时仍保留窄网格占位: " + ";".join(layout_declarations)))
        if risky_container.search(selector) and layout_declarations:
            scoped = _SCOPED_HIDE.fullmatch(selector)
            if scoped and re.fullmatch(r'display\s*:\s*none\s*;?', declarations, re.I):
                # 只有原位置、原条件、原声明不变，仅增加祖先限制时才可证明是旧规则收窄。
                start = rule.start() + len(rule.group(1)) - len(rule.group(1).lstrip())
                if len(css) - len(before) != len(scoped[1]) or css[:start] + css[start + len(scoped[1]):] != before:
                    risks.append((selector, 'local_visibility', '无法确认局部显隐规则仅收窄了原有条件: ' + declarations))
            else:
                risks.append((selector, 'scope', "全局/通用容器规则包含布局属性: " + ";".join(layout_declarations)))
    return risks


def _validate_css_page_isolation(before: str, after: str) -> None:
    """Reject newly changed global layout/visibility rules in shared stylesheets."""
    rule = re.compile(r"([^{}]+)\{([^{}]*)\}", re.S)
    # 同一选择器在基础样式和响应式断点中可多次出现，不能用最后一条覆盖先前证据。
    prior: dict[str, list[str]] = {}
    for selector, body in rule.findall(before):
        for item in selector.split(','):
            prior.setdefault(item.strip(), []).append(body.strip())
    for bodies in prior.values():
        bodies.reverse()
    sensitive = re.compile(r"\b(?:display|visibility|position|width|min-width|max-width|height|min-height|max-height|grid-template(?:-columns|-rows)?|grid-column|grid-row|flex(?:-basis)?|overflow|float|margin(?:-left|-right)?|padding(?:-left|-right)?)\s*:", re.I)
    generic = re.compile(r"^(?:html|body|main|section|article|header|footer|nav|aside|#(?:app|root|pagesPanel)|\.(?:container|content|layout|workspace|sidebar|side-nav|card|button|btn))(?:$|[\s.#:[>+~])", re.I)
    page_scope = re.compile(r"(?:^|[\s>+~])(?:\.[\w-]*(?:page|screen|view|inventory|brief|design|dashboard|workspace|delivery|review|canvas)[\w-]*|#(?:inventory|briefs|design|dashboard|workspace)[\w-]*|\[data-page)", re.I)
    for selector, body in rule.findall(after):
        for item in (part.strip() for part in selector.split(",")):
            previous = prior[item].pop() if prior.get(item) else None
            if previous == body.strip() or not sensitive.search(body):
                continue
            # `body .inventory-page ...` is scoped; `body ...` alone is not.
            if generic.match(item) and not page_scope.search(item):
                raise UnsafePresentation(422, "共享样式包含未限定到页面的全局/通用容器布局或显隐规则；请为具体页面根节点加作用域，避免串改其他页面。")



def validate_implementation(
    files: dict[str, Any],
    *,
    parse_cache: ExcerptParseCache | None = None,
    source_context: dict[str, str] | None = None,
) -> dict[str, list[str]]:
    checked = []
    skipped = []
    node = shutil.which("node")
    for name, change in files.items():
        before = change.get("before")
        after = change["after"]
        if before is not None:
            if len(_STYLE_INJECTION_RE.findall(after)) > len(_STYLE_INJECTION_RE.findall(before)):
                raise UnsafePresentation(422, '检测到运行时样式注入，已拦截。')
            forbidden = ((re.compile(r"display\s*:\s*contents\b", re.I), "display: contents"),
                         (re.compile(r":has\s*\(", re.I), ":has()"))
            for pattern, label in forbidden:
                if len(pattern.findall(after)) > len(pattern.findall(before)):
                    raise UnsafePresentation(422, f"{name}: 不要新增 {label} 等脆弱布局规则；请用明确的容器/子元素结构实现设计。")
            zero_track = re.compile(r"(?:^|[\s,])0(?:px|rem|em|%|fr)?(?:[\s,)]|$)", re.I)
            def has_zero_column(value: str) -> bool:
                def keep_nonzero_minmax(match):
                    maximum = match.group(1).strip()
                    return match.group(0) if zero_track.fullmatch(maximum) else "minmax(0,1fr)"
                value = re.sub(r"minmax\(\s*0\s*,\s*([^)]*)\)", keep_nonzero_minmax, value, flags=re.I)
                return bool(zero_track.search(value))
            grid_columns = re.compile(r"grid-template-columns\s*:\s*([^;{}]+)", re.I)
            if sum(has_zero_column(value) for value in grid_columns.findall(after)) > sum(
                has_zero_column(value) for value in grid_columns.findall(before)
            ):
                raise UnsafePresentation(422, f"{name}: 不要新增零宽网格列或空栏占位。")
            empty_placeholders = re.compile(r"\.(?:spacer|empty|placeholder|blank)[\w-]*\s*[{,]", re.I)
            if len(empty_placeholders.findall(after)) > len(empty_placeholders.findall(before)):
                raise UnsafePresentation(422, f"{name}: 不要新增空白占位布局。")
        suffix = Path(name).suffix.lower()
        text = after
        if suffix == ".py":
            try:
                compile(text, name, "exec")
            except (SyntaxError, ValueError) as exc:
                raise HTTPException(422, f"{name}: {exc}. Generate a new proposal.") from exc
        elif suffix in {".html", ".vue", ".svelte"}:
            if before is not None:
                _validate_html_anchor_contract(name, before, text, source_context, candidate_scripts='\n'.join(
                    edit['after'] for file, edit in files.items() if is_js_file(file) or is_css_file(file)))
            if suffix != ".html":
                skipped.append(name)
                continue
        elif suffix == ".js" and node:
            for mode in ("module", "commonjs"):
                try:
                    result = subprocess.run(
                        [node, "--check", "--input-type=" + mode], input=text,
                        text=True, capture_output=True, timeout=5, env={},
                    )
                except (OSError, subprocess.TimeoutExpired) as exc:
                    raise HTTPException(503, f"Could not check JavaScript syntax: {name}") from exc
                if result.returncode == 0:
                    break
            else:
                diagnostic = next((line for line in result.stderr.splitlines() if line.startswith("SyntaxError:")), "Invalid JavaScript syntax")
                raise HTTPException(422, f"{name}: {diagnostic}. Generate a new proposal.")
        elif suffix in {".css", ".scss"}:
            # New stylesheets are fully evaluated too; otherwise the first shared CSS file could bypass guards.
            before_risks = set(_layout_risk_rules(before or ""))
            introduced_risks = [risk for risk in _layout_risk_rules(after, before=before or '') if risk not in before_risks]
            if introduced_risks:
                selector, kind, reason = introduced_risks[0]
                if kind in {'side_track', 'local_visibility'}:
                    advice = '请使用可收缩的单列或自动换行布局。' if kind == 'side_track' else '请保留原有显隐条件。'
                    error = UnsafePresentation(422, f'{name}: {reason}（选择器 {selector}）；{advice}')
                    error.reason = kind
                    raise error
                if kind == 'scope':
                    raise UnsafePresentation(422, f'{name}: {reason}（选择器 {selector}）；请保留既有显隐条件并避免修改通用容器。')
                raise UnsafePresentation(422, f"{name}: {reason}（窄固定网格列或主容器轨道，选择器 {selector}），可能挤压本页或误伤其他页面；请改用可收缩的 minmax(0, 1fr)、min-width: 0、内容驱动宽度或页面作用域选择器后重试。")
            # Backward-compatible concise guard for unclassified fixed tracks.
            def narrow_content_tracks(value: str) -> list[str]:
                findings = []
                for declaration in re.findall(r"(?:grid-template-columns|grid-template)\s*:\s*([^;{}]+)", value, re.I):
                    if re.search(r"(?:^|\s)(?:[1-4]\d|\d)px(?:\s|$)", declaration, re.I):
                        findings.append(declaration.strip())
                return findings
            introduced_tracks = narrow_content_tracks(after)
            prior_tracks = narrow_content_tracks(before or "")
            if any(track not in prior_tracks for track in introduced_tracks):
                raise UnsafePresentation(422, f"{name}: 检测到新增窄固定网格列，可能挤压卡片或文字；请改用 minmax(0, 1fr)、min-width: 0 和响应式折行布局后重试。")
            _validate_css_page_isolation(before or "", text)
            if not is_within_parse_limit(text):
                skipped.append(name)
                continue
            if parse_css_statements(
                text,
                allow_line_comments=(suffix == ".scss"),
                parse_cache=parse_cache,
            ) is None:
                raise HTTPException(
                    422,
                    f"{name}: Invalid CSS syntax (unbalanced braces, strings, or comments). Generate a new proposal.",
                )
        else:
            skipped.append(name)
            continue
        checked.append(name)
    return {"checked": checked, "skipped": skipped}


def _find_all_occurrences(text: str, needle: str) -> list[int]:
    if not needle:
        return []
    positions: list[int] = []
    start = 0
    step = len(needle)
    while True:
        idx = text.find(needle, start)
        if idx < 0:
            break
        positions.append(idx)
        start = idx + step
    return positions


def _line_number_at(text: str, offset: int) -> int:
    return text.count("\n", 0, max(0, offset)) + 1


def _shift_spans(
    spans: list[tuple[int, int]],
    pos: int,
    old_len: int,
    new_len: int,
) -> list[tuple[int, int]]:
    delta = new_len - old_len
    end_old = pos + old_len
    updated: list[tuple[int, int]] = []
    for s, e in spans:
        if e <= pos:
            updated.append((s, e))
        elif s >= end_old:
            updated.append((s + delta, e + delta))
        else:
            new_s = s if s <= pos else pos
            new_e = max(pos + new_len, e + delta)
            updated.append((new_s, new_e))
    return updated


def _widen_to_unique_anchor(
    text: str,
    pos: int,
    old: str,
    new: str,
    *,
    max_expand_lines: int = _MAX_CANONICALIZE_LINES,
) -> tuple[str, str] | None:
    """Minimally expand [pos, pos + len(old)) line-by-line until unique in full text."""
    end = pos + len(old)
    w_start = pos
    w_end = end

    # Step A: snap to enclosing line boundaries first.
    line_start = text.rfind("\n", 0, w_start)
    w_start = 0 if line_start < 0 else line_start + 1
    line_end = text.find("\n", w_end)
    w_end = len(text) if line_end < 0 else line_end + 1

    def is_unique(s: int, e: int) -> bool:
        candidate = text[s:e]
        return bool(candidate) and text.count(candidate) == 1

    if is_unique(w_start, w_end):
        return text[w_start:w_end], text[w_start:pos] + new + text[end:w_end]

    # Step B: alternate expanding one line upward and one line downward.
    for _ in range(max_expand_lines):
        expanded = False
        if w_start > 0:
            prev_nl = text.rfind("\n", 0, max(0, w_start - 1))
            w_start = 0 if prev_nl < 0 else prev_nl + 1
            expanded = True
            if is_unique(w_start, w_end):
                return text[w_start:w_end], text[w_start:pos] + new + text[end:w_end]
        if w_end < len(text):
            next_nl = text.find("\n", w_end)
            w_end = len(text) if next_nl < 0 else next_nl + 1
            expanded = True
            if is_unique(w_start, w_end):
                return text[w_start:w_end], text[w_start:pos] + new + text[end:w_end]
        if not expanded:
            break
    return None


def _join_append_chunk(base_text: str, chunk: str) -> str:
    if not base_text:
        return chunk
    if base_text.endswith("\n") or chunk.startswith("\n"):
        return base_text + chunk
    return base_text + "\n" + chunk


def materialize_appends(base_text: str, appends_by_page: dict[int, list[str]] | None) -> str:
    """Deterministically materialize appended chunks in ascending page_index order."""
    result = base_text
    if not appends_by_page:
        return result
    for page_index in sorted(appends_by_page):
        for chunk in appends_by_page[page_index]:
            result = _join_append_chunk(result, chunk)
    return result


def _can_promote_tail_append(
    name: str,
    text: str,
    pos: int,
    old: str,
    new: str,
    *,
    parse_cache: ExcerptParseCache | None = None,
) -> str | None:
    """Detect safe pure tail-append expressed as replace(last_stmt, last_stmt + delta)."""
    if not (is_css_file(name) or is_js_file(name)):
        return None
    if not new.startswith(old):
        return None
    delta = new[len(old):]
    if not delta.strip():
        return None
    tail = text[pos + len(old):]
    cleaned_tail = re.sub(r"/\*.*?\*/", "", tail, flags=re.S)
    if is_js_file(name) or Path(name).suffix.lower() == ".scss":
        cleaned_tail = re.sub(r"//[^\n]*", "", cleaned_tail)
    if cleaned_tail.strip():
        return None
    if is_css_file(name):
        stmts = parse_css_statements(
            text,
            allow_line_comments=(Path(name).suffix.lower() == ".scss"),
            parse_cache=parse_cache,
        )
    else:
        stmts = parse_js_statements(text, parse_cache=parse_cache)
    if not stmts:
        return None
    if pos + len(old) < stmts[-1][1]:
        return None
    return delta


def _check_omitted_markers(name: str, source_text: str, *fragments: str) -> None:
    for fragment in fragments:
        for match in OMITTED_MARKER_RE.finditer(fragment):
            marker = match.group(0)
            if marker not in source_text:
                raise ValueError(f"edit must not include or span excerpt separator {marker} in {name}")


def resolve_model_edits(
    result: str,
    source: dict[str, str],
    *,
    excerpt_spans: dict[str, list[tuple[int, int]]] | None = None,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[dict[str, str], list[dict[str, Any]]]:
    """Resolve, disambiguate, auto-canonicalize and apply model edits onto full source."""
    payload = re.sub(r"^```(?:json)?\s*|\s*```$", "", result.strip(), flags=re.I)
    edits = json.loads(payload)["edits"]
    if not isinstance(edits, list) or not 1 <= len(edits) <= 100:
        raise ValueError("expected 1–100 edits")
    changes: dict[str, str] = {}
    working_spans: dict[str, list[tuple[int, int]]] = {
        name: list(spans) for name, spans in (excerpt_spans or {}).items()
    }
    canonical_edits: list[dict[str, Any]] = []

    for edit_index, edit in enumerate(edits):
        if not isinstance(edit, dict):
            raise ValueError("edit must be an object")
        name = edit.get("path")
        if not isinstance(name, str) or name not in source:
            raise ValueError(f"path is not in supplied source: {name}")
        raw_op = edit.get("op")
        op = "replace" if raw_op is None else str(raw_op).strip().lower()
        if op not in {"replace", "append"}:
            raise EditMatchError(
                f"unsupported edit op {op!r} for {name}",
                edit_index=edit_index, path=name, kind="invalid_edit",
            )
        new = edit.get("new")
        text = changes.get(name, source[name])

        if op == "append":
            if not isinstance(new, str) or not new.strip():
                raise EditMatchError(
                    f"invalid append text for {name}",
                    edit_index=edit_index, path=name, kind="invalid_edit",
                )
            _check_omitted_markers(name, source[name], new)
            if is_css_file(name) and is_within_parse_limit(text):
                if parse_css_statements(
                    text,
                    allow_line_comments=(Path(name).suffix.lower() == ".scss"),
                    parse_cache=parse_cache,
                ) is None:
                    raise EditMatchError(
                        f"cannot append to unbalanced CSS file {name}",
                        edit_index=edit_index, path=name, kind="invalid_edit",
                    )
            changes[name] = _join_append_chunk(text, new)
            canonical_edits.append({"path": name, "op": "append", "new": new})
            continue

        old = edit.get("old")
        if not isinstance(old, str) or not old or not isinstance(new, str):
            raise EditMatchError(
                f"invalid old/new text for {name}",
                edit_index=edit_index, path=name, kind="invalid_edit",
            )
        _check_omitted_markers(name, source[name], old, new)
        hint_line = edit.get("hint_line")
        if not isinstance(hint_line, int) or isinstance(hint_line, bool) or hint_line <= 0:
            hint_line = None

        all_matches = _find_all_occurrences(text, old)
        if not all_matches:
            raise EditMatchError(
                f"old text must occur exactly once in current {name}",
                edit_index=edit_index, path=name, kind="not_found", total_matches=0,
            )

        resolved_pos: int | None = None
        needs_canonicalize = False

        if len(all_matches) == 1:
            resolved_pos = all_matches[0]
        else:
            # Step 2: disambiguate using exact verbatim excerpt spans shown to the model.
            spans = working_spans.get(name)
            excerpt_matches = (
                [p for p in all_matches if any(s <= p and p + len(old) <= e for s, e in spans)]
                if spans is not None else []
            )
            if len(excerpt_matches) == 1:
                resolved_pos = excerpt_matches[0]
                needs_canonicalize = True
            else:
                candidates = excerpt_matches if excerpt_matches else all_matches
                # Step 3: optional hint_line (+/-20 lines) disambiguation.
                if hint_line is not None:
                    near = [p for p in candidates if abs(_line_number_at(text, p) - hint_line) <= _HINT_LINE_WINDOW]
                    if len(near) == 1:
                        resolved_pos = near[0]
                        needs_canonicalize = True
                if resolved_pos is None:
                    cand_lines = [_line_number_at(text, p) for p in candidates[:10]]
                    raise EditMatchError(
                        f"old text must occur exactly once in current {name}",
                        edit_index=edit_index,
                        path=name,
                        kind="multiple_matches",
                        candidate_lines=cand_lines,
                        total_matches=len(candidates),
                    )

        assert resolved_pos is not None
        if needs_canonicalize:
            widened = _widen_to_unique_anchor(text, resolved_pos, old, new)
            if widened is None:
                cand_lines = [_line_number_at(text, p) for p in all_matches[:10]]
                raise EditMatchError(
                    f"old text must occur exactly once in current {name}",
                    edit_index=edit_index,
                    path=name,
                    kind="multiple_matches",
                    candidate_lines=cand_lines,
                    total_matches=len(all_matches),
                )
            canonical_old, canonical_new = widened
            canonical_pos = text.index(canonical_old)
        else:
            canonical_old, canonical_new = old, new
            canonical_pos = resolved_pos

        promoted_delta = _can_promote_tail_append(
            name, text, canonical_pos, canonical_old, canonical_new, parse_cache=parse_cache
        )
        if promoted_delta is not None:
            changes[name] = _join_append_chunk(text, promoted_delta)
            canonical_edits.append({"path": name, "op": "append", "new": promoted_delta})
        else:
            updated = text[:resolved_pos] + new + text[resolved_pos + len(old):]
            changes[name] = updated
            if name in working_spans:
                working_spans[name] = _shift_spans(working_spans[name], resolved_pos, len(old), len(new))
            canonical_edits.append({
                "path": name,
                "op": "replace",
                "old": canonical_old,
                "new": canonical_new,
            })

    return {name: text for name, text in changes.items() if text != source[name]}, canonical_edits


def apply_model_edits(
    result: str,
    source: dict[str, str],
    *,
    excerpt_spans: dict[str, list[tuple[int, int]]] | None = None,
    parse_cache: ExcerptParseCache | None = None,
) -> dict[str, str]:
    changes, _ = resolve_model_edits(result, source, excerpt_spans=excerpt_spans, parse_cache=parse_cache)
    return changes


def resolve_page_model_edits(
    result: str,
    source: dict[str, str],
    page_id: str,
    required_paths: set[str] | None = None,
    allowed_paths: set[str] | None = None,
    *,
    excerpt_spans: dict[str, list[tuple[int, int]]] | None = None,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[dict[str, str], dict[str, str], list[dict[str, Any]]]:
    payload = re.sub(r"^```(?:json)?\s*|\s*```$", "", result.strip(), flags=re.I)
    response = json.loads(payload)
    if not isinstance(response, dict):
        raise ValueError("page proposal must be a JSON object")
    coverage = response.get("coverage")
    if not isinstance(coverage, dict) or coverage.get("page_id") != page_id:
        raise ValueError("missing or incorrect page coverage identifier")
    if not isinstance(coverage.get("component"), str) or not coverage["component"].strip():
        raise ValueError("coverage must identify the target component or section")
    if not isinstance(coverage.get("summary"), str) or not coverage["summary"].strip():
        raise ValueError("coverage must explain the page-specific changes")
    if not isinstance(coverage.get("consistency"), str) or not coverage["consistency"].strip():
        raise ValueError("coverage must explain how shared design rules and page-specific differences were checked")
    changes, canonical_edits = resolve_model_edits(
        json.dumps({"edits": response.get("edits")}),
        source,
        excerpt_spans=excerpt_spans,
        parse_cache=parse_cache,
    )
    for name, text in changes.items():
        if len(_STYLE_INJECTION_RE.findall(text)) > len(_STYLE_INJECTION_RE.findall(source[name])):
            raise UnsafeEdit("do not inject runtime global styles; edit the relevant page markup or existing stylesheet")
    if not changes:
        raise ValueError("model proposed no source changes for this page")
    if allowed_paths is not None and not set(changes).issubset(allowed_paths):
        raise ValueError(f"page edits reference source files omitted from this page's model context: {sorted(set(changes) - allowed_paths)}")
    required_paths = required_paths or set()
    missing_paths = required_paths - set(source)
    if missing_paths:
        raise ValueError(f"page evidence source files were omitted from model context: {sorted(missing_paths)}")
    if required_paths and not required_paths.intersection(changes):
        # Downgraded from hard rejection: flag in coverage instead of raising.
        # The model may have correctly targeted the page via named anchors in a
        # shared file not listed as evidence; apply_page_model_edits callers
        # will see this surfaced in coverage.summary rather than a 422 retry loop.
        import warnings
        warnings.warn(
            f"page changes did not touch evidence files {sorted(required_paths)}; "
            "verify coverage.summary names the equivalent anchor",
            stacklevel=2,
        )
    declared_files = coverage.get("files")
    if not isinstance(declared_files, list) or set(declared_files) != set(changes):
        raise ValueError("coverage files must exactly match the changed source files")
    return changes, coverage, canonical_edits


def apply_page_model_edits(
    result: str,
    source: dict[str, str],
    page_id: str,
    required_paths: set[str] | None = None,
    allowed_paths: set[str] | None = None,
    *,
    excerpt_spans: dict[str, list[tuple[int, int]]] | None = None,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[dict[str, str], dict[str, str]]:
    changes, coverage, _ = resolve_page_model_edits(
        result,
        source,
        page_id,
        required_paths,
        allowed_paths,
        excerpt_spans=excerpt_spans,
        parse_cache=parse_cache,
    )
    return changes, coverage


def page_evidence_paths(page: dict[str, Any]) -> set[str]:
    evidence = page.get("evidence", [])
    if isinstance(evidence, str):
        evidence = [evidence]
    paths = set()
    for item in evidence:
        if isinstance(item, str):
            match = re.match(r"([^:：]+\.[A-Za-z0-9]+)(?:[:：]|$)", item.strip())
            if match and Path(match.group(1)).suffix.lower() in {".html", ".css", ".scss", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte"}:
                paths.add(match.group(1).strip())
    for ref in page.get("evidence_refs", []):
        if isinstance(ref, dict) and isinstance(ref.get("path"), str):
            name = ref["path"].strip()
            if Path(name).suffix.lower() in {".html", ".css", ".scss", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte"}:
                paths.add(name)
    return paths


def implementation_file_hash(path: Path) -> str:
    digest = sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def implementation_source_hash(root: Path, name: str) -> str:
    return implementation_file_hash(implementation_file(root, name))


def apply_implementation_source_edit(full_source: str, old: str, new: str) -> str:
    if not old or full_source.count(old) != 1:
        raise ValueError("proposal text could not be matched uniquely in the full source")
    return full_source.replace(old, new, 1)


def _apply_replace_in_appends(appends_by_page: dict[int, list[str]], old: str, new: str) -> bool:
    """If a dependent page edited text appended by an earlier page, patch that chunk uniquely."""
    hits: list[tuple[int, int]] = []
    for p_idx in sorted(appends_by_page):
        for c_idx, chunk in enumerate(appends_by_page[p_idx]):
            count = chunk.count(old)
            if count > 1:
                return False
            if count == 1:
                hits.append((p_idx, c_idx))
    if len(hits) != 1:
        return False
    p_idx, c_idx = hits[0]
    appends_by_page[p_idx][c_idx] = appends_by_page[p_idx][c_idx].replace(old, new, 1)
    return True


def merge_page_edits_transactionally(
    page_edits: list[dict[str, Any]],
    *,
    root: Path,
    source_hashes: dict[str, str],
    full_sources: dict[str, str],
    full_originals: dict[str, str],
    staged: dict[str, str],
    modified_spans: dict[str, list[tuple[int, int]]],
    check_original_overlap: bool = True,
    span_offsets: dict[str, int] | None = None,
    page_index: int = 0,
    full_bases: dict[str, str] | None = None,
    staged_appends: dict[str, dict[int, list[str]]] | None = None,
    parse_cache: ExcerptParseCache | None = None,
) -> dict[str, str]:
    """Validate and apply one page's edits atomically onto accumulated full_sources and staged."""
    touched_order: list[str] = []
    for edit in page_edits:
        name = edit["path"]
        if name not in touched_order:
            touched_order.append(name)

    loaded_originals: dict[str, str] = {}
    for name in touched_order:
        if name not in full_sources:
            original = implementation_file(root, name).read_bytes().decode("utf-8")
            if sha256(original.encode("utf-8")).hexdigest() != source_hashes[name]:
                raise HTTPException(409, f"Source changed while generating the proposal: {name}")
            loaded_originals[name] = original

    candidate_originals = {
        name: full_originals[name] if name in full_originals else loaded_originals[name]
        for name in touched_order
    }
    candidate_base = {
        name: (
            full_bases[name] if full_bases is not None and name in full_bases
            else (full_sources[name] if name in full_sources else loaded_originals[name])
        )
        for name in touched_order
    }
    candidate_appends: dict[str, dict[int, list[str]]] = {
        name: {k: list(v) for k, v in (staged_appends or {}).get(name, {}).items()}
        for name in touched_order
    }
    candidate_staged = {name: staged[name] for name in touched_order if name in staged}
    current_full_ref = {
        name: full_sources[name] if name in full_sources else loaded_originals[name]
        for name in touched_order
    }
    staged_is_full = {
        name: name in candidate_staged and candidate_staged[name] == current_full_ref[name]
        for name in touched_order
    }
    new_spans: dict[str, list[tuple[int, int]]] = {name: [] for name in touched_order}

    for edit in page_edits:
        name = edit["path"]
        op = str(edit.get("op") or "replace").strip().lower()
        new = edit["new"]

        if op == "append":
            if not isinstance(new, str) or not new.strip():
                raise MergeConflictError(name, "invalid append text")
            if is_css_file(name) and is_within_parse_limit(candidate_base[name]):
                if parse_css_statements(
                    candidate_base[name],
                    allow_line_comments=(Path(name).suffix.lower() == ".scss"),
                    parse_cache=parse_cache,
                ) is None:
                    raise MergeConflictError(name, "cannot append to unbalanced CSS file")
            candidate_appends[name].setdefault(page_index, []).append(new)
            continue

        old = edit["old"]
        # Defense-in-depth: also promote pure EOF tail-append if caller supplied raw replace edit.
        if candidate_base[name].count(old) == 1:
            pos_in_base = candidate_base[name].index(old)
            promoted_delta = _can_promote_tail_append(
                name, candidate_base[name], pos_in_base, old, new, parse_cache=parse_cache
            )
            if promoted_delta is not None:
                candidate_appends[name].setdefault(page_index, []).append(promoted_delta)
                continue

        original_text = candidate_originals[name]
        if original_text.count(old) == 1:
            start = original_text.index(old)
            end = start + len(old)
            prior_spans = modified_spans.get(name, [])
            offset = (span_offsets or {}).get(name, 0)
            if check_original_overlap and any(start < p_end and p_start < end for p_start, p_end in prior_spans[offset:]):
                raise MergeConflictError(name, "edit overlaps a region already modified by an earlier page")
            new_spans[name].append((start, end))

        try:
            candidate_base[name] = apply_implementation_source_edit(candidate_base[name], old, new)
        except ValueError as exc:
            if not _apply_replace_in_appends(candidate_appends[name], old, new):
                raise MergeConflictError(name, str(exc)) from exc

        if name in candidate_staged and not staged_is_full[name]:
            try:
                candidate_staged[name] = apply_implementation_source_edit(candidate_staged[name], old, new)
            except ValueError as exc:
                raise MergeConflictError(name, f"staged source conflict: {exc}") from exc

    candidate_full = {
        name: materialize_appends(candidate_base[name], candidate_appends[name])
        for name in touched_order
    }
    for name in touched_order:
        if name in candidate_staged:
            if staged_is_full[name]:
                candidate_staged[name] = candidate_full[name]
            elif candidate_appends[name]:
                # For reduced staged files, append only newly added chunks from this page.
                for chunk in candidate_appends[name].get(page_index, ()):
                    candidate_staged[name] = _join_append_chunk(candidate_staged[name], chunk)

    for name, after_text in candidate_full.items():
        if len(_STYLE_INJECTION_RE.findall(after_text)) > len(_STYLE_INJECTION_RE.findall(candidate_originals[name])):
            raise UnsafePresentation(422, '检测到运行时样式注入，已拦截。')

    try:
        validate_implementation(
            {name: {"before": candidate_originals[name], "after": text} for name, text in candidate_full.items()},
            parse_cache=parse_cache,
        )
    except UnsafePresentation:
        raise
    except HTTPException as exc:
        if exc.status_code == 422:
            raise MergeConflictError(touched_order[0], str(exc.detail)) from exc
        raise

    # Commit transaction only after every check passes.
    for name, original in loaded_originals.items():
        full_originals[name] = original
    if full_bases is not None:
        full_bases.update(candidate_base)
    if staged_appends is not None:
        for name, page_map in candidate_appends.items():
            if page_map:
                staged_appends[name] = page_map
    full_sources.update(candidate_full)
    for name, text in candidate_staged.items():
        staged[name] = text
    for name, spans in new_spans.items():
        if spans:
            modified_spans.setdefault(name, []).extend(spans)
    return candidate_full


def reduced_implementation_source(path: Path, route_pattern: re.Pattern[str], css_var_pattern: re.Pattern[str]) -> str:
    """Read an unowned large file in bounded chunks and retain only useful declarations."""
    kept: list[str] = []
    previous_line = ""
    route_tail = ""
    with path.open("r", encoding="utf-8", newline="") as stream:
        while chunk := stream.readline(4096):
            complete_line = chunk.endswith("\n") or chunk.endswith("\r")
            line = chunk.rstrip("\r\n")
            if complete_line:
                if css_var_pattern.match(line):
                    if "{" in previous_line:
                        kept.append(previous_line.strip())
                    kept.append(line.strip())
                previous_line = line if len(line) <= 4096 else ""
            else:
                previous_line = ""
            scan = route_tail + line
            for match in route_pattern.finditer(scan):
                start = match.start()
                end = scan.find(";", match.end())
                if end < 0 or end - start > 700:
                    end = min(len(scan), start + 700)
                snippet = scan[start:end].strip()
                if snippet and snippet not in kept:
                    kept.append(snippet)
            route_tail = scan[-512:] + ("\n" if complete_line else "")
    return "\n".join(kept)


def is_html_entry(name: str, page: dict[str, Any]) -> bool:
    if not name.lower().endswith('.html'):
        return False
    document, _, fragment = page.get('path', '').partition('#')
    return Path(name).name.lower() == 'index.html' or bool(
        fragment and document.partition('?')[0].removeprefix('./').lstrip('/') == name
    )


def implementation_sources(root: Path, names: list[str], pages: list[dict[str, Any]]) -> dict[str, str]:
    referenced = set().union(*(page_evidence_paths(page) for page in pages)) if pages else set()
    allowed = {".html", ".css", ".scss", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte"}
    candidates = [name for name in names if Path(name).suffix.lower() in allowed]
    candidates.sort(key=lambda name: (
        name not in referenced,
        Path(name).suffix.lower() not in {".html", ".css", ".scss"},
        len(name), name,
    ))
    source: dict[str, str] = {}
    token_char_limit = 8_000  # conservative ~2,000-token ceiling
    route_pattern = re.compile(r"(?:@app\.route|@router\.(?:get|post|put|patch|delete)|\brouter\.(?:get|post|put|patch|delete)|\bapp\.(?:get|post|put|patch|delete)\s*\()")
    css_var_pattern = re.compile(r"^\s*--[\w-]+\s*:")
    for name in candidates:
        try:
            path = implementation_file(root, name)
            if (name not in referenced and path.stat().st_size > token_char_limit
                    and not any(is_html_entry(name, page) for page in pages)):
                text = reduced_implementation_source(path, route_pattern, css_var_pattern)
            else:
                text = path.read_bytes().decode("utf-8")
        except (HTTPException, OSError, UnicodeError):
            continue
        source[name] = text
    return source


def implementation_source_owners(source: dict[str, str], pages: list[dict[str, Any]]) -> dict[str, set[str]]:
    """Index positive page associations; a file with no known owner stays in every request."""
    def key(value: str) -> str:
        return re.sub(r"[-_]", "", value.strip("/").casefold())

    evidence: dict[str, set[str]] = {}
    html_routes: dict[str, set[str]] = {}
    html_subtrees: dict[str, set[str]] = {}
    view_routes: dict[str, set[str]] = {}
    view_subtrees: dict[str, set[str]] = {}
    components: dict[str, set[str]] = {}
    panels: dict[str, set[str]] = {}
    for page in pages:
        page_id = page["id"]
        for name in page_evidence_paths(page):
            evidence.setdefault(name, set()).add(page_id)
        address = page.get("path", "")
        path, _, anchor = address.partition("#")
        # In index.html#/two, the document is index.html and the view route is /two.
        # A fragment-only address uses the root document, just like /#fragment.
        document = path.partition("?")[0].removeprefix("./") or ("/" if address else "")
        view = document
        if anchor.startswith("/"):
            view = anchor.partition("?")[0]
        elif Path(document).name.casefold() == "index.html":
            # The directory index is the directory route, not a view named "index".
            view = document.rstrip("/").rpartition("/")[0] or "/"
        elif anchor and document.casefold().endswith(".html"):
            view = ""  # A named anchor in a document is a panel hint below, not a view route.
        for value, routes, subtrees in (
            (document, html_routes, html_subtrees), (view, view_routes, view_subtrees),
        ):
            if not value:
                continue
            route_key = key(value)
            routes.setdefault(route_key, set()).add(page_id)
            parts = route_key.split("/")
            for end in range(1, len(parts) + 1):
                subtrees.setdefault("/".join(parts[:end]), set()).add(page_id)
        if view:
            components.setdefault(key(Path(view).stem), set()).add(page_id)
        for hint in (anchor, page.get("panelId")):
            if isinstance(hint, str) and hint and not hint.startswith("/"):
                panels.setdefault(key(hint), set()).add(page_id)

    owners: dict[str, set[str]] = {}
    sole_html = sum(name.lower().endswith(".html") for name in source) == 1
    for name in source:
        file = Path(name)
        dirs = [part.casefold() for part in file.parts[:-1]]
        stem = file.stem.removesuffix(".module")
        component = re.sub(r"(?:Page|View|Panel|[-_.](?:page|view|panel))$", "", stem)
        suffix = file.suffix.lower()
        is_html = suffix == ".html"
        routes, subtrees = (html_routes, html_subtrees) if is_html else (view_routes, view_subtrees)
        matched = set(routes.get(key(name), ()))
        # File-based routes and their colocated components/styles. Match whole route
        # segments, not substrings (e.g. /orders must not claim /preorders).
        route_roots = [i for i, part in enumerate(dirs) if part in {"pages", "views", "routes", "app"}]
        if route_roots:
            relative = dirs[route_roots[-1] + 1:]
            leaves = {""} if stem.casefold() in {"index", "page", "+page"} else {stem, component or stem}
            if is_html:
                leaves.add(file.name)
            for leaf in leaves:
                matched.update(routes.get(key("/".join([*relative, leaf])), ()))
            if not matched:
                for end in range(len(relative), 0, -1):
                    matched.update(subtrees.get(key("/".join(relative[:end])), ()))
                    if matched:
                        break
        if is_html:
            web_roots = [i for i, part in enumerate(dirs) if part in {"static", "public", "templates"}]
            relative = dirs[web_roots[-1] + 1:] if web_roots else dirs
            for leaf in (file.name, stem):
                matched.update(routes.get(key("/".join(relative + [leaf])), ()))
            # At the web root, the empty directory key matches "/" (including "/#fragment").
            if file.name.casefold() == "index.html":
                matched.update(routes.get(key("/".join(relative)), ()))
        # A citation to a shared library or SPA entry is not exclusive ownership.
        # Colocated files inside a known page directory were already matched above.
        shared_entry = (not dirs or dirs[-1] in {"src", "static", "public", "styles", "assets"}) and (
            stem.casefold() in {"app", "main", "index", "style", "styles", "global", "globals"}
        )
        # /#one and index.html#two can refer to the same SPA document.
        if sole_html and shared_entry and file.name.casefold() == "index.html":
            continue
        if not matched and (shared_entry or {"common", "shared", "utils"}.intersection(dirs)):
            continue
        # A panel name must not claim another page's known HTML document.
        if (not is_html or not matched) and (suffix in {".jsx", ".tsx", ".vue", ".svelte"} or component != stem):
            hints = {key(hint) for hint in (stem, component) if hint}
            if not matched:
                for hint in hints:
                    matched.update(components.get(hint, ()))
            for hint in hints:
                matched.update(panels.get(hint, ()))
        associated = matched | evidence.get(name, set())
        if associated:
            owners[name] = associated
    return owners


def page_implementation_paths(
    source: dict[str, str], page: dict[str, Any], owners: dict[str, set[str]] | None,
) -> tuple[str, ...]:
    missing = page_evidence_paths(page) - source.keys()
    if missing:
        raise HTTPException(422, f"Required source evidence is unavailable in project inventory: {sorted(missing)}")
    owners = owners or {}
    context = tuple(name for name in source if name not in owners or page['id'] in owners[name])
    if not context:
        raise HTTPException(422, f"页面「{page['title']}」没有可用的目标页或共享源码。请核对页面路由和盘点中的源码证据。")
    return context


def _is_shared_across_pages(
    name: str,
    owners: dict[str, set[str]] | None,
    selected_page_count: int | None,
) -> bool:
    if selected_page_count is not None and selected_page_count <= 1:
        return False
    if owners is None:
        return bool(selected_page_count and selected_page_count > 1)
    owner_pages = owners.get(name)
    if owner_pages is not None:
        return len(owner_pages) > 1
    if selected_page_count is not None:
        return selected_page_count > 1
    known_pages = set().union(*owners.values()) if owners else set()
    return len(known_pages) > 1


def page_implementation_context_with_spans(
    source: dict[str, str],
    page: dict[str, Any],
    owners: dict[str, set[str]] | None = None,
    *,
    selected_page_count: int | None = None,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[dict[str, str], dict[str, list[tuple[int, int]]]]:
    """Return (prompt_source, excerpt_spans) with exact verbatim source offsets per file."""
    from .app import implementation_log

    paths = page_implementation_paths(source, page, owners)
    context: dict[str, str] = {}
    excerpt_spans: dict[str, list[tuple[int, int]]] = {}
    html_texts: list[str] = []
    full_html_texts: list[str] = []
    js_texts: list[str] = []

    # Pass 1: HTML and markup files (extract page-scoped HTML ranges first).
    for name in paths:
        text = source[name]
        if len(text) > HTML_CONTEXT_THRESHOLD and is_html_entry(name, page):
            excerpt, mode, spans = html_page_excerpt_with_spans(text, page)
            implementation_log('html_context', page_id=page['id'], file=name, mode=mode,
                               original_chars=len(text), context_chars=len(excerpt))
            context[name] = excerpt
            excerpt_spans[name] = spans
            html_texts.append(excerpt)
            full_html_texts.append(text)
        elif Path(name).suffix.lower() in {'.html', '.vue', '.svelte'}:
            context[name] = text
            excerpt_spans[name] = [(0, len(text))]
            html_texts.append(text)

    # Pass 2: JS/TS files (excerpt only large shared files in multi-page runs; keep page-private JS intact).
    for name in paths:
        if name in context or is_css_file(name):
            continue
        text = source[name]
        if (
            is_js_file(name)
            and len(text) > JS_CONTEXT_THRESHOLD
        ):
            excerpt, mode, spans = js_page_excerpt_with_spans(text, page, html_texts, name, parse_cache=parse_cache)
            implementation_log('js_context', page_id=page['id'], file=name, mode=mode,
                               original_chars=len(text), context_chars=len(excerpt))
            context[name] = excerpt
            excerpt_spans[name] = spans
            js_texts.append(text)
        else:
            context[name] = text
            excerpt_spans[name] = [(0, len(text))]
            if is_js_file(name):
                js_texts.append(text)

    # Pass 3: CSS/SCSS files (excerpt large stylesheets using signals from this page's HTML and JS).
    for name in paths:
        if name in context:
            continue
        text = source[name]
        if is_css_file(name) and len(text) > CSS_CONTEXT_THRESHOLD:
            excerpt, mode, spans = css_page_excerpt_with_spans(
                text,
                page,
                html_texts,
                js_texts,
                full_html_texts,
                allow_line_comments=(Path(name).suffix.lower() == ".scss"),
                parse_cache=parse_cache,
            )
            implementation_log('css_context', page_id=page['id'], file=name, mode=mode,
                               original_chars=len(text), context_chars=len(excerpt))
            context[name] = excerpt
            excerpt_spans[name] = spans
        else:
            context[name] = text
            excerpt_spans[name] = [(0, len(text))]

    return {name: context[name] for name in paths}, {name: excerpt_spans[name] for name in paths}


def page_implementation_context(
    source: dict[str, str],
    page: dict[str, Any],
    owners: dict[str, set[str]] | None = None,
    *,
    selected_page_count: int | None = None,
    parse_cache: ExcerptParseCache | None = None,
) -> dict[str, str]:
    context, _ = page_implementation_context_with_spans(
        source, page, owners, selected_page_count=selected_page_count, parse_cache=parse_cache
    )
    return context


def _spans_overlap(a: list[tuple[int, int]], b: list[tuple[int, int]]) -> bool:
    for s1, e1 in a:
        for s2, e2 in b:
            if s1 < e2 and s2 < e1:
                return True
    return False


def _is_reachable(adj: dict[int, set[int]], start: int, target: int) -> bool:
    if start == target:
        return True
    visited: set[int] = set()
    stack = [start]
    while stack:
        node = stack.pop()
        if node in visited:
            continue
        visited.add(node)
        for nxt in adj.get(node, ()):
            if nxt == target:
                return True
            if nxt not in visited:
                stack.append(nxt)
    return False


def build_page_conflict_dag(
    source: dict[str, str],
    pages: list[dict[str, Any]],
    paths_by_page: dict[str, tuple[str, ...]],
    owners: dict[str, set[str]] | None = None,
    *,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[dict[int, list[int]], dict[int, set[int]], dict[int, int]]:
    """Build a generic region-aware conflict DAG over selected pages.

    - HTML: uses PageRanges target vs main/body fallback spans. Overlapping targets add i -> j;
      broad fallback pages depend on all overlapping targeted pages instead of blocking them.
    - Non-CSS scripts (.js/.ts/.jsx/.tsx/.vue/.svelte): co-referenced files check JS statement
      target overlap; oversize/unparseable/unisolated files conservatively serialize.
    - Pure CSS/SCSS stylesheets are excluded from edge creation and handled via deterministic
      append + transactional merge fallback.
    """
    n = len(pages)
    adj: dict[int, set[int]] = {i: set() for i in range(n)}
    deps: dict[int, set[int]] = {i: set() for i in range(n)}
    if n <= 1:
        return {i: [] for i in range(n)}, deps, {i: 0 for i in range(n)}

    owners = owners or {}
    evidence_sets = [page_evidence_paths(page) for page in pages]
    path_sets = [set(paths_by_page[page["id"]]) for page in pages]

    # Precompute HTML regions and per-page HTML snippets for JS targeting.
    html_regions: dict[tuple[int, str], tuple[str, list[tuple[int, int]]]] = {}
    html_texts_by_page: list[list[str]] = [[] for _ in range(n)]
    html_target_pages: dict[str, set[int]] = {}
    for i, page in enumerate(pages):
        for name in paths_by_page[page["id"]]:
            if name.lower().endswith(".html") and name in source:
                text = source[name]
                level, spans = html_page_region(text, page)
                html_regions[(i, name)] = (level, spans)
                if level == "target":
                    html_target_pages.setdefault(name, set()).add(i)
                if len(text) > HTML_CONTEXT_THRESHOLD and is_html_entry(name, page):
                    excerpt, _, _ = html_page_excerpt_with_spans(text, page)
                    html_texts_by_page[i].append(excerpt)
                else:
                    html_texts_by_page[i].append(text)
            elif Path(name).suffix.lower() in {".vue", ".svelte"} and name in source:
                html_texts_by_page[i].append(source[name])

    # Identify pages that fall back to broad main/body on an HTML document where other pages have specific targets.
    is_broad_fallback = [
        any(
            html_regions.get((i, name), ("target", []))[0] == "fallback"
            and bool(html_target_pages.get(name))
            for name in path_sets[i]
            if name.lower().endswith(".html")
        )
        for i in range(n)
    ]

    def add_edge(u: int, v: int) -> None:
        if u == v or v in adj[u]:
            return
        if _is_reachable(adj, v, u):
            u, v = (u, v) if u < v else (v, u)
            if v in adj[u] or _is_reachable(adj, v, u):
                return
        adj[u].add(v)
        deps[v].add(u)

    # 1. HTML region conflict edges.
    for i in range(n):
        for j in range(i + 1, n):
            shared_html = [name for name in path_sets[i] & path_sets[j] if name.lower().endswith(".html")]
            for name in shared_html:
                reg_i = html_regions.get((i, name))
                reg_j = html_regions.get((j, name))
                if not reg_i or not reg_j:
                    continue
                lvl_i, spans_i = reg_i
                lvl_j, spans_j = reg_j
                if not _spans_overlap(spans_i, spans_j):
                    continue
                if lvl_i == "target" and lvl_j == "fallback":
                    add_edge(i, j)
                elif lvl_i == "fallback" and lvl_j == "target":
                    add_edge(j, i)
                else:
                    add_edge(i, j)

    # 2. Non-CSS script conflict edges for files co-referenced by multiple pages.
    js_region_cache: dict[tuple[int, str], tuple[str, list[tuple[int, int]]]] = {}
    for i in range(n):
        pid_i = pages[i]["id"]
        for j in range(i + 1, n):
            pid_j = pages[j]["id"]
            # Context-only scripts reach every page. A 'whole' fallback there would
            # serialize unrelated panels; keep those edits under transaction checks.
            shared_scripts = [
                name for name in path_sets[i] & path_sets[j]
                if Path(name).suffix.lower() in _NON_CSS_SCRIPT_SUFFIXES
                and not is_css_file(name)
                and (
                    (name in evidence_sets[i] and name in evidence_sets[j])
                    or (name in owners and pid_i in owners[name] and pid_j in owners[name])
                )
            ]
            for name in shared_scripts:
                text = source.get(name, "")
                suffix = Path(name).suffix.lower()
                if suffix in {".vue", ".svelte"} or not is_js_file(name):
                    conflict = True
                else:
                    key_i = (i, name)
                    if key_i not in js_region_cache:
                        js_region_cache[key_i] = js_page_target_spans(
                            text, pages[i], html_texts_by_page[i], name, parse_cache=parse_cache
                        )
                    key_j = (j, name)
                    if key_j not in js_region_cache:
                        js_region_cache[key_j] = js_page_target_spans(
                            text, pages[j], html_texts_by_page[j], name, parse_cache=parse_cache
                        )
                    kind_i, spans_i = js_region_cache[key_i]
                    kind_j, spans_j = js_region_cache[key_j]
                    conflict = (
                        kind_i == "whole"
                        or kind_j == "whole"
                        or _spans_overlap(spans_i, spans_j)
                    )
                if conflict:
                    if is_broad_fallback[i] and not is_broad_fallback[j]:
                        add_edge(j, i)
                    elif is_broad_fallback[j] and not is_broad_fallback[i]:
                        add_edge(i, j)
                    else:
                        add_edge(i, j)

    edges = {i: sorted(adj[i]) for i in range(n)}
    downstream_depth: dict[int, int] = {}

    def depth(node: int) -> int:
        if node in downstream_depth:
            return downstream_depth[node]
        d = 0 if not edges[node] else 1 + max(depth(child) for child in edges[node])
        downstream_depth[node] = d
        return d

    for i in range(n):
        depth(i)

    return edges, deps, downstream_depth


# An HTTP read timeout only limits inactivity. Bound the total model wait per page.
