"""Fail-closed client for the separately sandboxed Chromium checker."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import struct
from pathlib import Path, PurePosixPath
from typing import Any

import httpx
from fastapi import HTTPException

TEXT_EXTENSIONS = {".html", ".css", ".js", ".mjs", ".json", ".xml", ".txt", ".svg"}
BINARY_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".woff", ".woff2", ".ttf"}
MAX_FILE_BYTES = 2_000_000
MAX_TOTAL_BYTES = 8_000_000
MAX_FILES = 128
RENDERED_VIEWPORTS = ((1440, 900), (390, 844), (1023, 900), (1024, 900), (1025, 900))


def _canonical_digest(files: dict[str, str]) -> str:
    return hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def encode_project(root: Path, names: list[str], changes: dict[str, Any]) -> tuple[dict[str, str], list[str]]:
    changed = set(changes)
    allowed = TEXT_EXTENSIONS | BINARY_EXTENSIONS
    selected = {name for name in names if Path(name).suffix.lower() in allowed}
    selected.update(name for name in changed if Path(name).suffix.lower() in allowed)
    if len(selected) > MAX_FILES:
        raise HTTPException(422, "项目静态页面过多，暂不能安全完成真实渲染体检。")
    files: dict[str, str] = {}
    total = 0
    for name in sorted(selected):
        path = PurePosixPath(name)
        if path.is_absolute() or any(part in (".", "..") or part.startswith(".") for part in path.parts):
            raise HTTPException(422, "项目静态文件路径无法通过安全校验。")
        source = root.joinpath(*path.parts)
        if name in changes and changes[name].get("before") is None and not source.exists():
            if not source.parent.resolve().is_relative_to(root.resolve()):
                raise HTTPException(422, "新增静态文件路径无法通过安全校验。")
            data = changes[name]["after"].encode("utf-8")
        else:
            if source.resolve() != source or not source.is_file() or source.stat().st_size > MAX_FILE_BYTES:
                raise HTTPException(422, "项目静态文件不完整或超出体检限制。")
            data = changes[name]["after"].encode("utf-8") if name in changes else source.read_bytes()
        total += len(data)
        if total > MAX_TOTAL_BYTES:
            raise HTTPException(422, "项目静态资源总量超出体检限制。")
        if source.suffix.lower() in BINARY_EXTENSIONS:
            text = "base64:" + base64.b64encode(data).decode("ascii")
        else:
            try:
                text = data.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise HTTPException(422, "项目静态文件不是受支持的 UTF-8 文本。") from exc
        files[name] = text
    entries = [name for name in sorted(files) if name.lower().endswith(".html")]
    if not entries:
        raise HTTPException(422, "候选没有可直接打开的 HTML 页面，未经过真实渲染验证，已拦截写回。")
    changed_frontend = {Path(name).suffix.lower() for name in changed}
    if changed_frontend.intersection({".scss", ".less", ".jsx", ".ts", ".tsx", ".vue", ".svelte"}):
        raise HTTPException(422, "本期无法安全运行该框架项目，未经过真实渲染验证，已拦截写回。")
    if any(Path(name).suffix.lower() not in allowed for name in changed):
        raise HTTPException(422, "本期真实渲染仅支持静态 HTML/CSS/JavaScript 项目；框架项目未验证，已拦截写回。")
    if len(entries) > 32:
        raise HTTPException(422, '入口过多，无法完成全部检查。')
    return files, entries


def check_files(files: dict[str, str], entries: list[str], *, timeout: float | None = None,
                capture=False, workspace=False, selectors=(), widths=(), navigation=False) -> dict[str, Any]:
    endpoint = os.environ.get("RENDER_CHECK_URL", "").strip().rstrip("/")
    if not endpoint:
        raise HTTPException(503, "独立浏览器体检服务未配置，未放行写回或发布。")
    payload = {"files": files, "entries": entries, "candidate_sha256": _canonical_digest(files)}
    payload.update(capture=capture, workspace=workspace, selectors=selectors, widths=widths)
    if navigation:
        payload['navigation'] = True
    token = os.environ.get("RENDER_SERVICE_TOKEN", "")
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        response = httpx.post(endpoint + "/v1/check", json=payload, headers=headers,
                              timeout=timeout or float(os.environ.get("RENDER_CHECK_TIMEOUT_SECONDS", "90")))
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(503, "独立浏览器体检服务暂不可用，未放行写回或发布。") from exc
    if response.status_code != 200:
        raise HTTPException(503 if response.status_code >= 500 else 422,
                            "独立浏览器体检未完成，未放行写回或发布。")
    try:
        result = response.json()
        if result['candidate_sha256'] != payload['candidate_sha256']:
            raise ValueError
        if capture:
            sizes = (*RENDERED_VIEWPORTS, *((w, 812 if w == 375 else 900) for w in widths))
            expected = {(e, w, h) for e in entries for w, h in sizes}
            actual = {(r['entry'], r['viewport']['width'], r['viewport']['height']) for r in result['checked']}
            if (not expected or expected != actual or len(expected) != len(result['checked'])
                    or not isinstance(result['issues'], list)
                    or result['status'] != ('blocked' if result['issues'] else 'passed')
                    or any((i['entry'], i['viewport']['width'], i['viewport']['height']) not in expected for i in result['issues'])):
                raise ValueError
            for row in result['checked']:
                if not {'primary', 'regions', 'controls', 'pageErrors', 'bodyTextLength', 'pageWidth'} <= row.keys():
                    raise ValueError
                # 核对 PNG 的 IHDR，拒绝旧服务漏图或拿其他尺寸代替。
                viewport = row['viewport']
                header = base64.b64decode(row['png'][:32], validate=True)
                if (len(header) != 24 or header[:16] != b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR'
                        or struct.unpack('>II', header[16:]) != (viewport['width'], viewport['height'])):
                    raise ValueError
                if result['status'] == 'passed' and any(row[field] for field in (
                        'horizontalOverflow', 'emptyPage', 'narrowPrimary', 'collapsedElements',
                        'narrowText', 'blockedControls', 'pageErrors')):
                    raise ValueError
            return result
        if result['status'] != 'passed':
            raise ValueError
    except (KeyError, ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(422, '浏览器体检未通过或结果不完整，请重新检查。') from exc
    return result


def check_project(root: Path, names: list[str], changes: dict[str, Any]) -> dict[str, Any]:
    files, entries = encode_project(root, names, changes)
    return check_files(files, entries)
