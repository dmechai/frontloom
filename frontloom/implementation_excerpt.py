"""Extract verbatim CSS/SCSS and shared JS ranges for page-specific model prompts only."""
from __future__ import annotations

import bisect
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path
import re
from threading import Lock
from typing import Any

CSS_CONTEXT_THRESHOLD = 20_000
JS_CONTEXT_THRESHOLD = 8_000
MAX_JS_CONTEXT_CHARS = 8_000
MAX_EXCERPT_PARSE_BYTES = 1_000_000
OMITTED_COMMENT = "/* omitted */"
OMITTED_MARKER_RE = re.compile(
    r"(?:<!--\s*omitted(?:\s*;\s*lines?\s+\d+(?:-\d+)?)?\s*-->|/\*\s*omitted(?:\s*;\s*lines?\s+\d+(?:-\d+)?)?\s*\*/)",
    re.I,
)
_EXCERPT_SPLIT_RE = re.compile(
    r"\n?(?:<!--\s*omitted(?:\s*;\s*lines?\s+\d+(?:-\d+)?)?\s*-->|/\*\s*omitted(?:\s*;\s*lines?\s+\d+(?:-\d+)?)?\s*\*/)\n?",
    re.I,
)

_CSS_SUFFIXES = {".css", ".scss"}
_JS_SUFFIXES = {".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx"}

_JS_REGEX_PREV_CHARS = frozenset("([{:;,=!&|+-*%^~<>?\n")
_JS_REGEX_PREV_KEYWORDS = frozenset({
    "return", "case", "throw", "typeof", "void", "delete", "in", "of", "new", "yield", "await",
})
_CSS_ALWAYS_KEEP_AT_PREFIXES = ("@font-face", "@property", "@page", "@counter-style")
_CSS_KEYFRAMES_PREFIXES = ("@keyframes", "@-webkit-keyframes")
_SHORT_JS_DECLARATION_CHARS = 600
_JS_EVIDENCE_CONTEXT_LINES = 10


def is_css_file(name: str) -> bool:
    return Path(name).suffix.lower() in _CSS_SUFFIXES


def is_js_file(name: str) -> bool:
    return Path(name).suffix.lower() in _JS_SUFFIXES


def is_within_parse_limit(text: str, max_bytes: int | None = MAX_EXCERPT_PARSE_BYTES) -> bool:
    if max_bytes is None:
        return True
    if len(text) > max_bytes:
        return False
    if len(text) > max_bytes // 4 and len(text.encode("utf-8")) > max_bytes:
        return False
    return True


def split_excerpt_segments(excerpt: str) -> list[str]:
    """Split an excerpt on omitted separators; every non-empty piece must be verbatim in source."""
    return [segment for segment in _EXCERPT_SPLIT_RE.split(excerpt) if segment]


class ExcerptParseCache:
    """Thread-safe, per-plan local cache for CSS/JS statement spans (never retains full texts)."""

    def __init__(self, max_entries: int = 64) -> None:
        self._lock = Lock()
        self._max_entries = max_entries
        self._entries: dict[tuple[str, int, str], tuple[tuple[int, int], ...] | None] = {}

    def _key(self, kind: str, text: str) -> tuple[str, int, str]:
        return (kind, len(text), sha256(text.encode("utf-8")).hexdigest())

    def get(self, kind: str, text: str) -> tuple[bool, tuple[tuple[int, int], ...] | None]:
        key = self._key(kind, text)
        with self._lock:
            if key in self._entries:
                return True, self._entries[key]
        return False, None

    def set(self, kind: str, text: str, value: tuple[tuple[int, int], ...] | None) -> None:
        key = self._key(kind, text)
        with self._lock:
            if len(self._entries) >= self._max_entries and key not in self._entries:
                self._entries.pop(next(iter(self._entries)))
            self._entries[key] = value


def _line_starts(source: str) -> list[int]:
    return [0, *(m.end() for m in re.finditer("\n", source))]


def _offset_to_line(line_starts: list[int], offset: int) -> int:
    return bisect.bisect_right(line_starts, max(0, offset))


def _normalize_hint(value: str) -> str:
    return re.sub(r"[-_]", "", value.strip("#./").casefold())


def _page_route_hints(page: dict[str, Any]) -> set[str]:
    path, _, fragment = (page.get("path") or "").partition("#")
    route = (fragment or path).partition("?")[0].rstrip("/")
    raw_values = [
        page.get("panelId"),
        page.get("id"),
        route,
        route.split("/")[-1].removesuffix(".html") if route else "",
    ]
    hints = set()
    for value in raw_values:
        if not isinstance(value, str) or not value:
            continue
        cleaned = value.strip("#./")
        if cleaned and cleaned.casefold() not in {"index", "index.html"}:
            hints.add(cleaned.casefold())
            hints.add(_normalize_hint(cleaned))
    return {h for h in hints if h}


class _HtmlSignalExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.ids: set[str] = set()
        self.classes: set[str] = set()
        self.attrs: set[str] = set()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        for key, value in attrs:
            if key == "id" and value:
                self.ids.add(value)
            elif key == "class" and value:
                self.classes.update(value.split())
            elif key.startswith(("data-", "aria-")) or key == "role":
                self.attrs.add(key)


def _extract_root_tag_signals(html_text: str) -> tuple[set[str], set[str], set[str]]:
    """Extract id/class/data-* on <html> and <body> tags even when body was excerpted."""
    ids: set[str] = set()
    classes: set[str] = set()
    attrs: set[str] = set()
    if not is_within_parse_limit(html_text):
        return ids, classes, attrs
    for match in re.finditer(r"<(?:html|body)\b[^>]*>", html_text, flags=re.I):
        parser = _HtmlSignalExtractor()
        try:
            parser.feed(match.group(0))
            parser.close()
        except (AssertionError, ValueError):
            continue
        ids.update(parser.ids)
        classes.update(parser.classes)
        attrs.update(parser.attrs)
    return ids, classes, attrs


def extract_page_signals(
    page: dict[str, Any],
    html_texts: list[str],
    js_texts: list[str],
    full_html_texts: list[str] | None = None,
) -> tuple[set[str], set[str], set[str], set[str]]:
    """Collect ids, classes, data/aria attrs and brief tokens referenced by this page."""
    ids: set[str] = set()
    classes: set[str] = set()
    attrs: set[str] = set()

    for text in html_texts:
        if not is_within_parse_limit(text):
            continue
        parser = _HtmlSignalExtractor()
        try:
            parser.feed(text)
            parser.close()
        except (AssertionError, ValueError):
            pass
        ids.update(parser.ids)
        classes.update(parser.classes)
        attrs.update(parser.attrs)

    for text in full_html_texts or ():
        r_ids, r_classes, r_attrs = _extract_root_tag_signals(text)
        ids.update(r_ids)
        classes.update(r_classes)
        attrs.update(r_attrs)

    for text in js_texts:
        if not is_within_parse_limit(text):
            continue
        for m in re.finditer(r"""(?:\$|getElementById)\(\s*['"]([A-Za-z_][\w-]*)['"]\s*\)""", text):
            ids.add(m.group(1))
        for m in re.finditer(r"""['"][^'"\n]*#([A-Za-z_][\w-]*)""", text):
            ids.add(m.group(1))
        for m in re.finditer(r"""classList\.(?:add|remove|toggle|contains|replace)\(([^)\n]{1,240})\)""", text):
            for cm in re.finditer(r"""['"]([A-Za-z_][\w-]*)['"]""", m.group(1)):
                classes.add(cm.group(1))
        for m in re.finditer(r"""\bclassName\s*=\s*([^;\n]{1,240})""", text):
            for cm in re.finditer(r"""['"]([^'"\n]+)['"]""", m.group(1)):
                for token in cm.group(1).split():
                    if re.fullmatch(r"[A-Za-z_][\w-]*", token):
                        classes.add(token)
        for m in re.finditer(r"""\bclass\s*=\s*['"]([^'"\n]+)['"]""", text):
            for token in m.group(1).split():
                if re.fullmatch(r"[A-Za-z_][\w-]*", token):
                    classes.add(token)
        for m in re.finditer(r"""\bnode\(\s*['"][^'"]+['"]\s*,\s*[^,\n]+,\s*([^)\n]{1,200})\)""", text):
            for cm in re.finditer(r"""['"]([^'"\n]+)['"]""", m.group(1)):
                for token in cm.group(1).split():
                    if re.fullmatch(r"[A-Za-z_][\w-]*", token):
                        classes.add(token)
        for m in re.finditer(r"""querySelector(?:All)?\(\s*['"]([^'"\n]+)['"]""", text):
            sel = m.group(1)
            ids.update(re.findall(r"#([A-Za-z_][\w-]*)", sel))
            classes.update(re.findall(r"\.([A-Za-z_][\w-]*)", sel))
            attrs.update(re.findall(r"\[((?:data|aria)-[\w-]+|role)\b", sel))
        # Capture kebab-case class/state tokens referenced dynamically (e.g. ternary expressions).
        for m in re.finditer(r"""['"]([a-z][a-z0-9]*(?:-[a-z0-9]+)+)['"]""", text):
            classes.add(m.group(1))
        for m in re.finditer(r"""dataset\.([A-Za-z_]\w*)""", text):
            kebab = re.sub(r"([A-Z])", lambda match: "-" + match.group(1).lower(), m.group(1))
            attrs.add("data-" + kebab)
        for m in re.finditer(r"""(?:get|set|remove|has)Attribute\(\s*['"]((?:data|aria)-[\w-]+|role)['"]""", text):
            attrs.add(m.group(1))

    brief = page.get("document") or ""
    if isinstance(brief, str) and brief:
        ids.update(re.findall(r"#([A-Za-z_][\w-]*)", brief))
        classes.update(re.findall(r"(?<![A-Za-z0-9_])\.([A-Za-z_][\w-]+)", brief))

    hints = _page_route_hints(page)
    return ids, classes, attrs, hints


def parse_css_statements(
    text: str,
    *,
    allow_line_comments: bool = False,
    max_bytes: int | None = MAX_EXCERPT_PARSE_BYTES,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[tuple[int, int], ...] | None:
    """Split CSS/SCSS text into top-level statement spans (start, end); return None on imbalance or oversize."""
    if not is_within_parse_limit(text, max_bytes):
        return None
    cache_kind = "scss" if allow_line_comments else "css"
    if parse_cache is not None:
        hit, cached = parse_cache.get(cache_kind, text)
        if hit:
            return cached

    n = len(text)
    i = 0
    stmts: list[tuple[int, int]] = []
    start = 0
    depth = 0
    in_str: str | None = None
    in_comment = False
    in_line_comment = False

    while i < n:
        ch = text[i]
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
            i += 1
            continue
        if in_comment:
            if ch == "*" and i + 1 < n and text[i + 1] == "/":
                in_comment = False
                i += 2
            else:
                i += 1
            continue
        if in_str is not None:
            if ch == "\\":
                i += 2
            elif ch == in_str:
                in_str = None
                i += 1
            else:
                i += 1
            continue
        if allow_line_comments and ch == "/" and i + 1 < n and text[i + 1] == "/":
            in_line_comment = True
            i += 2
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            in_comment = True
            i += 2
            continue
        if ch in ('"', "'"):
            in_str = ch
            i += 1
            continue
        if ch == "{":
            depth += 1
            i += 1
            continue
        if ch == "}":
            if depth == 0:
                if parse_cache is not None:
                    parse_cache.set(cache_kind, text, None)
                return None
            depth -= 1
            i += 1
            if depth == 0:
                stmts.append((start, i))
                start = i
            continue
        if ch == ";" and depth == 0:
            i += 1
            stmts.append((start, i))
            start = i
            continue
        i += 1

    if depth != 0 or in_comment or in_str is not None:
        if parse_cache is not None:
            parse_cache.set(cache_kind, text, None)
        return None
    tail = text[start:]
    tail = re.sub(r"/\*.*?\*/", "", tail, flags=re.S)
    if allow_line_comments:
        tail = re.sub(r"//[^\n]*", "", tail)
    if tail.strip():
        if parse_cache is not None:
            parse_cache.set(cache_kind, text, None)
        return None
    result = tuple(stmts)
    if parse_cache is not None:
        parse_cache.set(cache_kind, text, result)
    return result


def _split_top_level_commas(selector: str) -> list[str]:
    parts: list[str] = []
    depth = 0
    in_str: str | None = None
    start = 0
    for i, ch in enumerate(selector):
        if in_str is not None:
            if ch == in_str and (i == 0 or selector[i - 1] != "\\"):
                in_str = None
            continue
        if ch in ('"', "'"):
            in_str = ch
        elif ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            parts.append(selector[start:i])
            start = i + 1
    parts.append(selector[start:])
    return [part.strip() for part in parts if part.strip()]


def _strip_quoted_and_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
    return re.sub(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'', '""', text)


def _extract_balanced_parens(text: str, prefix_pattern: str) -> tuple[str, list[tuple[str, str]]]:
    results: list[tuple[str, str]] = []
    out: list[str] = []
    i = 0
    n = len(text)
    pattern = re.compile(prefix_pattern, re.I)
    while i < n:
        match = pattern.search(text, i)
        if not match:
            out.append(text[i:])
            break
        out.append(text[i:match.start()])
        j = match.end()
        depth = 1
        while j < n and depth > 0:
            if text[j] == "(":
                depth += 1
            elif text[j] == ")":
                depth -= 1
            j += 1
        results.append((match.group(1).lower(), text[match.end():j - 1]))
        i = j
    return "".join(out), results


def _selector_branch_matches(
    branch: str,
    ids: set[str],
    classes: set[str],
    attrs: set[str],
    hints: set[str],
) -> bool:
    clean = _strip_quoted_and_comments(branch)
    # Negated selectors inside :not(...) do not require the negated token to exist on the page.
    clean, _ = _extract_balanced_parens(clean, r":(not)\(")
    outer, funcs = _extract_balanced_parens(clean, r":(is|where|has)\(")
    for _, inner in funcs:
        sub_branches = _split_top_level_commas(inner)
        if sub_branches and not any(
            _selector_branch_matches(sub, ids, classes, attrs, hints) for sub in sub_branches
        ):
            return False

    no_attrs = re.sub(r"\[[^\]]*\]", "", outer)
    sel_ids = set(re.findall(r"#([A-Za-z_][\w-]*)", no_attrs))
    sel_classes = set(re.findall(r"\.([A-Za-z_][\w-]*)", no_attrs))
    if sel_ids and not sel_ids.issubset(ids):
        return False
    if sel_classes and not sel_classes.issubset(classes):
        return False

    # Pure element / :root / matched id/class rules pass unless restricted to an unrelated page attribute value.
    if not sel_ids and not sel_classes:
        attr_pairs = re.findall(
            r"""\[((?:data|aria)-[\w-]+|role)(?:\s*[~|^$*]?=\s*['"]?([^'"\]]+)['"]?)?\]""",
            branch,
        )
        if attr_pairs:
            # If any attribute is explicitly observed or matches a page hint, keep it;
            # also keep common state/accessibility attributes so global interaction rules survive.
            for attr_name, attr_val in attr_pairs:
                if attr_name in attrs or attr_name.startswith("aria-") or attr_name == "role":
                    continue
                val_norm = _normalize_hint(attr_val) if attr_val else ""
                if val_norm and val_norm in hints:
                    continue
                return False
    return True


def _gap_has_code(gap: str, *, is_js: bool = False) -> bool:
    cleaned = re.sub(r"/\*.*?\*/", "", gap, flags=re.S)
    if is_js:
        cleaned = re.sub(r"//[^\n]*", "", cleaned)
    return bool(cleaned.strip())


def _render_verbatim_spans(
    source: str,
    spans: list[tuple[int, int]],
    *,
    is_js: bool = False,
) -> tuple[str, list[tuple[int, int]]]:
    """Render verbatim slices with line-anchored omitted separators; every segment is source[s:e]."""
    if not spans:
        return "", []
    ordered = sorted((s, e) for s, e in spans if 0 <= s < e <= len(source))
    if not ordered:
        return "", []

    # Merge overlapping spans and coalesce spans separated only by whitespace/comments.
    merged: list[tuple[int, int]] = [ordered[0]]
    for start, end in ordered[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end:
            if end > prev_end:
                merged[-1] = (prev_start, end)
        elif not _gap_has_code(source[prev_end:start], is_js=is_js):
            merged[-1] = (prev_start, end)
        else:
            merged.append((start, end))

    line_starts = _line_starts(source)
    parts: list[str] = []
    final_spans: list[tuple[int, int]] = []
    prev_end: int | None = None
    for idx, (start, end) in enumerate(merged):
        adj_start = start
        if idx > 0:
            # Trim a single leading newline after the separator's newline while staying 100% verbatim.
            if adj_start + 1 < end and source[adj_start:adj_start + 2] == "\r\n":
                adj_start += 2
            elif adj_start < end and source[adj_start] == "\n":
                adj_start += 1
        if adj_start >= end:
            adj_start = start
        if prev_end is not None:
            gap = source[prev_end:adj_start]
            leading_ws = len(gap) - len(gap.lstrip(" \t\r\n"))
            trailing_ws = len(gap) - len(gap.rstrip(" \t\r\n"))
            code_start = prev_end + leading_ws if leading_ws < len(gap) else prev_end
            code_end = max(code_start, adj_start - trailing_ws - 1) if trailing_ws < len(gap) else max(prev_end, adj_start - 1)
            l1 = _offset_to_line(line_starts, code_start)
            l2 = _offset_to_line(line_starts, code_end)
            parts.append(f"\n/* omitted; lines {l1}-{l2} */\n")
        parts.append(source[adj_start:end])
        final_spans.append((adj_start, end))
        prev_end = end
    return "".join(parts), final_spans


def css_page_excerpt_with_spans(
    source: str,
    page: dict[str, Any],
    html_texts: list[str],
    js_texts: list[str],
    full_html_texts: list[str] | None = None,
    *,
    allow_line_comments: bool = False,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[str, str, list[tuple[int, int]]]:
    """Return (excerpt, mode, verbatim_spans) for a large CSS/SCSS stylesheet."""
    full_spans = [(0, len(source))]
    stmts = parse_css_statements(
        source,
        allow_line_comments=allow_line_comments,
        parse_cache=parse_cache,
    )
    if not stmts:
        return source, "full_fallback", full_spans

    ids, classes, attrs, hints = extract_page_signals(page, html_texts, js_texts, full_html_texts)

    def filter_statements(
        src: str,
        span_list: tuple[tuple[int, int], ...] | list[tuple[int, int]],
        base_offset: int,
    ) -> tuple[list[tuple[int, int]], dict[str, tuple[int, int]]]:
        kept: list[tuple[int, int]] = []
        keyframes: dict[str, tuple[int, int]] = {}
        for start, end in span_list:
            raw = src[start:end]
            clean = re.sub(r"/\*.*?\*/", "", raw, flags=re.S)
            if allow_line_comments:
                clean = re.sub(r"//[^\n]*", "", clean)
            clean = clean.strip()
            if not clean:
                continue
            abs_start = base_offset + start
            abs_end = base_offset + end
            if clean.startswith("@"):
                head = clean.split("{", 1)[0].strip()
                head_lower = head.lower()
                if (
                    "{" not in clean
                    or head_lower.startswith(_CSS_ALWAYS_KEEP_AT_PREFIXES)
                    or "prefers-reduced-motion" in head_lower
                ):
                    kept.append((abs_start, abs_end))
                elif head_lower.startswith(_CSS_KEYFRAMES_PREFIXES):
                    tokens = head.split()
                    if len(tokens) >= 2:
                        keyframes[tokens[1]] = (abs_start, abs_end)
                else:
                    brace = raw.find("{")
                    body_start = start + brace + 1
                    body_end = end - 1
                    inner_src = src[body_start:body_end]
                    inner_stmts = parse_css_statements(
                        inner_src,
                        allow_line_comments=allow_line_comments,
                    )
                    if inner_stmts is None:
                        kept.append((abs_start, abs_end))
                    else:
                        sub_kept, sub_kf = filter_statements(inner_src, inner_stmts, base_offset + body_start)
                        keyframes.update(sub_kf)
                        if sub_kept:
                            kept_chars = sum(se - ss for ss, se in sub_kept)
                            if (end - start) < 1500 or kept_chars >= len(inner_src) * 0.7:
                                kept.append((abs_start, abs_end))
                            else:
                                # Flatten directly into verbatim source coordinates: header + kept inner spans + closing brace.
                                kept.append((abs_start, base_offset + body_start))
                                kept.extend(sub_kept)
                                kept.append((base_offset + body_end, abs_end))
                continue

            brace = raw.find("{")
            if brace < 0:
                kept.append((abs_start, abs_end))
                continue
            selector, body = raw[:brace], raw[brace:]
            # Keep design token / CSS custom property declarations unconditionally.
            if re.search(r"(?:^|[;{\s])--[\w-]+\s*:", body):
                kept.append((abs_start, abs_end))
                continue
            branches = _split_top_level_commas(selector)
            if any(_selector_branch_matches(branch, ids, classes, attrs, hints) for branch in branches):
                kept.append((abs_start, abs_end))
        return kept, keyframes

    kept_spans, kf_map = filter_statements(source, stmts, 0)
    if kf_map:
        prelim, _ = _render_verbatim_spans(source, kept_spans, is_js=False)
        for kf_name, (ks, ke) in kf_map.items():
            if re.search(rf"\b{re.escape(kf_name)}\b", prelim):
                kept_spans.append((ks, ke))

    excerpt, final_spans = _render_verbatim_spans(source, kept_spans, is_js=False)
    if not excerpt or len(excerpt) >= len(source):
        return source, "full_fallback", full_spans
    return excerpt, "target", final_spans


def css_page_excerpt(
    source: str,
    page: dict[str, Any],
    html_texts: list[str],
    js_texts: list[str],
    full_html_texts: list[str] | None = None,
    *,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[str, str]:
    """Return a verbatim page-scoped excerpt of a large CSS/SCSS stylesheet."""
    excerpt, mode, _ = css_page_excerpt_with_spans(
        source, page, html_texts, js_texts, full_html_texts, parse_cache=parse_cache
    )
    return excerpt, mode


def parse_js_statements(
    text: str,
    *,
    max_bytes: int | None = MAX_EXCERPT_PARSE_BYTES,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[tuple[int, int], ...] | None:
    """Split JS/TS text into top-level statement spans (start, end); return None on imbalance or oversize."""
    if not is_within_parse_limit(text, max_bytes):
        return None
    if parse_cache is not None:
        hit, cached = parse_cache.get("js", text)
        if hit:
            return cached

    n = len(text)
    i = 0
    stmts: list[tuple[int, int]] = []
    start = 0
    brace = 0
    paren = 0
    bracket = 0
    in_str: str | None = None
    in_line_comment = False
    in_block_comment = False
    template_expr_depths: list[int] = []

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
            i += 1
            continue
        if in_block_comment:
            if ch == "*" and nxt == "/":
                in_block_comment = False
                i += 2
            else:
                i += 1
            continue
        if in_str == "`":
            if ch == "\\":
                i += 2
                continue
            if ch == "$" and nxt == "{":
                template_expr_depths.append(brace)
                brace += 1
                in_str = None
                i += 2
                continue
            if ch == "`":
                in_str = None
            i += 1
            continue
        if in_str is not None:
            if ch == "\\":
                i += 2
                continue
            if ch == in_str:
                in_str = None
            i += 1
            continue
        if ch == "/" and nxt == "/":
            in_line_comment = True
            i += 2
            continue
        if ch == "/" and nxt == "*":
            in_block_comment = True
            i += 2
            continue
        if ch in ('"', "'", "`"):
            in_str = ch
            i += 1
            continue
        if ch == "/" and nxt not in ("/", "*"):
            j = i - 1
            while j >= 0 and text[j] in " \t\r\n":
                j -= 1
            prev = text[j] if j >= 0 else ""
            is_regex = prev in _JS_REGEX_PREV_CHARS or prev == ""
            if not is_regex and j >= 0 and (text[j].isalnum() or text[j] in "_$"):
                k = j
                while k >= 0 and (text[k].isalnum() or text[k] in "_$"):
                    k -= 1
                if text[k + 1:j + 1] in _JS_REGEX_PREV_KEYWORDS:
                    is_regex = True
            if is_regex:
                i += 1
                in_cls = False
                while i < n:
                    rc = text[i]
                    if rc == "\\":
                        i += 2
                        continue
                    if rc == "[":
                        in_cls = True
                    elif rc == "]":
                        in_cls = False
                    elif rc == "/" and not in_cls:
                        i += 1
                        break
                    elif rc == "\n":
                        break
                    i += 1
                continue
        if ch == "{":
            brace += 1
        elif ch == "}":
            if brace == 0:
                if parse_cache is not None:
                    parse_cache.set("js", text, None)
                return None
            brace -= 1
            if template_expr_depths and brace == template_expr_depths[-1]:
                template_expr_depths.pop()
                in_str = "`"
                i += 1
                continue
            if brace == 0 and paren == 0 and bracket == 0:
                j = i + 1
                while j < n and text[j] in " \t":
                    j += 1
                if j < n and text[j] == ";":
                    i = j
                stmts.append((start, i + 1))
                start = i + 1
        elif ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == ";" and brace == 0 and paren == 0 and bracket == 0:
            stmts.append((start, i + 1))
            start = i + 1
        i += 1

    if brace != 0 or paren != 0 or bracket != 0 or in_str is not None or in_block_comment:
        if parse_cache is not None:
            parse_cache.set("js", text, None)
        return None
    if start < n and text[start:].strip():
        stmts.append((start, n))
    result = tuple(stmts)
    if parse_cache is not None:
        parse_cache.set("js", text, result)
    return result


def _js_declared_name(statement: str) -> str | None:
    stripped = re.sub(r"^\s*(?:/\*.*?\*/\s*|//[^\n]*\n\s*)*", "", statement, flags=re.S)
    match = re.match(
        r"(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+|class\s+|(?:const|let|var)\s+)([A-Za-z_$][\w$]*)",
        stripped,
    )
    return match.group(1) if match else None


def _evidence_line_ranges(page: dict[str, Any], filename: str) -> list[tuple[int, int]]:
    ranges: list[tuple[int, int]] = []
    for ref in page.get("evidence_refs") or ():
        if not isinstance(ref, dict) or ref.get("path") != filename:
            continue
        start = ref.get("start_line") or ref.get("line")
        end = ref.get("end_line") or start
        if isinstance(start, int) and isinstance(end, int) and start > 0 and end >= start:
            ranges.append((max(1, start - _JS_EVIDENCE_CONTEXT_LINES), end + _JS_EVIDENCE_CONTEXT_LINES))
    return ranges


_GENERIC_JS_CLASSES = frozenset({
    "hidden", "active", "open", "quiet", "primary", "outline", "panel", "small", "muted",
    "button-row", "empty-state", "feedback", "selected", "disabled", "loading", "error",
})


def _js_page_matched_statement_indices(
    source: str,
    stmts: tuple[tuple[int, int], ...],
    page: dict[str, Any],
    html_texts: list[str],
    filename: str = "",
) -> tuple[set[int], set[int], dict[str, int]]:
    """Return (header_indices, targeted_indices, declared_map) for a JS/TS file."""
    scoped_html = [
        re.sub(r"<(?:header|nav|footer)\b[^>]*>.*?</(?:header|nav|footer)>", "", text, flags=re.S | re.I)
        for text in html_texts
        if is_within_parse_limit(text)
    ]
    ids, classes, _, hints = extract_page_signals(page, scoped_html, [])
    specific_classes = {cls for cls in classes if "-" in cls and cls not in _GENERIC_JS_CLASSES}
    brief = page.get("document") or ""
    brief_symbols = set(re.findall(r"\b([A-Za-z_$][\w$]{2,})\b", brief)) if isinstance(brief, str) else set()
    page_tokens = ids | specific_classes | hints | brief_symbols
    evidence_ranges = _evidence_line_ranges(page, filename) if filename else []

    line_starts = _line_starts(source)
    header_indices: set[int] = set()
    targeted_indices: set[int] = set()
    declared_map: dict[str, int] = {}

    for idx, (start, end) in enumerate(stmts):
        stmt = source[start:end]
        stripped = re.sub(r"^\s*(?:/\*.*?\*/\s*|//[^\n]*\n\s*)*", "", stmt, flags=re.S)
        if not stripped:
            continue
        name = _js_declared_name(stmt)
        if name:
            declared_map[name] = idx

        # Keep statements intersecting page evidence line ranges as targeted.
        if evidence_ranges:
            s_line = _offset_to_line(line_starts, start)
            e_line = _offset_to_line(line_starts, max(start, end - 1))
            if any(s_line <= r_end and e_line >= r_start for r_start, r_end in evidence_ranges):
                targeted_indices.add(idx)
                continue

        # Imports, exports, and short module-level declarations are shared headers.
        if stripped.startswith(("import ", "import{", "export ", "export{", "export*", "module.exports")):
            header_indices.add(idx)
            continue
        if len(stmt) <= _SHORT_JS_DECLARATION_CHARS and re.match(r"^(?:const|let|var)\s+", stripped):
            header_indices.add(idx)
            continue

        # Target statements referencing any page id, specific class, route hint, or brief symbol.
        if page_tokens:
            referenced = set(re.findall(r"""['"#\.]([A-Za-z_][\w-]*)""", stmt))
            if referenced.intersection(ids) or referenced.intersection(specific_classes):
                targeted_indices.add(idx)
                continue
            if hints and any(h in stmt.casefold() for h in hints if len(h) >= 3):
                targeted_indices.add(idx)
                continue
            if name and name in brief_symbols:
                targeted_indices.add(idx)
                continue

    return header_indices, targeted_indices, declared_map


def js_page_target_spans(
    source: str,
    page: dict[str, Any],
    html_texts: list[str],
    filename: str = "",
    *,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[str, list[tuple[int, int]]]:
    """Return ('targeted', spans) or ('whole', [(0, len(source))]) for DAG conflict analysis."""
    full_span = [(0, len(source))]
    stmts = parse_js_statements(source, parse_cache=parse_cache)
    if not stmts or len(stmts) < 2:
        return "whole", full_span
    _, targeted_indices, _ = _js_page_matched_statement_indices(source, stmts, page, html_texts, filename)
    if not targeted_indices:
        return "whole", full_span
    spans = sorted(stmts[idx] for idx in targeted_indices)
    return "targeted", spans


def _bounded_js_spans(source: str, spans: list[tuple[int, int]], limit: int = MAX_JS_CONTEXT_CHARS) -> tuple[str, list[tuple[int, int]]]:
    """Keep a page-scoped JS excerpt within the model budget at statement boundaries."""
    if not spans:
        end = min(len(source), limit)
        return source[:end] + ("\n/* omitted; source continues */" if end < len(source) else ""), [(0, end)] if end else []
    if sum(end - start for start, end in spans) <= limit:
        excerpt, final_spans = _render_verbatim_spans(source, spans, is_js=True)
        if sum(end - start for start, end in final_spans) <= limit:
            return excerpt, final_spans
    kept: list[tuple[int, int]] = []
    for start, end in spans:
        candidate = [*kept, (start, end)]
        rendered, candidate_spans = _render_verbatim_spans(source, candidate, is_js=True)
        if sum(span_end - span_start for span_start, span_end in candidate_spans) <= limit:
            kept = candidate_spans
            continue
        if not kept and end - start > limit:
            continue
        if not kept:
            break
        break
    excerpt, final_spans = _render_verbatim_spans(source, kept, is_js=True)
    return excerpt + ("\n/* omitted; source continues */" if sum(e - s for s, e in final_spans) < len(source) else ""), final_spans



def js_page_excerpt_with_spans(
    source: str,
    page: dict[str, Any],
    html_texts: list[str],
    filename: str = "",
    *,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[str, str, list[tuple[int, int]]]:
    """Return (excerpt, mode, verbatim_spans) for a large shared JS/TS file."""
    stmts = parse_js_statements(source, parse_cache=parse_cache)
    if not stmts or len(stmts) < 3:
        excerpt, spans = _bounded_js_spans(source, list(stmts or ()))
        return excerpt, "budget_fallback", spans

    header_indices, targeted_indices, declared_map = _js_page_matched_statement_indices(
        source, stmts, page, html_texts, filename
    )
    kept_indices = header_indices | targeted_indices

    # One-hop dependency closure: retain local helpers/constants called by kept statements.
    if kept_indices and declared_map:
        added: set[int] = set()
        for idx in kept_indices:
            start, end = stmts[idx]
            stmt = source[start:end]
            for ident in set(re.findall(r"\b([A-Za-z_$][\w$]*)\b", stmt)):
                dep_idx = declared_map.get(ident)
                if dep_idx is not None and dep_idx not in kept_indices:
                    added.add(dep_idx)
        kept_indices.update(added)

    if not kept_indices:
        excerpt, spans = _bounded_js_spans(source, list(stmts))
        return excerpt, "budget_fallback", spans

    kept_spans = [stmts[idx] for idx in sorted(kept_indices)]
    excerpt, final_spans = _render_verbatim_spans(source, kept_spans, is_js=True)
    if not excerpt:
        excerpt, spans = _bounded_js_spans(source, list(stmts))
        return excerpt, "budget_fallback", spans
    if sum(end - start for start, end in final_spans) > MAX_JS_CONTEXT_CHARS:
        excerpt, final_spans = _bounded_js_spans(source, kept_spans)
        return excerpt, "target_budget", final_spans
    if len(excerpt) >= len(source) * 0.85:
        excerpt, final_spans = _bounded_js_spans(source, kept_spans)
        return excerpt, "target_budget", final_spans
    return excerpt, "target", final_spans


def js_page_excerpt(
    source: str,
    page: dict[str, Any],
    html_texts: list[str],
    filename: str = "",
    *,
    parse_cache: ExcerptParseCache | None = None,
) -> tuple[str, str]:
    """Return a verbatim page-scoped excerpt of a large shared JS/TS file."""
    excerpt, mode, _ = js_page_excerpt_with_spans(
        source, page, html_texts, filename, parse_cache=parse_cache
    )
    return excerpt, mode
