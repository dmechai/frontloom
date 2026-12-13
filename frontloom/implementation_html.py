"""Extract verbatim HTML ranges for page-specific model prompts only."""
import re
from html.parser import HTMLParser


HTML_CONTEXT_THRESHOLD = 20_000


def key(value):
    return re.sub('[-_]', '', value.strip('#./').casefold())


class PageRanges(HTMLParser):
    def __init__(self, source, page):
        super().__init__()
        self.source = source
        self.lines = [0, *(m.end() for m in re.finditer('\n', source))]
        path, _, fragment = page.get('path', '').partition('#')
        route = (fragment or path).partition('?')[0].rstrip('/')
        self.hints = {key(value) for value in (page.get('panelId'), page['id'], route,
                                               route.split('/')[-1].removesuffix('.html')) if value}
        self.hints.difference_update({'', 'index', 'index.html'})
        self.stack = []
        self.targets = []
        self.shared = []
        self.main = []
        self.body = []

    def source_offset(self):
        line, column = self.getpos()
        return self.lines[line - 1] + column

    def handle_starttag(self, tag, attrs):
        a = {k: v or '' for k, v in attrs}
        group = None
        if tag in {'script', 'style', 'nav', 'header', 'footer'} or (
            tag == 'link' and 'stylesheet' in a.get('rel', '').lower().split()
        ) or 'data-global-state' in a:
            group = self.shared
        elif tag == 'body':
            group = self.body
        elif tag in {'main', 'article', 'section', 'div', 'form', 'aside', 'template'}:
            names = [a.get(attr, '') for attr in ('id', 'data-route', 'data-path', 'data-page',
                                                 'data-panel', 'data-panel-id', 'panelid')]
            names.extend(a.get('class', '').split())
            for name in names:
                normalized = key(name)
                suffix = re.sub(r'(panel|page|view|section|workspace|workbench|surface|only)$', '', normalized)
                if normalized in self.hints or suffix in self.hints:
                    group = self.targets
                    break
            if group is None and (tag == 'main' or a.get('role') == 'main'):
                group = self.main
        else:
            return
        if tag == 'link' and group is None:
            return
        start = self.source_offset()
        if tag == 'link':
            group.append((start, start + len(self.get_starttag_text())))
        else:
            self.stack.append((tag, start, group))

    def handle_endtag(self, tag):
        if self.stack and self.stack[-1][0] == tag:
            _, start, group = self.stack.pop()
            if group is not None:
                group.append((start, self.source.index('>', self.source_offset()) + 1))

    def handle_startendtag(self, tag, attrs):
        if tag == 'link':
            self.handle_starttag(tag, attrs)


def html_page_excerpt(source, page):
    ranges = PageRanges(source, page)
    try:
        ranges.feed(source)
        ranges.close()
    except (AssertionError, ValueError):
        return source, 'full_fallback'
    selected = ranges.targets or ranges.main or ranges.body
    if ranges.stack or not selected:
        return source, 'full_fallback'
    parts = []
    end = 0
    for start, stop in sorted(selected + ranges.shared, key=lambda span: (span[0], -span[1])):
        if start >= end:
            parts.append(source[start:stop])
            end = stop
    excerpt = '\n<!-- omitted -->\n'.join(parts)
    if len(excerpt) >= len(source):
        return source, 'full_fallback'
    return excerpt, 'target' if ranges.targets else 'body_fallback'
