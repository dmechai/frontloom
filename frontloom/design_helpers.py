"""页面摘要、候选合并、图片计划规范化与设计提示词。"""
from __future__ import annotations

import json
from hashlib import sha256
from typing import Any
from uuid import uuid4
from . import brief_material, project_storage
from fastapi import HTTPException


def normalize_design_directions(result: Any, language: str) -> list[dict[str, str]]:
    directions = result.get('directions') if isinstance(result, dict) else result
    if not isinstance(directions, list):
        raise ValueError(f'directions: expected array, got {type(directions).__name__}')
    if len(directions) != 3:
        raise ValueError(f'directions: expected exactly three, got {len(directions)}')
    clean = []
    for index, item in enumerate(directions):
        if not isinstance(item, dict):
            raise ValueError(f'directions[{index}]: expected object, got {type(item).__name__}')
        direction = {}
        for key in ('name', 'style', 'layout', 'suitable_for', 'prompt'):
            value = item.get(key)
            if key == 'suitable_for' and isinstance(value, list):
                separator = '；' if language == 'zh' else '; '
                value = separator.join(part.strip() for part in value if isinstance(part, str) and part.strip())
                if not value:
                    raise ValueError(f'directions[{index}].suitable_for: array contains no non-empty strings')
            if not isinstance(value, str) or not value.strip():
                reason = 'blank' if isinstance(value, str) else type(value).__name__
                raise ValueError(f'directions[{index}].{key}: expected non-empty string, got {reason}')
            direction[key] = value.strip()[:1200]
        clean.append(direction)
    return clean


def brief_revision(page: dict[str, Any], design_brief: str = "") -> str:
    source = page.get("document", "") + "\0source-fingerprint\0" + str(page.get("source_fingerprint", ""))
    if design_brief:
        source += "\\0shared-design-brief\\0" + design_brief
    return sha256(source.encode("utf-8")).hexdigest()


def page_preservation_rules(project: dict[str, Any], page: dict[str, Any]) -> list[str]:
    analysis = project.get("analysis") or {}
    rules = analysis.get("preservation_rules") if "preservation_rules" in analysis else page.get("preservation_rules", [])
    if not isinstance(rules, list):
        return []
    return [item.strip() for item in rules if isinstance(item, str) and item.strip()]


def page_view(page: dict[str, Any], design_brief: str = "", preservation_rules: list[str] | None = None) -> dict[str, Any]:
    rules = preservation_rules if preservation_rules is not None else page.get("preservation_rules", [])
    return page | {"preservation_rules": rules, "brief_revision": brief_revision(page, design_brief)}


def artifact_view(item):
    result = {k: v for k, v in item.items() if k not in ('prompt', 'prompt_ref')}
    return result | {'has_prompt': bool(item.get('prompt') or item.get('prompt_ref'))}


def normalize_image_plan(raw, scoped):
    if not isinstance(raw, list):
        return None
    remaining = set(scoped)
    plan = []
    for row in raw:
        if not isinstance(row, dict) or not all(isinstance(row.get(k), str) and row[k].strip() for k in ('title', 'reason')):
            return None
        paths = row.get('paths')
        if not isinstance(paths, list) or not paths:
            return None
        ids = []
        for path in paths:
            if not isinstance(path, str) or path not in remaining:
                return None
            remaining.remove(path)
            ids.append(scoped[path]['id'])
        plan.append({'title': row['title'].strip(), 'page_ids': ids, 'reason': row['reason']})
    return None if remaining else plan


def fallback_image_plan(batch_plans, scoped, language):
    raw = []
    for paths, proposed in batch_plans:
        batch_scope = {path: scoped[path] for path in paths if path in scoped}
        if normalize_image_plan(proposed, batch_scope) is not None:
            raw.extend(proposed)
        else:
            reason = "单独出图，确保覆盖该内容单元。" if language == "Simplified Chinese" else "Use a separate image to cover this content unit."
            raw.extend({"title": page["title"], "paths": [path], "reason": reason} for path, page in batch_scope.items())
    return normalize_image_plan(raw, scoped)


def discovered_pages(candidates, previous):
    saved = {p.get("stable_key"): p for p in previous if p.get("stable_key")}
    saved.update({page_identity(p): p for p in previous})
    seen = set()
    result = []
    for candidate in candidates:
        identity = page_identity(candidate)
        if identity in seen:
            continue
        seen.add(identity)
        prior = saved.get(candidate.get("stable_key")) or saved.get(identity, {})
        if not prior:
            prior = next((saved[(alias, '')] for alias in candidate.get('aliases') or [] if (alias, '') in saved), {})
        candidate_title = str(candidate.get("title") or "").strip()
        prior_title = str(prior.get("title") or "").strip()
        # A rediscovery may refresh evidence, but a terse fallback must not erase a semantic title.
        title = prior_title if not candidate.get('route_named') and len(prior_title) > len(candidate_title) and len(prior_title) > 3 else candidate_title
        result.append(candidate | {"title": title, "id": prior.get("id") or uuid4().hex[:10],
                                   "selected": bool(prior.get("selected")),
                                   "confidence": "discovered"})
    return result


def preserve_aliases(pages, prior, artifacts, skipped):
    """保留仍有关联的历史页，原 ID 供已有设计稿继续引用。"""
    linked = {item.get('page_id') for item in artifacts or []}
    linked.update(key for item in artifacts or [] for key in item.get('page_ids') or [])
    aliases = {path: p for p in pages for path in p.get('aliases') or []}
    current = {p['id'] for p in pages}
    history = []
    for old in prior:
        target = aliases.get(old.get('path'))
        if not target or old['id'] in current or old.get('panelId'):
            continue
        if old.get('document') or old.get('design_notes') or old['id'] in linked or old.get('selected'):
            history.append(old | {'merged_into': target['id']})
            for item in skipped:
                if item.get('path') == old['path']:
                    item['reason'] += '，已保留旧页和关联成果，请核对选择及历史版本'
    return history


def page_identity(page):
    path = str(page.get("path") or page.get("route") or "/").strip()
    return (path.rstrip("/") or "/", str(page.get("panelId") or "").strip())


def merge_discovered_pages(candidates, previous, analysis_results=(), failed_keys=()):
    previous_by_id = {page['id']: page for page in previous}
    previous_by_key = {page.get("stable_key"): page for page in previous if page.get("stable_key")}
    result_by_key = {page.get("stable_key"): page for page in analysis_results if page.get("stable_key")}
    failed_keys = set(failed_keys)
    merged = []
    matched_ids = set()
    for discovered in discovered_pages(candidates, previous):
        stable_key = discovered.get("stable_key")
        saved = previous_by_key.get(stable_key) or previous_by_id.get(discovered['id'], {})
        if saved.get('analysis_status') == 'ready' or (saved.get('source_coverage') or {}).get('complete'):
            merged.append(saved)
            matched_ids.add(saved['id'])
            continue
        result = result_by_key.get(stable_key, {})
        page = saved | discovered | result
        if saved:
            page["id"] = saved["id"]
            for field in ("selected", "document", "design_notes", "priority", "confidence"):
                if field in saved:
                    page[field] = saved[field] if field != "confidence" else discovered.get("confidence", saved[field])
        failed = stable_key in failed_keys
        page.update(analysis_status="failed" if failed else "incomplete",
                    analysis_error=result.get("analysis_error") or
                    ("分析失败，可重新盘点或取消选择" if failed else "分析未完成"))
        merged.append(page)
        matched_ids.add(page["id"])
    merged.extend(page for page in previous if page.get("id") not in matched_ids)
    return merged


def _token_constraints(tokens: dict[str, Any]) -> str:
    if not tokens:
        return ""
    lines: list[str] = []
    palette = tokens.get("palette", {})
    if isinstance(palette, dict) and palette:
        lines.append("Colors — " + ", ".join(f"{key}: {value}" for key, value in palette.items() if value))
    typography = tokens.get("typography", {})
    if isinstance(typography, dict) and typography:
        lines.append(f"Typography — heading: {typography.get('heading_family', '')}, weight: {typography.get('heading_weight', '')}, body: {typography.get('body_family', '')}")
    if tokens.get("border_radius"):
        lines.append(f"Border radius: {tokens['border_radius']}")
    if tokens.get("spacing_unit"):
        lines.append(f"Base spacing unit: {tokens['spacing_unit']}")
    for component in tokens.get("components", [])[:3]:
        if isinstance(component, dict) and component.get("name") and component.get("style"):
            lines.append(f"{component['name']} component — {component['style']}")
    return "Apply these design tokens consistently:\n" + "\n".join(lines) if lines else ""


def design_prompt(project: dict[str, Any], page_id: str, notes: str, page_ids=()) -> str:
    page = next((p for p in project.get("pages", []) if p["id"] == page_id), None)
    if page is None:
        raise HTTPException(404, "Page not found")
    if not page.get("document", "").strip():
        raise HTTPException(422, "Save a functional brief in step 02 first.")
    analysis = project.get("analysis", {})
    scope_instruction = f"Focused page redesign only: {analysis.get('target_page', '')}. Do not redesign other screens; preserve their shared visual language." if analysis.get("scope") == "single" else ""
    design_system = analysis.get("design_system", {})
    by_id = {p['id']: p for p in project['pages']}
    modules = [by_id[key] for key in dict.fromkeys([page_id, *page_ids]) if key in by_id]
    shared = brief_material.compact_rules(analysis, page, project['pages'])
    briefs = []
    for module in modules:
        excerpt = brief_material.visual_excerpt(module.get('document', ''), 6800 // len(modules))
        briefs.append(module['title'] + '\n' + excerpt)
        if page_ids and module.get('design_notes') and module['design_notes'] != notes:
            briefs.append(module['design_notes'])
        if module is not page:
            briefs.append(json.dumps(page_preservation_rules(project, module), ensure_ascii=False))
    functional = '\n'.join(briefs)
    approved_page_context = [
        {"page": other.get('title', ''), "design_notes": project_storage.notes(item, other)[:700]}
        for item in project.get("artifacts", []) if item.get("approved") and item.get("page_id") != page_id
        for other in project.get('pages', []) if other.get('id') == item.get('page_id')
    ]
    return "\n\n".join(filter(None, [
        f"Render a production-quality frontend UI screenshot for '{page['title']}' at desktop resolution (1536×1024 px). Use realistic representative content, not lorem ipsum or placeholders.",
        f"Shared visual contract (source of truth for all shared controls and tokens):\n{brief_material.visual_excerpt(shared, 4900)}",
        "Follow the shared visual contract exactly for all shared elements.",
        scope_instruction,
        f"Functional brief:\n{functional}",
        f"Preservation rules (hard requirements for this page):\n{json.dumps(page_preservation_rules(project, page), ensure_ascii=False)}",
        f"Approved page-specific exceptions to the shared contract: {json.dumps(page.get('design_overrides', []), ensure_ascii=False)}",
        f"Creative freedom (areas open to redesign):\n{analysis.get('creative_freedom', '')}",
        _token_constraints(design_system) if isinstance(design_system, dict) else "",
        "HARD CONSTRAINT: the shared contract governs all cross-page shared navigation, button, color-token and typography systems. SOFT CONSTRAINT: page-specific composition follows the page brief. Detect and report any contradiction; never silently override either source. Strictness adjusts reporting only, not the shared-contract precedence.",
        f"Shared product context:\n{json.dumps({'product_brief': analysis.get('product_brief', ''), 'design_system': design_system}, ensure_ascii=False)}" if analysis.get("product_brief") or design_system else "",
        f"Other approved page concepts for consistency only:\n{json.dumps(approved_page_context, ensure_ascii=False)}" if approved_page_context else "",
        notes,
    ]))


def review_is_current(project: dict[str, Any], artifact: dict[str, Any]) -> bool:
    if not artifact.get("approved"):
        return False
    page = next((page for page in project.get("pages", []) if page["id"] == artifact["page_id"]), None)
    return bool(page and not page.get('document_stale') and page.get("document", "").strip() and (artifact.get("reviewed_revision") or artifact.get("brief_revision")) == brief_revision(page, project.get("analysis", {}).get("design_brief", "")))
