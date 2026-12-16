"""静态路由证据。区间用原文件字符偏移，索引不保留正文。"""
import re


class Selection(dict):
    def __init__(self):
        super().__init__()
        self.ranges = {}
        self.uncertain = []


def defaults(js):
    values = re.findall(r'''location\.hash\s*(?:\|\||\?\?)\s*['"](#[\w/-]+)['"]''', js)
    values.extend(re.findall(r'''\A\s*(?:window\.)?location\.replace\(\s*['"](#[\w/-]+)['"]\s*\)\s*;?\s*\Z''', js))
    # 空 hash 与某一明确路由走同一个分派分支。还要核对返回的阶段名。
    for group, key, stage in re.findall(r'''\[([^\[\]\n]{1,500})\]\.includes\((\w+|location\.hash)\)\s*\?\s*['"]([\w-]+)['"]''', js):
        if key != 'location.hash' and not re.search(r'\b' + key + r'\s*=\s*(?:window\.)?location\.hash\b', js):
            continue
        options = re.findall(r'''['"]([^'"]*)['"]''', group)
        if '' in options and '#' + stage in options:
            values.append('#' + stage)
    return values


def canonical(files, name):
    info = files[name]
    if not info.get('hash_routes'):
        return ''
    pending, seen, choices, hidden = [name], set(), set(), set()
    while pending:
        key = pending.pop()
        if key in seen:
            continue
        seen.add(key)
        hidden.update(files[key].get('hidden_ids', []))
        choices.update(files[key].get('defaults', []))
        pending.extend(files[key].get('deps', []))
    if len(choices) == 1 and not (set(info.get('independent', [])) - hidden):
        target = choices.pop()
        if target in info['hash_routes']:
            return target
    return ''


def union(ranges):
    out = []
    for start, end in sorted((a, b) for a, b in ranges):
        if out and start <= out[-1][1]:
            out[-1][1] = max(end, out[-1][1])
        elif start < end:
            out.append([start, end])
    return out


def exclude(ranges, cuts):
    result = []
    for start, end in ranges:
        for a, b in cuts:
            if a >= end:
                break
            if b <= start:
                continue
            if a > start:
                result.append([start, a])
            start = max(start, b)
        if start < end:
            result.append([start, end])
    return result


def _split_by_known_spans(ranges, known_spans):
    out = []
    for start, end in ranges:
        inside = [[a, b] for a, b in known_spans if start <= a and b <= end]
        if not inside:
            out.append([start, end])
            continue
        cursor = start
        for a, b in sorted(inside):
            if a > cursor:
                out.append([cursor, a])
            out.append([a, b])
            cursor = max(cursor, b)
        if cursor < end:
            out.append([cursor, end])
    return out


def _visible_text_len(source, ranges):
    visible = ''.join(re.sub(
        r'<!--.*?-->|<script\b[^>]*>.*?</script>|<style\b[^>]*>.*?</style>|<[^>]*>',
        '', source[a:b], flags=re.I | re.S,
    ) for a, b in ranges)
    return len(''.join(visible.split()))


def panel_regions(parser, known_spans=()):
    nodes = parser.nodes
    source = parser.source
    result = {}
    for pid in dict.fromkeys([*parser.panels, *parser.subviews]):
        hits = [[a, b] for a, b, _tag, identifier, _classes in nodes if identifier == pid]
        ranges = union(hits)
        if not ranges:
            continue
        inside = [n for n in nodes if any(a <= n[0] < b for a, b in ranges)]
        handlers = [key for a, b in ranges for key in re.findall(r'''\bon\w+\s*=\s*['"]\s*([\w$]+)\(''', source[a:b])]
        split_ranges = _split_by_known_spans(ranges, known_spans) if known_spans else ranges
        result[pid] = dict(
            ranges=split_ranges,
            ids=[n[3] for n in inside if n[3]],
            handlers=handlers,
            classes=sorted({c for n in inside for c in n[4]}),
            text_len=_visible_text_len(source, ranges),
        )
    return result


def dom(parser):
    nodes = parser.nodes
    source = parser.source
    areas = {}
    for href in parser.hash_routes:
        slug = href[1:].strip('/')
        targets = set(parser.route_controls.get(href, [])) | {slug}
        hits = []
        for a, b, tag, identifier, classes in nodes:
            if slug + '-only' in classes or (identifier and identifier in targets):
                if tag in ('h1', 'h2', 'h3', 'h4'):
                    parent = next((n for n in reversed(nodes) if n[0] < a and n[1] >= b and
                                   n[2] in ('section', 'article', 'div') and (n[3] or n[4])), None)
                    if parent:
                        a, b = parent[:2]
                hits.append([a, b])
        areas[href] = union(hits)
    regions = {}
    for href, spans in areas.items():
        cuts = union((x, y) for other, blocks in areas.items() if other != href for x, y in blocks
                     if any(a < x and y <= b for a, b in spans))
        ranges = exclude(spans, cuts)
        inside = [n for n in nodes if any(a <= n[0] < b for a, b in ranges)]
        handlers = [key for a, b in ranges for key in re.findall(r'''\bon\w+\s*=\s*['"]\s*([\w$]+)\(''', source[a:b])]
        regions[href] = dict(ranges=ranges, ids=[n[3] for n in inside if n[3]], handlers=handlers,
                             classes=sorted({c for n in inside for c in n[4]}),
                             text_len=_visible_text_len(source, ranges))
    main = [n[:2] for n in nodes if n[2] == 'main'] or [[0, len(source)]]
    skip = union([s for spans in areas.values() for s in spans] + [n[:2] for n in nodes
                 if n[2] in ('nav', 'script', 'style', 'head', 'dialog', 'footer') or
                 'hidden' in parser.source[n[0]:source.find('>', n[0])+1].split()])
    remainder = exclude(main, skip)
    independent = []
    for a, b in remainder:
        other = [n for n in nodes if a <= n[0] < b and n[2] in ('section', 'article') and n[3]]
        independent.extend(n[3] for n in other)
        for x, y in exclude([[a, b]], union(n[:2] for n in other)):
            body = re.sub(r'<!--.*?-->|<[^>]*>', '', source[x:y], flags=re.S)
            if body.strip() or re.search(r'<(?:img|video|input)\b', source[x:y]):
                independent.append('')
    inline = []
    for match in re.finditer(r'<(script|style)\b[^>]*>(.*?)</\1>', source, re.I | re.S):
        for start, end, selectors, symbol, calls in blocks(match[2], match[1].lower() == 'style'):
            inline.append([match.start(2)+start, match.start(2)+end, selectors, symbol, calls])
    known = sorted([a, b] for reg in regions.values() for a, b in reg['ranges'])
    panels = panel_regions(parser, known)
    return dict(regions=regions, panel_regions=panels, independent=independent, remainder=remainder, blocks=inline,
                defaults=[parser.default] if parser.default else [])


SELECTOR = re.compile(r'''(?:getElementById|querySelector(?:All)?|\$)\(\s*['"]#?([\w:-]+)['"]''')
START = re.compile(r'(?m)^(?:[ \t]*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)|(?:export )?(?:const|let|var)\s+([\w$]+)|[^\s\n][^\n]{0,150}\.addEventListener\()')


def blocks(text, css=False):
    if css:
        return [[m.start(), m.end(), re.findall(r'[.#]([\w-]+)', m[1]), '', []]
                for m in re.finditer(r'(?:^|(?<=[{}]))([^{}]+)\{[^{}]*\}', text) if re.search(r'[.#:]|\bbody\b', m[1])]
    result = []
    starts = list(START.finditer(text))
    for i, match in enumerate(starts):
        a = match.start()
        b = starts[i+1].start() if i+1 < len(starts) else len(text)
        body = text[a:b]
        end = re.search(r'(?m)^\}[);]*[ \t]*$|\A[^\n]+(?:\}|;)[ \t]*$', body)
        if end:
            b = a + end.end()
            body = text[a:b]
        result.append([a, b, SELECTOR.findall(body), match[1] or match[2] or '',
                       re.findall(r'''\b([\w$]+)\s*\(|(?<=, )([\w$]+)\s*\)''', body)])
    return result


def restrict(files, roots, route, reasons, gaps):
    fragment = '#' + route.partition('#')[2]
    primary = next((n for n in sorted(roots) if files.get(n, {}).get('regions')), None)
    if not primary:
        return
    info = files[primary]
    region = info['regions'].get(fragment)
    if not region:
        if fragment == '#' and info.get('independent'):
            reasons.ranges[primary] = info['remainder']
        return
    if not region['ranges']:
        reasons.uncertain.append('路由主体未定位，需确认页面归属')
        for name in reasons:
            length = files.get(name, {}).get('length', 0)
            if length > 4096:
                reasons.ranges[name] = [[0, 2048], [length - 1024, length]]
        return
    reasons.ranges[primary] = region['ranges']
    ids = set(region['ids'])
    classes = set(region['classes'])
    functions = set(region['handlers'])
    selected = set()
    # 沿选择器、事件回调及被调用的模块函数传播，避免从公共入口漫游至其他页。
    for _ in range(4):
        before = len(functions)
        for name in reasons:
            for a, b, selectors, symbol, calls in files.get(name, {}).get('blocks', []):
                css = name.endswith(('.css', '.scss')) or (name == primary and not symbol and not calls)
                if (ids.intersection(selectors) or (css and (not selectors or classes.intersection(selectors)))
                        or symbol in functions):
                    selected.add((name, a, b))
                    functions.update(x or y for x, y in calls)
        if len(functions) == before:
            break
    reasons.ranges[primary] = union([*region['ranges'], *[(a, b) for n, a, b in selected if n == primary]])
    for name in list(reasons):
        if name == primary or name not in files:
            continue
        ranges = union((a, b) for n, a, b in selected if n == name)
        if ranges:
            reasons.ranges[name] = ranges
        elif files[name].get('blocks'):
            del reasons[name]
        elif files[name].get('length', 0) > 8192:
            reasons.ranges[name] = [[0, 1024]]
            reasons.uncertain.append(f'{name} 未定位事件，只核查入口，需确认')


INVENTORY_STYLE_BYTES = 2048
INVENTORY_BLOCK_CAP = 2048
INVENTORY_SCRIPT_FILE_BYTES = 4096
INVENTORY_PAGE_SCRIPT_BYTES = 8192
INVENTORY_THIN_ENTRY_BYTES = 1024
STYLE_EXTENSIONS = ('.css', '.scss')
SCRIPT_EXTENSIONS = ('.js', '.jsx', '.ts', '.tsx', '.vue', '.svelte')


def style_summary(text, style_blocks, budget=INVENTORY_STYLE_BYTES):
    """盘点阶段按全站统一边界提取样式设计令牌与基础规则区间，不按路由切碎样式表。"""
    if not text:
        return []
    if len(text) <= budget:
        return [[0, len(text)]]

    def pack_spans(spans):
        packed, used = [], 0
        for a, b in union(spans):
            if packed and b - packed[-1][0] <= budget and a - packed[-1][1] <= 512:
                add = b - packed[-1][1]
                if used + add <= budget:
                    packed[-1][1] = b
                    used += add
                    continue
            span_len = b - a
            if used + span_len <= budget:
                packed.append([a, b])
                used += span_len
            elif not packed:
                packed.append([a, min(b, a + budget)])
                break
        return packed

    root_spans = []
    token_spans = []
    for a, b, _selectors, _symbol, _calls in style_blocks:
        brace = text.find('{', a, b)
        head = text[a:brace] if brace > a else text[a:b]
        body = text[a:b]
        if ':root' in head or 'data-theme' in head:
            root_spans.append([a, b])
        elif re.search(r'--[\w-]+\s*:', body) or re.search(r'\b(?:body|html)\b', head):
            token_spans.append([a, b])
    for spans in (root_spans, token_spans):
        if spans:
            packed = pack_spans(spans)
            if packed:
                return packed
    return [[0, min(len(text), budget)]]


def region_has_static_body(region):
    if not region or not region.get('ranges'):
        return False
    text_len = region.get('text_len', 0)
    if text_len >= 40:
        return True
    return text_len >= 12 and (len(region.get('ids', [])) > 1 or bool(region.get('handlers')))


panel_has_static_body = region_has_static_body


def inventory_scope(files, roots, route, panel_id=""):
    """定位盘点阶段该候选的页面主体文档及区域；区分实质静态主体与带路由动态空壳容器。"""
    fragment = '#' + route.partition('#')[2]
    for name in sorted(roots):
        info = files.get(name, {})
        region_key = info.get('home_region') if route == '/' and not panel_id else fragment
        if region_key and region_key != '#' and region_key in info.get('regions', {}):
            region = info['regions'][region_key]
            if not region.get('ranges'):
                return name, 'region', region
            return name, ('region' if region_has_static_body(region) else 'shell'), region
    if panel_id:
        for name in sorted(roots):
            info = files.get(name, {})
            region = info.get('panel_regions', {}).get(panel_id)
            if region and panel_id in info.get('subviews', {}):
                return name, 'panel', region
            if region and region_has_static_body(region):
                return name, 'panel', region
    for name in sorted(roots):
        if files.get(name, {}).get('regions'):
            return name, 'document', None
    return None, '', None


def restrict_inventory(files, roots, route, reasons, gaps, *, panel_id="", shared_document=False):
    """全站盘点专用证据收窄：保留页面主体与直接核心交互证据，收敛样式与共享脚本膨胀。"""
    reasons.strategy = 'inventory'
    primary, kind, region = inventory_scope(files, roots, route, panel_id=panel_id)
    fragment = '#' + route.partition('#')[2]

    def apply_style_summaries():
        for name in list(reasons):
            if name in roots or name not in files:
                continue
            if name.lower().endswith(STYLE_EXTENSIONS):
                info = files[name]
                summary = info.get('style_summary')
                if summary:
                    reasons.ranges[name] = [list(span) for span in summary]
                elif info.get('length', 0) > INVENTORY_STYLE_BYTES:
                    reasons.ranges[name] = [[0, INVENTORY_STYLE_BYTES]]

    if not primary:
        apply_style_summaries()
        return

    info = files[primary]
    if kind == 'document':
        if fragment == '#' and info.get('independent'):
            reasons.ranges[primary] = info['remainder']
        apply_style_summaries()
        return

    if not region or not region.get('ranges'):
        reasons.uncertain.append('路由主体未定位，需确认页面归属')
        for name in reasons:
            length = files.get(name, {}).get('length', 0)
            if length > 4096:
                reasons.ranges[name] = [[0, 2048], [length - 1024, length]]
        return

    ids = set(region.get('ids', []))
    if panel_id and kind in ('panel', 'shell'):
        ids.add(panel_id)
    handlers = set(region.get('handlers', []))

    if kind == 'shell':
        # 带路由/面板的空壳容器依赖 JS 动态渲染：沿选择器、事件回调与被调用函数多跳追踪渲染链，
        # 不按富静态主体策略裁剪动态渲染函数；无法确认正文时必须输出待确认标记。
        functions = set(handlers)
        selected = set()
        converged = False
        for _ in range(8):
            before = (len(selected), len(functions))
            for name in reasons:
                if name not in files:
                    continue
                if name != primary and not name.lower().endswith(SCRIPT_EXTENSIONS):
                    continue
                for a, b, selectors, symbol, calls in files[name].get('blocks', []):
                    if name == primary and not symbol and not calls:
                        continue
                    if ids.intersection(selectors) or (symbol and symbol in functions):
                        selected.add((name, a, b))
                        functions.update(x or y for x, y in calls)
            if (len(selected), len(functions)) == before:
                converged = True
                break

        inline_selected = [(a, b) for n, a, b in selected if n == primary]
        if inline_selected:
            reasons.ranges[primary] = union([*region['ranges'], *inline_selected])
        else:
            reasons.ranges[primary] = [list(span) for span in region['ranges']]

        apply_style_summaries()

        resolved_symbols = {
            symbol
            for n, a, b in selected
            for a2, b2, _sel, symbol, _calls in files.get(n, {}).get('blocks', [])
            if (a2, b2) == (a, b) and symbol
        }
        unresolved_calls = functions - resolved_symbols
        if unresolved_calls & set(info.get('functions', [])):
            reasons.uncertain.append(f'{primary} 中动态渲染函数未精确定位，需确认')

        if not selected:
            full_script_matched = False
            for name in list(reasons):
                if name == primary or name in roots or name not in files:
                    continue
                if not name.lower().endswith(SCRIPT_EXTENSIONS):
                    continue
                file_info = files[name]
                file_blocks = file_info.get('blocks', [])
                length = file_info.get('length', 0)
                if not file_blocks and length <= 8192 and (
                    ids.intersection(file_info.get('selectors', []))
                    or handlers.intersection(file_info.get('functions', []))
                ):
                    full_script_matched = True
            if not full_script_matched:
                reasons.uncertain.append('路由容器缺少静态正文且未定位动态渲染函数，需确认页面正文来源')
                for name in list(reasons):
                    if name == primary or name in roots or name not in files:
                        continue
                    if not name.lower().endswith(SCRIPT_EXTENSIONS):
                        continue
                    length = files[name].get('length', 0)
                    if length > 4096:
                        reasons.ranges[name] = [[0, 2048], [length - 1024, length]]
                return

        if selected and not converged:
            reasons.uncertain.append('动态渲染调用链未完全展开，需确认页面正文')

        for name in list(reasons):
            if name == primary or name in roots or name not in files:
                continue
            if not name.lower().endswith(SCRIPT_EXTENSIONS):
                continue
            file_info = files[name]
            file_blocks = file_info.get('blocks', [])
            length = file_info.get('length', 0)
            ranges = union((a, b) for n, a, b in selected if n == name)
            if unresolved_calls & set(file_info.get('functions', [])):
                if length <= 8192:
                    reasons.ranges.pop(name, None)
                else:
                    reasons.ranges[name] = ranges or [[0, 1024]]
                    reasons.uncertain.append(f'{name} 中动态渲染函数未精确定位，需确认')
                continue
            if ranges:
                reasons.ranges[name] = ranges
            elif file_blocks:
                del reasons[name]
            elif length > 8192:
                reasons.ranges[name] = [[0, 1024]]
                reasons.uncertain.append(f'{name} 未定位事件，只核查入口，需确认')
        return

    # 页面主体 HTML 区间完整保留；若主文档有直接命中本页事件的内联脚本也一并保留。
    inline_selected = []
    for a, b, selectors, symbol, calls in info.get('blocks', []):
        is_inline_css = not symbol and not calls
        if not is_inline_css and (ids.intersection(selectors) or symbol in handlers):
            inline_selected.append((a, b))
    if inline_selected:
        reasons.ranges[primary] = union([*region['ranges'], *inline_selected])
    else:
        reasons.ranges[primary] = [list(span) for span in region['ranges']]

    apply_style_summaries()

    # 仅在多路由/富静态主体页面对辅助脚本应用直接命中与稳定窗口预算；
    # 空壳动态页面已在 inventory_scope 判定跳过，不截断动态渲染脚本。
    script_candidates = []
    for name in list(reasons):
        if name == primary or name in roots or name not in files:
            continue
        if name.lower().endswith(STYLE_EXTENSIONS):
            continue
        if not name.lower().endswith(SCRIPT_EXTENSIONS):
            continue
        file_info = files[name]
        file_blocks = file_info.get('blocks', [])
        length = file_info.get('length', 0)
        if not file_blocks:
            if length <= INVENTORY_THIN_ENTRY_BYTES:
                continue
            if length > 8192:
                reasons.ranges[name] = [[0, 1024]]
                reasons.uncertain.append(f'{name} 未定位事件，只核查入口，需确认')
            continue
        matched = []
        for a, b, selectors, symbol, _calls in file_blocks:
            hits = len(ids.intersection(selectors)) + (2 if symbol in handlers else 0)
            if hits > 0:
                matched.append((hits, a, b))
        if not matched:
            del reasons[name]
            continue
        total_hits = sum(hit for hit, _, _ in matched)
        script_candidates.append((total_hits, name, matched, length))

    if kind == 'panel' and not (region.get('text_len') or inline_selected or script_candidates):
        reasons.uncertain.append('子视图未定位正文或触发事件，请核对显示内容')
    script_candidates.sort(key=lambda item: (-item[0], item[1]))
    page_script_used = 0
    for _total_hits, name, matched, length in script_candidates:
        remaining_page = INVENTORY_PAGE_SCRIPT_BYTES - page_script_used
        if remaining_page <= 0:
            del reasons[name]
            continue
        file_budget = min(INVENTORY_SCRIPT_FILE_BYTES, remaining_page)
        matched.sort(key=lambda item: (-item[0], item[1]))
        picked = []
        file_used = 0
        for _hits, a, b in matched:
            end = min(b, a + INVENTORY_BLOCK_CAP, length)
            span_len = end - a
            if span_len <= 0:
                continue
            if file_used + span_len <= file_budget:
                picked.append([a, end])
                file_used += span_len
            elif not picked and span_len <= remaining_page:
                picked.append([a, end])
                file_used += span_len
                break
        if not picked:
            del reasons[name]
            continue
        ranges = union(picked)
        reasons.ranges[name] = ranges
        page_script_used += sum(b - a for a, b in ranges)
