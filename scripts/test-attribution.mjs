// scripts/test-attribution.mjs — behavioral test of the SHIPPED /go/r redirect.
//
// Extracts the real inline redirect script from go/r/index.html and executes it
// in a Node sandbox with mocked browser globals, then asserts the exact store
// URLs it produces for each acceptance case. This guards the install-attribution
// contract (Play `referrer` packing incl. Founding `ref`, and the App Store `ct`)
// against silent regressions — a broken referrer is otherwise invisible until it
// shows up (missing) in Play Console weeks later.
//
// Run: node scripts/test-attribution.mjs   (or: npm test)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) passed++;
  else { failed++; failures.push(detail ? `${name} — ${detail}` : name); }
}

const html = readFileSync(join(ROOT, 'go/r/index.html'), 'utf8');
// The redirect IIFE is the inline <script> that reads the query string.
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .find((s) => s.includes('URLSearchParams'));
check('extracted redirect script from go/r/index.html', !!script);

// The per-app minimal endpoint (/go/folio) fixes the app + defaults share/referral.
const folioHtml = readFileSync(join(ROOT, 'go/folio/index.html'), 'utf8');
const folioScript = [...folioHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .find((s) => s.includes('URLSearchParams'));
check('extracted redirect script from go/folio/index.html', !!folioScript);
const crumbsHtml = readFileSync(join(ROOT, 'go/crumbs/index.html'), 'utf8');
const crumbsScript = [...crumbsHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .find((s) => s.includes('URLSearchParams'));
check('extracted redirect script from go/crumbs/index.html', !!crumbsScript);

/** Run the real redirect script with a mocked device + query, capture the store URL it navigates to. */
function runRedirect({ search, ua, platform = '', maxTouchPoints = 0, src = script, sendBeacon }) {
  let navigated = null;
  const ctx = {
    location: { search, pathname: '/go/r/', replace: (u) => { navigated = u; } },
    navigator: { userAgent: ua, platform, maxTouchPoints, sendBeacon },
    document: {
      title: 'Opening…',
      referrer: '',
      addEventListener: () => {},
      documentElement: { style: { setProperty: () => {} }, setAttribute: () => {} },
      getElementById: () => ({ style: {}, appendChild: () => {}, textContent: '' }),
      createElement: () => ({ style: {} }),
    },
    Image: function Image() { return { set src(_v) {} }; },
    setTimeout: (fn) => { fn(); },        // fire the redirect synchronously
    encodeURIComponent,
    URL,
    URLSearchParams,
    Math,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return navigated;
}

const FOLIO = 'https://purposelabstudio.com'; // baseUrl (unused here; sanity)
const ANDROID = 'Mozilla/5.0 (Linux; Android 14)';
const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)';

// AC1 — Android, Founding: ref packed into the single referrer, single-encoded.
{
  const url = runRedirect({ search: '?a=folio&utm_source=share&utm_medium=referral&utm_campaign=founding&ref=42', ua: ANDROID });
  const want = 'https://play.google.com/store/apps/details?id=com.purposelab.folio&referrer=utm_source%3Dshare%26utm_medium%3Dreferral%26utm_campaign%3Dfounding%26ref%3D42';
  check('AC1 Android Founding referrer exact', url === want, url);
}
// AC2 — Android, non-founding: no ref.
{
  const url = runRedirect({ search: '?a=folio&utm_source=share&utm_medium=referral&utm_campaign=recap', ua: ANDROID });
  check('AC2 Android non-founding referrer', url.endsWith('referrer=utm_source%3Dshare%26utm_medium%3Dreferral%26utm_campaign%3Drecap'), url);
  check('AC2 no ref leaked', !url.includes('ref%3D'), url);
}
// AC3 — iOS: ct = share_<campaign>.
{
  const url = runRedirect({ search: '?a=folio&utm_source=share&utm_medium=referral&utm_campaign=founding&ref=42', ua: IOS });
  check('AC3 iOS ct = share_founding', url === 'https://apps.apple.com/app/id6781551692?pt=129054116&ct=share_founding&mt=8', url);
  check('AC3 iOS drops ref (Apple limitation)', !url.includes('42'), url);
}
// Robustness — non-numeric ref is rejected (injection-safe).
{
  const url = runRedirect({ search: '?a=folio&utm_source=share&utm_campaign=recap&ref=' + encodeURIComponent('4x2; DROP'), ua: ANDROID });
  check('bad ref rejected (digits only)', !url.includes('ref%3D'), url);
}
// Backward-compat — short s/m/c aliases produce the same referrer.
{
  const url = runRedirect({ search: '?a=folio&s=share&m=referral&c=founding&ref=7', ua: ANDROID });
  check('s/m/c aliases → utm_* referrer', url.includes('referrer=utm_source%3Dshare%26utm_medium%3Dreferral%26utm_campaign%3Dfounding%26ref%3D7'), url);
}
// utm_term / utm_content passthrough.
{
  const url = runRedirect({ search: '?a=folio&utm_source=share&utm_campaign=recap&utm_term=t1&utm_content=c1', ua: ANDROID });
  check('utm_term/content packed into referrer', url.includes('utm_term%3Dt1%26utm_content%3Dc1'), url);
}
// Android-only app (bplog) on iOS → no App Store navigation (landing handles it).
{
  const url = runRedirect({ search: '?a=bplog&utm_source=share&utm_campaign=recap', ua: IOS });
  check('Android-only app on iOS does not navigate to App Store', url === null, String(url));
}

// --- Minimal per-app endpoint (/go/folio): app + share/referral defaulted ---
// The short in-app link /go/folio?c=founding&ref=40 must produce IDENTICAL
// attribution to the verbose /go/r?a=folio&utm_source=share&utm_medium=referral&utm_campaign=founding&ref=40.
{
  const url = runRedirect({ search: '?c=founding&ref=40', ua: ANDROID, src: folioScript });
  const want = 'https://play.google.com/store/apps/details?id=com.purposelab.folio&referrer=utm_source%3Dshare%26utm_medium%3Dreferral%26utm_campaign%3Dfounding%26ref%3D40';
  check('minimal /go/folio?c=founding&ref=40 == verbose form', url === want, url);
}
{
  const url = runRedirect({ search: '?c=more_invite', ua: ANDROID, src: folioScript });
  check('minimal /go/folio?c=more_invite defaults share/referral',
    url.endsWith('referrer=utm_source%3Dshare%26utm_medium%3Dreferral%26utm_campaign%3Dmore_invite'), url);
}
{
  const url = runRedirect({ search: '?c=founding', ua: IOS, src: folioScript });
  check('minimal /go/folio on iOS → ct=share_founding', url === 'https://apps.apple.com/app/id6781551692?pt=129054116&ct=share_founding&mt=8', url);
}
{
  const url = runRedirect({ search: '?c=launch&ref=42', ua: ANDROID, src: crumbsScript });
  check('minimal /go/crumbs preserves web attribution',
    url === 'https://purposelabstudio.com/crumbs/?utm_source=share&utm_medium=referral&utm_campaign=launch&ref=42',
    url);
}

// --- Zolio invite codes: carried to Android only, never altering existing links ---
{
  const base = 'https://play.google.com/store/apps/details?id=com.purposelab.folio&referrer=utm_source%3Dshare%26utm_medium%3Dreferral%26utm_campaign%3Drecap';
  const go = (search, ua = ANDROID, extra = {}) => runRedirect({ search, ua, src: folioScript, ...extra });
  check('invite code and message reach the Play referrer',
    go('?c=recap&inv=ZL-Z3NKXMCT&vm=recap_01') === base + '%26inv%3DZL-Z3NKXMCT%26vm%3Drecap_01');
  check('Founding ref still travels beside an invite code',
    go('?c=recap&ref=42&inv=ZL-Z3NKXMCT') === base + '%26ref%3D42%26inv%3DZL-Z3NKXMCT');
  for (const bad of ['ZL-Z3NKXMC', 'ZL-Z3NKXMCTT', 'zl-z3nkxmct', 'ZL-Z3NKXMC0', 'ZL-Z3NKXMCU', 'ZL-Z3NK&ref=9', '42']) {
    const url = go('?c=recap&vm=recap_01&inv=' + encodeURIComponent(bad));
    check(`bad invite code dropped: ${bad}`, url === base, url);
  }
  check('bad message dropped, code kept',
    go('?c=recap&inv=ZL-Z3NKXMCT&vm=' + encodeURIComponent('Hi there!')) === base + '%26inv%3DZL-Z3NKXMCT');
  check('App Store link is unchanged by an invite code',
    go('?c=recap&inv=ZL-Z3NKXMCT&vm=recap_01', IOS) === go('?c=recap', IOS));

  const opened = (src, search, ua) => {
    const sent = [];
    const url = runRedirect({ search, ua, src, sendBeacon: (to, body) => { sent.push([to, JSON.parse(body)]); return true; } });
    return { sent, url };
  };
  check('no open is counted while the invite API is unset',
    opened(folioScript, '?c=recap&inv=ZL-Z3NKXMCT', ANDROID).sent.length === 0);
  const live = folioScript.replace(/var INVITE_API = "[^"]*";/, 'var INVITE_API = "https://invites.example";');
  check('test enables the real beacon code', live !== folioScript);
  const hit = opened(live, '?c=recap&inv=ZL-Z3NKXMCT&vm=recap_01', IOS);
  check('one open carries only code, moment, message and platform', JSON.stringify(hit.sent) === JSON.stringify([
    ['https://invites.example/v1/open', { code: 'ZL-Z3NKXMCT', platform: 'ios', moment: 'recap', message: 'recap_01' }]]),
    JSON.stringify(hit.sent));
  check('ordinary links never contact the invite API', opened(live, '?c=recap&ref=42', ANDROID).sent.length === 0);
  // iPhone friends: one page with one button, only when the invite API is on and the code is valid.
  const landing = (src, search, { clipboard, marks = true, languages = ['en-GB'], beacon = () => true } = {}) => {
    const byId = {}, sent = [], clip = {};
    let ready, navigated = null, copyListener;
    const el = (tag) => ({ tag, style: {}, kids: [], on: {}, appendChild(k) { this.kids.push(k); }, addEventListener(t, f) { this.on[t] = f; }, setAttribute(k, v) { this[k] = v; } });
    const root = el('html');
    root.style = { setProperty() {} };
    vm.runInNewContext(src, {
      location: { search, replace: (u) => { navigated = u; } },
      navigator: { userAgent: IOS, platform: '', maxTouchPoints: 5, languages, clipboard,
        sendBeacon: (u, b) => { sent.push([u, JSON.parse(b)]); return beacon(); } },
      document: { title: '', referrer: '',
        addEventListener: (t, f) => { if (t === 'copy') copyListener = f; else ready = f; },
        removeEventListener: () => { copyListener = undefined; },
        execCommand: () => { if (!marks) return false; copyListener({ preventDefault() {}, clipboardData: { setData: (t, v) => { clip[t] = v; } } }); return true; },
        documentElement: root, getElementById: (id) => (byId[id] ??= el(id)), createElement: el },
      Image: class { set src(_v) {} }, setTimeout: (f) => f(), encodeURIComponent, URL, URLSearchParams, Math,
    });
    if (!navigated && ready) ready();
    const all = [];
    const walk = (e) => { all.push(e); e.kids?.forEach(walk); };
    if (byId.invite) walk(byId.invite);
    return { navigated, sent, clip, root, shown: byId.invite?.style.display === 'flex', all,
      button: all.find((e) => e.className === 'store'), text: all.map((e) => e.textContent ?? '').join(' ') };
  };
  const link = 'https://purposelabstudio.com/go/folio?c=recap&inv=ZL-Z3NKXMCT&vm=recap_01';
  const page = landing(live, '?c=recap&inv=ZL-Z3NKXMCT&vm=recap_01');
  check('iPhone friend sees the page with one button, not a redirect', page.navigated === null && page.shown
    && page.all.filter((e) => e.className === 'store').length === 1);
  check('iPhone button opens the same App Store link as today', page.button?.href === go('?c=recap', IOS), page.button?.href);
  check('the page shows the code and says to tap Paste', page.text.includes('ZL-Z3NKXMCT') && /tap Paste/.test(page.text), page.text);
  check('it promises no Plus while rewards are off', !/Plus/.test(page.text), page.text);
  const rewarding = live.replace("if (false) add(page, 'p', 'small', t.plus)", "if (true) add(page, 'p', 'small', t.plus)");
  check('it says who benefits once rewards are on', rewarding !== live && /closer to Zolio Plus/.test(landing(rewarding, '?inv=ZL-Z3NKXMCT').text));
  page.button.on.click();
  check('Get Zolio copies the invite with the private mark', page.clip['text/plain'] === link
    && page.clip['application/x-zolio-invite'] === '1' && page.clip['text/html'] === `<a href="${link.replace(/&/g, '&amp;')}">Zolio</a>`, JSON.stringify(page.clip));
  check('Get Zolio is counted apart from opens', JSON.stringify(page.sent.at(-1)) === JSON.stringify(
    ['https://invites.example/v1/open', { code: 'ZL-Z3NKXMCT', platform: 'ios', action: 'get' }]), JSON.stringify(page.sent));
  const plain = [];
  const old = landing(live, '?inv=ZL-Z3NKXMCT', { marks: false, clipboard: { writeText: (t) => { plain.push(t); return Promise.resolve(); } } });
  old.button.on.click();
  check('a browser that ignores the mark still copies the link', plain.join() === 'https://purposelabstudio.com/go/folio?inv=ZL-Z3NKXMCT', plain.join());
  for (const clipboard of [undefined, { writeText: () => { throw new Error('blocked'); } }, { writeText: () => Promise.reject(new Error('denied')) }]) {
    let threw = false;
    try { landing(live, '?inv=ZL-Z3NKXMCT', { marks: false, clipboard }).button.on.click(); } catch { threw = true; }
    check('a blocked copy never stops the App Store link', !threw);
  }
  let threw = false;
  try { landing(live, '?inv=ZL-Z3NKXMCT', { beacon: () => { throw new Error('blocked'); } }).button.on.click(); } catch { threw = true; }
  check('a blocked count never stops the App Store link', !threw);
  const copy = JSON.parse(readFileSync(join(ROOT, 'tools/invite-copy.json'), 'utf8'));
  for (const [lang, words] of Object.entries(copy)) {
    check(`invite words are complete: ${lang}`, Object.keys(copy.en).every((k) => words[k]?.trim())
      && (words.title.match(/<em>.+<\/em>/g) ?? []).length === 1 && !/[\u2013\u2014]/.test(Object.values(words).join('')));
    const tag = { zh_Hant: 'zh-TW' }[lang] ?? lang;
    check(`the page speaks ${lang}`, landing(live, '?inv=ZL-Z3NKXMCT', { languages: [tag, 'en'] }).text.includes(words.button));
  }
  check('Arabic reads right to left', !copy.ar || landing(live, '?inv=ZL-Z3NKXMCT', { languages: ['ar-AE'] }).root.dir === 'rtl');
  check('other languages fall back to English', landing(live, '?inv=ZL-Z3NKXMCT', { languages: ['xx'] }).text.includes(copy.en.button));
  check('iPhone without a valid code still redirects at once',
    landing(live, '?c=recap&inv=ZL-BAD').navigated === go('?c=recap', IOS));
  check('iPhone with the invite API unset still redirects at once',
    landing(folioScript, '?c=recap&inv=ZL-Z3NKXMCT').navigated === go('?c=recap', IOS));
  const aasa = JSON.parse(readFileSync(join(ROOT, '.well-known/apple-app-site-association'), 'utf8')).applinks.details;
  check('the app only claims invite links', aasa.length === 1 && aasa[0].appIDs.join() === 'N68Z9W3748.com.purposelab.folio'
    && aasa[0].components.every((c) => /^\/go\/folio\/?$/.test(c['/']) && c['?'].inv === 'ZL-????????'));

  const broken = runRedirect({ search: '?c=recap&inv=ZL-Z3NKXMCT', ua: ANDROID, src: live,
    sendBeacon: () => { throw new Error('blocked'); } });
  check('a blocked beacon does not stop the redirect', broken === base + '%26inv%3DZL-Z3NKXMCT', String(broken));
}

if (failed) {
  console.error(`\nFAIL  ${failed} attribution check(s) failed:`);
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`PASS  attribution: ${passed} behavioral checks green (real /go/r script)`);
