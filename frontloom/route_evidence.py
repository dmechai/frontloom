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
    for start, end in sorted(ranges):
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
                             classes=sorted({c for n in inside for c in n[4]}))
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
    return dict(regions=regions, independent=independent, remainder=remainder, blocks=inline,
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
