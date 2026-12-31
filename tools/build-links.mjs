// tools/build-links.mjs - generate trackable short-link redirect pages under /go/.
//
// Reads tools/link-config.json and writes one smart redirect page per
// app × placement to go/<app>-<placement>/index.html, plus a registry page at
// go/index.html.
//
// Each page: fires a GoatCounter hit for its own path, then redirects the
// visitor to the configured web destination or the right store (Android → Play
// w/ referrer, iOS → App Store w/ ct). Store apps show a desktop landing.
//
// QR codes are inlined only when `qrencode` is on PATH (brew install qrencode);
// otherwise the desktop landing shows buttons only. No third-party runtime deps.
//
// Run: node tools/build-links.mjs   (from the repo root)

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = join(ROOT, 'tools', 'link-config.json');
const OUT_DIR = join(ROOT, 'go');

const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
// What an invited friend reads, by language. English is the fallback.
const inviteCopy = JSON.parse(readFileSync(new URL('./invite-copy.json', import.meta.url), 'utf8'));
const { baseUrl, goatcounter, apps, placements } = config;
const creators = config.creators || {};

// Short, stable abbreviation for the Apple `ct` token (one field, <=40 chars),
// so a creator link on iOS still says who + where: `<creator>_<abbrev>`.
const PLATFORM_ABBREV = {
  linkedin: 'li', instagram: 'ig', youtube: 'yt', twitter: 'x', x: 'x',
  facebook: 'fb', threads: 'th', reddit: 'rd', substack: 'ss', medium: 'md',
  tiktok: 'tt', email: 'em', whatsapp: 'wa', discord: 'dc', newsletter: 'nl',
};
const platformAbbrev = (plat) => PLATFORM_ABBREV[plat] || String(plat).slice(0, 2);

/** Expand config.creators into placement-shaped promo entries. One per
 *  creator × platform, each generating a single /go/<app>-<slug> page (NOT the
 *  full app cartesian). Public slug is an app-attribute word; internal
 *  attribution is source=platform / medium=<medium> / campaign=<key>.
 *  `medium` defaults to "creator"; set it to "friend" (or similar) on the entry
 *  to roll a whole group up separately from paid/partner creators. */
function creatorMedium(entry) {
  return entry.medium || 'creator';
}

function creatorPromos() {
  const out = [];
  const seen = new Set(); // `${app}-${slug}` collision guard
  for (const key of Object.keys(creators)) {
    const c = creators[key];
    const medium = creatorMedium(c);
    for (const promo of c.promos || []) {
      const { app: appKey, platform, slug } = promo;
      if (!apps[appKey]) throw new Error(`creator ${key}: unknown app "${appKey}"`);
      if (!platform || !slug) throw new Error(`creator ${key}: promo needs platform + slug`);
      if (placements[slug]) throw new Error(`creator ${key}: slug "${slug}" collides with a placement`);
      const dedup = `${appKey}-${slug}`;
      if (seen.has(dedup)) throw new Error(`duplicate creator slug ${dedup}`);
      seen.add(dedup);
      out.push({
        appKey,
        code: slug,
        entry: c,
        p: {
          utm_source: platform,
          utm_medium: medium,
          utm_campaign: key,
          ct: `${key}_${platformAbbrev(platform)}`,
          label: `${medium === 'friend' ? 'Friend' : 'Creator'}: ${c.label || key} · ${c.assignedTo || 'unassigned'} · ${platform}`,
        },
      });
    }
  }
  return out;
}

// ---- helpers ---------------------------------------------------------------

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** JSON literal safe to embed inside an inline <script> (escapes `<`, U+2028/9). */
function jsLit(v) {
  return JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Play Store URL carrying a URL-encoded install referrer. */
function playUrl(app, p) {
  if (!app.android) return null;
  const referrer = [
    `utm_source=${p.utm_source}`,
    `utm_medium=${p.utm_medium}`,
    `utm_campaign=${p.utm_campaign}`,
  ].join('&');
  return `https://play.google.com/store/apps/details?id=${app.android}&referrer=${encodeURIComponent(referrer)}`;
}

/** Web destination carrying ordinary UTM query parameters. */
function webUrl(app, p) {
  if (!app.web) return null;
  const url = new URL(app.web);
  url.searchParams.set('utm_source', p.utm_source);
  url.searchParams.set('utm_medium', p.utm_medium);
  url.searchParams.set('utm_campaign', p.utm_campaign);
  return url.toString();
}

/** App Store URL carrying Apple's campaign token (ct), plus the account
 *  provider token (pt) + mt=8 when configured - both are required for the
 *  campaign to register in App Store Connect App Analytics. */
function appStoreUrl(app, p) {
  if (!app.ios) return null;
  const params = [];
  if (app.pt) params.push(`pt=${encodeURIComponent(app.pt)}`);
  params.push(`ct=${encodeURIComponent(p.ct)}`);
  if (app.pt) params.push('mt=8');
  return `https://apps.apple.com/app/id${app.ios}?${params.join('&')}`;
}

/** Detect qrencode once; returns a fn(url) -> inline SVG string | null. */
function makeQrEncoder() {
  const probe = spawnSync('qrencode', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return () => null;
  return (url) => {
    const r = spawnSync('qrencode', ['-t', 'SVG', '-m', '2', '-o', '-', url], { encoding: 'utf8' });
    if (r.error || r.status !== 0 || !r.stdout) return null;
    // strip XML prolog / DOCTYPE so it inlines cleanly inside HTML
    return r.stdout.replace(/<\?xml[\s\S]*?\?>/, '').replace(/<!DOCTYPE[\s\S]*?>/, '').trim();
  };
}

// ---- page template ---------------------------------------------------------

function redirectPage({ app, appKey, code, p, shortUrl, qrSvg }) {
  const play = playUrl(app, p);
  const appStore = appStoreUrl(app, p);
  const web = webUrl(app, p);
  const path = `/go/${appKey}-${code}`;
  const defaultUrl = app.default === 'web' && web
    ? web
    : app.default === 'ios' && appStore
      ? appStore
      : play || web;
  if (!defaultUrl) throw new Error(`${appKey}: no valid redirect destination`);
  const accent = app.accent || '#A08560';

  const storeButtons = [
    web ? `<a class="store" href="${esc(web)}">${esc(app.webLabel || `Open ${app.name}`)}</a>` : '',
    play ? `<a class="store" href="${esc(play)}">Get it on Google Play</a>` : '',
    appStore ? `<a class="store" href="${esc(appStore)}">Download on the App Store</a>` : '',
  ].filter(Boolean).join('\n        ');

  const qrBlock = qrSvg
    ? `<div class="qr" aria-label="Scan to install on your phone">${qrSvg}<span>Scan to install</span></div>`
    : '';

  // Card metadata for social unfurls.
  const availability = app.availability || (appStore ? 'Google Play & App Store' : 'Google Play');
  const ogTitle = `${app.name} - ${app.tagline.split(/\.\s/)[0]}`;
  const ogDesc = web
    ? `${app.tagline} ${availability}.`
    : `${app.tagline} No account, no ads, works offline. Free on ${appStore ? 'Android & iPhone' : 'Android'}.`;
  const ogImage = baseUrl + (app.ogImage || app.icon);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(ogTitle)}</title>
<meta name="description" content="${esc(ogDesc)}">
<!-- Open Graph / Twitter: makes a pasted link unfurl with a large preview card
     on WhatsApp, Reddit, Discord, Substack, Medium, X, etc. Unfurl bots read
     these static tags; they don't run the JS redirect, so humans still get sent
     on. /go/ is intentionally NOT blocked in robots.txt (only noindex) so these
     scrapers (facebookexternalhit etc.) can fetch the card. -->
<meta property="og:type" content="website">
<meta property="og:site_name" content="PurposeLab">
<meta property="og:url" content="${esc(shortUrl)}">
<meta property="og:title" content="${esc(ogTitle)}">
<meta property="og:description" content="${esc(ogDesc)}">
<meta property="og:image" content="${esc(ogImage)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(app.name)} - ${esc(availability)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(ogTitle)}">
<meta name="twitter:description" content="${esc(ogDesc)}">
<meta name="twitter:image" content="${esc(ogImage)}">
<!-- Privacy-friendly analytics (GoatCounter, no cookies). no_onload: we fire the
     hit manually below so it is sent before the redirect navigates away. -->
<script>window.goatcounter = { no_onload: true };</script>
<script data-goatcounter="${esc(goatcounter)}" async src="//gc.zgo.at/count.js"></script>
<script>
(function () {
  var path = ${jsLit(path)};
  // Fire the click hit immediately via a pixel so it survives the redirect.
  try {
    new Image().src = ${jsLit(goatcounter)}
      + '?p=' + encodeURIComponent(path)
      + '&t=' + encodeURIComponent(document.title)
      + '&r=' + encodeURIComponent(document.referrer)
      + '&rnd=' + Math.random().toString(36).slice(2);
  } catch (e) {}
  var ua = navigator.userAgent || '';
  var isIOS = /iPad|iPhone|iPod/.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/.test(ua);
  var WEB = ${jsLit(web)};
  var PLAY = ${jsLit(play)};
  var APPSTORE = ${jsLit(appStore)};
  var target = null;
  if (WEB) target = WEB;
  else if (isAndroid) target = PLAY;
  else if (isIOS && APPSTORE) target = APPSTORE;
  if (target) {
    setTimeout(function () { location.replace(target); }, 120);
  } else {
    // Desktop, or iPhone when this store app has no iOS build → show the landing.
    document.documentElement.setAttribute('data-mode', 'landing');
  }
})();
</script>
<noscript><meta http-equiv="refresh" content="0;url=${esc(defaultUrl)}"></noscript>
<style>
  :root { --accent: ${accent}; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #FAF6F0; color: #2D2A26; min-height: 100vh;
    display: flex; align-items: center; justify-content: center; padding: 24px;
  }
  a { color: var(--accent); }
  .redirecting { text-align: center; color: #8A8175; font-size: 15px; }
  .landing { display: none; }
  html[data-mode="landing"] .redirecting { display: none; }
  html[data-mode="landing"] .landing {
    display: flex; flex-direction: column; align-items: center; text-align: center;
    gap: 14px; max-width: 360px;
  }
  .landing img.icon { width: 84px; height: 84px; border-radius: 20px; box-shadow: 0 6px 20px rgba(45,42,38,.16); }
  .landing h1 { font-size: 22px; font-weight: 700; }
  .landing p.tag { color: #6E685E; font-size: 15px; }
  .store {
    display: inline-block; width: 100%; padding: 12px 18px; border-radius: 12px;
    background: var(--accent); color: #fff; text-decoration: none; font-weight: 600;
    font-size: 15px;
  }
  .store + .store { background: #2D2A26; }
  .buttons { display: flex; flex-direction: column; gap: 10px; width: 100%; margin-top: 4px; }
  .qr { display: flex; flex-direction: column; align-items: center; gap: 6px; margin-top: 8px; }
  .qr svg { width: 148px; height: 148px; }
  .qr span { color: #8A8175; font-size: 13px; }
</style>
</head>
<body>
  <div class="redirecting">
    Opening ${esc(app.name)}…
    <br><a href="${esc(defaultUrl)}">Tap here if it doesn't open.</a>
  </div>
  <main class="landing">
    <img class="icon" src="${esc(app.icon)}" alt="${esc(app.name)} icon">
    <h1>${esc(app.name)}</h1>
    <p class="tag">${esc(app.tagline)}</p>
${qrBlock ? `    ${qrBlock}\n` : ''}    <div class="buttons">
        ${storeButtons}
    </div>
  </main>
</body>
</html>
`;
}

// ---- dynamic redirector (/go/r/) -------------------------------------------
// A single param-driven page powering ad-hoc custom links built on the registry
// page: /go/r?a=<app>&s=<source>&m=<medium>&c=<campaign>. It smart-redirects
// like the static pages and logs a synthesized GoatCounter path per campaign.

function redirectorPage(opts) {
  opts = opts || {};
  const defApp = opts.defApp || '';
  const defSource = opts.defSource || '';
  const defMedium = opts.defMedium || '';
  const appMeta = defApp ? apps[defApp] : null;
  const embedded = {};
  for (const k of Object.keys(apps)) {
    const a = apps[k];
    embedded[k] = {
      name: a.name,
      tagline: a.tagline,
      icon: a.icon,
      accent: a.accent,
      android: a.android,
      ios: a.ios,
      pt: a.pt || null,
      web: a.web || null,
      webLabel: a.webLabel || null,
      default: a.default,
    };
  }
  // Unfurl card: app-specific for a per-app share endpoint (/go/<app>), else generic.
  const ogTitle = appMeta ? `${appMeta.name} - ${appMeta.tagline.split(/\.\s/)[0]}` : 'PurposeLab apps';
  const ogDesc = appMeta
    ? appMeta.web
      ? `${appMeta.tagline} ${appMeta.availability || 'Open it on the web'}.`
      : `${appMeta.tagline} No account, no ads, works offline. Free on ${appMeta.ios ? 'Android & iPhone' : 'Android'}.`
    : 'Calm, private, offline-first apps. No account, no ads.';
  const ogImg = appMeta ? baseUrl + (appMeta.ogImage || appMeta.icon) : `${baseUrl}/og-default.png`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(appMeta ? ogTitle : 'Opening…')}</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="PurposeLab">
<meta property="og:title" content="${esc(ogTitle)}">
<meta property="og:description" content="${esc(ogDesc)}">
<meta property="og:image" content="${esc(ogImg)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(ogTitle)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(ogTitle)}">
<meta name="twitter:description" content="${esc(ogDesc)}">
<meta name="twitter:image" content="${esc(ogImg)}">
<script>window.goatcounter = { no_onload: true };</script>
<script data-goatcounter="${esc(goatcounter)}" async src="//gc.zgo.at/count.js"></script>
<script>
(function () {
  var APPS = ${jsLit(embedded)};
  var GC = ${jsLit(goatcounter)};
  var q = new URLSearchParams(location.search);
  // Per-app share endpoints (/go/<app>) fix the app and default source/medium
  // so the shared link stays minimal: /go/folio?c=<campaign>[&ref=<n>].
  var a = (q.get('a') || ${jsLit(defApp)}).trim();
  // Attribution params. Accept self-descriptive utm_* names (Zolio app) and the
  // short s/m/c aliases (on-page builder); fall back to the endpoint defaults.
  var utmSource = (q.get('utm_source') || q.get('s') || ${jsLit(defSource)}).trim();
  var utmMedium = (q.get('utm_medium') || q.get('m') || ${jsLit(defMedium)}).trim();
  var utmCampaign = (q.get('utm_campaign') || q.get('c') || '').trim();
  var utmTerm = (q.get('utm_term') || '').trim();
  var utmContent = (q.get('utm_content') || '').trim();
  var refRaw = (q.get('ref') || '').trim();
  var refNum = /^[0-9]+$/.test(refRaw) ? refRaw : '';  // Founding member number, digits only
  // Zolio invite code and message ID. Shapes match the app; anything else is dropped.
  var inv = (q.get('inv') || '').trim();
  if (!/^ZL-[2-9A-HJKMNP-TV-Z]{8}$/.test(inv)) inv = '';
  var vm = (q.get('vm') || '').trim();
  if (!inv || !/^[a-z0-9_]{1,40}$/.test(vm)) vm = '';
  var app = APPS[a];
  // Synthesize a clean, per-campaign GoatCounter path (never the per-user ref or invite code).
  var gcPath = '/go/r/' + (a || 'unknown') + (utmSource ? '-' + utmSource : '') + (utmCampaign ? '-' + utmCampaign : '');
  try {
    new Image().src = GC + '?p=' + encodeURIComponent(gcPath)
      + '&t=' + encodeURIComponent(document.title)
      + '&r=' + encodeURIComponent(document.referrer)
      + '&rnd=' + Math.random().toString(36).slice(2);
  } catch (e) {}

  // Play delivers only ONE value to the installed app: the referrer param,
  // so pack every attribution field (utm_*, Founding ref, invite) into it, then
  // single-encode the whole string onto the Play URL.
  function playReferrer() {
    return [
      utmSource ? 'utm_source=' + utmSource : '',
      utmMedium ? 'utm_medium=' + utmMedium : '',
      utmCampaign ? 'utm_campaign=' + utmCampaign : '',
      utmTerm ? 'utm_term=' + utmTerm : '',
      utmContent ? 'utm_content=' + utmContent : '',
      refNum ? 'ref=' + refNum : '',
      inv ? 'inv=' + inv : '',
      vm ? 'vm=' + vm : ''
    ].filter(Boolean).join('&');
  }
  // Apple campaign token: a single value, <=40 chars; it cannot carry the ref.
  function appleCt() {
    return (utmSource ? utmSource + '_' + utmCampaign : utmCampaign).slice(0, 40);
  }
  var WEB = null, PLAY = null, APPSTORE = null;
  if (app) {
    var refStr = playReferrer();
    if (app.web) {
      var webTarget = new URL(app.web);
      if (utmSource) webTarget.searchParams.set('utm_source', utmSource);
      if (utmMedium) webTarget.searchParams.set('utm_medium', utmMedium);
      if (utmCampaign) webTarget.searchParams.set('utm_campaign', utmCampaign);
      if (utmTerm) webTarget.searchParams.set('utm_term', utmTerm);
      if (utmContent) webTarget.searchParams.set('utm_content', utmContent);
      if (refNum) webTarget.searchParams.set('ref', refNum);
      WEB = webTarget.toString();
    }
    PLAY = app.android
      ? 'https://play.google.com/store/apps/details?id=' + app.android
          + (refStr ? '&referrer=' + encodeURIComponent(refStr) : '')
      : null;
    APPSTORE = app.ios
      ? 'https://apps.apple.com/app/id' + app.ios
          + (utmCampaign
              ? (app.pt
                  ? '?pt=' + encodeURIComponent(app.pt) + '&ct=' + encodeURIComponent(appleCt()) + '&mt=8'
                  : '?ct=' + encodeURIComponent(appleCt()))
              : '')
      : null;
  }
  var ua = navigator.userAgent || '';
  var isIOS = /iPad|iPhone|iPod/.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var isAndroid = /Android/.test(ua);
  var target = null;
  if (app) {
    if (WEB) target = WEB;
    else if (isAndroid) target = PLAY;
    else if (isIOS && APPSTORE) target = APPSTORE;
  }
  // Count one open for this invite code. No cookie or visitor ID, and the
  // redirect never waits for it. Off until inviteApi is set in link-config.json.
  var INVITE_API = ${jsLit(config.inviteApi || '')};
  if (INVITE_API && inv && navigator.sendBeacon) {
    try {
      var open = { code: inv, platform: isAndroid ? 'android' : isIOS ? 'ios' : 'other' };
      if (/^[a-z0-9_]{1,40}$/.test(utmCampaign)) open.moment = utmCampaign;
      if (vm) open.message = vm;
      navigator.sendBeacon(INVITE_API + '/v1/open', JSON.stringify(open));
    } catch (e) {}
  }
  // The App Store passes nothing to a new install, so an invited iPhone friend
  // gets one button that also copies the invite, instead of an instant redirect.
  var iosInvite = !!(INVITE_API && inv && isIOS && APPSTORE && target === APPSTORE && a === 'folio');
  if (target && !iosInvite) { setTimeout(function () { location.replace(target); }, 120); return; }

  // Desktop / iOS-no-build / unknown app → render the landing.
  // Anchors are built with DOM APIs (not innerHTML) so reflected query params
  // can never inject markup, regardless of encoding.
  function storeLink(href, label) {
    var el = document.createElement('a');
    el.className = 'store';
    el.href = href;
    el.textContent = label;
    return el;
  }
  // The page an invited iPhone friend sees before the App Store.
  function showInvite() {
    var all = ${jsLit(defApp === 'folio' ? inviteCopy : { en: inviteCopy.en })};
    var want = (navigator.languages || [navigator.language || 'en']);
    var lang = 'en';
    for (var i = 0; i < want.length; i++) {
      var tag = String(want[i] || '').toLowerCase();
      var hant = /^zh-(hant|tw|hk|mo)/.test(tag);
      var base = hant ? 'zh_Hant' : tag.split('-')[0];
      if (all[base]) { lang = base; break; }
    }
    var t = all[lang];
    document.documentElement.setAttribute('lang', lang.replace('_', '-'));
    if (lang === 'ar') document.documentElement.setAttribute('dir', 'rtl');
    document.title = 'Zolio';
    var page = document.getElementById('invite');
    function add(parent, tag, cls, text) {
      var el = document.createElement(tag);
      if (cls) el.className = cls;
      if (text) el.textContent = text;
      parent.appendChild(el);
      return el;
    }
    add(page, 'p', 'eyebrow', t.top);
    var h = add(page, 'h1', '');
    // Our own words only; the pieces go in as text, never as markup.
    var parts = t.title.split(/<\\/?em>/);
    add(h, 'span', '', parts[0]); add(h, 'em', '', parts[1] || ''); add(h, 'span', '', parts[2] || '');
    var card = add(page, 'div', 'card');
    add(card, 'p', 'hand', t.prompt);
    add(page, 'p', 'body', t.body);
    var get = storeLink(APPSTORE, t.button);
    var invite = ${jsLit(baseUrl)} + '/go/folio?' + (utmCampaign ? 'c=' + encodeURIComponent(utmCampaign) + '&' : '')
      + 'inv=' + inv + (vm ? '&vm=' + vm : '');
    get.addEventListener('click', function () {
      copyInvite(invite);
      if (INVITE_API && navigator.sendBeacon) {
        try { navigator.sendBeacon(INVITE_API + '/v1/open', JSON.stringify({ code: inv, platform: 'ios', action: 'get' })); } catch (e) {}
      }
    });
    page.appendChild(get);
    add(page, 'p', 'small', t.paste);
    if (${jsLit(config.inviteRewards === true)}) add(page, 'p', 'small', t.plus);
    var code = add(page, 'p', 'small', t.code + ' ');
    add(code, 'b', '', inv);
    page.style.display = 'flex';
  }
  // Copies the invite with a private mark beside it. Zolio can see that mark
  // without reading the clipboard, so its Paste card only shows for invites.
  function copyInvite(invite) {
    var marked = false;
    function onCopy(e) {
      try {
        e.clipboardData.setData('text/plain', invite);
        e.clipboardData.setData('text/html', '<a href="' + invite.replace(/&/g, '&amp;') + '">Zolio</a>');
        e.clipboardData.setData('application/x-zolio-invite', '1');
        e.preventDefault();
        marked = true;
      } catch (err) {}
    }
    document.addEventListener('copy', onCopy);
    try { document.execCommand('copy'); } catch (e) {}
    document.removeEventListener('copy', onCopy);
    if (!marked) { try { navigator.clipboard.writeText(invite).catch(function () {}); } catch (e) {} }
  }
  document.addEventListener('DOMContentLoaded', function () {
    var wrap = document.getElementById('landing');
    var buttons = document.getElementById('buttons');
    if (!app) {
      document.getElementById('name').textContent = 'App not found';
      document.getElementById('tag').textContent = 'Check the link and try again.';
      buttons.appendChild(storeLink('https://purposelabstudio.com/apps/', 'See all apps'));
      wrap.style.display = 'flex';
      return;
    }
    document.documentElement.style.setProperty('--accent', app.accent || '#A08560');
    var icon = document.getElementById('icon');
    icon.src = app.icon; icon.alt = app.name + ' icon';
    document.getElementById('name').textContent = app.name;
    document.getElementById('tag').textContent = app.tagline;
    if (iosInvite) { showInvite(); return; }
    if (WEB) buttons.appendChild(storeLink(WEB, app.webLabel || ('Open ' + app.name)));
    if (PLAY) buttons.appendChild(storeLink(PLAY, 'Get it on Google Play'));
    if (APPSTORE) buttons.appendChild(storeLink(APPSTORE, 'Download on the App Store'));
    wrap.style.display = 'flex';
  });
})();
</script>
<style>
  :root { --accent: #A08560; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #FAF6F0; color: #2D2A26; min-height: 100vh;
    display: flex; align-items: center; justify-content: center; padding: 24px; }
  a { color: var(--accent); }
  #landing { display: none; flex-direction: column; align-items: center; text-align: center; gap: 14px; max-width: 360px; }
  #landing img.icon { width: 84px; height: 84px; border-radius: 20px; box-shadow: 0 6px 20px rgba(45,42,38,.16); }
  #landing h1 { font-size: 22px; font-weight: 700; }
  #landing p.tag { color: #6E685E; font-size: 15px; }
  .store { display: inline-block; width: 100%; min-height: 44px; padding: 12px 18px; border-radius: 12px;
    background: var(--accent); color: #fff; text-decoration: none; font-weight: 600; font-size: 15px; }
  .store + .store { background: #2D2A26; margin-top: 10px; }
  #buttons { display: flex; flex-direction: column; width: 100%; margin-top: 4px; }
  @font-face { font-family: "Playfair Display"; src: url("/assets/fonts/playfair-400.woff2") format("woff2"); font-display: swap; }
  @font-face { font-family: Caveat; src: url("/assets/fonts/caveat-400.woff2") format("woff2"); font-display: swap; }
  #invite { display: none; flex-direction: column; align-items: center; text-align: center; width: 100%; max-width: 360px; color: #33382E; }
  #invite .eyebrow { color: #7A5A26; font-size: 12px; font-weight: 700; letter-spacing: .2em; text-transform: uppercase; }
  #invite .eyebrow:lang(ar), #invite .eyebrow:lang(hi), #invite .eyebrow:lang(mr), #invite .eyebrow:lang(gu), #invite .eyebrow:lang(bn), #invite .eyebrow:lang(ta), #invite .eyebrow:lang(te) { letter-spacing: 0; font-size: 14px; }
  #invite h1 { font: 400 32px/1.25 "Playfair Display", Georgia, serif; margin: 12px 0 26px; text-wrap: balance; }
  #invite h1 em { color: #7A5A26; font-style: italic; }
  #invite .card { position: relative; width: 100%; min-height: 104px; padding: 26px 22px; border-radius: 18px; background: #FFFEFA; border: 1px solid #DED8CA; box-shadow: 0 12px 30px rgba(45,42,38,.11); text-align: start; }
  #invite .card::after { content: ""; position: absolute; left: 16px; right: 16px; bottom: -9px; height: 9px; border-radius: 0 0 16px 16px; background: #F3EEE1; border: 1px solid #DED8CA; border-top: 0; }
  #invite .hand { font: 400 26px/1.3 Caveat, "Segoe Print", cursive; }
  #invite .body { margin: 34px 0 26px; color: #5F5D50; font-size: 16px; line-height: 1.5; }
  #invite .store { background: #546945; min-height: 54px; padding: 16px 18px; border-radius: 15px; font-size: 16px; }
  #invite .small { color: #5F5D50; font-size: 14px; line-height: 1.5; margin-top: 12px; }
  #invite .small b { white-space: nowrap; user-select: all; -webkit-user-select: all; }
</style>
</head>
<body>
  <main id="landing">
    <img class="icon" id="icon" src="" alt="">
    <h1 id="name"></h1>
    <p class="tag" id="tag"></p>
    <div id="buttons"></div>
  </main>
  <main id="invite"></main>
</body>
</html>
`;
}

// ---- registry page ---------------------------------------------------------

function registryPage(rows) {
  const appBlocks = Object.keys(apps).map((appKey) => {
    const app = apps[appKey];
    const items = rows.filter((r) => r.appKey === appKey).map((r) => `
      <tr>
        <td>${esc(r.label)}</td>
        <td><code>${esc(r.shortUrl)}</code></td>
        <td><button class="copy" data-url="${esc(r.shortUrl)}">Copy</button></td>
      </tr>`).join('');
    return `
    <section>
      <h2>${esc(app.name)}${app.web ? ' <small>(web)</small>' : app.ios ? '' : ' <small>(Android only)</small>'}</h2>
      <table>
        <thead><tr><th>Placement</th><th>Short link</th><th></th></tr></thead>
        <tbody>${items}</tbody>
      </table>
    </section>`;
  }).join('');

  // Data the client-side builder needs (store ids + presets).
  const data = { baseUrl, apps: {}, placements };
  for (const k of Object.keys(apps)) {
    data.apps[k] = { name: apps[k].name, android: apps[k].android, ios: apps[k].ios, web: apps[k].web || null };
  }

  const appOptions = Object.keys(apps)
    .map((k) => `<option value="${esc(k)}">${esc(apps[k].name)}</option>`).join('');
  const presetOptions = Object.keys(placements)
    .map((k) => `<option value="${esc(k)}">${esc(placements[k].label)}</option>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Share links - PurposeLab</title>
<!-- Privacy-friendly analytics (GoatCounter, no cookies) -->
<script data-goatcounter="${esc(goatcounter)}" async src="//gc.zgo.at/count.js"></script>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    max-width: 760px; margin: 40px auto; padding: 0 20px; color: #2D2A26; background: #FAF6F0; }
  h1 { font-size: 24px; }
  p.lead { color: #6E685E; margin: 8px 0 24px; }
  section { margin: 28px 0; }
  h2 { font-size: 18px; margin-bottom: 8px; }
  h2 small { color: #A89F92; font-weight: 400; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #E8E2D8; vertical-align: middle; }
  code { background: #F0EAE0; padding: 2px 6px; border-radius: 5px; font-size: 13px; word-break: break-all; }
  button.copy { border: 1px solid #C9BFB0; background: #fff; border-radius: 8px; padding: 5px 12px; cursor: pointer; font-size: 13px; white-space: nowrap; }
  button.copy:hover { background: #F0EAE0; }
  .builder { background: #fff; border: 1px solid #E8E2D8; border-radius: 14px; padding: 20px; }
  .builder .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 16px; margin: 4px 0 18px; }
  .builder label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: #6E685E; }
  .builder select, .builder input { padding: 8px 10px; border: 1px solid #C9BFB0; border-radius: 8px; font-size: 14px; background: #FAF6F0; }
  .builder .full { grid-column: 1 / -1; }
  .out-row { display: flex; align-items: center; gap: 10px; padding: 8px 0; border-top: 1px solid #F0EAE0; }
  .out-row .lbl { width: 130px; flex: none; font-size: 12px; color: #A89F92; }
  .out-row code { flex: 1; }
  @media (max-width: 560px) { .builder .grid { grid-template-columns: 1fr; } .out-row { flex-wrap: wrap; } .out-row .lbl { width: 100%; } }
</style>
</head>
<body>
  <h1>Share links</h1>
  <p class="lead">Paste one of these when sharing an app. Clicks show up in
    GoatCounter by placement (real-time); installs show up in Play Console /
    App Store Connect by campaign. Regenerate with
    <code>node tools/build-links.mjs</code>.</p>

  <section class="builder">
    <h2>Build a custom tracking link</h2>
    <p class="lead" style="margin:4px 0 14px">Pick an app, then choose a ready-made
      placement or type your own source / medium / campaign. Copy the tracking link
      and paste it anywhere. Store apps smart-redirect by device; web products open
      their current web experience. Every route logs the campaign in GoatCounter.</p>
    <div class="grid">
      <label>App
        <select id="b-app">${appOptions}</select>
      </label>
      <label>Placement preset
        <select id="b-preset"><option value=""> - custom - </option>${presetOptions}</select>
      </label>
      <label>Source <span style="color:#C0B6A6">utm_source</span>
        <input id="b-source" placeholder="linkedin" autocomplete="off">
      </label>
      <label>Medium <span style="color:#C0B6A6">utm_medium</span>
        <input id="b-medium" placeholder="social" autocomplete="off">
      </label>
      <label>Campaign <span style="color:#C0B6A6">utm_campaign / ct</span>
        <input id="b-campaign" placeholder="launch_july" autocomplete="off">
      </label>
      <label>Founding ref # <span style="color:#C0B6A6">ref · optional</span>
        <input id="b-ref" placeholder="42" inputmode="numeric" autocomplete="off">
      </label>
    </div>
    <div id="b-out">
      <div class="out-row"><span class="lbl">Tracking link</span><code id="o-short"></code><button class="copy" data-src="o-short">Copy</button></div>
      <div class="out-row" id="o-web-row"><span class="lbl">Web destination</span><code id="o-web"></code><button class="copy" data-src="o-web">Copy</button></div>
      <div class="out-row" id="o-play-row"><span class="lbl">Play Store (raw)</span><code id="o-play"></code><button class="copy" data-src="o-play">Copy</button></div>
      <div class="out-row" id="o-ios-row"><span class="lbl">App Store (raw)</span><code id="o-ios"></code><button class="copy" data-src="o-ios">Copy</button></div>
    </div>
  </section>

  ${appBlocks}

  <script>
    var DATA = ${jsLit(data)};
    var $ = function (id) { return document.getElementById(id); };
    var enc = encodeURIComponent;

    function buildReferrer(s, m, c, ref) {
      return [s ? 'utm_source=' + s : '', m ? 'utm_medium=' + m : '', c ? 'utm_campaign=' + c : '', ref ? 'ref=' + ref : '']
        .filter(Boolean).join('&');
    }
    function recompute() {
      var a = $('b-app').value;
      var preset = $('b-preset').value;
      var s = $('b-source').value.trim();
      var m = $('b-medium').value.trim();
      var c = $('b-campaign').value.trim();
      var ref = ($('b-ref').value.match(/[0-9]+/) || [''])[0];  // Founding number, digits only
      var app = DATA.apps[a];

      var short;
      if (preset && !ref) {
        short = DATA.baseUrl + '/go/' + a + '-' + preset;   // clean static link
      } else {
        var qp = ['a=' + enc(a)];
        if (s) qp.push('utm_source=' + enc(s));
        if (m) qp.push('utm_medium=' + enc(m));
        if (c) qp.push('utm_campaign=' + enc(c));
        if (ref) qp.push('ref=' + enc(ref));
        short = DATA.baseUrl + '/go/r?' + qp.join('&');
      }
      var referrer = buildReferrer(s, m, c, ref);
      var play = app.android
        ? 'https://play.google.com/store/apps/details?id=' + app.android
            + (referrer ? '&referrer=' + enc(referrer) : '')
        : '';
      var web = '';
      if (app.web) {
        var webTarget = new URL(app.web);
        if (s) webTarget.searchParams.set('utm_source', s);
        if (m) webTarget.searchParams.set('utm_medium', m);
        if (c) webTarget.searchParams.set('utm_campaign', c);
        if (ref) webTarget.searchParams.set('ref', ref);
        web = webTarget.toString();
      }
      $('o-short').textContent = short;
      $('o-web-row').style.display = web ? '' : 'none';
      $('o-web').textContent = web;
      $('o-play-row').style.display = play ? '' : 'none';
      $('o-play').textContent = play;
      if (app.ios) {
        $('o-ios-row').style.display = '';
        var ct = (s ? s + '_' + c : c).slice(0, 40);
        $('o-ios').textContent = 'https://apps.apple.com/app/id' + app.ios + (c ? '?ct=' + enc(ct) : '');
      } else {
        $('o-ios-row').style.display = 'none';
      }
    }
    // Selecting a preset fills the fields from config; picking "custom" clears them.
    $('b-preset').addEventListener('change', function () {
      var p = DATA.placements[this.value];
      if (p) { $('b-source').value = p.utm_source || ''; $('b-medium').value = p.utm_medium || ''; $('b-campaign').value = p.utm_campaign || ''; }
      recompute();
    });
    // Typing a custom value means it is no longer the chosen preset.
    ['b-source', 'b-medium', 'b-campaign'].forEach(function (id) {
      $(id).addEventListener('input', function () { $('b-preset').value = ''; recompute(); });
    });
    $('b-ref').addEventListener('input', recompute);
    $('b-app').addEventListener('change', recompute);

    document.querySelectorAll('button.copy').forEach(function (b) {
      b.addEventListener('click', function () {
        var text = b.dataset.url || ($(b.dataset.src) && $(b.dataset.src).textContent) || '';
        if (!text) return;
        navigator.clipboard.writeText(text).then(function () {
          var t = b.textContent; b.textContent = 'Copied'; setTimeout(function () { b.textContent = t; }, 1200);
        });
      });
    });
    recompute();
  </script>
</body>
</html>
`;
}

// ---- registry doc (docs/link-registry.md) ----------------------------------

/** Human-readable ledger of every generated link: the link, what it is for, and
 *  who is holding it. Generated from link-config.json so it can never drift
 *  from the links that actually exist. */
function registryDoc(rows) {
  const md = (s) => String(s ?? '').replace(/\|/g, '\\|');
  const short = (u) => u.replace(/^https?:\/\//, '');
  const individuals = rows.filter((r) => r.kind === 'individual');
  const channels = rows.filter((r) => r.kind === 'placement');
  const assigned = individuals.filter((r) => r.entry.assignedTo);

  const peopleTable = (medium, verb) => {
    const list = individuals.filter((r) => r.p.utm_medium === medium);
    if (!list.length) return '_None yet._\n';
    return [
      '| Link | Purpose | Given to | On | Notes |',
      '| --- | --- | --- | --- | --- |',
      ...list.map((r) => [
        `\`${md(short(r.shortUrl))}\``,
        `${md(apps[r.appKey].name)} · ${md(r.p.utm_source)} ${verb} · ${md(r.entry.label || r.p.utm_campaign)}`,
        r.entry.assignedTo ? `**${md(r.entry.assignedTo)}**` : '_free_',
        md(r.entry.assignedOn || ' - '),
        md(r.entry.notes || ''),
      ].join(' | ')).map((row) => `| ${row} |`),
      '',
    ].join('\n');
  };

  const channelTables = Object.keys(apps).map((appKey) => [
    `### ${apps[appKey].name}`,
    '',
    '| Link | Purpose |',
    '| --- | --- |',
    ...channels.filter((r) => r.appKey === appKey)
      .map((r) => `| \`${md(short(r.shortUrl))}\` | ${md(r.p.label)} |`),
    '',
  ].join('\n')).join('\n');

  return `<!-- GENERATED FILE - DO NOT EDIT BY HAND.
     Source of truth: tools/link-config.json
     Regenerate:      node tools/build-links.mjs && npm test
-->

# Link registry

Every trackable short link, what it is for, and who has it.
${rows.length} links · ${individuals.length} held by people (${assigned.length} given out,
${individuals.length - assigned.length} free) · ${channels.length} for our own channels.
Generated ${new Date().toISOString().slice(0, 10)}.

Store links device-detect: Android → Play Store, iPhone → App Store, desktop →
a landing page with both buttons and a QR code. Web products keep the same
public short URLs and open their current web experience with UTM attribution.

## Links given to friends

${peopleTable('friend', 'friend')}
## Links given to creators

${peopleTable('creator', 'collab')}
## Links for our own channels

${channelTables}
## Ad-hoc links

| Link | Purpose |
| --- | --- |
| \`${short(baseUrl)}/go/r?a=<app>&utm_source=…&utm_campaign=…\` | Build any one-off tracked link without adding it to the config. |
${Object.keys(apps).map((k) => `| \`${short(baseUrl)}/go/${k}?c=<campaign>\` | Short endpoint used by ${apps[k].name}'s own in-app share buttons. |`).join('\n')}

## Updating this file

**Do not edit this file.** Edit [\`tools/link-config.json\`](../tools/link-config.json),
then run \`node tools/build-links.mjs && npm test\` and commit.

To record who got a link, add three fields to the entry whose key matches the
last word of the link (\`.../go/folio-quiet\` → the \`"quiet"\` entry):

\`\`\`json
"quiet": {
  "label": "Friend slot 1",
  "assignedTo": "@handle",
  "assignedOn": "2026-08-03",
  "notes": "put it in her story",
  "medium": "friend",
  "promos": [{ "app": "folio", "platform": "instagram", "slug": "quiet" }]
}
\`\`\`

- \`assignedTo\` / \`assignedOn\` / \`notes\` are free text, safe to change anytime.
- **Never rename a key or slug once the link has been shared** - the key is the
  \`utm_campaign\`, so renaming orphans every install already credited to it.
- To retire a link, leave the entry and write \`"retired"\` in \`notes\`. Deleting it
  deletes the page, and anyone holding the old URL gets a 404.
- A new slug must be a word not already used; the build fails on a collision.

## Reading the numbers

| Question | Where | Reliable? |
| --- | --- | --- |
| How many people tapped this link? | GoatCounter → path \`/go/<app>-<slug>\` | Yes, per link, realtime |
| How many Android installs did it cause? | Play Console → Acquisition reports → filter by campaign | Yes, per link |
| How many iPhone installs did it cause? | App Store Connect → Analytics → Acquisition → Campaigns | Only past ~5 installs per campaign, and the \`ct\` must be registered in ASC first |
| Did **one specific person** install? | - | No. Store installs carry no identity. The honest proxy is "clicked, but no install shows on that campaign." |

Groups roll up by \`utm_medium\`: \`friend\`, \`creator\`, and \`social\` (our own posts)
are three separate buckets in Play Console and GA.

A person's name never appears in a URL - a link with someone's name in it reads
like a tracker and gets fewer taps. The names live only in this file.
`;
}

// ---- build -----------------------------------------------------------------

function build() {
  const qrEncode = makeQrEncoder();
  const qrAvailable = qrEncode('probe') !== null;

  // Clean previously generated pages (but keep nothing else - /go/ is generated).
  if (existsSync(OUT_DIR)) {
    for (const entry of readdirSync(OUT_DIR)) {
      rmSync(join(OUT_DIR, entry), { recursive: true, force: true });
    }
  }
  mkdirSync(OUT_DIR, { recursive: true });

  const rows = [];
  for (const appKey of Object.keys(apps)) {
    const app = apps[appKey];
    for (const code of Object.keys(placements)) {
      const p = placements[code];
      const slug = `${appKey}-${code}`;
      const shortUrl = `${baseUrl}/go/${slug}`;
      const qrSvg = qrAvailable ? qrEncode(shortUrl) : null;
      const html = redirectPage({ app, appKey, code, p, shortUrl, qrSvg });
      const dir = join(OUT_DIR, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'index.html'), html);
      rows.push({ appKey, code, shortUrl, label: p.label, kind: 'placement', p });
    }
  }

  // Creator links: one page per creator × platform at /go/<app>-<slug> (no
  // cartesian). Same page template + tracking as placements.
  for (const promo of creatorPromos()) {
    const { appKey, code, p, entry } = promo;
    const app = apps[appKey];
    const slug = `${appKey}-${code}`;
    const shortUrl = `${baseUrl}/go/${slug}`;
    const qrSvg = qrAvailable ? qrEncode(shortUrl) : null;
    const html = redirectPage({ app, appKey, code, p, shortUrl, qrSvg });
    const dir = join(OUT_DIR, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), html);
    rows.push({ appKey, code, shortUrl, label: p.label, kind: 'individual', p, entry });
  }

  writeFileSync(join(OUT_DIR, 'index.html'), registryPage(rows));
  mkdirSync(join(ROOT, 'docs'), { recursive: true });
  writeFileSync(join(ROOT, 'docs', 'link-registry.md'), registryDoc(rows));

  // Dynamic param-driven redirector for ad-hoc custom links (/go/r/).
  mkdirSync(join(OUT_DIR, 'r'), { recursive: true });
  writeFileSync(join(OUT_DIR, 'r', 'index.html'), redirectorPage());

  // Per-app minimal share endpoints (/go/<app>): app fixed in the path, with
  // utm_source=share & utm_medium=referral defaulted, so in-app share links stay
  // short - e.g. /go/folio?c=founding&ref=40. These unfurl the app's own card.
  for (const appKey of Object.keys(apps)) {
    mkdirSync(join(OUT_DIR, appKey), { recursive: true });
    writeFileSync(join(OUT_DIR, appKey, 'index.html'),
      redirectorPage({ defApp: appKey, defSource: 'share', defMedium: 'referral' }));
  }

  console.log(`Generated ${rows.length} redirect pages + registry + /go/r/ + ${Object.keys(apps).length} per-app share endpoints at /go/`);
  console.log(`QR codes: ${qrAvailable ? 'inlined (qrencode found)' : 'omitted (install qrencode to enable)'}`);
}

build();
