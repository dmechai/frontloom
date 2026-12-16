"""按目标页和异常视口提取只读展示片段；这里的文本绝不参与文件重建。"""
import json
import re
from html.parser import HTMLParser
from pathlib import Path

from .render_gate import MAX_FILE_BYTES
from .implementation_excerpt import parse_css_statements

# 连同 JSON 转义按 UTF-8 字节计费，保守覆盖字节分词、中文及压缩单行源码。
FILE_BYTES = 1800
BATCH_BYTES = 12000
NAME = re.compile(r'[.#][a-zA-Z_][\w-]{0,119}(?![\w-])')
LAYOUT = r'grid|flex|width|height|display|overflow|position|margin|padding|gap|align|justify|transform|white-space'
SIGNALS = {
    'distorted': r'img|image|hero|cover|banner|object-fit|aspect-ratio|picture',
    'crop': r'img|image|hero|object-fit|picture',
    'blocked_controls': r'button|btn|input|control|action|overlay|z-index|position',
    'weight': r'font-weight|heading|title|strong', 'color': r'color|background',
    'spacing': r'margin|padding|gap', 'hierarchy': r'heading|title|font-size|order',
    'swapped': r'grid|flex|order|sidebar|aside|main|layout',
    'narrow_primary': r'grid|width|flex|main|content|column',
    'single_character_column': r'width|grid|flex|wrap|break|white-space',
}


def css_blocks(text, context='', depth=0):
    for start, end in parse_css_statements(text, max_bytes=MAX_FILE_BYTES) or ():
        block = re.sub(r'/\*.*?\*/', '', text[start:end], flags=re.S).strip()
        head, sep, body = block.partition('{')
        if not sep:
            continue
        if head.startswith('@'):
            if depth < 4 and head.startswith(('@media', '@supports', '@layer', '@container')):
                yield from css_blocks(body[:-1], context + head[:100] + ' { ', depth + 1)
            continue
        names = set(NAME.findall(head))
        if names:
            yield head.strip(), names, body[:-1], context, depth


class Tags(HTMLParser):
    """只取结构和样式定位信息，不带脚本、正文、表单值及资源数据。"""
    def __init__(self, text):
        super().__init__()
        self.blocks = []
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'link', 'meta'):
            return
        attrs = dict(attrs)
        names = ['#' + (attrs.get('id') or '')] + ['.' + n for n in (attrs.get('class') or '').split()]
        names = [n for n in names if NAME.fullmatch(n)]
        if names:
            head = '<' + tag + ''.join(f' id="{n[1:]}"' for n in names if n.startswith('#'))
            classes = ' '.join(n[1:] for n in names if n.startswith('.'))
            if classes:
                head += f' class="{classes}"'
            self.blocks.append((head + '>', set(names), attrs.get('style') or '', '', 0))

    def handle_data(self, data):
        if self.lasttag == 'style' and self.cdata_elem == 'style':
            self.blocks.extend(css_blocks(data))


def ranked(blocks, pid, page):
    issues = page['issues']
    geometry = page.get('geometry') or {}
    anchors = {s for i in issues for s in geometry.get(str(i.get('width')), {}).get('anchors', [])}
    anchors.update(s for i in issues for s in NAME.findall(i.get('selector', '')))
    anchors.discard('#workspace')
    entry, _, stage = page['entry'].partition('#')
    scope = {s.lower() for s in (pid, stage, Path(entry).stem) if len(s) >= 3 and s != 'index'}
    signal = re.compile('|'.join({SIGNALS.get(i['code'], LAYOUT) for i in issues}), re.I)
    current_stage = {'implementation': 'write', 'design-review': 'review'}.get(stage, stage or 'setup')
    widths = {i['width'] for i in issues if isinstance(i.get('width'), int)}
    layout = any(i['status'] == 'layout' for i in issues)
    candidates = []
    for head, names, body, context, depth in blocks:
        limits = re.findall(r'(min|max)-width\s*:\s*(\d{1,6})px', context, re.I)
        if limits and widths and not any(all(w >= int(px) if kind.lower() == 'min' else w <= int(px)
                                            for kind, px in limits) for w in widths):
            continue
        stages = re.findall(r'data-workspace-stage=["\']?([\w-]+)', head)
        if stages and current_stage not in stages:
            continue
        direct = bool(anchors & names)
        scoped = bool(stages) or any(s in head.lower() for s in scope)
        component = bool(signal.search(head))
        relevant = bool(signal.search(body))
        if not (direct or scoped or component or relevant):
            continue
        if layout and anchors and not direct and not scoped:
            continue
        score = 16 * direct + 6 * scoped + 4 * component + 2 * relevant + int(bool(limits))
        # 同一规则很长时保留相关声明，而不是截取文件或规则头尾。
        declarations = [d.strip() for d in body.split(';') if ':' in d and len(d) <= 240 and 'url(' not in d.lower()]
        declarations.sort(key=lambda d: not signal.search(d))
        snippet = context + head
        selected = []
        for declaration in declarations:
            if len((snippet + '; '.join(selected + [declaration])).encode()) <= 760:
                selected.append(declaration)
            if len(selected) == 8:
                break
        if selected:
            snippet += ' { ' + '; '.join(selected) + ' }'
        snippet += ' }' * depth
        if len(snippet.encode()) <= 800:
            candidates.append((score, snippet, names))
    # 有明确布局定位时，不用其他区域碰巧相同的属性填满预算。
    if any(score >= 16 for score, _, _ in candidates):
        minimum = 16 if layout else 4
        candidates = [item for item in candidates if item[0] >= minimum]
    return sorted(candidates, key=lambda c: -c[0])


def size(value):
    return len(json.dumps(value, ensure_ascii=False).encode())


def excerpts(files, allowed, targets):
    sources, visible = {}, {pid: {} for pid in targets}
    for name in dict.fromkeys(n for names in allowed.values() for n in names):
        text = files[name]['after']
        blocks = Tags(text).blocks if name.endswith('.html') else list(css_blocks(text))
        pages = [pid for pid in targets if name in allowed.get(pid, ())]
        for pid in pages:
            parts, selectors = [], set()
            for _, snippet, names in ranked(blocks, pid, targets[pid]):
                if snippet in parts or size(parts + [snippet]) > FILE_BYTES // len(pages):
                    continue
                parts.append(snippet)
                selectors.update(names)
                if len(parts) == 6:
                    break
            if parts:
                shared = sources.setdefault(name, [])
                shared.extend(s for s in parts if s not in shared)
                visible[pid][name] = selectors
    if not all(visible.values()) or size(sources) > BATCH_BYTES:
        raise ValueError
    return sources, visible
