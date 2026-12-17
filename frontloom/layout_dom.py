"""为受支持的静态 HTML 选择器提供保守的节点角色证据。"""
from __future__ import annotations

import re
from html.parser import HTMLParser

_VOID = set('area base br col embed hr img input link meta param source track wbr'.split())
_LOCAL = set('span p small em strong b i label button input select textarea a svg img'.split())
_CONTAINER = set('html body main section article aside nav header footer div form ul ol li table tr td fieldset dialog'.split())
_SIMPLE = re.compile(r'(?:[a-zA-Z][\w-]*)?(?:[.#][\w-]+)*\Z')


class _Document(HTMLParser):
    def __init__(self, text: str):
        super().__init__(convert_charrefs=True)
        self.nodes = []
        self.stack = []
        self.valid = True
        self.feed(text)
        self.close()
        self.valid = self.valid and not self.stack

    def handle_starttag(self, tag, attrs):
        if len(self.nodes) >= 10000 or len(self.stack) >= 128:
            raise ValueError('HTML 超出静态核对范围')
        attributes = dict(attrs)
        if len(attributes) != len(attrs) or tag in {'template'} or any(
            key.startswith((':', '@', 'v-')) or '{{' in (value or '') for key, value in attrs
        ):
            self.valid = False
        node = {'tag': tag, 'attrs': attributes, 'parent': self.stack[-1] if self.stack else None,
                'children': [], 'index': len(self.nodes)}
        if self.stack:
            self.stack[-1]['children'].append(node)
        self.nodes.append(node)
        if tag not in _VOID:
            self.stack.append(node)

    def handle_endtag(self, tag):
        if not self.stack or self.stack[-1]['tag'] != tag:
            self.valid = False
        else:
            self.stack.pop()

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in _VOID:
            self.handle_endtag(tag)


def _matches(node, simple):
    tag = re.match(r'^[a-zA-Z][\w-]*', simple)
    if tag and node['tag'] != tag.group().lower():
        return False
    for token in re.findall(r'[.#][\w-]+', simple):
        if token[0] == '#' and node['attrs'].get('id') != token[1:]:
            return False
        if token[0] == '.' and token[1:] not in (node['attrs'].get('class') or '').split():
            return False
    return True


def _selected(nodes, parts):
    # 按祖先顺序动态计算，避免重复后代选择器在深层 DOM 中指数回溯。
    matched = [False] * len(nodes)
    direct = False
    first = True
    for part in parts:
        if part == '>':
            direct = True
            continue
        current, ancestors = [], []
        for index, node in enumerate(nodes):
            parent = node['parent']
            parent_index = parent['index'] if parent is not None else None
            ancestor = (parent_index is not None and
                        (matched[parent_index] or (not direct and ancestors[parent_index])))
            ancestors.append(ancestor)
            current.append(_matches(node, part) and (first or ancestor))
        matched = current
        first = direct = False
    return [node for node, match in zip(nodes, matched) if match]


class LayoutDOM:
    """只核对完整静态 HTML。缺失、动态或混合角色均不提供降级放行证据。"""
    def __init__(self, documents: list[str]):
        self.documents = []
        self.valid = True
        for text in documents:
            try:
                if len(text) > 500000:
                    raise ValueError('HTML 超出静态核对范围')
                document = _Document(text)
                self.valid = self.valid and document.valid
                self.documents.append(document)
            except (ValueError, AssertionError, RecursionError):
                self.valid = False

    def navigation(self, selector):
        # Only a unique semantic rail below an explicit page root. The browser
        # independently resolves it again against every entry and viewport.
        match = re.fullmatch(r'(#[a-zA-Z_][\w-]*)(?:\.[\w-]+)*(?:\s*>\s*|\s+)(?:nav|[.#][\w-]+)', selector)
        if not match or match[1].lower() in {'#app', '#root', '#workspace', '#pagespanel', '#main'}:
            return False
        parts = selector.replace('>', ' > ').split()
        roots = [n for doc in self.documents for n in _selected(doc.nodes, [match[1]])]
        nodes = [n for doc in self.documents for n in _selected(doc.nodes, parts)]
        return (len(roots) == len(nodes) == 1 and roots[0]['tag'] not in {'html', 'body'}
                and (nodes[0]['tag'] == 'nav' or nodes[0]['attrs'].get('role') == 'navigation'))

    def explanations(self, selector):
        # Only called after objects() has resolved this exact selector.
        for document in self.documents:
            for node in _selected(document.nodes, selector.replace('>', ' > ').split()):
                parent = node['parent']
                if (not parent or node['tag'] not in {'span', 'small', 'p'} or
                        set(node['attrs']) - {'class', 'data-en', 'aria-hidden'} or
                        not {'sourceStart', 'scratchStart'} <= {
                            child['attrs'].get('id') for child in parent['children'] if child['tag'] == 'button'}):
                    return False
        return True

    def objects(self, selector: str) -> list[str] | None:
        if not self.documents or not self.valid:
            return None
        parts = selector.replace('>', ' > ').split()
        if (not parts or len(parts) > 64 or parts[0] == '>' or parts[-1] == '>'
                or any(part != '>' and (not _SIMPLE.fullmatch(part) or not part) for part in parts)
                or any(a == b == '>' for a, b in zip(parts, parts[1:]))):
            return None
        roles = set()
        for document in self.documents:
            for node in _selected(document.nodes, parts):
                tag, attrs = node['tag'], node['attrs']
                if (tag in _CONTAINER or node['children']
                        or attrs.get('role') in {'main', 'navigation', 'region', 'dialog', 'complementary'}):
                    roles.add('container')
                elif tag in _LOCAL:
                    roles.add('local')
                else:
                    roles.add('unknown')
        if len(roles) != 1:
            return None
        return list(roles)
