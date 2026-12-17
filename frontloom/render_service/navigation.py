"""Fail closed on unproven responsive navigation in the isolated browser."""
import hashlib
import json
from urllib.parse import urlsplit
import re


async def _activate(page, control, key=None):
    # Do not focus programmatically: a tabindex trap must not count as access.
    if key:
        for _ in range(40):
            await page.keyboard.press('Tab')
            if await control.evaluate('el => el === document.activeElement'):
                break
        else:
            raise ValueError('not reachable by Tab')
    if not await control.evaluate('''el => {
        const r = el.getBoundingClientRect();
        return el.tabIndex >= 0 && !el.closest('[inert],[aria-hidden=true],[aria-disabled=true]') &&
          (el.innerText.trim() || el.getAttribute('aria-label')?.trim()) &&
          el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
          r.width >= 8 && r.height >= 8 && r.left >= 0 && r.top >= 0 &&
          r.right <= innerWidth && r.bottom <= innerHeight &&
          el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }'''):
        raise ValueError('unusable navigation control')
    if key:
        if not await control.evaluate('''el => {
            const style = getComputedStyle(el);
            return el.matches(':focus-visible') && (style.outlineStyle !== 'none' || style.boxShadow !== 'none');
        }'''):
            raise ValueError('missing keyboard focus indicator')
        await page.keyboard.press(key)
    else:
        await control.click()


async def _navigation(page, selector, url):
    rail = page.locator(selector)
    if not await rail.count():
        return None
    root = page.locator(re.match(r'#[\w-]+', selector)[0])
    if await root.count() != 1 or not await rail.evaluate('el => el.matches(\'nav,[role="navigation"]\')'):
        raise ValueError('ambiguous navigation')
    hidden = await rail.evaluate('el => [getComputedStyle(el).display==="none",getComputedStyle(el).visibility==="hidden"]')
    collapsed = any(hidden)
    button = root.locator('button[aria-controls][aria-expanded]:visible')
    menu = rail
    if collapsed:
        target = await button.get_attribute('aria-controls')
        if not target or not re.fullmatch(r'[A-Za-z_][\w-]*', target):
            raise ValueError('unknown menu')
        menu = page.locator('#' + target)
        if (await menu.count() != 1 or not await menu.evaluate('el => el.matches(\'nav,[role="navigation"]\')')
                or await menu.is_visible() or await button.get_attribute('aria-expanded') != 'false'):
            raise ValueError('unknown initial menu state')

    async def toggle(opening, key):
        await _activate(page, button, key)
        if (page.url != url or await menu.is_visible() != opening or
                await button.get_attribute('aria-expanded') != str(opening).lower()):
            raise ValueError('menu did not toggle')

    async def links(nav):
        # No guessing at router handlers, custom actions or external destinations.
        paths = await nav.evaluate('''el => {
          if (el.querySelector('button,input,select,textarea,[role],[tabindex]:not(a),[contenteditable],a:not([href]),[onclick]:not(a)')) return [];
          return [...el.querySelectorAll('a[href]')].map(a => {
            if (a.origin !== location.origin || a.target || a.download || a.search ||
                (!a.pathname.endsWith('.html') && a.pathname !== '/')) throw Error('unknown destination');
            return a.pathname + a.hash;
          });
        }''')
        if not 1 <= len(paths) <= 12:
            raise ValueError('unverified navigation targets')
        return paths

    paths = await links(rail)
    if collapsed:
        for key in (None, 'Enter', 'Space'):
            await toggle(True, key)
            if await links(menu) != paths:
                raise ValueError('changed destinations')
            await toggle(False, key)
    origin = urlsplit(url)
    for key in (None, 'Enter'):
        for index, path in enumerate(paths):
            if collapsed and not await menu.is_visible():
                await toggle(True, key)
            destination = f'{origin.scheme}://{origin.netloc}{path}'
            if destination == url:
                raise ValueError('cannot verify self link')
            await _activate(page, menu.locator('a[href]').nth(index), key)
            await page.wait_for_url(destination, wait_until='load')
            if page.url != destination or not await page.evaluate('''() => {
                const el = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : document.body;
                if (!el || !el.innerText.trim() || el.closest('[inert],[aria-hidden=true]') ||
                    !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
                const r = el.getBoundingClientRect();
                const x = (Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;
                const y = (Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2;
                return r.width>0 && r.height>0 && el.contains(document.elementFromPoint(x,y));
            }'''):
                raise ValueError('destination unavailable')
            await page.go_back(wait_until='load')
            if collapsed and await menu.is_visible():
                await toggle(False, key)
            if page.url != url or await rail.is_visible() == collapsed or await links(rail) != paths:
                raise ValueError('cannot return to navigation')
    return dict(hidden=hidden, targets=hashlib.sha256(json.dumps(paths).encode()).hexdigest(),
                count=len(paths), method='tab-click-return-v1')
