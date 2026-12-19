"""候选的真实页面、设计依据和版本凭证。凭证只从服务器端方案读取。"""
import asyncio
import base64
import io
import json
import re
import secrets
import time
from collections import OrderedDict
from hashlib import sha256
from pathlib import Path
from threading import Lock

from fastapi import HTTPException, Response
from PIL import Image

from . import preview_deployment as preview, render_gate

STAGES = ('setup', 'inventory', 'spec', 'design', 'design-review', 'implementation')
LABELS = {'passed': '通过', 'unverified': '未验证', 'layout': '布局检查'}
PROBLEMS = {
    'layout': {'empty_page': '页面为空', 'narrow_primary': '正文挤在左侧，右侧大面积空白',
               'horizontal_overflow': '页面出现横向滚动', 'single_character_column': '正文挤成单字列',
               'collapsed_content': '内容区塌陷', 'blocked_controls': '操作控件被遮挡'},
    'unverified': {'page_error': '页面脚本或资源加载失败，请检查页面后重试',
                   'unreachable_interaction': '关键操作在实际候选中无法完成，请检查显隐状态和焦点',
                   'render': '无法完成全部页面渲染，请检查入口、静态资源和体检服务',
                   'upload': '上传内容只做静态检查，请在受控环境完成真实渲染验证'}}
ACTIONS = {'layout': '修复排版后重新检查', 'unverified': '补齐隔离渲染条件后重试', 'passed': '可继续'}


def issue(code, width=None):
    for status, texts in PROBLEMS.items():
        if code in texts:
            return dict(status=status, code=code, message=texts[code], width=width, action=ACTIONS[status])
    raise ValueError('未知体检结果')


def outcome(items):
    status = max((i['status'] for i in items), key=list(LABELS).index, default='passed')
    return dict(status=status, label=LABELS[status])


def digest(value):
    return render_gate._canonical_digest(value)


def design_images(pid, designs):
    from .app import workspace_data
    folder = workspace_data() / 'projects' / pid
    images = {}
    for item in designs:
        path = folder / item['filename']
        if path.resolve().parent != folder.resolve() or path.is_symlink():
            raise ValueError('设计图路径无效')
        with Image.open(path) as image:
            image.thumbnail((1280, 1280))
            images[item['page_id']] = png(image.convert('RGB'))
    return images


def png(image):
    out = io.BytesIO()
    image.save(out, 'PNG')
    return base64.b64encode(out.getvalue()).decode('ascii')


# 截图只在当前进程短时保留，按工作区、浏览器、方案版本和随机标识共同隔离。
_cache = OrderedDict()
_lock = Lock()


def picture(key, version, data):
    raw = base64.b64decode(data, validate=True)
    with Image.open(io.BytesIO(raw)) as img:
        if img.format != 'PNG' or max(img.size) > 1600:
            raise ValueError
        img.verify()
    ref = secrets.token_hex(16)
    with _lock:
        _cache[key, version, ref] = (time.monotonic() + 1800, raw)
        while sum(len(v[1]) for v in _cache.values()) > 48_000_000:
            _cache.popitem(last=False)
    return ref


def image_response(key, version, ref):
    with _lock:
        expires, raw = _cache.get((key, version, ref), (0, None))
    if expires < time.monotonic():
        raise HTTPException(404, '图片已失效，请重新检查。')
    return Response(raw, media_type='image/png', headers={'Cache-Control': 'private, no-store',
                    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin'})


def bundle(root, changes):
    from .app import inventory
    if root == preview.SOURCE:
        allowed = [preview.PREFIX + n for n in preview.ASSETS]
        if not set(changes) <= set(allowed):
            raise ValueError
        files, _ = render_gate.encode_project(root, allowed, changes)
        assets = {k.removeprefix(preview.PREFIX): v for k, v in files.items()}
        return with_vendor(assets), True
    names, _ = inventory(root)
    files, _ = render_gate.encode_project(root, names, changes)
    return files, False


def with_vendor(assets):
    # 发布端的嵌套模块由应用自身提供，不允许候选替换。
    name = 'vendor/design-canvas.js'
    return {**assets, name: (preview.STATIC / name).read_text(encoding='utf-8')}


def verify_output(receipt, assets, output, job):
    routes = receipt.get('render_routes') or (receipt.get('render_check') or {}).get('proof', {}).get('routes', {})
    route_assets = {entry.split('#', 1)[0] for entry in routes} if isinstance(routes, dict) else set()
    if not routes or route_assets - set(assets):
        raise HTTPException(409, '发布回执缺少页面范围。')
    for name, text in assets.items():
        try:
            actual = (output / name).read_bytes()
        except OSError as exc:
            raise HTTPException(409, '发布内容不完整。') from exc
        if actual != preview.versioned(text, job).encode():
            raise HTTPException(409, '发布内容已变化。')
    final = with_vendor({name: (output / name).read_text(encoding='utf-8') for name in assets})
    result = render_gate.check_files(final, list(routes), workspace=True, capture=True)
    checked = {r['entry']: r for r in result['checked']}
    if (result['status'] != 'passed' or set(checked) != set(routes)
            or any(r['pageErrors'] for r in result['checked'])
            or any((output / name).read_bytes() != preview.versioned(text, job).encode()
                   for name, text in assets.items())):
        raise HTTPException(409, '发布前确定性复检未通过。')



def scenes(files, workspace, pages, targets):
    entries = sorted(n for n in files if n.endswith('.html'))
    if workspace:
        entries = ['index.html'] + ['index.html#' + stage for stage in STAGES]
    mapped = {}
    for page in pages:
        route = (page.get('path') or '/').lstrip('/')
        if workspace:
            stage = {'#project': 'setup', '#briefs': 'inventory', '#implementationReview': 'implementation'}.get(route, route.removeprefix('#'))
            entry = 'index.html#' + stage if stage else 'index.html'
        else:
            choices = {route or 'index.html', route + '.html', route.rstrip('/') + '/index.html'}
            matches = choices.intersection(entries)
            if not matches and '#' not in route:
                matches = set(page.get('sources') or []).intersection(entries)
            entry = next(iter(matches)) if len(matches) == 1 else None
        if entry not in entries or entry in mapped:
            raise ValueError('入口无法唯一匹配')
        mapped[entry] = page['id']
    if len(set(mapped.values())) != len(mapped):
        raise ValueError('页面重复')
    if not set(targets) <= set(mapped.values()) or not entries:
        raise ValueError
    return {e: mapped.get(e, 'shared:' + e) for e in entries}


def proof(root, files, workspace, project, designs, images):
    routes = scenes(files, workspace, project['pages'], images)
    return dict(candidate_sha256=digest(files), routes=routes, target=digest(str(root)),
                protocol=4, viewports=[list(pair) for pair in render_gate.RENDERED_VIEWPORTS])


def require(report, root, project, designs, pid, changes, target_page_ids=None):
    try:
        if project.get('source_mode', 'server') != 'server':
            raise ValueError
        files, workspace = bundle(root, changes)
        targets = set(target_page_ids or [p.get('page_id') for p in (report or {}).get('pages', []) if p.get('page_id')])
        if not targets or not targets <= {page['id'] for page in project.get('pages', [])}:
            raise ValueError
        proof_ids = {page_id: '' for page_id in targets}
        expected = proof(root, files, workspace, project, designs, proof_ids)
        if (report or {}).get('proof', {}).get('protocol') != 4:
            # Re-run the isolated deterministic renderer for legacy proposals. Ignore
            # their model-derived verdicts; never send a replacement model request.
            result = render_gate.check_files(files, list(expected['routes']), workspace=workspace, capture=True)
            checked = {row['entry'] for row in result.get('checked', [])}
            if result.get('status') != 'passed' or checked != set(expected['routes']) or any(
                    row.get('pageErrors') for row in result.get('checked', [])):
                raise ValueError
            version = secrets.token_hex(16)
            pages = [dict(page_id=page_id, entry=entry, regression=page_id not in targets,
                          issues=[], status='passed', label=LABELS['passed'], geometry={})
                     for entry, page_id in expected['routes'].items()]
            return dict(version=version, proof=expected, pages=pages, status='passed',
                        label=LABELS['passed'], legacy_rechecked=True)
        if (not report or report.get('proof') != expected or not report.get('version')
                or report['status'] != 'passed' or not report['pages']
                or len(report['pages']) != len(expected['routes'])
                or {p['entry']: p['page_id'] for p in report['pages']} != expected['routes']
                or any(p['status'] != 'passed' or p['issues'] for p in report['pages'])):
            raise ValueError
        return report
    except (ValueError, OSError, KeyError, TypeError, AttributeError, HTTPException) as exc:
        raise HTTPException(409, '本版未通过完整的确定性检查或源码依据已变化，请重新生成。') from exc


def verify_written(root, changes, report, project):
    from .app import implementation_file
    try:
        for name, change in changes.items():
            path = implementation_file(root, name)
            if path.read_bytes() != change['after'].encode('utf-8'):
                raise ValueError('written source differs from the reviewed candidate')
        files, _ = bundle(root, {})
        expected = (report or {}).get('proof') or {}
        routes = expected.get('routes') or {}
        actual_digest = digest(files)
        route_assets = {entry.split('#', 1)[0] for entry in routes} if isinstance(routes, dict) else set()
        if (expected.get('protocol') != 4 or actual_digest != expected.get('candidate_sha256')
                or not routes or any(asset not in files for asset in route_assets)):
            raise ValueError('written source differs from the deterministic render proof')
        return dict(report, status='passed', pages=[dict(page, status='passed', label=LABELS['passed'], issues=[])
                                                     for page in report['pages']])
    except (OSError, ValueError, KeyError, TypeError, HTTPException) as exc:
        raise HTTPException(409, '写后确定性复检失败，正在恢复本次写入。') from exc


def authorize_release(pid, project, root):

    from .app import implementation_project, implementation_file, workspace_data
    receipt = project.get('write_receipt') or {}
    files = receipt.get('files')
    if (not isinstance(files, list) or not files or receipt.get('preview_review')
            or receipt.get('source_state') != 'written'):
        raise HTTPException(409, '当前写回记录不完整，请重新核验后再部署。')
    report = receipt.get('render_check') or {}
    page_ids = [p.get('page_id') for p in receipt.get('pages', []) if isinstance(p, dict) and p.get('page_id')]
    if not page_ids:
        page_ids = report.get('page_ids') or []
    current, checked_root, _ = implementation_project(pid, page_ids=page_ids)
    if current != project or checked_root != root:
        raise HTTPException(409, '项目授权或目录已变化，请重新核验。')
    expected = receipt.get('file_hashes')
    if not isinstance(expected, dict):
        try:
            summary = json.loads((workspace_data() / 'projects' / pid / 'implementation-summary.json').read_text())
            if receipt.get('task_id') and summary.get('task_id') == receipt['task_id']:
                expected = {name: row['after'] for name, row in summary.get('files', {}).items()}
            else:
                expected = {}
        except (OSError, ValueError, TypeError, KeyError):
            expected = {}
    if set(expected) != set(files):
        # Legacy receipt compatibility: the old candidate hash binds source bytes,
        # not a model verdict. It is used only as a content-integrity fallback.
        old_proof = report.get('proof') or {}
        try:
            assets, _ = bundle(root, {})
            intact = old_proof.get('candidate_sha256') == digest(assets)
        except (OSError, ValueError, HTTPException):
            intact = False
        if not intact:
            raise HTTPException(409, '写回文件完整性摘要缺失或源码已变化，请重新核验。')
        return
    try:
        for name in files:
            if sha256(implementation_file(root, name).read_bytes()).hexdigest() != expected[name]:
                raise ValueError
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(409, '写回后的源码已变化，请重新生成方案并核验。') from exc


async def capture(files, routes, workspace, **options):
    # Bound each sandbox request (time and PNG budget), keeping the full, identical bundle.
    entries = list(routes)
    size = 2 if options.get('selectors') else max(1, len(entries))
    rows, issues = {}, []
    for start in range(0, len(entries), size):
        result = await asyncio.to_thread(render_gate.check_files, files, entries[start:start+size],
                                         capture=True, workspace=workspace, **options)
        rows.update({(r['entry'], r['viewport']['width']): r for r in result['checked']})
        issues.extend(result['issues'])
    return rows, issues


def unavailable(page_ids, code='render'):
    pages = [dict(page_id=i, issues=[issue(code)], **outcome([issue(code)])) for i in page_ids]
    return dict(pages=pages, **outcome(pages))


def probe_options(rules):
    if not rules:
        return {}
    widths = {375}
    for rule in rules:
        for condition in rule['media']:
            boundary = int(re.search(r'(\d+)px', condition, re.I)[1])
            if not 320 < boundary < 1600:
                raise ValueError
            widths.update((boundary-1, boundary, boundary+1))
    options = dict(selectors=[r['selector'] for r in rules], widths=sorted(widths - {w for w, _ in render_gate.RENDERED_VIEWPORTS}))
    if any(r.get('kind') == 'navigation' for r in rules):
        if len(rules) != 1:
            raise ValueError
        options['navigation'] = True
    return options


def _check_navigation(rule, routes, images, before, actual, widths):
    condition, = rule['media']
    boundary = int(re.search(r'(\d+)px', condition, re.I)[1])
    owners = set()
    for entry, page_id in routes.items():
        seen = set()
        for width in widths:
            old, row = before[entry, width], actual[entry, width]
            if (old['pageErrors'] or row['pageErrors'] or len(old['states']) not in (1, 5)
                    or len(old['states']) != len(row['states'])):
                raise ValueError
            active = width >= boundary if 'min' in condition.lower() else width <= boundary
            for prior, state in zip(old['states'], row['states'], strict=True):
                if state['overflow'] or prior['controls'] != state['controls']:
                    raise ValueError
                original, current = prior['navigation'], state['navigation']
                seen.add(current is not None)
                if original is None and current is None:
                    continue
                if not original or not current or page_id not in images:
                    raise ValueError
                if active and not state['toggle']:
                    raise ValueError
                if (not active or prior['toggle']) and state['toggle'] != prior['toggle']:
                    raise ValueError
                owners.add(entry)
                hidden = [rule['prop'] == 'display', rule['prop'] == 'visibility'] if active else [False, False]
                if (original['hidden'] != [False, False] or original['method'] != 'tab-click-return-v1'
                        or not 1 <= original['count'] <= 12 or not re.fullmatch('[a-f0-9]{64}', original['targets'])
                        or current != dict(original, hidden=hidden)):
                    raise ValueError
            if page_id not in images and old['png'] != row['png']:
                raise ValueError
        if len(seen) != 1:
            raise ValueError
    if len(owners) != 1:
        raise ValueError
    return routes[owners.pop()]


def _visibility_seal(rules, changes, report):
    binding = [rules, changes, report['proof']]
    if any(r.get('kind') == 'navigation' for r in rules):
        binding.extend(['navigation-v1', report['version']])
    return digest(binding)


def check_states(rules, routes, images, before, actual):
    widths = set(probe_options(rules)['widths']) | {w for w, _ in render_gate.RENDERED_VIEWPORTS}
    expected = {(entry, w) for entry in routes for w in widths}
    if set(actual) != expected or set(before) != expected:
        raise ValueError
    if rules[0].get('kind') == 'navigation':
        return _check_navigation(rules[0], routes, images, before, actual, widths)
    observed = set()
    targets = {}
    for (entry, width), row in actual.items():
        old = before[entry, width]
        if old['pageErrors'] or row['pageErrors'] or not row['states']:
            raise ValueError
        for prior, state in zip(old['states'], row['states'], strict=True):
            if (state['overflow'] or prior['controls'] != state['controls'] or
                    len(state['hits']) != len(rules) or len(prior['hits']) != len(rules)):
                raise ValueError
            for i, rule in enumerate(rules):
                hits, previous = state['hits'][i], prior['hits'][i]
                key = (entry, i)
                if targets.setdefault(key, len(hits)) != len(hits):
                    raise ValueError
                if not hits and not previous:
                    continue
                if routes[entry] not in images:
                    if hits != previous:
                        raise ValueError
                    continue
                active = all((width >= int(re.search(r'(\d+)px', c, re.I)[1]) if 'min' in c.lower()
                              else width <= int(re.search(r'(\d+)px', c, re.I)[1])) for c in rule['media'])
                if previous and len(previous) != len(hits):
                    raise ValueError
                if not active:
                    if previous and previous != hits:
                        raise ValueError
                    continue
                if not hits or any(h[0] or not h[1 if rule['prop']=='display' else 2] for h in hits):
                    raise ValueError
                if len(row['states']) == 5 and state['alternative']:
                    observed.add(i)
                elif len(row['states']) != 1 or hits != previous:
                    raise ValueError
    if observed != set(range(len(rules))):
        raise ValueError


def require_states(report, rules, changes):
    if (not report or report.get('status') == 'unverified' or any(
            issue['status'] == 'unverified' for page in report.get('pages', []) for issue in page['issues'])):
        if rules and any(rule.get('kind') == 'navigation' for rule in rules):
            raise HTTPException(422, '未能验证导航菜单操作、全部原目标及其他页面，未保存候选。')
        raise HTTPException(422, '未能验证完整候选，未保存。')
    if rules and (report.get('status') != 'passed' or not report.get('proof')
                  or not report.get('pages') or not report.get('version')
                  or report.get('visibility') != _visibility_seal(rules, changes, report)):
        raise HTTPException(422, '无法完整验证显隐切换和受影响页面，未保存候选。')


async def inspect_batch(pid, key, root, project, designs, images, changes, channel, progress, baseline,
                        rules=(), checkpoint=None, coverage=()):
    files, workspace = bundle(root, changes)
    binding = proof(root, files, workspace, project, designs, images)
    routes = binding['routes']
    version = secrets.token_hex(16)
    pages = []
    titles = {p['id']: p['title'] for p in project['pages']}
    progress.update(stage='rendering', completed=0, total=len(routes), pages=[], source_state='unchanged', preview_state='unchanged',
                    checklist=[dict(page_id=pid, title=titles.get(pid, entry), regression=pid not in images)
                               for entry, pid in routes.items()])
    options = probe_options(rules)
    if not baseline:
        original, _ = bundle(root, {})
        before, _ = await capture(original, routes, workspace, **options)
        baseline.update(before)
    actual, errors = await capture(files, routes, workspace, **options)
    if rules:
        owner = check_states(rules, routes, images, baseline, actual)
        if options.get('navigation') and not any(
                item['page_id'] == owner and rules[0]['file'] in item['file_impact'] for item in coverage):
            raise ValueError('导航变更与目标页面不符')
    for entry, page_id in routes.items():
        if asyncio.current_task().cancelling() or progress.get('status') in ('stopping', 'cancelled'):
            raise asyncio.CancelledError
        title = titles.get(page_id, entry)
        progress.update(stage='rendering', page=title)
        issues = [issue(i['kind'], i['viewport']['width']) for i in errors if i['entry'] == entry]
        rows = {w: r for (name, w), r in actual.items() if name == entry}
        # 基线在候选报错前已渲染全部尺寸；只缓存本页可选的对照图。
        widths = {1440, 390, *(item['width'] for item in issues)}
        refs = {kind: {str(w): picture(key, version, shots[entry, w]['png']) for w in widths}
                for kind, shots in [('before', baseline), ('current', actual)]}
        regression = page_id not in images
        if not regression:
            refs['approved'] = picture(key, version, images[page_id])
        if not issues and any(rows[width]['pageErrors'] for width in rows):
            issues.append(issue('page_error'))
        geometry = {str(w): {k: r[k] for k in ('controls', 'regions', 'pageWidth', 'primary')}
                    for w, r in rows.items()}
        for width in {item['width'] for item in issues}:
            hints = rows.get(width, {}).get('repairAnchors')
            if isinstance(hints, list):
                geometry[str(width)]['anchors'] = [s for s in hints[:16] if isinstance(s, str)
                    and re.fullmatch(r'[.#][a-zA-Z_][a-zA-Z0-9_-]{0,63}', s)]
        pages.append(dict(page_id=page_id, title=title, entry=entry, regression=regression, images=refs,
                          issues=issues, geometry=geometry, **outcome(issues)))
        if checkpoint and not workspace and not regression:
            checkpoint(pages[-1])
        progress.update(pages=list(pages), completed=len(pages), version=version)
    report = dict(version=version, proof=binding, pages=pages, **outcome(pages))
    if rules:
        report['visibility'] = _visibility_seal(rules, changes, report)
    return report
