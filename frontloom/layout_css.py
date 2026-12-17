"""Fail-closed layout-risk classification for supported CSS rule structures."""
from __future__ import annotations

from difflib import SequenceMatcher
import re
from fastapi import HTTPException

_LAYOUT_PROPS = {'width', 'min-width', 'max-width', 'flex-basis', 'grid-template-columns', 'grid-template-rows', 'grid-template', 'position', 'display', 'visibility'}
_DIMENSION = re.compile(r"(\d+(?:\.\d+)?)px\b", re.I)
_NARROW_RELATIVE = re.compile(r"(?:\d+(?:\.\d+)?%|\b(?:[1-9]|1\d|20)(?:\.\d+)?rem\b|clamp\([^)]*(?:%|rem)[^)]*\))", re.I)
_SIDE_TRACK = re.compile(r"minmax\(\s*0\s*,\s*1fr\s*\)\s+minmax\(\s*\d+px\s*,\s*\d+(?:\.\d+)?%\s*\)", re.I)
_STRUCTURAL = re.compile(r"^(?:html|body|main|#app|\.app|\.container|\.workspace|\.page|\.content|\.layout)$", re.I)


def _split_top(text: str, delimiter: str) -> list[str] | None:
    out, start, stack, quote, comment, escape = [], 0, [], None, False, False
    pairs = {'(': ')', '[': ']'}
    i = 0
    while i < len(text):
        ch = text[i]
        if comment:
            if text.startswith('*/', i): comment = False; i += 2; continue
            i += 1; continue
        if quote:
            if escape: escape = False
            elif ch == '\\': escape = True
            elif ch == quote: quote = None
            i += 1; continue
        if text.startswith('/*', i): comment = True; i += 2; continue
        if ch in "'\"": quote = ch
        elif ch in pairs: stack.append(pairs[ch])
        elif ch in ')]':
            if not stack or stack.pop() != ch: return None
        elif ch == delimiter and not stack:
            out.append(text[start:i]); start = i + 1
        i += 1
    if comment or quote or stack: return None
    out.append(text[start:])
    return out


def _block_end(text: str, opening: int) -> int | None:
    depth, quote, comment, escape, i = 1, None, False, False, opening + 1
    while i < len(text):
        ch = text[i]
        if comment:
            if text.startswith('*/', i): comment = False; i += 2; continue
        elif quote:
            if escape: escape = False
            elif ch == '\\': escape = True
            elif ch == quote: quote = None
        elif text.startswith('/*', i): comment = True; i += 2; continue
        elif ch in "'\"": quote = ch
        elif ch == '{': depth += 1
        elif ch == '}':
            depth -= 1
            if depth == 0: return i
        i += 1
    return None


def _expand_selectors(parent: tuple[str, ...], header: str) -> tuple[str, ...] | None:
    children = _split_top(header, ',')
    if not children or any(not child.strip() for child in children): return None
    children = tuple(x.strip() for x in children)
    if not parent: return children
    result = []
    for p in parent:
        for child in children:
            if '&' not in child: result.append(p + ' ' + child)
            elif child.count('&') == 1 and not re.search(r'[:,\[\]{}]', re.sub(r'::(?:before|after|marker|placeholder|selection)\b', '', child.replace('&', ''), flags=re.I)):
                result.append(child.replace('&', p))
            else: return None
    return tuple(result)


def _strip_comments(text: str) -> str:
    out=[]; quote=None; escape=False; i=0
    while i<len(text):
        ch=text[i]
        if quote:
            out.append(ch)
            if escape: escape=False
            elif ch=='\\': escape=True
            elif ch==quote: quote=None
            i+=1; continue
        if ch in '\"\\\'': quote=ch; out.append(ch); i+=1; continue
        if text.startswith('/*',i):
            end=text.find('*/',i+2)
            if end<0: return text
            out.append(' ' * (end+2-i)); i=end+2; continue
        out.append(ch); i+=1
    return ''.join(out)


def _parse(css: str, path: str):
    css=_strip_comments(css)
    records = []
    def walk(text: str, selectors: tuple[str, ...] = (), conditions: tuple[str, ...] = ()) -> bool:
        cursor = 0
        while cursor < len(text):
            # Locate the next block opener outside comments, strings, parentheses and attributes.
            quote = None; comment = False; escape = False; parens = []; i = cursor; opening = None
            while i < len(text):
                ch = text[i]
                if comment:
                    if text.startswith('*/', i): comment = False; i += 2; continue
                if quote:
                    if escape: escape = False
                    elif ch == '\\': escape = True
                    elif ch == quote: quote = None
                elif text.startswith('/*', i): comment = True; i += 2; continue
                elif ch in "'\"": quote = ch
                elif ch in '([': parens.append(')' if ch == '(' else ']')
                elif ch in ')]':
                    if not parens or parens.pop() != ch: return False
                elif ch == '{' and not parens: opening = i; break
                elif ch == '}' and not parens: return False
                i += 1
            if opening is None:
                tail = text[cursor:]
                parts = _split_top(tail, ';')
                if parts is None: return False
                for declaration in parts:
                    if declaration.strip() and selectors:
                        pair = _split_top(declaration, ':')
                        if not pair or len(pair) < 2: return False
                        prop = pair[0].strip()
                        value = ':'.join(pair[1:]).strip()
                        if not prop.startswith('--') and not re.fullmatch(r'-?[a-zA-Z][\w-]*', prop): return False
                        records.append({'selector': selectors[0] if len(selectors) == 1 else None,
                                        'selectors': selectors, 'prop': prop.lower(), 'value': value,
                                        'chain': conditions})
                return not comment and not quote and not parens
            end = _block_end(text, opening)
            if end is None: return False
            header = text[cursor:opening].strip()
            prelude = _split_top(text[cursor:opening], ';')
            if prelude is None: return False
            for declaration in prelude[:-1]:
                if declaration.strip() and selectors:
                    pair = _split_top(declaration, ':')
                    if not pair or len(pair) < 2: return False
                    records.append({'selector': selectors[0] if len(selectors)==1 else None,
                                    'selectors': selectors, 'prop': pair[0].strip().lower(),
                                    'value': ':'.join(pair[1:]).strip(), 'chain': conditions})
            header = prelude[-1].strip()
            if not header: return False
            body = text[opening + 1:end]
            if header.startswith('@'):
                if header.lower().startswith(('@media', '@supports', '@container', '@layer', '@scope')):
                    if not walk(body, selectors, conditions + (header,)): return False
                elif header.lower().startswith(('@keyframes', '@-webkit-keyframes')):
                    # Keyframe blocks use animation percentages, not page layout selectors.
                    cursor = end + 1
                    continue
                elif any(x in body for x in ('width', 'display', 'position', 'grid-template', 'flex-basis')):
                    return False
            else:
                expanded = _expand_selectors(selectors, header)
                if expanded is None:
                    if re.search(r'\b(?:width|min-width|max-width|flex-basis|grid-template|display|position)\s*:', body, re.I):
                        records.append({'selector': header, 'selectors': (), 'prop': 'unknown', 'value': '', 'chain': conditions})
                    if not walk(body, (), conditions): return False
                elif not walk(body, expanded, conditions): return False

            cursor = end + 1
        return True
    if not walk(css):
        raise HTTPException(422, f'{path}: CSS 嵌套或选择器结构无法确认，保持安全拦截。')
    return [expanded for row in records for expanded in (
        [{**row, 'selector': selector} for selector in row['selectors']] if row['selectors'] else [row]
    )]


def _groups(records):
    grouped = {}
    for row in records:
        key = (row['chain'], row['selector'], row['prop'])
        grouped.setdefault(key, []).append(row['value'])
    return grouped


def _selector_objects(selector: str):
    result=[]
    structural = re.compile(r'(?:^|[-_])(?:page|workspace|content|container|layout|panel|column|grid|main|project|projects|recent|inventory|setup|pane)(?:$|[-_])',re.I)
    for group in selector.split(','):
        parts=group.strip().split()
        if not parts: return None
        target=parts[-1]
        if re.search(r'::(?:before|after|marker|placeholder|selection)\b', target, re.I):
            result.append('decoration'); continue
        if re.search(r'::', target) or re.search(r'&|:has\(|:(?:is|where|not|nth-|state|host)|\\|[{}]', selector, re.I): return None
        if re.search(r'\[(?!data-[\w-]+(?:\s*=\s*(?:"[^"]*"|\'[^\']*\'))?\s*\])',selector,re.I): return None
        if (_STRUCTURAL.fullmatch(target) or target.lower() in {'html','body','main','section','article','aside','nav'}
                or target.startswith('#') and target[1:].lower() in {'app','root','project','pagespanel','main','workspace'}):
            result.append('container')
        elif re.fullmatch(r'[.#][\w-]+', target):
            result.append('container' if structural.search(target[1:]) else 'local')
        elif re.fullmatch(r'(?:button|input|select|textarea|a|label|svg|img|icon|badge|control|workspace-control|entry-options|card)(?:[.#_-][\\w-]+)*',target,re.I):
            result.append('local')
        else:
            result.append('unknown')
    return result


def _visibility(records):
    return [(r['chain'], r['selector'], r['prop'], r['value']) for r in records
            if r['prop'] in ('display', 'visibility', 'all')]


def _ordered_risks(previous, current):
    # Removing a winner can expose a hidden rule from another selector/file.
    for op, i, j, k, end in SequenceMatcher(None, previous, current, autojunk=False).get_opcodes():
        if op in ('equal', 'insert'):
            continue
        for offset, row in enumerate(previous[i:j]):
            replacement = current[k + offset] if k + offset < end else None
            if (not replacement or replacement[:3] != row[:3] or
                    ('!' in row[3]) != ('!' in replacement[3])):
                yield row[1], 'unknown', '显隐声明被删除、重排或优先级改变'


def analyze_layout_css(css: str, *, path: str, before: str = '', dom=None, pending=None):
    current, previous = _parse(css,path), _parse(before,path) if before else []
    after, old = _groups(current), _groups(previous)
    risks=[]
    for (conditions, selector, prop), values in after.items():
        prev=old.get((conditions,selector,prop),[])
        for value in values:
            if value in prev: prev.remove(value); continue
            if prop=='unknown': risks.append((selector,'unknown','嵌套选择器作用对象无法确认')); continue
            if prop == 'all' or (prop in ('display', 'visibility') and not re.fullmatch(
                    r'(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table(?:-row|-cell)?|list-item|flow-root|visible|hidden|none)', value, re.I)):
                risks.append((selector, 'unknown', '显隐值或优先级无法确认'))
                continue
            if prop not in _LAYOUT_PROPS: continue
            objects=_selector_objects(selector) if selector else None
            # 本次只细化隐藏规则的作用对象，尺寸/轨道及复杂选择器沿用原保护边界。
            hiding = (prop == 'display' and value.lower() == 'none'
                      or prop == 'visibility' and value.lower() == 'hidden')
            resolved = None
            if hiding and dom is not None and objects and set(objects) != {'decoration'}:
                target = selector.removeprefix('body[data-workspace-home] ')
                resolved = dom.objects(target)
                if resolved is not None:
                    objects = resolved
            if objects is None or 'unknown' in objects:
                if prop == 'display' and value.lower() == 'none' and any(x in selector for x in ('projectChecksTitle','projectNext')):
                    risks.append((selector, 'local_visibility', '无法确认局部显隐条件'))
                else:
                    risks.append((selector or '<selector>', 'unknown', '选择器对象无法确认'))
                continue
            if prop in {'width','min-width','max-width','flex-basis'}:
                m=_DIMENSION.search(value)
                if m and float(m.group(1))<160:
                    if set(objects)=={'decoration'}: continue
                    if set(objects)=={'container'}: risks.append((selector,'narrow','真实容器尺寸小于 160px'))
                    else: risks.append((selector,'unknown','局部尺寸影响无法确认'))
                elif set(objects)=={'container'} and _NARROW_RELATIVE.search(value) and re.search(r'\b(?:fr|minmax|clamp)\b',value,re.I):
                    percent=re.search(r'(\d+(?:\.\d+)?)%',value)
                    if percent and float(percent.group(1))<50:
                        risks.append((selector,'narrow','主容器相对宽度可能挤压内容'))
            elif prop in {'grid-template-columns','grid-template'}:
                if re.search(r'(?:\b(?:[1-9]\d?|1[0-5]\d)px\b|minmax\(\s*(?:[1-9]\d?|1[0-5]\d)px)',value,re.I):
                    risks.append((selector,'narrow' if set(objects)=={'container'} else 'unknown','网格轨道过窄或对象无法确认'))
                elif _NARROW_RELATIVE.search(value) and re.search(r'\b(?:fr|minmax|clamp)\b',value,re.I):
                    if _SIDE_TRACK.fullmatch(value): risks.append((selector,'side_track','百分比副列最小宽度存在窄屏风险'))
                    elif set(objects)!={'container'}: risks.append((selector,'unknown','响应式网格对象无法确认'))
                    else: risks.append((selector,'narrow','主容器响应式窄轨道风险无法排除'))
            elif prop in {'display','visibility'} and (value.lower() == 'none' if prop == 'display' else value.lower() == 'hidden'):
                boundary = (re.fullmatch(r'@media\s*\(\s*(?:min|max)-width\s*:\s*(\d{3,4})px\s*\)', conditions[0], re.I)
                            if len(conditions) == 1 else None)
                if (pending is not None and path.endswith('.css') and boundary and 320 < int(boundary[1]) < 1600
                        and resolved == ['container'] and dom.navigation(selector)):
                    pending.append(dict(file=path, selector=selector, media=list(conditions), prop=prop, kind='navigation'))
                elif 'container' in objects: risks.append((selector,'scope','全局/通用布局容器被隐藏'))
                elif (pending is not None and dom is not None and resolved == ['local']
                      and path.endswith('.css') and dom.explanations(target)
                      and all(re.fullmatch(r'@media\s*\(\s*(?:min|max)-width\s*:\s*\d{3,4}px\s*\)', c, re.I) for c in conditions)):
                    pending.append(dict(file=path, selector=selector, media=list(conditions), prop=prop))
                else: risks.append((selector,'local_visibility','局部控件或内容被隐藏，影响无法确认'))
            elif prop=='position' and value.lower() in {'absolute','fixed'} and set(objects)!={'decoration'}:
                risks.append((selector,'unknown','绝对定位覆盖范围无法确认'))
            if conditions and any(c.lower().startswith(('@supports','@layer')) for c in conditions) and prop in {'width','min-width','max-width','flex-basis','grid-template-columns','grid-template','position','display','visibility'} and set(objects)!={'decoration'}:
                risks.append((selector,'unknown','条件规则作用范围需渲染或构建证据确认'))
    risks.extend(_ordered_risks(_visibility(previous), _visibility(current)))
    return risks
