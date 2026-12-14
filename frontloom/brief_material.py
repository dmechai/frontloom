"""为共享说明和单页文档挑选已分析的材料；旧项目没有细粒度引用时才回读。"""
from __future__ import annotations

import re

from fastapi import HTTPException

from .page_analysis import FACTS, gap_detail, resolve_saved
from .source_index import distinct
from .source_requests import dump


# 源码盘点按片段累积观察，包含许多全站细节。单页简报只取有代表性的观察。
PAGE_OBSERVATIONS_PER_FIELD_BYTES = 1200


def brief_observations(page):
    labels = tuple(value.strip().casefold() for value in (page.get("title"), page.get("panelId"))
                   if isinstance(value, str) and value.strip())
    observations = {}
    for field in FACTS:
        if field not in page:
            continue
        items = distinct(page[field])
        if len(dump(items).encode()) > PAGE_OBSERVATIONS_PER_FIELD_BYTES:
            ranked = sorted(items, key=lambda item: not any(label in item.casefold() for label in labels))
            kept = []
            for item in ranked:
                if len(dump([*kept, item]).encode()) <= PAGE_OBSERVATIONS_PER_FIELD_BYTES:
                    kept.append(item)
            items = kept
        observations[field] = items
    return observations


def scoped_pages(project):
    pages = project["pages"]
    analysis = project.get("analysis") or {}
    if analysis.get('inventory_confirmed') and analysis.get('confirmed_page_ids'):
        return [p for p in pages if p['id'] in analysis['confirmed_page_ids']]
    if analysis.get("scope") != "single":
        return pages
    focus = [p for p in pages if p.get("focus") or p.get("id") in analysis.get("confirmed_page_ids", [])]
    return focus or [p for p in pages if p.get("selected")]


def page_rules(brief, page, pages):
    """只排除明确属于别页的专章；未标明归属的用户规则作为共享规则保留。"""
    def labels(p):
        return {s.strip().casefold() for s in (p.get("title"), p.get("path")) if isinstance(s, str) and s.strip()}
    foreign = {s for p in pages if p.get("id") != page.get("id") for s in labels(p)} - labels(page)
    out, skip = [], 0
    for line in brief.splitlines(keepends=True):
        h = re.match(r"^(#{1,6})\s+(.+?)\s*$", line)
        if h:
            if skip and len(h[1]) <= skip:
                skip = 0
            if not skip and h[2].strip().casefold() in foreign:
                skip = len(h[1])
        if not skip:
            out.append(line)
    return "".join(out)


def materials(index, root, targets, all_pages):
    """附版本校验表。证据不足时按已验证路径及依赖全文补读，不扫描目录前部找替代品。"""
    pages = [resolve_saved(index, p) for p in all_pages]
    by_id = {p["id"]: p for p in pages}
    versions, excerpts, neighbors = {}, {}, {}
    for target in targets:
        page = by_id[target["id"]]
        if target.get("evidence_refs"):
            for ref in target["evidence_refs"]:
                n = ref["path"]
                if index.files.get(n, {}).get("sha256") != ref["sha256"]:
                    raise HTTPException(409, f"源码证据版本不一致：{n}。请重新盘点。")
                versions[n] = ref["sha256"]
            neighbors[page["id"]] = target.get("neighbors", [])
            continue
        reasons, gaps = index.selection(page, pages)
        if gaps:
            raise HTTPException(422, "补建索引时发现必需源码缺口：" + gap_detail(gaps))
        for n in reasons:
            if n in excerpts:
                continue
            try:
                text = index.read(root, n)
            except (OSError, UnicodeError, RuntimeError) as exc:
                raise HTTPException(409, f"旧项目的必需证据不可读或已变化：{n}。请重新盘点。") from exc
            versions[n] = index.files[n]["sha256"]
            excerpts[n] = {"path": n, "range": [0, len(text)], "sha256": versions[n], "content": text}
            if len(targets) == 1 and n in page['sources']:
                excerpts[n]['primary'] = True
        neighbors[page["id"]] = index.neighbors(page, pages, reasons)
    return versions, list(excerpts.values()), neighbors


def shared_context(project, targets, excerpts, style):
    analysis = project["analysis"]
    return {
        **{k: analysis.get(k) for k in ("scope", "target_page", "product_brief", "design_system", "journeys", "instructions")},
        "inventory_summary": analysis.get("summary", ""),
        "existing_design_brief": analysis.get("design_brief", ""),
        "shared_rules": distinct(s for p in targets for s in p.get("shared_rules", [])),
        "pages": [{k: p.get(k) for k in ("title", "path", "purpose", "evidence", "evidence_refs")} for p in targets],
        "user_style_direction": style,
        "source_evidence_excerpts": excerpts,
    }


def page_excerpts(excerpts):
    # 保留入口及样式全文，关联脚本仅提取首尾；完整文件仍参与版本核验。
    result, seen = [], set()
    for item in sorted(excerpts, key=lambda row: not row.get('primary')):
        path, text = item['path'], item['content']
        digest = item['sha256']
        if digest in seen:
            result.append({'path': path, 'same_content_sha256': digest})
            continue
        seen.add(digest)
        if (item.get('primary') or path.lower().endswith(('.css', '.scss', '.sass', '.less', '.vue', '.html'))
                or len(text) <= 1200):
            result.append(item)
        else:
            for start, end in ((0, 800), (len(text) - 400, len(text))):
                result.append({**item, 'range': [start, end], 'content': text[start:end]})
    return result


def document_context(project, page, neighbors, excerpts, style):
    analysis = project.get("analysis", {})
    page_context = {k: page[k] for k in ("title", "path", "panelId", "purpose", "uncertainties", "evidence", "evidence_refs",
                                         "design_notes", "document") if k in page}
    # 只压缩现代盘点累积的观察。手工记录和旧项目回读的材料仍走原有路径。
    observations = brief_observations(page) if page.get("evidence_refs") else {k: page[k] for k in FACTS if k in page}
    return {
        "page": page_context | observations,
        "product_brief": analysis.get("product_brief", ""),
        "instructions": analysis.get("instructions", ""),
        "design_system": analysis.get("design_system", {}),
        "shared_design_brief": page_rules(analysis.get("design_brief", ""), page, project["pages"]),
        "other_pages": [{k: p.get(k) for k in ("title", "path")} for p in project["pages"] if p.get("path") in neighbors],
        "source_evidence_excerpts": page_excerpts(excerpts),
        "user_style_direction": style,
    }
