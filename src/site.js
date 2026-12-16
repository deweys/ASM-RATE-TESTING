import crypto from 'node:crypto';
import { env } from './config.js';
import { state } from './state.js';
import { html, text, json, redirect, cookie } from './http.js';
import { esc, money, layout, SITE_CSS, SITE_JS, FAVICON } from './views.js';
import { products, bySlug, byId, categories } from './catalog.js';
import * as decoys from './decoys.js';

// ---------- sessions (in memory) ----------
const sessions = new Map();
const SESSION_TTL = 2 * 3600e3;
const SESSION_CAP = 50000;

function getSession(ctx, create = false) {
  const sid = ctx.cookies.fh_sid;
  let s = sid ? sessions.get(sid) : null;
  if (s) {
    s.seen = Date.now();
    return s;
  }
  if (!create) return null;
  if (sessions.size >= SESSION_CAP) sessions.delete(sessions.keys().next().value);
  s = newSession();
  sessions.set(s.id, s);
  ctx.setCookies.push(cookie('fh_sid', s.id, { secure: ctx.https }));
  return s;
}
function newSession() {
  return { id: crypto.randomBytes(16).toString('hex'), user: null, cart: new Map(), csrf: crypto.randomBytes(16).toString('hex'), seen: Date.now() };
}
setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL;
  for (const [k, s] of sessions) if (s.seen < cutoff) sessions.delete(k);
}, 300e3).unref();

const csrfField = (s) => `<input type="hidden" name="csrf" value="${esc(s.csrf)}">`;
const csrfOk = (ctx, s) => s && typeof ctx.body.csrf === 'string' && ctx.body.csrf === s.csrf;

// ---------- app state ----------
const loginFailures = new Map(); // username -> [timestamps]
const contacts = [];
const userReviews = new Map(); // product id -> [{author, stars, text, date}]

function page(ctx, title, body, status = 200, tag = null) {
  const s = getSession(ctx);
  let cartCount = 0;
  if (s) for (const q of s.cart.values()) cartCount += q;
  const out = html(layout({ title, body, user: s?.user, cartCount }), status);
  if (tag) out.tag = tag;
  return out;
}

const productCard = (p) => `
<div class="card">
  <a href="/products/${p.slug}" style="text-decoration:none;color:inherit">
    <div class="thumb">${p.category === 'gear' ? '🔪' : p.category === 'pantry' ? '🫙' : p.category === 'gifts' ? '🎁' : '🍖'}</div>
    <h3>${esc(p.name)}</h3>
  </a>
  <div class="muted">${esc(categories[p.category])}${p.weight ? ' · ' + p.weight : ''}</div>
  <div class="price">${money(p.price)} <span class="muted">★ ${p.rating}</span></div>
</div>`;

// ---------- routes ----------
function home(ctx) {
  const featured = products.filter((_, i) => i % 9 === 0).slice(0, 6);
  return page(
    ctx,
    'Smoked, cured & shipped',
    `<section class="hero">
  <h1>Hams worth forcing on your friends.</h1>
  <p>Small-batch smoked and cured pork from the South Carolina Lowcountry.</p>
  <a class="btn alt" href="/products">Shop the smokehouse</a>
</section>
<h2>Featured</h2>
<div class="grid">${featured.map(productCard).join('')}</div>
<h2>Shop by category</h2>
<p>${Object.entries(categories).map(([k, v]) => `<a class="pill" href="/products?category=${k}">${esc(v)}</a>`).join(' ')}</p>`,
  );
}

function productList(ctx) {
  const q = ctx.query;
  const cat = Object.hasOwn(categories, q.get('category') || '') ? q.get('category') : '';
  const sort = q.get('sort') || 'featured';
  let list = cat ? products.filter((p) => p.category === cat) : products.slice();
  if (sort === 'price-asc') list.sort((a, b) => a.price - b.price);
  else if (sort === 'price-desc') list.sort((a, b) => b.price - a.price);
  else if (sort === 'rating') list.sort((a, b) => b.rating - a.rating);
  else if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
  const per = 12;
  const pages = Math.max(1, Math.ceil(list.length / per));
  const pg = Math.min(pages, Math.max(1, parseInt(q.get('page'), 10) || 1));
  const qs = (over) => {
    const p = new URLSearchParams({ ...(cat && { category: cat }), ...(sort !== 'featured' && { sort }), ...over });
    const s = p.toString();
    return '/products' + (s ? '?' + s : '');
  };
  return page(
    ctx,
    cat ? categories[cat] : 'All products',
    `<h1>${esc(cat ? categories[cat] : 'All products')}</h1>
<p><a class="pill${cat ? '' : ' on'}" href="/products">All</a>${Object.entries(categories)
      .map(([k, v]) => `<a class="pill${k === cat ? ' on' : ''}" href="/products?category=${k}">${esc(v)}</a>`)
      .join('')}</p>
<form method="get" action="/products">${cat ? `<input type="hidden" name="category" value="${cat}">` : ''}
  <label style="display:inline-flex;gap:8px;align-items:center">Sort
  <select name="sort" onchange="this.form.submit()">
    ${['featured', 'price-asc', 'price-desc', 'rating', 'name'].map((o) => `<option${o === sort ? ' selected' : ''}>${o}</option>`).join('')}
  </select></label><noscript><button>Go</button></noscript>
</form><br>
<div class="grid">${list.slice((pg - 1) * per, pg * per).map(productCard).join('')}</div>
<div class="pager">${Array.from({ length: pages }, (_, i) => `<a class="pill${i + 1 === pg ? ' on' : ''}" href="${esc(qs({ page: i + 1 }))}">${i + 1}</a>`).join('')}</div>`,
  );
}

function productPage(ctx, slug, flash = '') {
  const p = bySlug.get(slug);
  if (!p) return notFound(ctx);
  const s = getSession(ctx, true);
  const reviews = [...p.reviews, ...(userReviews.get(p.id) || [])];
  const related = products.filter((x) => x.category === p.category && x.id !== p.id).slice(0, 4);
  return page(
    ctx,
    p.name,
    `<p class="muted"><a href="/products?category=${p.category}">${esc(categories[p.category])}</a></p>
${flash}
<div style="display:grid;grid-template-columns:minmax(200px,320px) 1fr;gap:28px">
  <div class="thumb" style="height:260px;font-size:6rem">🍖</div>
  <div>
    <h1>${esc(p.name)}</h1>
    <p class="price" style="font-size:1.4rem">${money(p.price)}</p>
    <p>${esc(p.blurb)}</p>
    <p class="muted">SKU FH-${p.id}${p.weight ? ' · ' + p.weight : ''} · ${p.stock ? p.stock + ' in stock' : 'Backordered'}</p>
    <form method="post" action="/cart/add" style="display:flex;gap:8px">
      ${csrfField(s)}<input type="hidden" name="id" value="${p.id}">
      <input type="number" name="qty" value="1" min="1" max="20" style="width:80px" aria-label="Quantity">
      <button>Add to cart</button>
    </form>
  </div>
</div>
<h2>Reviews (${reviews.length})</h2>
${reviews.map((r) => `<div class="card" style="margin-bottom:10px"><strong>${esc(r.author)}</strong> <span class="muted">${'★'.repeat(r.stars)} · ${esc(r.date)}</span><p>${esc(r.text)}</p></div>`).join('') || '<p class="muted">No reviews yet.</p>'}
<h3>Write a review</h3>
<form class="stack" method="post" action="/products/${p.slug}/reviews">
  ${csrfField(s)}
  <label>Name <input name="author" maxlength="40" required></label>
  <label>Rating <select name="stars">${[5, 4, 3, 2, 1].map((n) => `<option>${n}</option>`).join('')}</select></label>
  <label>Review <textarea name="text" rows="3" maxlength="500" required></textarea></label>
  <button>Post review</button>
</form>
<h2>You might also like</h2>
<div class="grid">${related.map(productCard).join('')}</div>`,
  );
}

function addReview(ctx, slug) {
  const p = bySlug.get(slug);
  if (!p) return notFound(ctx);
  const s = getSession(ctx);
  if (!csrfOk(ctx, s)) return page(ctx, 'Session expired', '<h1>Session expired</h1><p>Please go back, reload, and try again.</p>', 403, 'app:csrf-fail');
  const author = String(ctx.body.author || '').trim().slice(0, 40);
  const textBody = String(ctx.body.text || '').trim().slice(0, 500);
  const stars = Math.min(5, Math.max(1, parseInt(ctx.body.stars, 10) || 5));
  if (!author || !textBody) return productPage(ctx, slug, '<div class="flash">Name and review are required.</div>');
  const list = userReviews.get(p.id) || [];
  list.push({ author, stars, text: textBody, date: new Date().toISOString().slice(0, 10) });
  if (list.length > 20) list.shift();
  userReviews.set(p.id, list);
  const out = redirect(`/products/${p.slug}#reviews`, 303);
  out.tag = 'app:review';
  return out;
}

function search(ctx) {
  const q = String(ctx.query.get('q') || '').trim().slice(0, 100);
  const needle = q.toLowerCase();
  const results = needle ? products.filter((p) => (p.name + ' ' + p.blurb + ' ' + categories[p.category]).toLowerCase().includes(needle)) : [];
  return page(
    ctx,
    q ? `Search: ${q}` : 'Search',
    `<h1>Search</h1>
<form method="get" action="/search" style="display:flex;gap:8px;max-width:480px"><input name="q" value="${esc(q)}" style="flex:1"><button>Search</button></form>
${q ? `<p class="muted">${results.length} result(s) for “${esc(q)}”</p>` : ''}
<div class="grid">${results.slice(0, 24).map(productCard).join('')}</div>`,
  );
}

function suggest(ctx) {
  const needle = String(ctx.query.get('q') || '').trim().toLowerCase().slice(0, 60);
  if (needle.length < 2) return json([]);
  return json(products.filter((p) => p.name.toLowerCase().includes(needle)).slice(0, 8).map((p) => ({ name: p.name, slug: p.slug })));
}

function cartPage(ctx, flash = '') {
  const s = getSession(ctx, true);
  const lines = [...s.cart].map(([id, qty]) => ({ p: byId.get(id), qty })).filter((l) => l.p);
  const total = lines.reduce((t, l) => t + l.p.price * l.qty, 0);
  return page(
    ctx,
    'Cart',
    `<h1>Your cart</h1>${flash}
${lines.length ? `<table><tr><th>Item</th><th>Qty</th><th>Price</th></tr>
${lines.map((l) => `<tr><td><a href="/products/${l.p.slug}">${esc(l.p.name)}</a></td><td>${l.qty}</td><td>${money(l.p.price * l.qty)}</td></tr>`).join('')}
<tr><th colspan="2">Total</th><th>${money(total)}</th></tr></table><br>
<form method="post" action="/checkout" style="display:inline">${csrfField(s)}<button>Checkout</button></form>
<form method="post" action="/cart/clear" style="display:inline;margin-left:12px">${csrfField(s)}<button class="link">Empty cart</button></form>`
    : '<p class="muted">Your cart is empty. <a href="/products">Go find a ham.</a></p>'}`,
  );
}

function cartAdd(ctx) {
  const s = getSession(ctx);
  if (!csrfOk(ctx, s)) return page(ctx, 'Session expired', '<h1>Session expired</h1><p>Please reload the product page and try again.</p>', 403, 'app:csrf-fail');
  const p = byId.get(parseInt(ctx.body.id, 10));
  if (!p) return cartPage(ctx, '<div class="flash">That product no longer exists.</div>');
  const qty = Math.min(20, Math.max(1, parseInt(ctx.body.qty, 10) || 1));
  s.cart.set(p.id, Math.min(99, (s.cart.get(p.id) || 0) + qty));
  const out = redirect('/cart', 303);
  out.tag = 'app:cart-add';
  return out;
}

function cartClear(ctx) {
  const s = getSession(ctx);
  if (!csrfOk(ctx, s)) return page(ctx, 'Session expired', '<h1>Session expired</h1>', 403, 'app:csrf-fail');
  s.cart.clear();
  return redirect('/cart', 303);
}

function checkout(ctx) {
  const s = getSession(ctx);
  if (!csrfOk(ctx, s)) return page(ctx, 'Session expired', '<h1>Session expired</h1>', 403, 'app:csrf-fail');
  return page(ctx, 'Checkout', '<h1>Checkout unavailable</h1><p>Online checkout is temporarily disabled. Call the smokehouse to order.</p>', 200, 'app:checkout');
}

function loginForm(ctx, msg = '', status = 200, tag = null) {
  const s = getSession(ctx, true);
  const next = String(ctx.query.get('next') || ctx.body.next || '');
  return page(
    ctx,
    'Sign in',
    `<h1>Sign in</h1>${msg}
<form class="stack" method="post" action="/login">
  ${csrfField(s)}<input type="hidden" name="next" value="${esc(next)}">
  <label>Username <input name="username" autocomplete="username" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button>Sign in</button>
  <a href="/forgot-password">Forgot your password?</a>
</form>`,
    status,
    tag,
  );
}

const safeEqual = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

function login(ctx) {
  const s = getSession(ctx);
  if (!csrfOk(ctx, s)) return loginForm(ctx, '<div class="flash">Your session expired. Please try again.</div>', 403, 'app:csrf-fail');
  const app = state.settings.app;
  const username = String(ctx.body.username || '').trim().toLowerCase().slice(0, 64);
  const password = String(ctx.body.password || '');
  const now = Date.now();
  const fails = (loginFailures.get(username) || []).filter((t) => t > now - app.lockoutWindowSec * 1000);

  if (app.loginLockout && fails.length >= app.lockoutAttempts) {
    const mins = Math.ceil((fails[0] + app.lockoutWindowSec * 1000 - now) / 60000);
    return loginForm(ctx, `<div class="flash">Too many failed attempts. Try again in ${mins} minute(s).</div>`, 200, 'app:login-locked');
  }
  if (username === env.demoUser.toLowerCase() && safeEqual(password, env.demoPass)) {
    loginFailures.delete(username);
    // rotate session id on login
    sessions.delete(s.id);
    const fresh = { ...newSession(), user: username, cart: s.cart };
    sessions.set(fresh.id, fresh);
    ctx.setCookies.push(cookie('fh_sid', fresh.id, { secure: ctx.https }));
    const next = String(ctx.body.next || '');
    const out = redirect(next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') ? next : '/account', 303);
    out.tag = 'app:login-ok';
    return out;
  }
  fails.push(now);
  if (loginFailures.size > 20000) loginFailures.delete(loginFailures.keys().next().value);
  loginFailures.set(username, fails);
  return loginForm(ctx, '<div class="flash">Invalid username or password.</div>', 200, 'app:login-fail');
}

function logout(ctx) {
  const s = getSession(ctx);
  if (s && csrfOk(ctx, s)) sessions.delete(s.id);
  ctx.setCookies.push(cookie('fh_sid', '', { maxAge: 0, secure: ctx.https }));
  return redirect('/', 303);
}

function account(ctx) {
  const s = getSession(ctx);
  if (!s?.user) return redirect('/login?next=' + encodeURIComponent('/account'));
  return page(
    ctx,
    'Your account',
    `<h1>Hey, ${esc(s.user)} 👋</h1>
<h2>Recent orders</h2>
<table><tr><th>Order</th><th>Date</th><th>Status</th><th>Total</th></tr>
<tr><td>#FH-20931</td><td>2026-11-20</td><td>Delivered</td><td>$148.20</td></tr>
<tr><td>#FH-20114</td><td>2026-10-02</td><td>Delivered</td><td>$62.99</td></tr></table><br>
<form method="post" action="/logout">${csrfField(s)}<button>Sign out</button></form>`,
  );
}

function forgotForm(ctx, msg = '', tag = null) {
  const s = getSession(ctx, true);
  return page(
    ctx,
    'Reset password',
    `<h1>Reset your password</h1>${msg}
<form class="stack" method="post" action="/forgot-password">${csrfField(s)}
  <label>Email <input name="email" type="email" required></label><button>Send reset link</button></form>`,
    200,
    tag,
  );
}

function forgot(ctx) {
  const s = getSession(ctx);
  if (!csrfOk(ctx, s)) return forgotForm(ctx, '<div class="flash">Session expired, please try again.</div>', 'app:csrf-fail');
  return forgotForm(ctx, '<div class="flash ok">If an account exists for that address, a reset link is on its way.</div>', 'app:forgot');
}

function contactForm(ctx, msg = '', tag = null) {
  const s = getSession(ctx, true);
  return page(
    ctx,
    'Contact',
    `<h1>Contact the smokehouse</h1>${msg}
<form class="stack" method="post" action="/contact">${csrfField(s)}
  <label>Name <input name="name" maxlength="80" required></label>
  <label>Email <input name="email" type="email" maxlength="120" required></label>
  <label>Topic <select name="topic"><option>Order question</option><option>Wholesale</option><option>Press</option><option>Other</option></select></label>
  <label>Message <textarea name="message" rows="5" maxlength="2000" required></textarea></label>
  <label class="hp">Website <input name="website" tabindex="-1" autocomplete="off"></label>
  <button>Send</button>
</form>`,
    200,
    tag,
  );
}

function contact(ctx) {
  const s = getSession(ctx);
  if (!csrfOk(ctx, s)) return contactForm(ctx, '<div class="flash">Session expired, please try again.</div>', 'app:csrf-fail');
  const b = ctx.body;
  if (b.website) return contactForm(ctx, '<div class="flash ok">Thanks! We\'ll be in touch.</div>', 'app:contact-honeypot');
  const name = String(b.name || '').trim();
  const email = String(b.email || '').trim();
  const message = String(b.message || '').trim();
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !message) {
    return contactForm(ctx, '<div class="flash">Please fill in your name, a valid email, and a message.</div>', 'app:contact-invalid');
  }
  contacts.push({ at: new Date().toISOString(), ip: ctx.ip, name: name.slice(0, 80), email: email.slice(0, 120), topic: String(b.topic || '').slice(0, 40), message: message.slice(0, 2000) });
  if (contacts.length > 100) contacts.shift();
  return contactForm(ctx, '<div class="flash ok">Thanks! We\'ll be in touch.</div>', 'app:contact');
}

function staticPage(ctx, title, body) {
  return page(ctx, title, body);
}

function robots(ctx) {
  const lines = ['User-agent: *', 'Disallow: /cart', 'Disallow: /account'];
  if (state.settings.app.decoys) lines.push('Disallow: /admin/', 'Disallow: /backup/');
  lines.push('', `Sitemap: ${baseUrl(ctx)}/sitemap.xml`);
  return text(lines.join('\n') + '\n');
}

function baseUrl(ctx) {
  if (env.publicUrl) return env.publicUrl;
  const host = String(ctx.headers.host || 'localhost').replace(/[^a-zA-Z0-9.:-]/g, '');
  return `${ctx.https ? 'https' : 'http'}://${host}`;
}

function sitemap(ctx) {
  const base = esc(baseUrl(ctx));
  const urls = ['/', '/products', '/about', '/shipping', '/contact', '/search', ...Object.keys(categories).map((c) => `/products?category=${c}`), ...products.map((p) => `/products/${p.slug}`)];
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
    .map((u) => `  <url><loc>${base}${esc(u)}</loc></url>`)
    .join('\n')}\n</urlset>\n`;
  return { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8' }, body };
}

function notFound(ctx) {
  return page(ctx, 'Not found', '<h1>404 — Ham not found</h1><p>We looked everywhere. <a href="/products">Browse the shop</a> instead?</p>', 404);
}

const STATIC = {
  '/static/site.css': ['text/css; charset=utf-8', SITE_CSS],
  '/static/app.js': ['application/javascript; charset=utf-8', SITE_JS],
  '/favicon.svg': ['image/svg+xml', FAVICON],
};

async function route(ctx) {
  const { method, path } = ctx;
  const GET = method === 'GET' || method === 'HEAD';
  const POST = method === 'POST';

  if (state.settings.app.decoys) {
    const d = decoys.handle(ctx);
    if (d) return d;
  }
  if (GET && Object.hasOwn(STATIC, path)) {
    const [type, body] = STATIC[path];
    return { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600' }, body };
  }

  let m;
  if (GET) {
    if (path === '/') return home(ctx);
    if (path === '/products') return productList(ctx);
    if ((m = path.match(/^\/products\/([a-z0-9-]+)\/?$/))) return productPage(ctx, m[1]);
    if (path === '/search') return search(ctx);
    if (path === '/search/suggest') return suggest(ctx);
    if (path === '/cart') return cartPage(ctx);
    if (path === '/login') return loginForm(ctx);
    if (path === '/account') return account(ctx);
    if (path === '/forgot-password') return forgotForm(ctx);
    if (path === '/contact') return contactForm(ctx);
    if (path === '/robots.txt') return robots(ctx);
    if (path === '/sitemap.xml') return sitemap(ctx);
    if (path === '/about')
      return staticPage(ctx, 'About', `<h1>About us</h1><p>${esc(env.siteName)} started as a backyard smoker and a dare. Today we ship small-batch hams across the Southeast.</p><p>Questions? <a href="/contact">Get in touch</a>.</p>`);
    if (path === '/shipping')
      return staticPage(ctx, 'Shipping', '<h1>Shipping</h1><p>Orders ship Monday through Wednesday in insulated boxes with cold packs. Most of the Southeast arrives in 2 days.</p>');
  }
  if (POST) {
    if ((m = path.match(/^\/products\/([a-z0-9-]+)\/reviews$/))) return addReview(ctx, m[1]);
    if (path === '/cart/add') return cartAdd(ctx);
    if (path === '/cart/clear') return cartClear(ctx);
    if (path === '/checkout') return checkout(ctx);
    if (path === '/login') return login(ctx);
    if (path === '/logout') return logout(ctx);
    if (path === '/forgot-password') return forgot(ctx);
    if (path === '/contact') return contact(ctx);
    if (path === '/__challenge') return redirect('/', 303);
  }
  if (!GET && !POST) {
    const out = text('Method Not Allowed', 405, { Allow: 'GET, HEAD, POST' });
    return out;
  }
  return null;
}

export async function handle(ctx) {
  const out = (await route(ctx)) || notFound(ctx);
  if (ctx.setCookies.length) {
    const existing = out.headers['Set-Cookie'];
    out.headers['Set-Cookie'] = [...(existing ? [].concat(existing) : []), ...ctx.setCookies];
  }
  return out;
}

export const recentContacts = () => contacts.slice(-20).reverse();
