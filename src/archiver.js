import { DurableObject } from 'cloudflare:workers';

const ARENA = 'https://api.are.na/v3';
const WAYBACK = 'https://web.archive.org';
const MIN = 60e3;
const DAY = 1440 * MIN;
const RETRY_DELAY = 10 * MIN;
const CAP = { fetch: 45, submit: 6, write: 25 };
// Discovery and backfill stop at these call counts, leaving the rest of a run for captures and writes.
const DISCOVER = 12;
const BACKFILL = 20;


// Account-level SPN2 errors: back off instead of counting against the block.
const ACCOUNT_ERROR = /user-session-limit|max-daily-bandwidth|celery|already reached the limit|cannot start capture|captures per day/i;
const UA = 'arena-wayback';

class Stop extends Error {}

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const midnight = () => new Date().setUTCHours(24, 0, 0, 0);
const iso = (ts) => `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}Z`;
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export class Archiver extends DurableObject {

  init() {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS owned (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, visibility TEXT, updated_at TEXT)');
    // state: queued, submitted, write (result waiting to be written to Are.na), done.
    // existing: an existing block that still needs a place in today's limit.
    sql.exec('CREATE TABLE IF NOT EXISTS blocks (connection_id INTEGER PRIMARY KEY, channel_id INTEGER, block_id INTEGER, title TEXT, url TEXT, thumb TEXT, created_at TEXT, connected_at TEXT, existing INTEGER DEFAULT 0, state TEXT, spn_job TEXT, attempts INTEGER DEFAULT 0, next_at INTEGER DEFAULT 0, status TEXT, wayback_url TEXT, wayback_at TEXT, error TEXT)');
    // existing: includes existing blocks. backfill_page: next page of existing blocks to find, NULL when done.
    // checked_at: the channel's updated_at when its last finished scan started. looked_at: when discovery last looked at it.
    sql.exec('CREATE TABLE IF NOT EXISTS channels (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, existing INTEGER, backfill_page INTEGER, watermark TEXT, checked_at TEXT, looked_at INTEGER DEFAULT 0)');
    // The queue in capture order, and the Blocks page in its order, by channel and by status.
    sql.exec('CREATE INDEX IF NOT EXISTS blocks_queue ON blocks (state, existing, connected_at)');
    sql.exec('CREATE INDEX IF NOT EXISTS blocks_connected ON blocks (connected_at)');
    sql.exec('CREATE INDEX IF NOT EXISTS blocks_channel ON blocks (channel_id, connected_at)');
    sql.exec('CREATE INDEX IF NOT EXISTS blocks_status ON blocks (status, connected_at)');
    // Blocks per channel and status ('pending' while NULL), kept by SQLite as blocks change,
    // so pages don't count every block. Filled from blocks when the table is new.
    const fill = !this.rows("SELECT 1 FROM sqlite_master WHERE name = 'counts'").length;
    sql.exec('CREATE TABLE IF NOT EXISTS counts (channel_id INTEGER, status TEXT, n INTEGER, PRIMARY KEY (channel_id, status))');
    if (fill) sql.exec("INSERT INTO counts SELECT channel_id, coalesce(status, 'pending'), count(*) FROM blocks GROUP BY 1, 2");
    const add = "INSERT INTO counts VALUES (new.channel_id, coalesce(new.status, 'pending'), 1) ON CONFLICT (channel_id, status) DO UPDATE SET n = n + 1";
    const remove = "UPDATE counts SET n = n - 1 WHERE channel_id = old.channel_id AND status = coalesce(old.status, 'pending')";
    sql.exec(`CREATE TRIGGER IF NOT EXISTS count_insert AFTER INSERT ON blocks BEGIN ${add}; END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS count_delete AFTER DELETE ON blocks BEGIN ${remove}; END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS count_update AFTER UPDATE OF status ON blocks WHEN old.status IS NOT new.status BEGIN ${remove}; ${add}; END`);
  }

  ready() {
    return this.rows("SELECT 1 FROM sqlite_master WHERE name = 'kv'").length > 0 && !!this.get('user_id');
  }

  // The first query sets up the tables, so nothing reads the database before alarm() schedules its fallback.
  rows(q, ...args) {
    if (!this.inited) {
      this.inited = true;
      try {
        if (this.ready()) this.init();
      } catch (e) {
        this.inited = false;
        throw e;
      }
    }
    return this.ctx.storage.sql.exec(q, ...args.map((a) => a ?? null)).toArray();
  }

  get(k) {
    return this.rows('SELECT v FROM kv WHERE k = ?', k)[0]?.v ?? null;
  }

  set(k, v) {
    if (v == null) this.rows('DELETE FROM kv WHERE k = ?', k);
    else this.rows('INSERT OR REPLACE INTO kv VALUES (?, ?)', k, String(v));
  }

  async key() {
    this.aes ??= await crypto.subtle.importKey('raw', unb64(this.env.ENCRYPTION_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
    return this.aes;
  }

  async seal(k, v) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.key(), new TextEncoder().encode(v));
    this.set(k, b64([...iv, ...new Uint8Array(ct)]));
  }

  async open(k) {
    const v = this.get(k);
    if (!v) return null;
    const b = unb64(v);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, await this.key(), b.slice(12)));
  }

  // All outbound calls go through here: per-wake-up cap, 429 pauses, 401 pauses.
  async call(b, service, url, init = {}) {
    if (++b.fetch > CAP.fetch) throw new Stop();
    const res = await fetch(url, init);
    if (res.status === 429) {
      this.set(`${service}_until`, Date.now() + (Number(res.headers.get('Retry-After')) || 300) * 1000);
      throw new Stop();
    }
    if (res.status === 401) {
      this.set('paused', service);
      if (service === 'ia') this.set('ia_keys', null);
      throw new Stop();
    }
    return res;
  }

  async arena(b, path, init = {}) {
    const token = await this.open('arena_token');
    const res = await this.call(b, 'arena', ARENA + path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
    return { res, data: res.ok ? await res.json() : null };
  }

  async wayback(b, url, init = {}) {
    const keys = await this.open('ia_keys');
    const res = await this.call(b, 'ia', url, { ...init, headers: { Accept: 'application/json', Authorization: `LOW ${keys}`, 'User-Agent': UA } });
    // An outage or an unreadable answer: try again next run instead of failing the block.
    const data = res.status < 500 && res.status !== 408 ? await res.json().catch(() => null) : null;
    if (!data || (!res.ok && !data.message && !data.status_ext)) throw new Stop();
    return data;
  }

  ok(service) {
    return (Number(this.get(`${service}_until`)) || 0) <= Date.now();
  }

  // Runs within a second, even if the next run was scheduled later.
  async wake() {
    const soon = Date.now() + 1000;
    if (((await this.ctx.storage.getAlarm()) ?? Infinity) > soon) await this.ctx.storage.setAlarm(soon);
  }

  // RPC: sign-in and settings

  async login(user, token) {
    this.init();
    if (this.get('user_id') && this.get('user_id') !== String(user.id)) {
      await this.ctx.storage.deleteAll();
      this.init();
    }
    this.set('user_id', user.id);
    await this.seal('arena_token', token);
    if (this.get('paused') === 'arena') this.set('paused', null);
    await this.wake();
  }

  // Owned channels, cached. Each call fetches the 25 most recently updated and
  // merges them; a full refresh runs when the cache is empty, when every one of
  // those 25 changed since the last call, or when the counts disagree (a deletion).
  // Private channels are kept as id and visibility only.
  async channelList(b) {
    if (!this.ok('arena')) throw new Stop();
    const path = `/users/${this.get('user_id')}/contents?type=Channel&sort=updated_at_desc`;
    const { data } = await this.arena(b, `${path}&per=25`);
    if (!data) throw new Stop();
    const latest = this.rows('SELECT max(updated_at) AS t FROM owned')[0].t;
    const store = (c) => {
      const pub = c.visibility !== 'private';
      this.rows('INSERT OR REPLACE INTO owned (id, slug, title, visibility, updated_at) VALUES (?, ?, ?, ?, ?)', c.id, pub ? c.slug : null, pub ? c.title : null, c.visibility, c.updated_at);
    };
    data.data.forEach(store);
    const count = () => this.rows('SELECT count(*) AS n FROM owned')[0].n;
    const stale = !latest || (data.meta.has_more_pages && data.data.every((c) => c.updated_at > latest));
    if (stale || count() !== data.meta.total_count) {
      const all = [];
      for (let page = 1; ; page++) {
        const { data: d } = await this.arena(b, `${path}&per=100&page=${page}`);
        if (!d) throw new Stop();
        all.push(...d.data);
        if (!d.meta.has_more_pages) break;
      }
      this.rows('DELETE FROM owned');
      all.forEach(store);
    }
    return this.rows('SELECT * FROM owned ORDER BY updated_at DESC');
  }
  // follow: a live update, which uses the cached channel list.
  async settingsView(all, follow = false) {
    let owned = [];
    let error = null;
    try {
      owned = follow ? this.rows('SELECT * FROM owned ORDER BY updated_at DESC') : await this.channelList({ fetch: 0 });
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      error = 'Could not load your channels from Are.na.';
      owned = this.rows('SELECT * FROM owned ORDER BY updated_at DESC');
    }
    // A block's status is NULL until it is saved or failed. finding: existing blocks are still being found, so pending will grow.
    const on = new Map(this.rows('SELECT id, existing, backfill_page IS NOT NULL finding FROM channels').map((r) => [r.id, { ...r, saved: 0, failed: 0, pending: 0 }]));
    for (const r of this.rows('SELECT * FROM counts')) {
      const c = on.get(r.channel_id);
      if (c) c[r.status] = r.n;
    }
    const channels = owned
      .filter((c) => c.visibility !== 'private')
      .map((c) => {
        const r = on.get(c.id);
        return { id: c.id, title: c.title, preserve: !r ? 'off' : r.existing ? 'all' : 'new', saved: r?.saved, failed: r?.failed, pending: r?.pending, finding: r?.finding };
      });
    const preserving = channels.filter((c) => c.preserve !== 'off');
    const rest = channels.filter((c) => c.preserve === 'off');
    return {
      error,
      ia: !!this.get('ia_keys'),
      paused: this.get('paused'),
      trigger: this.get('trigger') ?? 'any_connection',
      older: this.get('older') ?? 'now',
      channels: all ? channels : [...preserving, ...rest.slice(0, 25)],
      total: channels.length,
      limit: this.limit(),
      quota: this.quota(),
      wait: await this.wait(),
    };
  }
  async saveKeys(access, secret) {
    const res = await fetch(`${WAYBACK}/save/status/user?_t=${Date.now()}`, { headers: { Accept: 'application/json', Authorization: `LOW ${access}:${secret}`, 'User-Agent': UA } }).catch(() => null);
    const data = await res?.json().catch(() => null);
    if (!res?.ok || typeof data?.available !== 'number') return 'archive.org did not accept those keys.';
    await this.seal('ia_keys', `${access}:${secret}`);
    if (this.get('paused') === 'ia') this.set('paused', null);
    await this.wake();
    return null;
  }
  removeKeys() {
    this.set('ia_keys', null);
  }
  // Changes only the channels that were on the page (the keys of s.preserve), as the page just
  // loaded them. Channels deleted or made private since are purged by the next run.
  async saveSettings(s) {
    this.set('trigger', s.trigger === 'my_new_blocks' ? 'my_new_blocks' : 'any_connection');
    this.set('older', s.older === 'original' ? 'original' : 'now');
    for (const c of this.rows('SELECT * FROM owned')) {
      if (!(String(c.id) in s.preserve)) continue;
      const row = this.rows('SELECT existing FROM channels WHERE id = ?', c.id)[0];
      const preserve = c.visibility === 'private' ? 'off' : s.preserve[c.id];
      if (preserve !== 'new' && preserve !== 'all') {
        if (row) this.purge(c.id);
        continue;
      }
      if (!row) this.rows('INSERT INTO channels (id, slug, title, existing, watermark) VALUES (?, ?, ?, 0, ?)', c.id, c.slug, c.title, now());
      if (preserve === 'new') this.rows('UPDATE channels SET existing = 0, backfill_page = NULL WHERE id = ?', c.id);
      else if (!row?.existing) this.rows('UPDATE channels SET existing = 1, backfill_page = 1 WHERE id = ?', c.id);
    }
    await this.wake();
  }
  async deleteEverything() {
    if (this.running) await this.done;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // RPC: public pages

  // q matches a block's title or source URL, or its ID (also taken from an Are.na block URL).
  async publicBlocks(slug, page, q = '', status = '') {
    if (!this.ready()) return null;
    const channels = this.rows('SELECT id, slug, title FROM channels ORDER BY title');
    const id = channels.find((c) => c.slug === slug)?.id ?? null;
    const block = Number(q.match(/^\d+$/)?.[0] ?? q.match(/are\.na\/block\/(\d+)/)?.[1] ?? -1);
    // Only the filters in use, so SQLite can use the indexes.
    const parts = [];
    const terms = [];
    const add = (sql, ...t) => parts.push(sql) && terms.push(...t);
    if (id) add('channel_id = ?', id);
    if (q) add('(title LIKE ? OR url LIKE ? OR block_id = ?)', `%${q}%`, `%${q}%`, block);
    if (status === 'pending') add('status IS NULL');
    else if (status) add('status = ?', status);
    const where = parts.length ? `WHERE ${parts.join(' AND ')}` : '';
    const rows = this.rows(`SELECT connection_id, block_id, title, url, thumb, connected_at, coalesce(status, 'pending') status, wayback_url, wayback_at, error FROM blocks ${where} ORDER BY connected_at DESC, connection_id DESC LIMIT 50 OFFSET ?`, ...terms, (page - 1) * 50);
    // A page with room left is the last one, so the total is known. Otherwise only a search has
    // to count blocks; channel and status totals are kept in counts.
    const total = (rows.length || page === 1) && rows.length < 50
      ? (page - 1) * 50 + rows.length
      : q
      ? this.rows(`SELECT count(*) n FROM blocks ${where}`, ...terms)[0].n
      : this.rows(`SELECT coalesce(sum(n), 0) n FROM counts ${where.replace('status IS NULL', "status = 'pending'")}`, ...terms)[0].n;
    return { channels, rows, more: page * 50 < total, total, quota: this.quota(), wait: await this.wait() };
  }
  // Milliseconds until the page should check again (the page adds 2 seconds): 8 seconds
  // during a run, else until the next run; 0 when no channel is preserving; -1 when no run is
  // scheduled. A missing run is scheduled again unless the Are.na sign-in is paused.
  async wait() {
    if (!this.rows('SELECT 1 FROM channels LIMIT 1').length) return 0;
    if (this.running) return 8000;
    if (!(await this.ctx.storage.getAlarm()) && this.get('paused') !== 'arena') await this.wake();
    const at = await this.ctx.storage.getAlarm();
    return at ? Math.max(at - Date.now(), 1000) : -1;
  }
  // The status lines alone, for pages without counts or blocks.
  async status() {
    return { wait: await this.wait(), quota: this.quota() };
  }

  // The loop

  // Scheduled only while a channel is preserving and Are.na accepts the sign-in; wake() starts it again.
  // A fallback run in 30 minutes is saved before anything else, so a failure anywhere below, even in
  // reading the database, leaves a later run instead of using up Cloudflare's few retries.
  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + 30 * MIN);
    await this.ctx.storage.sync();
    this.running = true;
    this.done = new Promise((r) => (this.finish = r));
    try {
      if (!this.ready()) return await this.ctx.storage.deleteAlarm();
      const next = await this.run();
      if (this.get('paused') === 'arena' || !this.rows('SELECT 1 FROM channels LIMIT 1').length) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(Date.now() + next, Number(this.get('arena_until')) || 0));
    } catch (e) {
      console.error(e);
    } finally {
      this.running = false;
      this.finish();
    }
  }

  async run() {
    if (this.get('paused') === 'arena') return 5 * MIN;
    const b = { fetch: 0, submit: 0, write: 0 };
    this.fresh = new Map();
    try {
      if (this.ok('arena')) {
        await this.discover(b);
        await this.backfill(b);
        await this.writeBack(b, 5);
        if (this.ok('ia') && this.get('ia_keys')) await this.capture(b);
        await this.writeBack(b);
      }
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
    }
    // Captures count only while they can run: keys present and archive.org not paused.
    const capturing = this.ok('ia') && this.get('ia_keys');
    const due =
      (capturing && (this.queued('1', 'LIMIT 1').length || this.rows("SELECT 1 FROM blocks WHERE state = 'submitted' LIMIT 1").length)) ||
      this.rows("SELECT 1 FROM blocks WHERE state = 'write' AND next_at <= ? LIMIT 1", Date.now()).length ||
      this.rows('SELECT 1 FROM channels WHERE backfill_page IS NOT NULL OR looked_at <= ? LIMIT 1', Date.now() - 5 * MIN).length;
    console.log(JSON.stringify({ ...b, due: !!due, arena_until: this.get('arena_until'), ia_until: this.get('ia_until'), paused: this.get('paused') }));
    return due ? MIN : 5 * MIN;
  }

  // Returns the live channel, or purges it if it is gone or private.
  async checkChannel(b, id) {
    if (this.fresh.has(id)) return this.fresh.get(id);
    const { res, data } = await this.arena(b, `/channels/${id}`);
    // Only a channel Are.na says is gone or private is purged; any other error waits for a later run.
    if (!data && res.status !== 403 && res.status !== 404) throw new Stop();
    if (!data || data.visibility === 'private') {
      this.purge(id);
      this.fresh.set(id, null);
      return null;
    }
    this.rows('UPDATE channels SET slug = ?, title = ? WHERE id = ?', data.slug, data.title, id);
    this.fresh.set(id, data);
    return data;
  }

  // Looks at the channels looked at longest ago, each at most every 5 minutes, until DISCOVER calls.
  // A scan that stops partway (budget or error) is saved per page and resumes first in the next run.
  async discover(b) {
    for (const ch of this.rows('SELECT * FROM channels WHERE looked_at <= ? ORDER BY looked_at', Date.now() - 5 * MIN)) {
      if (b.fetch >= DISCOVER) return;
      const live = await this.checkChannel(b, ch.id);
      if (!live) continue;
      const key = `scan_${ch.id}`;
      let scan = JSON.parse(this.get(key));
      if (!scan && (!ch.checked_at || live.updated_at > ch.checked_at)) scan = { page: 1, newest: ch.watermark, updated: live.updated_at };
      while (scan) {
        if (b.fetch >= DISCOVER) return;
        const { data } = await this.arena(b, `/channels/${ch.id}/contents?sort=created_at_desc&per=100&page=${scan.page}`);
        if (!data) return;
        let reached = !data.meta.has_more_pages;
        for (const item of data.data) {
          if (!item.connection) continue;
          if (item.connection.connected_at < ch.watermark) {
            reached = true;
            break;
          }
          if (item.connection.connected_at > scan.newest) scan.newest = item.connection.connected_at;
          this.consider(item, ch.id);
        }
        if (reached) {
          this.rows('UPDATE channels SET watermark = ?, checked_at = ? WHERE id = ?', scan.newest, scan.updated, ch.id);
          this.set(key, null);
          break;
        }
        scan.page++;
        this.set(key, JSON.stringify(scan));
      }
      this.rows('UPDATE channels SET looked_at = ? WHERE id = ?', Date.now(), ch.id);
    }
  }

  // Finds every existing block of a channel before any of them is counted as pending.
  async backfill(b) {
    for (const ch of this.rows('SELECT * FROM channels WHERE backfill_page IS NOT NULL')) {
      if (b.fetch >= BACKFILL) return;
      if (!(await this.checkChannel(b, ch.id))) continue;
      for (let page = ch.backfill_page; b.fetch < BACKFILL; page++) {
        const { data } = await this.arena(b, `/channels/${ch.id}/contents?sort=created_at_asc&per=100&page=${page}`);
        if (!data) return;
        for (const item of data.data) if (item.connection) this.consider(item, ch.id, 1);
        this.rows('UPDATE channels SET backfill_page = ? WHERE id = ?', data.meta.has_more_pages ? page + 1 : null, ch.id);
        if (!data.meta.has_more_pages) break;
      }
    }
  }

  // Existing blocks are limited per UTC day; new blocks are not.
  limit() {
    return Number(this.env.DAILY_EXISTING_LIMIT) || 750;
  }
  used() {
    return this.get('existing_day') === now().slice(0, 10) ? Number(this.get('existing_done')) : 0;
  }
  left() {
    return this.limit() - this.used();
  }
  // Today's use of the limit, while any channel includes existing blocks; resume is set once it is used up.
  quota() {
    if (!this.rows('SELECT 1 FROM channels WHERE existing = 1 LIMIT 1').length) return null;
    return { used: this.used(), limit: this.limit(), resume: this.left() <= 0 ? midnight() : 0 };
  }
  // Takes a place in today's limit for an existing block, once.
  useExisting(j) {
    this.set('existing_done', this.used() + 1);
    this.set('existing_day', now().slice(0, 10));
    this.rows('UPDATE blocks SET existing = 0 WHERE connection_id = ?', j.connection_id);
  }
  // Blocks ready to capture: new ones, and existing ones while today's limit lasts.
  queued(cols, tail = '') {
    return this.rows(`SELECT ${cols} FROM blocks WHERE state = 'queued' AND existing <= ? AND next_at <= ? ${tail}`, this.left() > 0 ? 1 : 0, Date.now());
  }

  consider(item, channelId, existing = 0) {
    const c = item.connection;
    const thumb = item.image?.small?.src ?? '';
    const md = c.metadata;
    if (md?.wayback_status) {
      // IGNORE keeps a block already here, such as one being retried.
      this.rows("INSERT OR IGNORE INTO blocks (connection_id, channel_id, block_id, title, url, thumb, created_at, connected_at, state, status, wayback_url, wayback_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?)", c.id, channelId, item.id, item.title, md.wayback_source ?? item.source?.url, thumb, item.created_at, c.connected_at, md.wayback_status, md.wayback_url, md.wayback_at, md.wayback_error);
      return;
    }
    const url = item.source?.url;
    let u;
    try {
      u = new URL(url);
    } catch {
      return;
    }
    if (!/^https?:$/.test(u.protocol) || /(^|\.)are\.na$/i.test(u.hostname)) return;
    if (this.get('trigger') === 'my_new_blocks' && String(item.user?.id) !== this.get('user_id')) return;
    this.rows("INSERT INTO blocks (connection_id, channel_id, block_id, title, url, thumb, created_at, connected_at, existing, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued') ON CONFLICT DO UPDATE SET thumb = excluded.thumb WHERE thumb IS NOT excluded.thumb", c.id, channelId, item.id, item.title, url, thumb, item.created_at, c.connected_at, existing);
  }

  async capture(b) {
    for (const j of this.rows("SELECT * FROM blocks WHERE state = 'submitted' LIMIT 10")) {
      await this.handle(b, j, await this.wayback(b, `${WAYBACK}/save/status/${j.spn_job}`));
      if (!this.ok('ia')) return;
    }
    // New blocks first; existing ones only while today's limit lasts.
    const queued = this.queued('*', 'ORDER BY existing, connected_at LIMIT 10');
    if (!queued.length || !this.ok('ia')) return;
    // Sliding one-minute window across runs, and only as many as archive.org says are free.
    const recent = JSON.parse(this.get('spn_times') ?? '[]').filter((t) => t > Date.now() - MIN);
    const slots = Math.min(CAP.submit - recent.length, (await this.wayback(b, `${WAYBACK}/save/status/user?_t=${Date.now()}`)).available ?? 0);
    for (const j of queued) {
      if (!(await this.checkChannel(b, j.channel_id))) continue;
      if (j.existing && this.left() <= 0) continue;
      if (this.get('older') === 'original' && j.created_at && Date.parse(j.created_at) < Date.now() - DAY) {
        const hit = await this.closest(b, j);
        if (hit) {
          if (j.existing) this.useExisting(j);
          this.settle(j, 'saved', hit.url, hit.at);
          continue;
        }
      }
      if (b.submit >= slots) continue;
      b.submit++;
      recent.push(Date.now());
      this.set('spn_times', JSON.stringify(recent));
      await this.handle(b, j, await this.wayback(b, `${WAYBACK}/save`, { method: 'POST', body: new URLSearchParams({ url: j.url, if_not_archived_within: '1d' }) }));
      // An account-level refusal requeues the block without using today's limit.
      if (!this.ok('ia')) return;
      if (j.existing) this.useExisting(j);
    }
  }

  // Any answer from Save Page Now: to a submit (j queued) or to a status check (j submitted).
  // Status answers carry job_id too, so a success is checked first.
  async handle(b, j, s) {
    const text = `${s.status_ext ?? ''} ${s.message ?? ''}`;
    if (s.status === 'success') {
      if (!s.timestamp || !s.original_url) throw new Stop();
      this.settle(j, 'saved', `${WAYBACK}/web/${s.timestamp}/${s.original_url}`, iso(s.timestamp));
    } else if (j.state === 'queued' && s.job_id) this.rows("UPDATE blocks SET state = 'submitted', spn_job = ?, next_at = ? WHERE connection_id = ?", s.job_id, Date.now(), j.connection_id);
    else if (j.state === 'submitted' && s.status !== 'error') {
      if (Date.now() - j.next_at > 60 * MIN) this.retry(j, 'timed out');
    } else if (ACCOUNT_ERROR.test(text)) this.backoff(j, text);
    else await this.fail(b, j, s, text);
  }

  // Snapshot closest to when the block was first saved, if within 30 days of it.
  async closest(b, j) {
    const hit = await this.snapshot(b, j.url, j.created_at.replace(/\D/g, '').slice(0, 14));
    return hit && Math.abs(Date.parse(hit.at) - Date.parse(j.created_at)) <= 30 * DAY ? hit : null;
  }

  // An existing snapshot: the one closest to ts, or the latest.
  async snapshot(b, url, ts = '') {
    const res = await this.call(b, 'ia', `https://archive.org/wayback/available?url=${encodeURIComponent(url)}${ts && `&timestamp=${ts}`}`, { headers: { 'User-Agent': UA } });
    const data = res.ok && (await res.json().catch(() => null));
    if (!data) throw new Stop();
    const c = data.archived_snapshots?.closest;
    return c?.available && c.status === '200' ? { url: c.url.replace(/^http:/, 'https:'), at: iso(c.timestamp) } : null;
  }

  // Known archive.org refusals: a recent copy counts as saved, a host's daily limit waits
  // for tomorrow, and a site archive.org won't capture falls back to an older snapshot.
  async fail(b, j, s, text) {
    if (/same snapshot had been made/i.test(text)) {
      const hit = await this.snapshot(b, j.url);
      if (hit) return this.settle(j, 'saved', hit.url, hit.at);
    }
    if (/times today/i.test(text)) return this.requeue(j, midnight());
    const reason = /archiving this site|blocked-url/i.test(text) ? "archive.org doesn't capture this site." : /blocks access|no-access/i.test(text) ? 'The site blocked archive.org.' : null;
    if (reason) {
      const hit = await this.snapshot(b, j.url);
      return hit ? this.settle(j, 'saved', hit.url, hit.at) : this.settle(j, 'failed', null, null, reason);
    }
    this.retry(j, s.message || s.status_ext || 'submit failed');
  }

  // An account-level limit: pause captures (until tomorrow, UTC, for daily limits) and requeue the block as it was.
  backoff(j, text) {
    console.log('spn backoff', text);
    this.set('ia_until', /daily|per day/i.test(text) ? midnight() : Date.now() + 10 * MIN);
    this.requeue(j, 0);
  }

  requeue(j, at) {
    this.rows("UPDATE blocks SET state = 'queued', next_at = ? WHERE connection_id = ?", at, j.connection_id);
  }

  // One retry after RETRY_DELAY, then failed.
  retry(j, error) {
    if (j.attempts) return this.settle(j, 'failed', null, null, error);
    this.rows("UPDATE blocks SET state = 'queued', attempts = 1, next_at = ?, error = ? WHERE connection_id = ?", Date.now() + RETRY_DELAY, error, j.connection_id);
  }

  settle(j, status, waybackUrl, waybackAt, error = null) {
    this.rows("UPDATE blocks SET state = 'write', next_at = 0, status = ?, wayback_url = ?, wayback_at = ?, error = ? WHERE connection_id = ?", status, waybackUrl, waybackAt, error, j.connection_id);
  }

  // Writes results to Are.na; a write Are.na doesn't accept is tried again after RETRY_DELAY.
  async writeBack(b, limit = CAP.write) {
    for (const j of this.rows("SELECT * FROM blocks WHERE state = 'write' AND next_at <= ? LIMIT ?", Date.now(), Math.max(limit - b.write, 0))) {
      b.write++;
      const metadata = { wayback_status: j.status, wayback_url: j.wayback_url, wayback_at: j.wayback_at, wayback_source: j.url, wayback_error: j.error };
      const { res } = await this.arena(b, `/connections/${j.connection_id}`, { method: 'PUT', body: JSON.stringify({ metadata }) });
      if (res.ok) this.rows("UPDATE blocks SET state = 'done' WHERE connection_id = ?", j.connection_id);
      else if (res.status === 403 || res.status === 404) this.rows('DELETE FROM blocks WHERE connection_id = ?', j.connection_id);
      else this.rows('UPDATE blocks SET next_at = ? WHERE connection_id = ?', Date.now() + RETRY_DELAY, j.connection_id);
    }
  }

  // Puts a failed block back in the queue for a fresh capture, outside today's limit.
  async retryBlock(id) {
    const n = this.rows("UPDATE blocks SET state = 'queued', status = NULL, wayback_url = NULL, wayback_at = NULL, error = NULL, attempts = 0, existing = 0, next_at = 0 WHERE connection_id = ? AND status = 'failed' RETURNING 1", id).length;
    if (n) await this.wake();
  }

  purge(id) {
    this.set(`scan_${id}`, null);
    this.rows('DELETE FROM channels WHERE id = ?', id);
    this.rows('DELETE FROM blocks WHERE channel_id = ?', id);
    this.rows('DELETE FROM counts WHERE channel_id = ?', id);
  }
}
