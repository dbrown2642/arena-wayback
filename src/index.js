export { Archiver } from './archiver.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const isHttp = (url) => /^https?:\/\//i.test(url ?? '');
const link = (url, text) => (isHttp(url) ? `<a href="${esc(url)}" target="_blank">${esc(text)}</a>` : esc(text));
// A path on this site, else the fallback.
const safePath = (to, fallback) => (/^\/(?!\/)/.test(to ?? '') && !to.includes('\\') ? to : fallback);
const select = (name, current, opts) => `<select name="${name}">${opts.map(([value, label]) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}`).join('')}</select>`;
const cookie = (req, name) => req.headers.get('Cookie')?.match(new RegExp(`(?:^|; )${name}=([^;]*)`))?.[1];
const setCookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

// Follows the device's light or dark setting unless a theme is picked in the footer.
const THEMES = { Auto: 'light dark', Light: 'light', Dark: 'dark' };

const ABOUT = `<p>A link block on Are.na stores the page's URL. If that page goes offline or changes, what was collected is lost.
<p>This tool watches the selected channels and saves the source URL of each block to the <a href="https://web.archive.org/">Wayback Machine</a>, then adds these fields to the block's connection in that channel:
<ul><li><code>wayback_status</code>: <code>saved</code> or <code>failed</code>
<li><code>wayback_url</code>: the snapshot
<li><code>wayback_at</code>: when the snapshot was taken
<li><code>wayback_source</code>: the URL that was saved
<li><code>wayback_error</code>: why it failed, if it did</ul>
<p><a href="https://www.are.na/developers/explore/connection/getConnection" target="_blank">Connection metadata</a> isn't shown on the Are.na website but is accessible through the API.
<p>This tool stores:
<ul><li>your settings
<li>your Are.na token and archive.org keys, encrypted
<li>a record of each preserved block</ul>
<p>You can delete all of it from the bottom of the Configuration page. Private channels are not watched or stored.
<p>This copy runs on Cloudflare's free plan. The source code is on <a href="https://github.com/dbrown2642/arena-wayback" target="_blank">GitHub</a>, and anyone can run their own copy the same way.`;

// After each background run, fetches the page again (?live waits for a run in progress) and
// swaps in the elements marked data-live, so open dropdowns and typed text are left alone.
const LIVE = `<script>
const at = (ms) => new Date(Date.now() + ms).toLocaleTimeString();
let last;
const running = () => (document.getElementById('live').textContent = \`Refreshed \${last} (next after the current run)\`);
const show = () => {
  const live = document.getElementById('live');
  if (!live) return 0;
  const wait = Number(live.dataset.wait);
  last = at(0);
  if (wait === 1) running();
  else live.textContent = \`Refreshed \${last}\${wait ? \` (next \${at(wait + 2000)})\` : ''}\`;
  const q = document.getElementById('quota');
  const { used, limit, resume } = live.dataset;
  if (q) q.textContent = used ? \`\${used}/\${limit} existing blocks synced today\${+resume ? \` (resumes \${new Date(+resume).toLocaleTimeString()})\` : ''}\` : '';
  return wait;
};
const update = async () => {
  if (document.hidden) return document.addEventListener('visibilitychange', update, { once: true });
  const u = new URL(location.href);
  u.searchParams.set('live', '');
  const slow = setTimeout(running, 1000);
  let doc;
  try {
    const res = await fetch(u, { redirect: 'error' });
    if (!res.ok) throw new Error();
    doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    // A different page came back (signed out, say): keep this one as it is.
    if (doc.title !== document.title) throw new Error();
  } catch {
    return setTimeout(update, 60000);
  } finally {
    clearTimeout(slow);
  }
  // Errors left open stay open.
  const open = [...document.querySelectorAll('details[open]')].map((d) => d.id);
  for (const el of document.querySelectorAll('[data-live]')) {
    const n = doc.getElementById(el.id);
    n ? el.replaceWith(n) : el.remove();
  }
  for (const id of open) document.getElementById(id)?.setAttribute('open', '');
  const wait = show();
  if (wait) setTimeout(update, wait + 2000);
};
setTimeout(update, show() + 2000);
</script>`;
// Small grey lines under the nav: update times and today's use of the daily limit on the left, the account on the right.
const meta = (ctx, wait = 0, quota = null) => {
  const live = wait ? `<span id="live" data-live data-wait="${wait}"${quota ? ` data-used="${quota.used}" data-limit="${quota.limit}" data-resume="${quota.resume}"></span><br><span id="quota">` : '>'}</span>` : '';
  const who = ctx.me ? `<form class="who" method="post" action="/logout">Signed in as ${esc(ctx.me)}<br><button>Sign out</button></form>` : '<p class="who"><a href="/login">Sign in with Are.na</a>';
  return `<div class="meta">${live && `<p>${live}`}${who}</div>`;
};

function page(ctx, title, body, status = 200) {
  const footer = `<p><br><form action="/theme" onchange="this.submit()"><small>Theme: ${Object.keys(THEMES).map((t) => `<label><input type="radio" name="theme" value="${t}"${t === ctx.theme ? ' checked' : ''}> ${t}</label>`).join(' ')}<input type="hidden" name="to" value="${esc(ctx.to)}"></small></form>`;
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="${THEMES[ctx.theme]}"><title>${esc(title === 'Are.na Wayback' ? title : `${title} | Are.na Wayback`)}</title><script type="speculationrules">{"prefetch":[{"where":{"and":[{"href_matches":"/*"},{"not":{"href_matches":"/"}},{"not":{"href_matches":"/login"}}]},"eagerness":"moderate"}]}</script><style>body { max-width: 800px; margin: 1em auto; padding: 0 8px; font-family: system-ui, sans-serif; font-size: 1.125em; line-height: 1.5 } table { border-spacing: 0 } td, th { padding: .25em 1em .25em 0 } .wide { overflow-x: auto } select, button, input { font-family: inherit } .saved { color: light-dark(#1a7f37, #3fb950) } .failed, .danger { color: light-dark(#cf222e, #f85149) } .pending { color: light-dark(#9a6700, #d29922) } td[data-unit] { white-space: nowrap } .thumb { display: block; width: 28px; height: 28px; object-fit: cover; box-sizing: border-box } img.thumb { background: light-dark(#ddd, #444) } div.thumb { border: 1px solid GrayText } .blocks tr.why { display: none } .blocks tr:has(details[open]) + tr.why { display: table-row } .why td { padding-top: 0; font-size: smaller; color: GrayText; white-space: normal } summary { cursor: pointer; list-style: none; text-decoration: underline dotted } summary::-webkit-details-marker { display: none } .channels { width: 100% } .channels caption { display: none } .blocks { width: 100% } .title { width: 100%; max-width: 0 } .title div { display: flex; gap: .5em; align-items: baseline } .title span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap } .meta { display: flex; justify-content: space-between; gap: 1em; margin: 1em 0; font-size: smaller; color: GrayText } .meta p, .meta form { margin: 0 } .who button { font-size: inherit; margin-top: .4em } .meta .who { margin-left: auto; text-align: right } header > p:first-child { display: flex; align-items: center; gap: 1em } header > p:first-child::before, header > p:first-child::after { content: ''; flex: 1; border-top: 2px dotted GrayText } header { border-bottom: 2px dotted GrayText; margin-bottom: 1em } nav { margin: 1em 0 } nav > * { display: block; padding: .3em 0 } nav > *::before { content: ' '; display: inline-block; width: 2ch; font-family: ui-monospace, monospace; white-space: pre } nav > span::before { content: '>' } nav a:not([href]) { color: GrayText } code { font-family: ui-monospace, monospace } .filter { display: flex; flex-wrap: wrap; gap: .5em } @media (max-width: 600px) { select, button, input { font: inherit } .meta { display: block } .meta .who { text-align: left } .meta p + .who { margin-top: .75em } .stack td { display: block; padding: 0 } .stack td:last-child { margin-bottom: .6em } .cards tr:first-child { display: none } .cards tr { display: block; position: relative; padding: .6em 0 } .cards td { display: inline-block; padding: 0 .75em 0 0 } .cards td:empty { display: none } .cards td:first-child, .channels td:nth-child(2), .blocks td:last-child { display: block; margin-bottom: .2em } .stack td:first-child, .channels td:first-child { margin-bottom: .4em } .channels td:nth-child(2) { margin-bottom: .5em } .channels caption { display: block; text-align: left; font-size: 1.17em; font-weight: bold; margin: 1em 0 .4em } .blocks td:first-child { display: block; margin-bottom: .4em } .blocks .thumb { width: 72px; height: 72px } .filter select, .filter input[type=search] { flex-basis: 100% } .blocks td:nth-child(2) { display: block; max-width: none; width: auto; margin-bottom: .2em } .cards, .cards tbody { display: block } .title div { display: block } .title span { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical } .blocks td[data-label=Connected], .blocks td[data-label=Snapshot] { display: block } .blocks tr:has(details[open]) { padding-bottom: 0 } .blocks tr:has(details[open]) + tr.why { display: block; padding-top: 0 } .why td:first-child { display: none } .why td { overflow-wrap: anywhere } .blocks td form { display: inline } td[data-label]::before { content: attr(data-label) ' '; color: GrayText } td[data-unit]:not(:empty)::after { content: ' ' attr(data-unit) } td.finding::after { content: none !important } }</style>${body}${footer}${body.includes('id="live"') ? LIVE : ''}`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function redirect(to, cookies = []) {
  const headers = new Headers({ Location: to });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 303, headers });
}

// Same header on every page so nothing moves between them; the current page is plain text.
// Signed out, Configuration and Blocks stay in place as placeholder links (no href).
const nav = (me) => (me ? [['Configuration', '/'], ['Blocks', `/blocks/${encodeURIComponent(me)}`], ['About', '/about']] : [['Configuration'], ['Blocks'], ['About', '/']]);
// The top of every page: title, nav, then whatever follows (status lines, sign-in link).
const header = (active, links = [], rest = '') => `<header><p><b>Are.na Wayback</b>${links.length ? `<nav>${links.map(([label, href]) => (label === active ? `<span aria-current="page">${esc(label)}</span>` : `<a${href == null ? '' : ` href="${href}"`}>${esc(label)}</a>`)).join('')}</nav>` : ''}${rest}</header>`;

const notFound = (ctx) => page(ctx, 'Not found', '<p>Not found.', 404);

async function sign(env, value) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function session(req, env) {
  const [slug, sig] = (cookie(req, 's') ?? '').split('.');
  return slug && sig === (await sign(env, slug)) ? slug : null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const stub = (slug) => env.ARCHIVER.get(env.ARCHIVER.idFromName(slug));
    const me = await session(req, env);
    const theme = cookie(req, 'theme');
    const ctx = { theme: THEMES[theme] ? theme : 'Auto', to: url.pathname + url.search, me };
    let parts;
    try {
      parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      return notFound(ctx);
    }
    const [a, b, ...rest] = parts;
    if (a === 'theme') {
      const t = THEMES[url.searchParams.get('theme')] ? url.searchParams.get('theme') : 'Auto';
      return redirect(safePath(url.searchParams.get('to'), '/'), [setCookie('theme', t, 31536000)]);
    }
    if (rest.length) return notFound(ctx);
    if (!a) {
      if (!me) return home(ctx);
      return req.method === 'POST' ? saveSettings(req, stub(me)) : settings(me, stub(me), url, ctx);
    }
    if (a === 'login') return login(url, env);
    if (a === 'auth' && b === 'callback') return callback(req, url, env, stub, ctx);
    if (a === 'logout' && req.method === 'POST') return redirect('/', [setCookie('s', '', 0)]);
    if (a === 'retry' && req.method === 'POST' && me) {
      await stub(me).retryBlock(Number((await req.formData()).get('id')));
      return redirect(safePath(url.searchParams.get('to'), `/blocks/${encodeURIComponent(me)}`));
    }
    if (req.method !== 'GET') return notFound(ctx);
    if (a === 'about') {
      if (!me) return redirect('/');
      const v = await stub(me).status(url.searchParams.has('live'));
      return page(ctx, 'About', `${header('About', nav(me), meta(ctx, v.wait, v.quota))}${ABOUT}`);
    }
    if (a === 'blocks' && b) return userPage(b, stub(b), url, me === b, ctx);
    return notFound(ctx);
  },
};

function home(ctx) {
  return page(ctx, 'Are.na Wayback', `${header('About', nav(), meta(ctx))}${ABOUT}`);
}

function login(url, env) {
  const state = crypto.randomUUID();
  const q = new URLSearchParams({ client_id: env.ARENA_CLIENT_ID, redirect_uri: `${url.origin}/auth/callback`, response_type: 'code', scope: 'write', state });
  return redirect(`https://www.are.na/oauth/authorize?${q}`, [setCookie('state', state, 600)]);
}

async function callback(req, url, env, stub, ctx) {
  const failed = page(ctx, 'Sign-in failed', '<p>Sign-in failed. <a href="/login">Try again</a>.', 400);
  const code = url.searchParams.get('code');
  if (!code || !cookie(req, 'state') || url.searchParams.get('state') !== cookie(req, 'state')) return failed;
  const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: env.ARENA_CLIENT_ID, client_secret: env.ARENA_CLIENT_SECRET, code, redirect_uri: `${url.origin}/auth/callback` });
  const token = (await fetch('https://api.are.na/v3/oauth/token', { method: 'POST', body }).then((r) => r.json()).catch(() => null))?.access_token;
  if (!token) return failed;
  const user = await fetch('https://api.are.na/v3/me', { headers: { Authorization: `Bearer ${token}` } }).then((r) => (r.ok ? r.json() : null));
  if (!user) return failed;
  // Unset means anyone can sign in.
  if (env.ALLOWED_USER_IDS && !env.ALLOWED_USER_IDS.split(',').map((s) => s.trim()).includes(String(user.id))) {
    return page(ctx, 'Not open yet', '<p>arena-wayback is not open to new users yet.', 403);
  }
  await stub(user.slug).login({ id: user.id }, token);
  return redirect('/', [setCookie('s', `${user.slug}.${await sign(env, user.slug)}`, 30 * 86400), setCookie('state', '', 0)]);
}

async function settings(me, s, url, ctx) {
  const all = url.searchParams.has('all');
  const v = await s.settingsView(all, url.searchParams.has('live'));
  const error = url.searchParams.get('error') ?? v.error;
  const paused = { arena: '<p><strong>Are.na rejected the saved sign-in.</strong> <a href="/login">Reconnect Are.na</a>.', ia: '<p><strong>archive.org rejected your keys.</strong> Enter them again below.' }[v.paused] ?? '';
  const keys = v.ia
    ? '<form method="post" onsubmit="return confirm(\'Remove your archive.org keys? Saving stops until you add them again.\')"><input type="hidden" name="action" value="remove_keys"><p>Connected ✓ <button class="danger">Remove keys</button></form>'
    : `<p>Pages are saved to the Internet Archive's Wayback Machine using your own free archive.org account, so captures count against your limits, not anyone else's.
<ol><li>No account? <a href="https://archive.org/account/signup" target="_blank">Create one at archive.org</a> (free).
<li>Signed in, open <a href="https://archive.org/account/s3.php" target="_blank">archive.org/account/s3.php</a>.
<li>Copy <b>Your S3 access key</b> and <b>Your S3 secret key</b> into the boxes below.</ol>
<form method="post"><input type="hidden" name="action" value="keys">
<p><label>Access key <input name="access" required></label> <label>Secret key <input name="secret" type="password" required></label> <button>Save</button></form>
<p><b>What these keys allow:</b> they don't just save pages. They can also upload to and edit items in your archive.org account. This site uses them only for Save Page Now. They're stored encrypted, and you can remove them here at any time.`;
  const n = (c, k) => (c.preserve === 'off' ? '' : c[k]);
  const cell = (c, k, text = n(c, k), cls = k) => `<td align="right" class="${cls}" data-unit="${k}" id="${k}-${c.id}" data-live>${text}`;
  const rows = v.channels
    .map((c) => `<tr><td>${esc(c.title)}<td>${select(`preserve-${c.id}`, c.preserve, [['off', 'Off'], ['new', 'New'], ['all', 'New and existing']])}${cell(c, 'saved')}${cell(c, 'failed')}${c.preserve !== 'off' && c.pending == null ? cell(c, 'pending', 'Finding', 'pending finding') : cell(c, 'pending')}`)
    .join('');
  const more = !all && v.total > v.channels.length ? `<p><a href="/?all">Show all ${v.total} channels</a>` : '';
  const channels = v.ia
    ? `<form method="post"><input type="hidden" name="action" value="save">
<table class="stack"><tr><td>Whose blocks<td>${select('trigger', v.trigger, [['any_connection', 'Any owner'], ['my_new_blocks', 'Created by me']])}
<tr><td>Wayback preference<td>${select('older', v.older, [['now', "Today's version"], ['original', 'Within 30 days of block creation']])}</table>
<p><button>Save</button>
<div class="wide"><table class="channels cards"><caption>Channels</caption><tr><th align="left">Channel<th align="left">Preserve connections<th>Saved<th>Failed<th>Pending${rows}</table></div>${more}
<p>Existing blocks are saved after new ones, up to ${v.limit} a day.
<p><button>Save</button></form>`
    : '<p>Available once the Wayback Machine is connected.';
  return page(
    ctx,
    'Configuration',
    `${header('Configuration', nav(me), meta(ctx, v.wait, v.quota))}
${paused}${error ? `<p><strong>${esc(error)}</strong>` : ''}${url.searchParams.has('saved') ? '<p><strong>Saved.</strong>' : ''}
<h3>Settings</h3>${channels}
<h3>Wayback Machine</h3>${keys}
<h3>Delete data</h3>
<p>Deletes your settings, keys and records from this tool. The <code>wayback_*</code> fields already written to your Are.na connections stay.
<form method="post" onsubmit="return confirm('Delete your settings, keys and records from this tool? The wayback_* fields on your Are.na connections stay.')"><input type="hidden" name="action" value="delete"><button class="danger">Delete my data</button></form>`,
  );
}

async function saveSettings(req, s) {
  const f = await req.formData();
  const action = f.get('action');
  let error = null;
  if (action === 'keys') error = await s.saveKeys(String(f.get('access')).trim(), String(f.get('secret')).trim());
  if (action === 'remove_keys') await s.removeKeys();
  if (action === 'save') {
    const preserve = Object.fromEntries([...f].filter(([k]) => k.startsWith('preserve-')).map(([k, v]) => [k.slice(9), v]));
    await s.saveSettings({ trigger: f.get('trigger'), older: f.get('older'), preserve });
  }
  if (action === 'delete') {
    await s.deleteEverything();
    return redirect('/', [setCookie('s', '', 0)]);
  }
  return redirect(error ? `/?error=${encodeURIComponent(error)}` : action === 'save' ? '/?saved' : '/');
}

async function userPage(user, s, url, mine, ctx) {
  const n = Number(url.searchParams.get('page') ?? 1);
  if (!Number.isSafeInteger(n) || n < 1 || !Number.isSafeInteger(n * 50)) return notFound(ctx);
  const ch = url.searchParams.get('channel') ?? '';
  const term = (url.searchParams.get('q') ?? '').trim();
  const status = ['saved', 'failed', 'pending'].find((x) => x === url.searchParams.get('status')) ?? '';
  const v = await s.publicBlocks(ch, n, term, url.searchParams.has('live'), status);
  if (!v) return notFound(ctx);
  const rows = v.rows
    .map((r) => `<tr><td>${r.thumb ? `<img class="thumb" src="${esc(r.thumb)}" alt="" loading="lazy">` : '<div class="thumb"></div>'}<td class="title"><div><span>${esc(r.title || 'Untitled')}</span>${isHttp(r.url) ? ` <a href="${esc(r.url)}" target="_blank">source</a>` : ''}</div><td class="${esc(r.status)}">${r.status === 'failed' ? `<details id="why-${r.connection_id}"><summary>failed</summary></details>` : esc(r.status)}<td nowrap${r.status === 'saved' ? ' data-label="Snapshot"' : ''}>${r.status === 'saved' && r.wayback_url ? link(r.wayback_url, r.wayback_at?.slice(0, 10) ?? 'Wayback') : r.status === 'failed' && mine ? `<form method="post" action="/retry?${new URLSearchParams({ to: url.pathname + url.search })}"><input type="hidden" name="id" value="${r.connection_id}"><button>Retry</button></form>` : ''}<td nowrap data-label="Connected">${link(`https://www.are.na/block/${r.block_id}`, r.connected_at?.slice(0, 10) ?? '')}${r.status === 'failed' ? `<tr class="why"><td><td colspan="4">${esc(r.error ?? '')}` : ''}`)
    .join('');
  const q = (p) => `?${new URLSearchParams({ ...(ch && { channel: ch }), ...(term && { q: term }), ...(status && { status }), page: p })}`;
  const first = (n - 1) * 50 + 1;
  const range = v.rows.length && `${first}–${first + v.rows.length - 1} of ${v.total}`;
  const pager = [n > 1 && `<a href="${q(n - 1)}">Previous</a>`, range, v.more && `<a href="${q(n + 1)}">Next</a>`].filter(Boolean).join(' ');
  return page(
    ctx,
    mine ? 'Blocks' : `${user}'s blocks`,
    `${header('Blocks', nav(ctx.me), meta(ctx, v.wait, mine && v.quota))}<form class="filter">${select('channel', ch, [['', 'All channels'], ...v.channels.map((c) => [c.slug, c.title])])} <input type="search" name="q" value="${esc(term)}" placeholder="Title, URL or block ID"> ${select('status', status, [['', 'All statuses'], ['saved', 'Saved'], ['failed', 'Failed'], ['pending', 'Pending']])} <button>Search</button></form><br><div class="wide" id="blocks" data-live><table class="blocks cards"><tr><th><th align="left">Block<th align="left">Status<th align="left">Snapshot<th align="left">Connected${rows}</table><p>${v.rows.length ? pager : term || status ? 'No blocks match.' : ''}</div>`,
  );
}
