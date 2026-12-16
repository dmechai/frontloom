"""入口证据只用于对账；只有持久 id 关联简报、选中状态和稿件。"""
from collections import Counter, defaultdict
import re
from uuid import uuid4

from .source_index import address, route
from .source_requests import digest


def page_identity(page):
    path = str(page.get('path') or page.get('route') or '').strip()
    panel = str(page.get('panelId') or '').strip()
    if not path:
        return '', panel
    path = address(path, panel)
    if path == '/index.html' or path.startswith(('/index.html#', '/index.html?')):
        path = '/' + path[len('/index.html'):]
    return path, panel


def exclusion(item):
    return item.get('kind') in (None, 'route_alias', 'action', 'anchor')


def classify(index, row, routes, navigation):
    """只排除有操作或说明证据的入口，显式路由及业务参数优先。"""
    path = row['path']
    doc, _, fragment = path.partition('#')
    base, _, query = doc.partition('?')
    if path in routes or fragment.startswith('/'):
        return {'category': 'page'}
    infos = [index.files[name] for name in row.get('sources') or [] if name in index.files]
    if fragment:
        for info in infos:
            view = info.get('subviews', {}).get(fragment)
            if view:
                return {'category': view[0], 'parent_path': doc}
        if (any(fragment in info.get('notes', []) for info in infos)
                or (path not in navigation and re.search(r'(?:Guide|说明|[-_]guide)$', fragment))):
            return {'kind': 'anchor', 'reason': '页内说明锚点', 'canonical_path': doc}
    if query and not fragment and path not in navigation:
        if re.fullmatch(r'(?:approved_only|download|export)=(?:true|false|0|1)', query, re.I):
            return {'kind': 'action', 'reason': '导出或下载操作参数', 'canonical_path': base}
        if re.fullmatch(r'(?:page|sort|filter)=[^&]+', query):
            return {'category': 'state', 'parent_path': base}
    if row.get('model_title') and path not in navigation and not row.get('panelId') and not query:
        return {'category': 'page', 'requires_review': True}
    return {'category': 'page'}


def subviews(index, local):
    """子项可单选，但不因发现弹窗或提示而触发全站逐项源码分析。"""
    seen = set()
    for entry in local:
        doc = entry['route'].partition('#')[0]
        for name in entry['sources']:
            if (doc, name) in seen:
                continue
            seen.add((doc, name))
            info = index.files[name]
            for key, (kind, label) in info.get('subviews', {}).items():
                if '#' + key in info.get('hash_routes', {}):
                    continue
                owners = [doc + href for href, region in info.get('regions', {}).items() if key in region.get('ids', [])]
                parent = info.get('subview_parents', {}).get(key)
                if parent in info.get('hash_routes', {}):
                    owners = [doc + parent]
                fallback = '用途待核对的弹窗' if kind == 'dialog' else '用途待核对的状态'
                yield dict(path=address(doc, key), route=doc, panelId=key, sources=[name], title=label or fallback,
                           requires_review=not label,
                           category=kind, parent_path=owners[0] if len(owners) == 1 else doc,
                           stable_key=digest((doc, key))[:24])


def tokens(page):
    path, _ = page_identity(page)
    if page.get('stable_key'):
        yield 'key', page['stable_key']
    if path:
        yield 'path', path


def consistent(old, new):
    path, panel = page_identity(old)
    other, other_panel = page_identity(new)
    if path and path != other or panel != other_panel:
        return False
    if any(old.get(k) and new.get(k) and old[k] != new[k] for k in ('category', 'parent_path')):
        return False
    return not (old.get('sources') and new.get('sources') and set(old['sources']).isdisjoint(new['sources']))


def suggested(page, title):
    title = (title or '').strip()
    if page.get('title') and title and title not in (page['title'], page.get('ignored_title')):
        return {'suggested_title': title}
    return {}


def discovered_pages(candidates, previous, archived=(), reviews=None, *, stage_new=False):
    by_token = defaultdict(set)
    saved = {p['id']: p for p in [*(archived or []), *previous]}
    historical = {p['id'] for p in archived or []}
    for key, page in saved.items():
        for token in tokens(page):
            by_token[token].add(key)
    rows = []
    for candidate in candidates:
        keys = list(tokens(candidate))
        matches = set().union(*(by_token[t] for t in keys))
        confirmed = {i for i in matches if i not in historical and saved[i].get('identity_confirmed')
                     and consistent(saved[i], candidate)}
        if len(confirmed) == 1:
            matches = confirmed
        rows.append((candidate, keys, matches))
    claims = Counter(i for _, _, ids in rows for i in ids)
    counts = Counter(t for _, keys, _ in rows for t in keys)
    result = []
    for candidate, keys, matches in rows:
        old = saved[next(iter(matches))] if len(matches) == 1 else {}
        conflict = (not keys or any(counts[t] > 1 for t in keys) or len(matches) > 1 or
                    any(claims[i] > 1 or i in historical for i in matches) or
                    old and not consistent(old, candidate))
        missing_label = candidate.get('category') in ('dialog', 'state') and candidate.get('requires_review')
        unverified = candidate.get('requires_review') and (missing_label or not matches)
        if conflict or unverified or (not matches and stage_new):
            if reviews is not None:
                reviews.append({'id': uuid4().hex, 'candidate': candidate, 'matches': sorted(matches),
                                'reason': '身份冲突或已归档' if conflict else '缺少用途说明' if missing_label else '缺少独立路由证据' if unverified else '新增或入口变更'})
            continue
        title = candidate.get('model_title') or candidate.get('title')
        item = candidate | {'id': old.get('id') or uuid4().hex[:10], 'selected': bool(old.get('selected')),
                            'confidence': old.get('confidence') or 'discovered'}
        if old:
            item.update(suggested(old, title))
            for field in ('title', 'priority', 'document', 'design_notes', 'name_history', 'ignored_title', 'suggested_title'):
                if field in old and (field != 'suggested_title' or field not in item):
                    item[field] = old[field]
            if old.get('priority') == 'manual':
                item = old.copy()
        result.append(item)
    return result


def merge_discovered_pages(candidates, previous, analysis_results=(), failed_keys=(), *, archived=(), reviews=None):
    previous_by_id = {page['id']: page for page in previous}
    result_by_key = {page.get('stable_key'): page for page in analysis_results if page.get('stable_key')}
    merged = []
    for discovered in discovered_pages(candidates, previous, archived, reviews):
        stable_key = discovered.get('stable_key')
        saved = previous_by_id.get(discovered['id'], {})
        if (saved.get('priority') == 'manual' or saved.get('analysis_status') == 'ready'
                or (saved.get('source_coverage') or {}).get('complete')):
            merged.append(saved)
            continue
        result = result_by_key.get(stable_key, {})
        page = saved | result | discovered
        failed = stable_key in failed_keys
        page.update(analysis_status='failed' if failed else 'incomplete', analysis_error=result.get('analysis_error') or
                    ('分析失败，可重新盘点或取消选择' if failed else '分析未完成'))
        merged.append(page)
    ids = {p['id'] for p in merged}
    return merged + [p for p in previous if p['id'] not in ids]
