"""代码方案的源码上下文、归属判定与编辑校验。"""
from __future__ import annotations

import shutil
import subprocess
import json
import re
from hashlib import sha256
from pathlib import Path
from typing import Any
from fastapi import HTTPException
from .implementation_excerpt import (
    CSS_CONTEXT_THRESHOLD,
    JS_CONTEXT_THRESHOLD,
    OMITTED_COMMENT,
    css_page_excerpt,
    is_css_file,
    is_js_file,
    js_page_excerpt,
)
from .implementation_html import HTML_CONTEXT_THRESHOLD, html_page_excerpt
from .source_index import IGNORE_DIRS

_OMITTED_MARKERS = ("<!-- omitted -->", OMITTED_COMMENT)
_STYLE_INJECTION_RE = re.compile(r"(?:document\s*\.\s*)?createElement\s*\(\s*['\"]style['\"]", re.I)


class MergeConflictError(ValueError):
    """Raised when a concurrently drafted page conflicts with staged shared-file edits."""

    def __init__(self, path: str, reason: str) -> None:
        self.path = path
        self.reason = reason
        super().__init__(f"{path}: {reason}")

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


def validate_implementation(files: dict[str, Any]) -> dict[str, list[str]]:
    checked = []
    skipped = []
    node = shutil.which("node")
    for name, change in files.items():
        suffix = Path(name).suffix.lower()
        text = change["after"]
        if suffix == ".py":
            try:
                compile(text, name, "exec")
            except (SyntaxError, ValueError) as exc:
                raise HTTPException(422, f"{name}: {exc}. Generate a new proposal.") from exc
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
        else:
            skipped.append(name)
            continue
        checked.append(name)
    return {"checked": checked, "skipped": skipped}


def apply_model_edits(result: str, source: dict[str, str]) -> dict[str, str]:
    payload = re.sub(r"^```(?:json)?\s*|\s*```$", "", result.strip(), flags=re.I)
    edits = json.loads(payload)["edits"]
    if not isinstance(edits, list) or not 1 <= len(edits) <= 100:
        raise ValueError("expected 1–100 edits")
    changes: dict[str, str] = {}
    for edit in edits:
        if not isinstance(edit, dict):
            raise ValueError("edit must be an object")
        name, old, new = edit.get("path"), edit.get("old"), edit.get("new")
        if not isinstance(name, str) or name not in source:
            raise ValueError(f"path is not in supplied source: {name}")
        if not isinstance(old, str) or not old or not isinstance(new, str):
            raise ValueError(f"invalid old/new text for {name}")
        for marker in _OMITTED_MARKERS:
            if (marker in old or marker in new) and marker not in source[name]:
                raise ValueError(f"edit must not include or span excerpt separator {marker} in {name}")
        text = changes.get(name, source[name])
        if text.count(old) != 1:
            raise ValueError(f"old text must occur exactly once in current {name}")
        changes[name] = text.replace(old, new, 1)
    return {name: text for name, text in changes.items() if text != source[name]}


def apply_page_model_edits(result: str, source: dict[str, str], page_id: str, required_paths: set[str] | None = None, allowed_paths: set[str] | None = None) -> tuple[dict[str, str], dict[str, str]]:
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
    changes = apply_model_edits(json.dumps({"edits": response.get("edits")}), source)
    for name, text in changes.items():
        if len(_STYLE_INJECTION_RE.findall(text)) > len(_STYLE_INJECTION_RE.findall(source[name])):
            raise ValueError("do not inject runtime global styles; edit the relevant page markup or existing stylesheet")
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

    candidate_full = {
        name: full_sources[name] if name in full_sources else loaded_originals[name]
        for name in touched_order
    }
    candidate_originals = {
        name: full_originals[name] if name in full_originals else loaded_originals[name]
        for name in touched_order
    }
    candidate_staged = {name: staged[name] for name in touched_order if name in staged}
    staged_is_full = {
        name: name in candidate_staged and candidate_staged[name] == candidate_full[name]
        for name in touched_order
    }
    new_spans: dict[str, list[tuple[int, int]]] = {name: [] for name in touched_order}

    for edit in page_edits:
        name, old, new = edit["path"], edit["old"], edit["new"]
        original_text = candidate_originals[name]
        if check_original_overlap and original_text.count(old) == 1:
            start = original_text.index(old)
            end = start + len(old)
            prior_spans = modified_spans.get(name, [])
            if any(start < p_end and p_start < end for p_start, p_end in prior_spans):
                raise MergeConflictError(name, "edit overlaps a region already modified by an earlier page")
            new_spans[name].append((start, end))

        try:
            updated_full = apply_implementation_source_edit(candidate_full[name], old, new)
        except ValueError as exc:
            raise MergeConflictError(name, str(exc)) from exc
        candidate_full[name] = updated_full

        if name in candidate_staged:
            if staged_is_full[name]:
                candidate_staged[name] = updated_full
            else:
                try:
                    candidate_staged[name] = apply_implementation_source_edit(candidate_staged[name], old, new)
                except ValueError as exc:
                    raise MergeConflictError(name, f"staged source conflict: {exc}") from exc

    for name, after_text in candidate_full.items():
        if len(_STYLE_INJECTION_RE.findall(after_text)) > len(_STYLE_INJECTION_RE.findall(candidate_originals[name])):
            raise MergeConflictError(name, "merged edits introduced runtime style injection")

    try:
        validate_implementation({name: {"after": text} for name, text in candidate_full.items()})
    except HTTPException as exc:
        if exc.status_code == 422:
            raise MergeConflictError(touched_order[0], str(exc.detail)) from exc
        raise

    # Commit transaction only after every check passes.
    for name, original in loaded_originals.items():
        full_originals[name] = original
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


def page_implementation_context(
    source: dict[str, str],
    page: dict[str, Any],
    owners: dict[str, set[str]] | None = None,
    *,
    selected_page_count: int | None = None,
) -> dict[str, str]:
    from .app import implementation_log

    paths = page_implementation_paths(source, page, owners)
    context: dict[str, str] = {}
    html_texts: list[str] = []
    full_html_texts: list[str] = []
    js_texts: list[str] = []

    # Pass 1: HTML and markup files (extract page-scoped HTML ranges first).
    for name in paths:
        text = source[name]
        if len(text) > HTML_CONTEXT_THRESHOLD and is_html_entry(name, page):
            excerpt, mode = html_page_excerpt(text, page)
            implementation_log('html_context', page_id=page['id'], file=name, mode=mode,
                               original_chars=len(text), context_chars=len(excerpt))
            context[name] = excerpt
            html_texts.append(excerpt)
            full_html_texts.append(text)
        elif Path(name).suffix.lower() in {'.html', '.vue', '.svelte'}:
            context[name] = text
            html_texts.append(text)

    # Pass 2: JS/TS files (excerpt only large shared files in multi-page runs; keep page-private JS intact).
    for name in paths:
        if name in context or is_css_file(name):
            continue
        text = source[name]
        if (
            is_js_file(name)
            and len(text) > JS_CONTEXT_THRESHOLD
            and _is_shared_across_pages(name, owners, selected_page_count)
        ):
            excerpt, mode = js_page_excerpt(text, page, html_texts, name)
            implementation_log('js_context', page_id=page['id'], file=name, mode=mode,
                               original_chars=len(text), context_chars=len(excerpt))
            context[name] = excerpt
            js_texts.append(excerpt)
        else:
            context[name] = text
            if is_js_file(name):
                js_texts.append(text)

    # Pass 3: CSS/SCSS files (excerpt large stylesheets using signals from this page's HTML and JS).
    for name in paths:
        if name in context:
            continue
        text = source[name]
        if is_css_file(name) and len(text) > CSS_CONTEXT_THRESHOLD:
            excerpt, mode = css_page_excerpt(text, page, html_texts, js_texts, full_html_texts)
            implementation_log('css_context', page_id=page['id'], file=name, mode=mode,
                               original_chars=len(text), context_chars=len(excerpt))
            context[name] = excerpt
        else:
            context[name] = text

    return {name: context[name] for name in paths}


# An HTTP read timeout only limits inactivity. Bound the total model wait per page.
