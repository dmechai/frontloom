"""Extract verbatim HTML ranges for page-specific model prompts only."""
import bisect
import re
from html.parser import HTMLParser


HTML_CONTEXT_THRESHOLD = 20_000
MAX_HTML_PARSE_BYTES = 1_000_000


def key(value):
    return re.sub('[-_]', '', value.strip('#./').casefold())


def _within_html_parse_limit(source, max_bytes=MAX_HTML_PARSE_BYTES):
    if max_bytes is None:
        return True
    if len(source) > max_bytes:
        return False
    if len(source) > max_bytes // 4 and len(source.encode('utf-8')) > max_bytes:
        return False
    return True


def _line_starts(source):
    return [0, *(m.end() for m in re.finditer('\n', source))]


def _offset_to_line(line_starts, offset):
    return bisect.bisect_right(line_starts, max(0, offset))


def _merge_spans(spans):
    if not spans:
        return []
    ordered = sorted(spans, key=lambda span: (span[0], -span[1]))
    merged = [ordered[0]]
    for start, stop in ordered[1:]:
        prev_start, prev_stop = merged[-1]
        if start <= prev_stop:
            if stop > prev_stop:
                merged[-1] = (prev_start, stop)
        else:
            merged.append((start, stop))
    return merged


class PageRanges(HTMLParser):
    def __init__(self, source, page):
        super().__init__()
        self.source = source
        self.lines = _line_starts(source)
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


def html_page_region(source, page, *, max_bytes=MAX_HTML_PARSE_BYTES):
    """Return (level, merged_spans) where level is 'target' or 'fallback' for DAG conflict detection."""
    full_span = [(0, len(source))]
    if not _within_html_parse_limit(source, max_bytes):
        return 'fallback', full_span
    ranges = PageRanges(source, page)
    try:
        ranges.feed(source)
        ranges.close()
    except (AssertionError, ValueError):
        return 'fallback', full_span
    if ranges.stack:
        return 'fallback', full_span
    if ranges.targets:
        return 'target', _merge_spans(ranges.targets)
    if ranges.main:
        return 'fallback', _merge_spans(ranges.main)
    if ranges.body:
        return 'fallback', _merge_spans(ranges.body)
    return 'fallback', full_span


def html_page_excerpt_with_spans(source, page, *, max_bytes=MAX_HTML_PARSE_BYTES):
    """Return (excerpt, mode, verbatim_spans) where every segment between separators is source[s:e]."""
    full_spans = [(0, len(source))]
    if not _within_html_parse_limit(source, max_bytes):
        return source, 'full_fallback', full_spans
    ranges = PageRanges(source, page)
    try:
        ranges.feed(source)
        ranges.close()
    except (AssertionError, ValueError):
        return source, 'full_fallback', full_spans
    selected = ranges.targets or ranges.main or ranges.body
    if ranges.stack or not selected:
        return source, 'full_fallback', full_spans

    spans = []
    end = 0
    for start, stop in sorted(selected + ranges.shared, key=lambda span: (span[0], -span[1])):
        if start >= end:
            if spans and not source[spans[-1][1]:start].strip():
                spans[-1] = (spans[-1][0], stop)
            else:
                spans.append((start, stop))
            end = stop

    if not spans:
        return source, 'full_fallback', full_spans

    parts = []
    prev_end = None
    for start, stop in spans:
        if prev_end is not None:
            gap_start = prev_end
            gap_end = max(gap_start, start - 1)
            l1 = _offset_to_line(ranges.lines, gap_start)
            l2 = _offset_to_line(ranges.lines, gap_end)
            parts.append(f'\n<!-- omitted; lines {l1}-{l2} -->\n')
        parts.append(source[start:stop])
        prev_end = stop

    excerpt = ''.join(parts)
    if len(excerpt) >= len(source):
        return source, 'full_fallback', full_spans
    return excerpt, 'target' if ranges.targets else 'body_fallback', spans


def html_page_excerpt(source, page):
    excerpt, mode, _ = html_page_excerpt_with_spans(source, page)
    return excerpt, mode
