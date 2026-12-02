// Tests for filter.js in "native bars" mode (window.__UNREEL__.nativeChrome),
// where the app draws the tab bar and the feed header with Liquid Glass and the
// page only reports what they should show. Runs in Chromium via Playwright.
//   node native.test.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { chromium, devices } = require('playwright');

const RES = path.join(__dirname, '..', 'Unreel', 'Resources');
const FILTER = fs.readFileSync(path.join(RES, 'filter.js'), 'utf8');

// A small stand-in for Instagram's mobile site: a header row (logo, +, heart),
// a feed, and the bottom navigation with Home, Search, Reels, Messages, profile.
const ICON = (label) => `<svg aria-label="${label}" width="24" height="24" viewBox="0 0 24 24"><path d="M2 2h20v20H2z" fill="currentColor"/></svg>`;
const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;background:#fff;color:#000;font-family:sans-serif">
<div id="hdr" style="position:fixed;top:0;left:0;right:0;height:44px;display:flex;align-items:center;padding:0 12px;background:#fff;z-index:5">
  <div id="brand"><svg aria-label="Instagram" width="103" height="29" viewBox="0 0 103 29"><path d="M0 0h103v29H0z" fill="currentColor"/></svg></div>
  <div style="flex:1"></div>
  <div id="plus" style="width:40px">${ICON('New post')}</div>
  <a id="heart" href="/notifications/" style="width:40px">${ICON('Notifications')}</a>
</div>
<main style="padding-top:44px;height:3000px"><article style="height:500px">post</article><input id="box" placeholder="Comment"></main>
<nav id="sitenav" style="position:fixed;bottom:0;left:0;right:0;height:48px;display:flex;background:#fff">
  <a href="/" style="flex:1">${ICON('Home')}</a>
  <a href="/explore/" style="flex:1">${ICON('Search')}</a>
  <a href="/reels/" style="flex:1">${ICON('Reels')}</a>
  <a href="/direct/inbox/" style="flex:1">${ICON('Messages')}</a>
  <a href="/karim/" style="flex:1"><img alt="profile" src="https://scontent.cdninstagram.com/v/pic.jpg?a=1&amp;b=2" width="24" height="24"></a>
</nav>
<script>
  // Instagram's router: in-page links change the address without reloading.
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a || !a.getAttribute('href').startsWith('/')) return;
    e.preventDefault();
    history.pushState({}, '', a.getAttribute('href'));
    dispatchEvent(new PopStateEvent('popstate'));
  });
</script>
</body></html>`;

let browser;
const results = [];
function test(name, fn) { results.push({ name, fn }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(opts = {}) {
  const { url = 'https://www.instagram.com/', config = {}, nativeLogo = false, tray = null } = opts;
  const context = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await context.addCookies([{ name: 'ds_user_id', value: '42', domain: '.instagram.com', path: '/' }]);
  await page.route('**/*', (route) => {
    const req = route.request();
    if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: PAGE });
    if (req.url().includes('/api/v1/feed/reels_tray/')) {
      if (typeof tray === 'function') return tray(route);
      if (tray) return route.fulfill({ contentType: 'application/json', body: JSON.stringify(tray) });
    }
    return route.fulfill({ status: 204, body: '' });
  });
  const cfg = { blockReelsTab: true, blockFeedReels: true, allowDMReels: true, hideExploreGrid: true, hideAds: true, hideOnline: true, hideTyping: true, followingFeed: false, nativeChrome: true, ...config };
  await page.addInitScript(`
    window.__msgs = [];
    const handler = (name) => ({ postMessage: (body) => window.__msgs.push([name, body]) });
    window.webkit = { messageHandlers: new Proxy({}, { get: (_, name) => handler(name) }) };
    window.__UNREEL__ = ${JSON.stringify(cfg)};
    ${nativeLogo ? 'window.__UNREEL_NATIVE_LOGO__ = true;' : ''}
  `);
  await page.addInitScript(`(() => { const run = () => { ${FILTER}\n }; if (document.documentElement) run(); else { const o = new MutationObserver(() => { if (document.documentElement) { o.disconnect(); run(); } }); o.observe(document, { childList: true }); } })();`);
  await page.goto(url);
  const t = {
    page, errors,
    // The latest state the page reported to the app.
    chrome: async () => {
      const all = await page.evaluate(() => window.__msgs.filter((m) => m[0] === 'chrome').map((m) => m[1]));
      return all.length ? JSON.parse(all[all.length - 1]) : null;
    },
    msgs: (name) => page.evaluate((n) => window.__msgs.filter((m) => m[0] === n).map((m) => m[1]), name),
    // Wait for the slow pass to copy the site's tabs (it waits ~1 s after a page change).
    settle: async () => { await sleep(1500); await page.evaluate(() => window.dispatchEvent(new Event('resize'))); await sleep(400); },
    visibility: (sel) => page.evaluate((s) => { const el = document.querySelector(s); return el ? getComputedStyle(el).visibility : null; }, sel),
    close: () => context.close(),
  };
  return t;
}

// Waits until the reported state matches, so tests don't depend on exact timing.
async function until(t, check, ms = 4000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await t.chrome();
    if (last && check(last)) return last;
    await sleep(100);
  }
  throw new Error('state never matched; last: ' + JSON.stringify(last));
}

test('no web tab bar is drawn; the page reports tabs to the app instead', async () => {
  const t = await open();
  await t.settle();
  const st = await until(t, (s) => s.showTabs && s.tabs.length > 0);
  assert.equal(await t.page.evaluate(() => !!document.getElementById('unreel-tabbar')), false);
  assert.deepEqual(st.tabs.map((x) => x.kind), ['home', 'search', 'messages', 'profile'], 'Reels is left out while blocked');
  assert.deepEqual(st.tabs.filter((x) => x.selected).map((x) => x.kind), ['home']);
  assert.equal(st.avatar, 'https://scontent.cdninstagram.com/v/pic.jpg?a=1&b=2');
  assert.equal(st.showHeader, true);
  assert.deepEqual(t.errors, []);
  await t.close();
});

test('the Reels tab is reported when it isn’t blocked', async () => {
  const t = await open({ config: { blockReelsTab: false } });
  await t.settle();
  const st = await until(t, (s) => s.tabs.length > 0);
  assert.deepEqual(st.tabs.map((x) => x.kind), ['home', 'search', 'reels', 'messages', 'profile']);
  await t.close();
});

test('the site’s own bar is hidden but stays in the page', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showTabs);
  const op = await t.page.evaluate(() => getComputedStyle(document.getElementById('sitenav')).opacity);
  assert.equal(op, '0');
  await t.close();
});

test('tapping a native tab navigates and marks it selected straight away', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showTabs);
  await t.page.evaluate(() => window.__unreel.tab('/explore/'));
  const st = await until(t, (s) => s.tabs.some((x) => x.kind === 'search' && x.selected));
  assert.equal(st.tabs.filter((x) => x.selected).length, 1, 'only one tab selected');
  await sleep(300);
  assert.equal(await t.page.evaluate(() => location.pathname), '/explore/');
  const st2 = await until(t, (s) => s.showHeader === false);
  assert.equal(st2.showHeader, false, 'header only on the feed');
  await t.close();
});

test('tapping the tab you’re on scrolls to the top instead of navigating', async () => {
  const t = await open();
  await t.settle();
  await t.page.evaluate(() => window.scrollTo(0, 800));
  await sleep(200);
  await t.page.evaluate(() => window.__unreel.tab('/'));
  await sleep(900);
  assert.equal(await t.page.evaluate(() => Math.round(window.scrollY)), 0);
  assert.equal(await t.page.evaluate(() => location.pathname), '/');
  await t.close();
});

test('bad tab requests are ignored', async () => {
  const t = await open();
  await t.settle();
  await t.page.evaluate(() => { window.__unreel.tab('https://evil.example/'); window.__unreel.tab(null); window.__unreel.tab(5); });
  await sleep(300);
  assert.equal(await t.page.evaluate(() => location.href), 'https://www.instagram.com/');
  assert.deepEqual(t.errors, []);
  await t.close();
});

test('typing hides both bars, and they come back after', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showTabs && s.showHeader);
  await t.page.focus('#box');
  await until(t, (s) => !s.showTabs && !s.showHeader);
  await t.page.evaluate(() => document.activeElement.blur());
  await until(t, (s) => s.showTabs && s.showHeader);
  await t.close();
});

test('the page’s own + and heart are invisible but still there; the logo stays until the app has a copy', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showHeader);
  assert.equal(await t.visibility('[data-unreel-newpost]'), 'hidden');
  assert.equal(await t.visibility('[data-unreel-actions]'), 'hidden');
  assert.equal(await t.visibility('[data-unreel-brand]'), 'visible');
  await t.close();
  const t2 = await open({ nativeLogo: true });
  await t2.settle();
  assert.equal(await t2.visibility('[data-unreel-brand]'), 'hidden');
  await t2.close();
});

test('the logo is sent to the app once, as a PNG at 3x', async () => {
  const t = await open();
  await t.settle();
  await sleep(500);
  const sent = await t.msgs('logo');
  assert.equal(sent.length, 1);
  const logo = JSON.parse(sent[0]);
  assert.match(logo.png, /^data:image\/png;base64,/);
  assert.equal(Math.round(logo.width), 103);
  const size = await t.page.evaluate((src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok([i.width, i.height]); i.src = src; }), logo.png);
  assert.deepEqual(size, [309, 87]);
  // and it isn't blank: some pixels are drawn
  const drawn = await t.page.evaluate((src) => new Promise((ok) => { const i = new Image(); i.onload = () => { const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let k = 3; k < d.length; k += 4) if (d[k] > 0) n++; ok(n); }; i.src = src; }), logo.png);
  assert.ok(drawn > 1000, 'pixels drawn: ' + drawn);
  await t.close();
});

test('header buttons: heart opens notifications, logo scrolls to the top', async () => {
  const t = await open();
  await t.settle();
  await t.page.evaluate(() => window.scrollTo(0, 600));
  await sleep(100);
  await t.page.evaluate(() => window.__unreel.header('logo'));
  await sleep(900);
  assert.equal(await t.page.evaluate(() => Math.round(window.scrollY)), 0);
  await t.page.evaluate(() => window.__unreel.header('heart'));
  await sleep(300);
  assert.equal(await t.page.evaluate(() => location.pathname), '/notifications/');
  await t.close();
});

test('header + presses the page’s own New post button', async () => {
  const t = await open();
  await t.settle();
  const clicked = await t.page.evaluate(() => new Promise((ok) => {
    document.querySelector('svg[aria-label="New post"]').addEventListener('click', () => ok(true), { once: true });
    window.__unreel.header('plus');
    setTimeout(() => ok(false), 1500);
  }));
  assert.equal(clicked, true);
  await t.close();
});

test('a sheet or the limits screen hides both bars', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showTabs && s.showHeader);
  await t.page.evaluate(() => { const d = document.createElement('div'); d.id = 'unreel-sheet'; document.body.appendChild(d); });
  await until(t, (s) => !s.showTabs && !s.showHeader);
  await t.page.evaluate(() => document.getElementById('unreel-sheet').remove());
  await until(t, (s) => s.showTabs && s.showHeader);
  await t.page.evaluate(() => { const d = document.createElement('div'); d.id = 'unreel-limits'; document.documentElement.appendChild(d); });
  await until(t, (s) => !s.showTabs && !s.showHeader);
  await t.page.evaluate(() => document.getElementById('unreel-limits').classList.add('out'));
  await t.page.evaluate(() => window.__unreel.chrome());
  await until(t, (s) => s.showTabs && s.showHeader);
  await t.close();
});

test('in the inbox the bar shows with Messages selected; in a chat it hides', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showTabs);
  await t.page.evaluate(() => window.__unreel.tab('/direct/inbox/'));
  await until(t, (s) => s.tabs.some((x) => x.kind === 'messages' && x.selected) && s.showTabs);
  await t.page.evaluate(() => { history.pushState({}, '', '/direct/t/123/'); document.getElementById('sitenav').remove(); window.dispatchEvent(new PopStateEvent('popstate')); });
  await until(t, (s) => !s.showTabs, 5000);
  await t.close();
});

test('the same state is not sent twice in a row', async () => {
  const t = await open();
  await t.settle();
  await sleep(800);
  const sent = await t.msgs('chrome');
  for (let i = 1; i < sent.length; i++) assert.notEqual(sent[i], sent[i - 1], 'duplicate at ' + i);
  await t.close();
});

test('native mode off: the web tab bar is drawn as before and nothing is sent', async () => {
  const t = await open({ config: { nativeChrome: false } });
  await t.settle();
  await sleep(500);
  assert.equal(await t.page.evaluate(() => !!document.getElementById('unreel-tabbar')), true);
  assert.deepEqual(await t.msgs('chrome'), []);
  assert.deepEqual(await t.msgs('logo'), []);
  await t.close();
});

test('following only: the normal feed’s content is hidden from the first frame', async () => {
  const t = await open({ config: { followingFeed: true } });
  const hidden = await t.page.evaluate(() => [document.documentElement.classList.contains('unreel-not-following'), getComputedStyle(document.querySelector('main')).visibility]);
  assert.deepEqual(hidden, [true, 'hidden']);
  await t.close();
  const t2 = await open({ config: { followingFeed: true }, url: 'https://www.instagram.com/?variant=following' });
  assert.equal(await t2.page.evaluate(() => getComputedStyle(document.querySelector('main')).visibility), 'visible');
  await t2.close();
  const t3 = await open({ config: { followingFeed: false } });
  assert.equal(await t3.page.evaluate(() => getComputedStyle(document.querySelector('main')).visibility), 'visible', 'setting off: normal feed');
  await t3.close();
});

test('following only: the home feed switches itself to the Following address', async () => {
  const t = await open({ config: { followingFeed: true } });
  await t.settle();
  await sleep(2500);
  assert.match(await t.page.evaluate(() => location.search), /variant=following/);
  assert.equal(await t.page.evaluate(() => getComputedStyle(document.querySelector('main')).visibility), 'visible');
  await t.close();
});

test('following only: the Home tab goes to the Following feed', async () => {
  const t = await open({ config: { followingFeed: true }, url: 'https://www.instagram.com/direct/inbox/' });
  await t.settle();
  await t.page.evaluate(() => window.__unreel.tab('/'));
  await sleep(400);
  assert.equal(await t.page.evaluate(() => location.pathname + location.search), '/?variant=following');
  const st = await until(t, (s) => s.tabs.some((x) => x.kind === 'home' && x.selected));
  assert.equal(st.showHeader, true);
  await t.close();
});

test('Instagram’s own icons are sent to the app as pictures, with a filled Messages icon', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showTabs);
  let sent = [];
  for (let i = 0; i < 30 && !sent.length; i++) { await sleep(100); sent = await t.msgs('icons'); }
  assert.equal(sent.length, 1, 'sent once');
  const { icons, header } = JSON.parse(sent[0]);
  assert.deepEqual(Object.keys(icons).sort(), ['home', 'messages', 'search']);
  for (const k of Object.keys(icons)) {
    assert.match(icons[k].off, /^data:image\/png;base64,/);
    assert.match(icons[k].on, /^data:image\/png;base64,/);
  }
  assert.match(header.plus, /^data:image\/png;base64,/);
  assert.match(header.heart, /^data:image\/png;base64,/);
  const size = await t.page.evaluate((src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok([i.width, i.height]); i.src = src; }), icons.home.off);
  assert.deepEqual(size, [72, 72]);
  // Pixels are black with varying transparency (so the app can tint them).
  const colors = await t.page.evaluate((src) => new Promise((ok) => { const i = new Image(); i.onload = () => { const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data; let colored = 0, ink = 0; for (let k = 0; k < d.length; k += 4) { if (d[k + 3]) { ink++; if (d[k] || d[k + 1] || d[k + 2]) colored++; } } ok([ink, colored]); }; i.src = src; }), icons.messages.on);
  assert.ok(colors[0] > 500, 'ink');
  assert.equal(colors[1], 0, 'only black ink');
  await t.page.evaluate(() => window.__unreel.chrome());
  await sleep(300);
  assert.equal((await t.msgs('icons')).length, 1, 'not sent again when nothing changed');
  await t.close();
});


test('the tab bar shrinks while scrolling down and comes back scrolling up', async () => {
  const t = await open();
  await t.settle();
  await until(t, (s) => s.showTabs);
  for (const y of [100, 300, 500]) { await t.page.evaluate((y) => window.scrollTo(0, y), y); await sleep(60); }
  await until(t, (s) => s.compact === true);
  for (const y of [450, 380]) { await t.page.evaluate((y) => window.scrollTo(0, y), y); await sleep(60); }
  await until(t, (s) => s.compact === false);
  await t.close();
});

test('the limits screen tells the app straight away', async () => {
  const LIMITS = fs.readFileSync(path.join(RES, 'limits.js'), 'utf8');
  const context = await browser.newContext({ ...devices['iPhone 13'] });
  await context.addCookies([{ name: 'ds_user_id', value: '1', domain: '.instagram.com', path: '/' }]);
  const page = await context.newPage();
  await page.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.addInitScript(`window.__msgs = []; window.webkit = { messageHandlers: new Proxy({}, { get: (_, n) => ({ postMessage: (b) => window.__msgs.push([n, b]) }) }) }; window.__UNREEL__ = { limits: { on: true, pauseSec: 0 } };`);
  await page.addInitScript(`(() => { const run = () => { ${LIMITS}\n }; if (document.documentElement) run(); else { const o = new MutationObserver(() => { if (document.documentElement) { o.disconnect(); run(); } }); o.observe(document, { childList: true }); } })();`);
  await page.goto('https://www.instagram.com/');
  const gate = () => page.evaluate(() => window.__msgs.filter((m) => m[0] === 'limitsGate').map((m) => m[1]));
  assert.deepEqual(await gate(), [true]);
  await page.evaluate(() => document.querySelector('#unreel-limits button[data-act="start"]').click());
  assert.deepEqual(await gate(), [true, false]);
  await context.close();
});

const TRAY = { tray: [
  { user: { pk: 7, username: 'alex', profile_pic_url: 'https://scontent.cdninstagram.com/a.jpg' }, latest_reel_media: 200, seen: 100 },
  { user: { pk: 8, username: 'sam', profile_pic_url: 'https://scontent.cdninstagram.com/s.jpg' }, latest_reel_media: 300, seen: 0, has_besties_media: true },
  { user: { pk: 42, username: 'me', profile_pic_url: 'https://scontent.cdninstagram.com/m.jpg' }, latest_reel_media: 50, seen: 50 },
  { user: { pk: 9, username: 'old<b>', profile_pic_url: 'https://scontent.cdninstagram.com/o.jpg' }, latest_reel_media: 10, seen: 10 },
] };
const FOLLOWING = 'https://www.instagram.com/?variant=following';
const trayState = (t) => t.page.evaluate(() => {
  const tray = document.getElementById('unreel-stories');
  if (!tray) return null;
  return {
    beforePost: tray.nextElementSibling && tray.nextElementSibling.tagName,
    inMain: tray.parentElement && tray.parentElement.tagName,
    items: [...tray.querySelectorAll('.us-item')].map((b) => [b.dataset.user, b.querySelector('.us-name').textContent, b.querySelector('.us-ring').className]),
  };
});

test('stories row: shown at the top of the Following feed, yours first, rings for unseen', async () => {
  const t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: TRAY });
  await t.settle();
  let st = null;
  for (let i = 0; i < 30 && !st; i++) { await sleep(100); st = await trayState(t); }
  assert.ok(st, 'row shown');
  assert.equal(st.inMain, 'MAIN');
  assert.equal(st.beforePost, 'ARTICLE', 'just above the first post');
  assert.deepEqual(st.items, [
    ['me', 'Your story', 'us-ring'],
    ['alex', 'alex', 'us-ring new'],
    ['sam', 'sam', 'us-ring cf'],
    ['old<b>', 'old<b>', 'us-ring'],
  ]);
  assert.equal(await t.page.evaluate(() => document.querySelectorAll('#unreel-stories b').length), 0, 'names are text, not markup');
  const ring = await t.page.evaluate(() => getComputedStyle(document.querySelector('#unreel-stories .us-ring.new')).backgroundImage);
  assert.match(ring, /linear-gradient/);
  assert.deepEqual(t.errors, []);
  await t.close();
});

test('stories row: tapping opens that story and marks it seen', async () => {
  const t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: TRAY });
  await t.settle();
  for (let i = 0; i < 30 && !(await trayState(t)); i++) await sleep(100);
  await t.page.evaluate(() => document.querySelector('#unreel-stories [data-user="alex"] img').click());
  assert.equal(await t.page.evaluate(() => !!document.getElementById('unreel-story-cover')), true, 'black cover while opening');
  await until(t, (s) => !s.showTabs && !s.showHeader);
  await sleep(3200);
  assert.equal(await t.page.evaluate(() => location.pathname), '/stories/alex/', 'no Instagram row here: opened directly');
  const saved = await t.page.evaluate(() => JSON.parse(localStorage.getItem('unreel-tray-v1')));
  assert.equal(saved.items.find((i) => i.username === 'alex').unseen, false);
  await t.close();
});

test('stories row: kept, so it shows instantly next time even before the list loads', async () => {
  const t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: TRAY });
  await t.settle();
  for (let i = 0; i < 30 && !(await trayState(t)); i++) await sleep(100);
  await t.close();
  // Same browser storage, list request now hangs: the kept row still shows.
  const t2 = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: () => {} });
  await t2.page.evaluate((d) => localStorage.setItem('unreel-tray-v1', d), JSON.stringify({ at: 1, items: [{ username: 'alex', pic: 'https://x/a.jpg', unseen: true, cf: false, me: false }] }));
  await t2.page.reload();
  await sleep(1200);
  const st = await trayState(t2);
  assert.ok(st && st.items.length === 1);
  await t2.close();
});

test('stories row: not on other pages, not with the normal feed, and a failed list shows nothing', async () => {
  let t = await open({ config: { followingFeed: false }, tray: TRAY });
  await t.settle();
  assert.equal(await trayState(t), null, 'normal feed has its own row');
  await t.close();
  t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: (route) => route.fulfill({ status: 500, body: 'no' }) });
  await t.settle();
  await sleep(500);
  assert.equal(await trayState(t), null);
  assert.deepEqual(t.errors, []);
  await t.close();
  t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: TRAY });
  await t.settle();
  for (let i = 0; i < 30 && !(await trayState(t)); i++) await sleep(100);
  await t.page.evaluate(() => window.__unreel.tab('/explore/'));
  await sleep(800);
  assert.equal(await trayState(t), null, 'removed when you leave the feed');
  await t.close();
});

test('stories: opened through Instagram’s own row when it’s there, so its viewer carries on', async () => {
  const t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: TRAY });
  await t.settle();
  for (let i = 0; i < 30 && !(await trayState(t)); i++) await sleep(100);
  // Instagram's normal feed has its own stories row; stand in for it.
  await t.page.evaluate(() => {
    const b = document.createElement('button');
    b.setAttribute('aria-label', 'Story by sam, not seen');
    b.innerHTML = '<img alt="">';
    b.addEventListener('click', () => { window.__igTrayClicked = true; history.pushState({}, '', '/stories/sam/123/'); dispatchEvent(new PopStateEvent('popstate')); });
    document.querySelector('main').prepend(b);
  });
  await t.page.evaluate(() => document.querySelector('#unreel-stories [data-user="sam"]').click());
  await sleep(1500);
  assert.equal(await t.page.evaluate(() => window.__igTrayClicked === true), true, 'Instagram’s own button was pressed');
  assert.equal(await t.page.evaluate(() => location.pathname), '/stories/sam/123/');
  await sleep(700);
  assert.equal(await t.page.evaluate(() => !!document.getElementById('unreel-story-cover')), false, 'cover gone once the viewer is up');
  // Closing the viewer lands back on the Following feed, not the normal one.
  await t.page.evaluate(() => { history.pushState({}, '', '/'); dispatchEvent(new PopStateEvent('popstate')); });
  await sleep(600);
  assert.equal(await t.page.evaluate(() => location.pathname + location.search), '/?variant=following');
  await t.close();
});

test('story viewer: swipe left skips to the next person, swipe down closes', async () => {
  const t = await open({ url: 'https://www.instagram.com/stories/alex/1/' });
  // A stand-in viewer: Next moves through alex's 3 stories, then to sam.
  await t.page.evaluate(() => {
    let n = 1, user = 'alex';
    window.__presses = 0;
    const mk = (label, fn) => { const b = document.createElement('button'); b.innerHTML = `<svg aria-label="${label}" width="20" height="20"></svg>`; b.style.cssText = 'position:fixed;top:50%;width:40px;height:40px'; b.addEventListener('click', fn); document.body.appendChild(b); };
    mk('Next', () => { window.__presses++; n++; if (n > 3 && user === 'alex') { user = 'sam'; n = 1; } history.pushState({}, '', `/stories/${user}/${n}/`); });
    mk('Close', () => { window.__closed = true; });
  });
  const swipe = (x1, y1, x2, y2) => t.page.evaluate(([x1, y1, x2, y2]) => {
    const target = document.elementFromPoint(200, 400) || document.body;
    const touch = (x, y) => new Touch({ identifier: 1, target, clientX: x, clientY: y });
    target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [touch(x1, y1)], changedTouches: [touch(x1, y1)] }));
    target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], changedTouches: [touch(x2, y2)] }));
  }, [x1, y1, x2, y2]);
  await swipe(300, 400, 120, 410);
  await sleep(800);
  assert.equal(await t.page.evaluate(() => location.pathname), '/stories/sam/1/');
  assert.equal(await t.page.evaluate(() => window.__presses), 3, 'stopped as soon as the person changed');
  await swipe(200, 300, 205, 500);
  await sleep(200);
  assert.equal(await t.page.evaluate(() => window.__closed === true), true);
  // a small move is a tap, not a swipe
  await t.page.evaluate(() => { window.__presses = 0; });
  await swipe(200, 400, 215, 405);
  await sleep(300);
  assert.equal(await t.page.evaluate(() => window.__presses), 0);
  assert.deepEqual(t.errors, []);
  await t.close();
});

test('stories row: bubbles are app-sized', async () => {
  const t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: TRAY });
  await t.settle();
  for (let i = 0; i < 30 && !(await trayState(t)); i++) await sleep(100);
  const w = await t.page.evaluate(() => document.querySelector('#unreel-stories .us-ring').getBoundingClientRect().width);
  assert.equal(Math.round(w), 84);
  await t.close();
});

test('stories row: after watching, the row stays as it was for 5 s, then updates', async () => {
  let list = TRAY;
  const t = await open({ config: { followingFeed: true }, url: FOLLOWING, tray: (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(list) }) });
  await t.settle();
  for (let i = 0; i < 30 && !(await trayState(t)); i++) await sleep(100);
  await t.page.evaluate(() => document.querySelector('#unreel-stories [data-user="sam"]').click());
  await sleep(3200);
  assert.equal(await t.page.evaluate(() => location.pathname), '/stories/sam/');
  // Instagram's next list no longer has sam (and alex is now seen).
  list = { tray: TRAY.tray.filter((x) => x.user.username !== 'sam').map((x) => x.user.username === 'alex' ? { ...x, seen: 999 } : x) };
  await t.page.evaluate(() => { history.pushState({}, '', '/?variant=following'); dispatchEvent(new PopStateEvent('popstate')); });
  const names = async () => ((await trayState(t)) || { items: [] }).items.map((x) => x[0]);
  await sleep(2000);
  assert.ok((await names()).includes('sam'), 'still there after 2 s');
  const ring = (await trayState(t)).items.find((x) => x[0] === 'sam')[2];
  assert.equal(ring, 'us-ring', 'and shown as seen');
  await sleep(2500);
  assert.ok((await names()).includes('sam'), 'still there after 4.5 s');
  await sleep(1800);
  assert.ok(!(await names()).includes('sam'), 'gone after 5 s');
  assert.equal((await trayState(t)).items.find((x) => x[0] === 'alex')[2], 'us-ring', 'rings updated too');
  assert.deepEqual(t.errors, []);
  await t.close();
});

(async () => {
  browser = await chromium.launch();
  let failed = 0;
  const only = process.argv[2];
  for (const { name, fn } of results) {
    if (only && !name.includes(only)) continue;
    try { await fn(); console.log('  ok   ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n').join('\n       ')); }
  }
  await browser.close();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
