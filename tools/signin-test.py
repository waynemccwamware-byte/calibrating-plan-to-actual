# Usage: python3 tools/signin-test.py site   (Playwright; App Conventions §8d). Run against the old version too.
import json, sys, os, mimetypes, secrets, time
from playwright.sync_api import sync_playwright
SITE = sys.argv[1]; HOST = 'https://cpa-test.netlify.app'; FN = '/.netlify/functions/hub'
S = {'req': {}, 'fail': 0}
def handle(route):
    req = route.request; url = req.url
    if FN in url:
        op = url.split('op=')[1].split('&')[0] if 'op=' in url else ''
        body = json.loads(req.post_data or '{}') if req.post_data and req.post_data.startswith('{') else {}
        ok = lambda o, st=200: route.fulfill(status=st, content_type='application/json', body=json.dumps(o))
        if op == 'signin':
            rid = secrets.token_hex(16); S['req'][rid] = False; S['rid'] = rid
            tag = '#hubs=' if body.get('from') == 'calibrating' else '#s='
            S['link'] = HOST + ('/' if tag == '#hubs=' else '/hub/') + tag + 'a'*16 + '.' + 'b'*24
            return ok({'ok': True, 'minutes': 30, 'rid': rid})
        if op == 'verify': S['req'][S['rid']] = True; return ok({'email': 'w@x.com', 'session': 's' + secrets.token_hex(4)})
        if op == 'waiting':
            if S['fail'] > 0: S['fail'] -= 1; return route.abort()
            r = body.get('rid')
            if r not in S['req']: return ok({'error': 'expired'}, 410)
            if not S['req'][r]: return ok({'waiting': True})
            del S['req'][r]; return ok({'email': 'w@x.com', 'session': 's' + secrets.token_hex(4)})
        if op == 'me': return ok({'email': 'w@x.com', 'stored': 0, 'savvy': {}, 'flysto': {}, 'gdrive': {}})
        if op in ('files', 'catalog'): return ok({'list': [], 'files': []})
        return ok({'ok': True})
    if url.startswith(HOST):
        path = url[len(HOST):].split('?')[0].split('#')[0]
        if path.endswith('/'): path += 'index.html'
        f = SITE + path
        if os.path.isfile(f): return route.fulfill(status=200, body=open(f, 'rb').read(), content_type=mimetypes.guess_type(f)[0] or 'text/html')
        return route.fulfill(status=404, body='')
    return route.abort()
def has(pg): return bool(pg.evaluate("localStorage.getItem('cpa-hub-session')"))
def until(fn, secs=12):
    t = time.time()
    while time.time() - t < secs:
        if fn(): return True
        time.sleep(0.3)
    return False
res = {}
with sync_playwright() as p:
    b = p.chromium.launch()
    def ctx():
        c = b.new_context(viewport={'width': 390, 'height': 844}, service_workers='block'); c.route('**/*', handle); return c
    # Hub page: ask in "Safari", reload, two failed checks, link in "Chrome"
    a = ctx().new_page(); a.goto(HOST + '/hub/'); a.fill('#email', 'w@x.com'); a.click('#sendBtn'); a.wait_for_function("!document.getElementById('codeRow').hidden")
    a.reload(); a.wait_for_timeout(600)
    res['hub_resumed'] = 'Waiting for you' in a.inner_text('#signinMsg')
    S['fail'] = 2
    c = ctx().new_page(); c.goto(S['link'])
    res['hub_chrome_in'] = until(lambda: has(c))
    res['hub_safari_in'] = until(lambda: has(a) and a.evaluate("document.getElementById('signedOut').hidden"))
    # Hub page: same browser, second tab
    m = ctx(); t1 = m.new_page(); t1.goto(HOST + '/hub/'); t1.fill('#email', 'w@x.com'); t1.click('#sendBtn'); t1.wait_for_function("!document.getElementById('codeRow').hidden")
    t2 = m.new_page(); t2.goto(S['link'])
    res['hub_tab1_in'] = until(lambda: t1.evaluate("document.getElementById('signedOut').hidden"))
    # Calibrating step 1: ask, reload, link in other browser
    k = ctx().new_page(); k.goto(HOST + '/'); k.wait_for_timeout(800)
    k.evaluate("document.getElementById('hubSignin').hidden=false")
    k.fill('#hubEmail', 'w@x.com'); k.click('#hubSend'); k.wait_for_timeout(600)
    k.reload(); k.wait_for_timeout(800)
    res['cal_resumed'] = 'Waiting for you' in k.inner_text('#hubSignin') and k.is_visible('#hubSignin')
    S['fail'] = 1
    c2 = ctx().new_page(); c2.goto(S['link'])
    res['cal_other_browser_in'] = until(lambda: has(c2))
    res['cal_asking_page_in'] = until(lambda: has(k) and k.evaluate("localStorage.getItem('cpa-hub-pending')") is None)
    b.close()
for k_, v in res.items(): print(('PASS ' if v else 'FAIL ') + k_)
