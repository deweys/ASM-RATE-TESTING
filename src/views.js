import crypto from 'node:crypto';
import { env } from './config.js';
import { html } from './http.js';

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const money = (n) => '$' + Number(n).toFixed(2);

export function layout({ title, body, user, cartCount = 0 }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | ${esc(env.siteName)}</title>
<link rel="stylesheet" href="/static/site.css">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
</head>
<body>
<header class="top">
  <a class="brand" href="/">🍖 ${esc(env.siteName)}</a>
  <form class="search" action="/search" method="get" role="search">
    <input name="q" id="q" placeholder="Search hams…" autocomplete="off" aria-label="Search">
    <ul id="suggest" class="suggest" hidden></ul>
  </form>
  <nav>
    <a href="/products">Shop</a>
    <a href="/about">About</a>
    <a href="/contact">Contact</a>
    <a href="/cart">Cart${cartCount ? ` (${cartCount})` : ''}</a>
    ${user ? `<a href="/account">${esc(user)}</a>` : '<a href="/login">Sign in</a>'}
  </nav>
</header>
<main>
${body}
</main>
<footer>
  <p>© 2026 ${esc(env.siteName)} · Summerville, SC · <a href="/shipping">Shipping</a> · <a href="/forgot-password">Forgot password</a></p>
</footer>
<script src="/static/app.js" defer></script>
</body>
</html>`;
}

export const SITE_CSS = `
:root{--bg:#fbf7f2;--fg:#2b211c;--muted:#7a6a60;--card:#fff;--line:#eadfd4;--accent:#b5452c;--accent-2:#8a2f1c}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
a{color:var(--accent-2)}main{max-width:1080px;margin:0 auto;padding:24px 20px 60px}
.top{display:flex;gap:20px;align-items:center;flex-wrap:wrap;padding:14px 24px;background:#2b211c;color:#fff}
.top a{color:#fbe9dd;text-decoration:none}.top nav{display:flex;gap:16px;margin-left:auto}
.brand{font-weight:700;font-size:1.15rem}.search{position:relative;flex:1;max-width:360px}
.search input{width:100%;padding:8px 12px;border-radius:8px;border:0}
.suggest{position:absolute;z-index:5;left:0;right:0;margin:4px 0 0;padding:4px 0;list-style:none;background:#fff;border:1px solid var(--line);border-radius:8px}
.suggest a{display:block;padding:6px 12px;color:var(--fg)}
.hero{padding:48px 32px;border-radius:16px;background:linear-gradient(135deg,#b5452c,#e0894f);color:#fff;margin-bottom:32px}
.hero h1{margin:0 0 8px;font-size:2.2rem}.btn,button{display:inline-block;background:var(--accent);color:#fff;border:0;border-radius:8px;padding:9px 16px;font:inherit;cursor:pointer;text-decoration:none}
.btn.alt{background:#fff;color:var(--accent-2)}button.link{background:none;color:var(--accent-2);padding:0}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.card h3{margin:6px 0;font-size:1.05rem}.thumb{height:110px;border-radius:8px;display:grid;place-items:center;font-size:2.6rem;background:#f4e6da}
.muted{color:var(--muted)}.price{font-weight:700}.pill{display:inline-block;padding:2px 10px;border-radius:99px;background:#f1e2d6;font-size:.85rem;margin:2px;text-decoration:none;color:var(--fg)}
.pill.on{background:var(--accent);color:#fff}
form.stack{display:grid;gap:12px;max-width:440px}label{display:grid;gap:4px;font-weight:600}
input,textarea,select{font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:#fff}
.flash{padding:10px 14px;border-radius:8px;background:#fdecea;border:1px solid #f3b8ae;margin-bottom:16px}
.flash.ok{background:#eaf6ec;border-color:#b5dcbc}table{border-collapse:collapse;width:100%}td,th{padding:8px;border-bottom:1px solid var(--line);text-align:left}
.pager{display:flex;gap:8px;margin-top:24px;flex-wrap:wrap}.hp{position:absolute;left:-9999px}
footer{text-align:center;color:var(--muted);padding:24px;border-top:1px solid var(--line)}
`;

export const SITE_JS = `
(function(){
  var q=document.getElementById('q'),box=document.getElementById('suggest'),t;
  if(!q||!box)return;
  q.addEventListener('input',function(){
    clearTimeout(t);var v=q.value.trim();
    if(v.length<2){box.hidden=true;return;}
    t=setTimeout(function(){
      fetch('/search/suggest?q='+encodeURIComponent(v)).then(function(r){return r.ok?r.json():[]}).then(function(items){
        box.innerHTML='';
        (items||[]).forEach(function(it){var li=document.createElement('li'),a=document.createElement('a');a.href='/products/'+it.slug;a.textContent=it.name;li.appendChild(a);box.appendChild(li);});
        box.hidden=!items||!items.length;
      }).catch(function(){box.hidden=true;});
    },150);
  });
  document.addEventListener('click',function(e){if(!box.contains(e.target)&&e.target!==q)box.hidden=true;});
})();
`;

export const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><text y="52" font-size="52">🍖</text></svg>`;

// Responses for throttled requests. Deliberately generic (not imitating a specific vendor).
export const throttlePages = {
  rateLimited(retryAfter) {
    return html(
      `<!doctype html><html><head><title>429 Too Many Requests</title></head><body style="font-family:sans-serif;padding:40px">
<h1>Too Many Requests</h1><p>You have sent too many requests in a given amount of time. Please retry after ${Number(retryAfter)} second(s).</p></body></html>`,
      429,
      { 'Cache-Control': 'no-store' },
    );
  },
  blocked(status) {
    const ref = crypto.randomBytes(6).toString('hex');
    return html(
      `<!doctype html><html><head><title>Access Denied</title></head><body style="font-family:sans-serif;padding:40px;max-width:640px">
<h1>Access Denied</h1><p>Your request was blocked by the site's security policy.</p>
<p>If you believe this is an error, contact the site owner and include reference <code>${ref}</code>.</p></body></html>`,
      status,
      { 'Cache-Control': 'no-store' },
    );
  },
  soft(mode) {
    if (mode === 'empty') return html('', 200, { 'Cache-Control': 'no-store' });
    if (mode === 'degraded') {
      return html(
        layout({
          title: 'Temporarily unavailable',
          body: '<h1>We\'re a little busy</h1><p class="muted">This content is temporarily unavailable. Please try again shortly.</p>',
        }),
      );
    }
    const token = crypto.randomBytes(12).toString('hex');
    return html(`<!doctype html><html><head><title>Just a moment…</title><meta name="robots" content="noindex"></head>
<body style="font-family:sans-serif;display:grid;place-items:center;min-height:90vh;background:#f6f6f6">
<div style="text-align:center;max-width:420px"><h1>Checking your browser…</h1>
<p>This process is automatic. Please enable JavaScript and cookies.</p>
<form method="post" action="/__challenge"><input type="hidden" name="t" value="${token}">
<label><input type="checkbox" name="human" required> I am human</label><br><br><button>Continue</button></form></div></body></html>`);
  },
};
