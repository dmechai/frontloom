"""为共享说明和单页文档挑选已分析的材料；旧项目没有细粒度引用时才回读。"""
from __future__ import annotations

import re
from functools import lru_cache

from fastapi import HTTPException

from .page_analysis import FACTS, gap_detail, resolve_saved
from .source_index import distinct
from .source_requests import digest, dump


# 源码盘点按片段累积观察，包含许多全站细节。单页简报只取有代表性的观察。
PAGE_OBSERVATIONS_PER_FIELD_BYTES = 550


def brief_observations(page):
    labels = tuple(value.strip().casefold() for value in (page.get("title"), page.get("panelId"))
                   if isinstance(value, str) and value.strip())
    observations = {}
    for field in FACTS:
        if field not in page:
            continue
        items = distinct(page[field] or [])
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


@lru_cache(maxsize=32)
def shared_sections(revision, brief):
    """仅处理已知机器生成的长稿。重复批次按标题合并，不截断一条规则。"""
    groups = {}
    heading = ''
    for line in brief.splitlines():
        if line.startswith('## '):
            heading = line
        elif line.strip():
            clean = re.sub(r'`(?:field: )?(?:shared_rules|pages)\[[^`]+`', '', line).strip()
            groups.setdefault(heading, {}).setdefault(clean, None)
    return tuple((h, tuple(lines)) for h, lines in groups.items())


REQUIRED = re.compile(r'必须|严禁|禁止|不得|务必|不可|不能|用户要求|强制|保留|至少|不允许|\b(?:must|never|required|shall)\b|#[\da-fA-F]{3,8}\b|\d+(?:\.\d+)?\s*(?:px|rem|em|%|ms|pt|vw|vh|列|像素)|(?:字重|weight)\D{0,8}\d+')


def compact_rules(analysis, page, pages):
    brief = analysis.get('design_brief') or ''
    scoped = page_rules(brief, page, pages)
    if not (analysis.get('shared_request_id') or analysis.get('machine_brief_hash') == digest(brief)) or len(scoped.encode()) < 10000:
        return scoped
    sections = shared_sections(analysis.get('shared_revision'), scoped)
    foreign = {p.get('path') for p in pages} - {page.get('path'), '/', None, ''}
    rules, optional = [], []
    for title, lines in sections:
        for line in lines:
            paths = set(re.findall(r'/#[\w/-]+', line))
            if paths and paths <= foreign and 'composition' in title.casefold():
                continue
            important = (REQUIRED.search(line) or 'token' in title.lower() or
                         page.get('path') in paths or title == '')
            (rules if important else optional).append((title, line))
    # 数值和强制约束不受软预算限制，溢出由章节分批处理。
    room = 10500 - sum(len(s.encode())+1 for _, s in rules)
    for title, line in optional:
        cost = len(line.encode()) + 1
        if cost <= room:
            rules.append((title, line))
            room -= cost
    return '\n'.join(s for h, _ in sections for s in [h, *(s for t, s in rules if t == h)])


def refine_excerpt(text: str, budget: int) -> str:
    """精修模式旧稿超限时，按标题与强制约束优先摘录结构化要点，严禁文末追加。"""
    if len(text.encode("utf-8")) <= budget:
        return text
    lines = [line.rstrip() for line in text.splitlines() if line.strip()]
    headings, required, normal = [], [], []
    for idx, line in enumerate(lines):
        if re.match(r"^#{1,6}\s+", line):
            headings.append((idx, line))
        elif REQUIRED.search(line):
            required.append((idx, line))
        else:
            normal.append((idx, line))
    chosen: dict[int, str] = {}
    remaining = budget
    for group in (headings, required, normal):
        for idx, line in group:
            cost = len(line.encode("utf-8")) + 1
            if cost <= remaining:
                chosen[idx] = line
                remaining -= cost
    if not chosen:
        return text[:max(500, budget // 3)]
    return "\n".join(chosen[idx] for idx in sorted(chosen))


def visual_excerpt(text, budget):
    """按完整语句提取视觉要求，保留原始简报供编辑与复核。"""
    if len(text.encode()) <= budget:
        return text
    text = re.sub(r'`(?:field: |pages\[|shared_rules\[)[^`]*`', '', text)
    sentences = distinct(s.strip() for s in re.split(r'\n|(?<=[。；])', text) if s.strip())
    visual = re.compile(r'布局|标题|颜色|导航|字号|按钮|间距|卡片|层级|内容|layout|color|font|button', re.I)
    def priority(s):
        return (not REQUIRED.search(s), not visual.search(s))
    chosen = set()
    for s in sorted(sentences, key=priority):
        cost = len(s.encode()) + 1
        if cost <= budget:
            chosen.add(s)
            budget -= cost
    return '\n'.join(s for s in sentences if s in chosen) or text


def compact_refs(refs):
    if len(refs) < 4:
        return refs
    grouped = {}
    for ref in refs:
        key = ref['path'], ref.get('sha256')
        grouped.setdefault(key, []).append(ref.get('range'))
    return [dict(path=n, sha256=sha, ranges=sorted(set(tuple(r) for r in spans if r)))
            for (n, sha), spans in grouped.items()]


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
            if (n, None) in excerpts:
                continue
            try:
                text = index.read(root, n)
            except (OSError, UnicodeError, RuntimeError) as exc:
                raise HTTPException(409, f"旧项目的必需证据不可读或已变化：{n}。请重新盘点。") from exc
            versions[n] = index.files[n]["sha256"]
            for a, b in getattr(reasons, 'ranges', {}).get(n, [[0, len(text)]]):
                key = (n, None if (a, b) == (0, len(text)) else (a, b))
                excerpts[key] = {'path': n, 'range': [a, b], 'sha256': versions[n], 'content': text[a:b]}
                if len(targets) == 1 and (n in page['sources'] or key[1]):
                    excerpts[key]['primary'] = True
        neighbors[page["id"]] = index.neighbors(page, pages, reasons)
    return versions, list(excerpts.values()), neighbors


def shared_context(project, targets, excerpts, style, *, include_existing=True):
    analysis = project["analysis"]
    return {
        **{k: analysis.get(k) for k in ("scope", "target_page", "product_brief", "design_system", "journeys", "instructions")},
        "inventory_summary": analysis.get("summary", ""),
        "existing_design_brief": analysis.get("design_brief", "") if include_existing else "",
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
        identity = digest, tuple(item.get('range') or ())
        if identity in seen:
            result.append({'path': path, 'same_content_sha256': digest})
            continue
        seen.add(identity)
        if (item.get('primary') or path.lower().endswith(('.css', '.scss', '.sass', '.less', '.vue', '.html'))
                or len(text) <= 1200):
            result.append(item)
        else:
            for start, end in ((0, 800), (len(text) - 400, len(text))):
                result.append({**item, 'range': [start, end], 'content': text[start:end]})
    return result


def document_context(project, page, neighbors, excerpts, style, *, include_document: bool = True):
    analysis = project.get("analysis", {})
    fields = ("title", "path", "panelId", "purpose", "uncertainties", "evidence", "evidence_refs", "design_notes")
    if include_document:
        fields = (*fields, "document")
    page_context = {k: page[k] for k in fields if k in page}
    # 只压缩现代盘点累积的观察。手工记录和旧项目回读的材料仍走原有路径。
    observations = brief_observations(page) if page.get("evidence_refs") else {k: page[k] for k in FACTS if k in page}
    if page.get('evidence_refs'):
        page_context['evidence_refs'] = compact_refs(page['evidence_refs'])
    return {
        "page": page_context | observations,
        "product_brief": analysis.get("product_brief", ""),
        "instructions": analysis.get("instructions", ""),
        "design_system": analysis.get("design_system", {}),
        "shared_design_brief": compact_rules(analysis, page, project['pages']),
        "other_pages": [{k: p.get(k) for k in ("title", "path")} for p in project["pages"] if p.get("path") in neighbors],
        "source_evidence_excerpts": page_excerpts(excerpts),
        "user_style_direction": style,
    }
