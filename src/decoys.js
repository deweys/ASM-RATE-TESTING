// Harmless decoy "findings" for scanners to discover. Every value is fake.
import { html, text, redirect } from './http.js';
import { esc } from './views.js';
import { byId } from './catalog.js';

const tag = (out, name) => ((out.tag = 'decoy:' + name), out);

const GIT_CONFIG = `[core]
\trepositoryformatversion = 0
\tfilemode = true
\tbare = false
\tlogallrefupdates = true
[remote "origin"]
\turl = https://git.example.invalid/forcedham/storefront.git
\tfetch = +refs/heads/*:refs/remotes/origin/*
[branch "main"]
\tremote = origin
\tmerge = refs/heads/main
`;

const ENV_FILE = `APP_NAME=ForcedHam
APP_ENV=production
APP_DEBUG=true
APP_KEY=base64:${Buffer.from('decoy-value-not-a-real-key-forcedham').toString('base64')}
APP_URL=https://forcedham.net
DB_CONNECTION=mysql
DB_HOST=127.0.0.1
DB_PORT=3306
DB_DATABASE=forcedham
DB_USERNAME=fh_app
DB_PASSWORD=decoy-not-a-real-password
MAIL_HOST=smtp.example.invalid
MAIL_USERNAME=orders@example.invalid
MAIL_PASSWORD=decoy-not-a-real-password
`;

const plain = (title, body, status = 200) =>
  html(`<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">\n<html><head><title>${title}</title></head><body>\n${body}\n<hr><address>Apache/2.4.41 (Ubuntu) Server at forcedham.net Port 443</address>\n</body></html>`, status);

function serverStatus() {
  const up = Math.floor(process.uptime());
  return plain(
    'Apache Status',
    `<h1>Apache Server Status for forcedham.net (via 10.0.4.12)</h1>
<dl><dt>Server Version: Apache/2.4.41 (Ubuntu) OpenSSL/1.1.1f</dt><dt>Server MPM: prefork</dt>
<dt>Server Built: 2023-03-01T21:26:42</dt></dl><hr /><dl>
<dt>Current Time: ${new Date().toUTCString()}</dt><dt>Server uptime: ${Math.floor(up / 3600)} hours ${Math.floor((up % 3600) / 60)} minutes</dt>
<dt>Total accesses: ${12000 + up * 3} - Total Traffic: 1.2 GB</dt><dt>4 requests currently being processed, 6 idle workers</dt></dl>
<pre>_W__K_WW_.......................................</pre>
<table border="0"><tr><th>Srv</th><th>PID</th><th>Client</th><th>VHost</th><th>Request</th></tr>
<tr><td>0-0</td><td>2114</td><td>10.0.4.1</td><td>forcedham.net:443</td><td>GET /products HTTP/1.1</td></tr>
<tr><td>1-0</td><td>2115</td><td>10.0.4.1</td><td>forcedham.net:443</td><td>GET /admin/ HTTP/1.1</td></tr></table>`,
  );
}

function phpinfo() {
  const rows = [
    ['System', 'Linux web01 5.4.0-150-generic #167-Ubuntu SMP x86_64'],
    ['Server API', 'Apache 2.0 Handler'],
    ['Loaded Configuration File', '/etc/php/7.4/apache2/php.ini'],
    ['PHP Version', '7.4.3-4ubuntu2.19'],
    ['allow_url_fopen', 'On'],
    ['display_errors', 'On'],
    ['expose_php', 'On'],
    ['DOCUMENT_ROOT', '/var/www/html'],
    ['SERVER_ADMIN', 'webmaster@localhost'],
  ];
  return html(`<!DOCTYPE html><html><head><title>PHP 7.4.3 - phpinfo()</title></head><body style="font-family:sans-serif">
<h1>PHP Version 7.4.3-4ubuntu2.19</h1><table border="1" cellpadding="4">${rows.map(([k, v]) => `<tr><td><b>${k}</b></td><td>${v}</td></tr>`).join('')}</table></body></html>`);
}

const BACKUP_FILES = [
  ['db-dump-2025-08-14.sql.gz', '14-Aug-2025 02:00', '48M'],
  ['site-backup-2025-11-02.tar.gz', '02-Nov-2025 02:00', '312M'],
  ['uploads-old.zip', '19-Mar-2024 16:41', '96M'],
  ['config.php.bak', '07-Jan-2025 09:12', '3.1K'],
];

function backupIndex() {
  return plain(
    'Index of /backup',
    `<h1>Index of /backup</h1><table><tr><th>Name</th><th>Last modified</th><th>Size</th></tr>
<tr><td><a href="/">Parent Directory</a></td><td></td><td>-</td></tr>
${BACKUP_FILES.map(([n, d, s]) => `<tr><td><a href="/backup/${n}">${n}</a></td><td>${d}</td><td>${s}</td></tr>`).join('\n')}</table>`,
  );
}

function adminLogin(ctx, failed) {
  return html(`<!doctype html><html><head><title>Administration</title></head>
<body style="font-family:sans-serif;display:grid;place-items:center;min-height:90vh;background:#eee">
<form method="post" style="background:#fff;padding:28px;border-radius:8px;display:grid;gap:10px;min-width:280px">
<h2 style="margin:0">Store Administration</h2>${failed ? '<p style="color:#b00">Invalid username or password.</p>' : ''}
<input name="user" placeholder="Username"><input name="pass" type="password" placeholder="Password"><button>Log in</button>
<small style="color:#888">ForcedHam Admin v2.3.1</small></form></body></html>`);
}

const SQL_ERROR = (input) =>
  html(
    `<br />\n<b>Warning</b>:  mysqli_fetch_assoc() expects parameter 1 to be mysqli_result, bool given in <b>/var/www/html/product.php</b> on line <b>31</b><br />\nYou have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near '${esc(input).slice(0, 60)}' LIMIT 1' at line 1`,
    500,
  );

const STACK_TRACE = html(
  `<br />\n<b>Fatal error</b>:  Uncaught PDOException: SQLSTATE[HY000] [2002] Connection refused in /var/www/html/includes/db.php:42
Stack trace:
#0 /var/www/html/includes/db.php(42): PDO-&gt;__construct('mysql:host=127.0...', 'fh_app', Object(SensitiveParameterValue))
#1 /var/www/html/debug.php(7): Db::connect()
#2 {main}
  thrown in <b>/var/www/html/includes/db.php</b> on line <b>42</b><br />`,
  500,
);

export function handle(ctx) {
  const { path, method } = ctx;
  switch (path) {
    case '/.git/HEAD':
      return tag(text('ref: refs/heads/main\n'), 'git-head');
    case '/.git/config':
      return tag(text(GIT_CONFIG), 'git-config');
    case '/.env':
      return tag(text(ENV_FILE), 'dotenv');
    case '/server-status':
      return tag(serverStatus(), 'server-status');
    case '/phpinfo.php':
    case '/info.php':
      return tag(phpinfo(), 'phpinfo');
    case '/debug':
    case '/debug.php':
      return tag({ ...STACK_TRACE, headers: { ...STACK_TRACE.headers } }, 'stack-trace');
    case '/backup':
      return tag(redirect('/backup/', 301), 'backup-index');
    case '/backup/':
      return tag(backupIndex(), 'backup-index');
    case '/admin':
    case '/administrator':
      return tag(redirect(path + '/', 301), 'admin-panel');
    case '/admin/':
    case '/administrator/':
      if (method === 'POST') return tag(adminLogin(ctx, true), 'admin-login-attempt');
      return tag(adminLogin(ctx, false), 'admin-panel');
    case '/product.php': {
      const id = ctx.query.get('id') ?? '';
      if (/^\d+$/.test(id)) {
        const p = byId.get(Number(id));
        if (!p) return tag(html('<p>Product not found.</p>', 404), 'legacy-product');
        return tag(redirect(`/products/${p.slug}`, 301), 'legacy-product');
      }
      return tag(SQL_ERROR(id), 'sql-error');
    }
  }
  if (path.startsWith('/backup/')) return tag(plain('403 Forbidden', `<h1>Forbidden</h1><p>You don't have permission to access this resource.</p>`, 403), 'backup-file');
  if (path.startsWith('/.git/')) return tag(text('Not Found', 404), 'git-other');
  return null;
}
