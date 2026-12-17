import { DurableObject } from 'cloudflare:workers';

const ARENA = 'https://api.are.na/v3';
const WAYBACK = 'https://web.archive.org';
const MIN = 60e3;
const DAY = 1440 * MIN;
const RETRY_AFTER = [10 * MIN];
const CAP = { fetch: 45, submit: 6, write: 25 };

const RESULT = 'connection_id, channel_id, block_id, title, url, connected_at, status, wayback_url, wayback_at, error, thumb';
const COUNTS = `(SELECT count(*) FROM results r WHERE r.channel_id = c.id AND r.status != 'failed') saved,
  (SELECT count(*) FROM results r WHERE r.channel_id = c.id AND r.status = 'failed') failed,
  CASE WHEN c.backfill = 1 THEN NULL ELSE (SELECT count(*) FROM jobs j WHERE j.channel_id = c.id) END pending`;

// Account-level SPN2 errors: back off instead of counting against the block.
const ACCOUNT_ERROR = /user-session-limit|max-daily-bandwidth|celery|already reached the limit|cannot start capture|captures per day/i;
const UA = 'arena-wayback';

class Stop extends Error {}

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const iso = (ts) => `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}Z`;
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export class Archiver extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (this.ready()) this.init();
  }

  init() {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS channels (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, backfill INTEGER, backfill_page INTEGER DEFAULT 1, watermark TEXT, checked_at TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS jobs (connection_id INTEGER PRIMARY KEY, channel_id INTEGER, block_id INTEGER, title TEXT, url TEXT, created_at TEXT, connected_at TEXT, state TEXT, spn_job TEXT, attempts INTEGER DEFAULT 0, next_at INTEGER DEFAULT 0, status TEXT, wayback_url TEXT, wayback_at TEXT, error TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS results (connection_id INTEGER PRIMARY KEY, channel_id INTEGER, block_id INTEGER, title TEXT, url TEXT, connected_at TEXT, status TEXT, wayback_url TEXT, wayback_at TEXT, error TEXT)');
    sql.exec('CREATE TABLE IF NOT EXISTS owned (id INTEGER PRIMARY KEY, slug TEXT, title TEXT, visibility TEXT, updated_at TEXT)');
    sql.exec('DROP TABLE IF EXISTS events');
    for (const [t, col] of [['jobs', 'thumb TEXT'], ['results', 'thumb TEXT'], ['jobs', 'existing INTEGER DEFAULT 0']]) {
      try {
        sql.exec(`ALTER TABLE ${t} ADD COLUMN ${col}`);
      } catch {}
    }
    // Once: check every failed block again with the rules in fail().
    if (!this.get('rechecked')) {
      sql.exec("INSERT OR IGNORE INTO jobs (connection_id, channel_id, block_id, title, url, connected_at, thumb, state) SELECT connection_id, channel_id, block_id, title, url, connected_at, thumb, 'queued' FROM results WHERE status = 'failed'");
      sql.exec("DELETE FROM results WHERE status = 'failed'");
      this.set('rechecked', 1);
    }
  }

  ready() {
    return this.rows("SELECT 1 FROM sqlite_master WHERE name = 'kv'").length > 0 && !!this.get('user_id');
  }

  rows(q, ...args) {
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
    return res.json().catch(() => ({}));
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
      for (let page = 1; page <= 10; page++) {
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
  async settingsView(all) {
    let owned = [];
    let error = null;
    try {
      owned = await this.channelList({ fetch: 0 });
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      error = 'Could not load your channels from Are.na.';
      owned = this.rows('SELECT * FROM owned ORDER BY updated_at DESC');
    }
    const on = new Map(this.rows(`SELECT id, backfill, ${COUNTS} FROM channels c`).map((r) => [r.id, r]));
    const channels = owned
      .filter((c) => c.visibility !== 'private')
      .map((c) => {
        const r = on.get(c.id);
        return { id: c.id, title: c.title, preserve: !r ? 'off' : r.backfill ? 'all' : 'new', saved: r?.saved, failed: r?.failed, pending: r?.pending };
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
  // Changes only the channels that were on the page (the keys of s.preserve).
  async saveSettings(s) {
    this.set('trigger', s.trigger === 'my_new_blocks' ? 'my_new_blocks' : 'any_connection');
    this.set('older', s.older === 'original' ? 'original' : 'now');
    let owned;
    try {
      owned = await this.channelList({ fetch: 0 });
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      return 'Could not load your channels from Are.na.';
    }
    const live = new Map(owned.map((c) => [c.id, c]));
    for (const r of this.rows('SELECT id FROM channels')) if (!live.has(r.id) || live.get(r.id).visibility === 'private') this.purge(r.id);
    for (const c of owned) {
      if (!(String(c.id) in s.preserve)) continue;
      const row = this.rows('SELECT backfill FROM channels WHERE id = ?', c.id)[0];
      const preserve = c.visibility === 'private' ? 'off' : s.preserve[c.id];
      if (preserve !== 'new' && preserve !== 'all') {
        if (row) this.purge(c.id);
        continue;
      }
      if (!row) this.rows('INSERT INTO channels (id, slug, title, backfill, watermark) VALUES (?, ?, ?, 0, ?)', c.id, c.slug, c.title, now());
      if (preserve === 'new') this.rows('UPDATE channels SET backfill = 0 WHERE id = ?', c.id);
      else if (!row?.backfill) this.rows('UPDATE channels SET backfill = 1, backfill_page = 1 WHERE id = ?', c.id);
    }
    await this.wake();
    return null;
  }
  async deleteEverything() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // RPC: public pages

  // q matches a block's title or source URL, or its ID (also taken from an Are.na block URL).
  async publicBlocks(slug, page, q = '', follow = false, failed = false) {
    if (follow && this.running) await this.done;
    if (!this.ready()) return null;
    const channels = this.rows('SELECT id, slug, title FROM channels ORDER BY title');
    const id = channels.find((c) => c.slug === slug)?.id ?? null;
    const block = Number(q.match(/^\d+$/)?.[0] ?? q.match(/are\.na\/block\/(\d+)/)?.[1] ?? -1);
    const match = "(? = '' OR b.title LIKE ? OR b.url LIKE ? OR b.block_id = ?) AND (? = 0 OR b.status = 'failed')";
    const terms = [q, `%${q}%`, `%${q}%`, block, failed ? 1 : 0];
    const rows = this.rows(
      `SELECT b.*, c.title channel FROM (
        SELECT connection_id, channel_id, block_id, title, url, thumb, connected_at, status, wayback_url, wayback_at, error FROM results
        UNION ALL SELECT connection_id, channel_id, block_id, title, url, thumb, connected_at, 'pending', NULL, NULL, NULL FROM jobs WHERE state != 'write'
        UNION ALL SELECT connection_id, channel_id, block_id, title, url, thumb, connected_at, status, wayback_url, wayback_at, error FROM jobs WHERE state = 'write'
      ) b JOIN channels c ON c.id = b.channel_id WHERE (? IS NULL OR b.channel_id = ?) AND ${match} ORDER BY b.connected_at DESC LIMIT 51 OFFSET ?`,
      id, id, ...terms, (page - 1) * 50,
    );
    const total = this.rows(
      `SELECT count(*) n FROM (SELECT channel_id, block_id, title, url, status FROM results UNION ALL SELECT channel_id, block_id, title, url, CASE WHEN state = 'write' THEN status ELSE 'pending' END FROM jobs) b JOIN channels c ON c.id = b.channel_id WHERE (? IS NULL OR b.channel_id = ?) AND ${match}`,
      id, id, ...terms,
    )[0].n;
    return { channels, rows: rows.slice(0, 50), more: rows.length > 50, total, quota: this.quota(), wait: await this.wait() };
  }
  // Milliseconds until the page should check again: 1 during a run (the check then
  // waits for the run to end), else until the next run; 0 when no channel is preserving.
  async wait() {
    if (!this.rows('SELECT count(*) n FROM channels')[0].n) return 0;
    if (this.running) return 1;
    const at = (await this.ctx.storage.getAlarm()) ?? Date.now() + MIN;
    return Math.max(at - Date.now(), 1000);
  }
  // The status lines alone, for pages without counts or blocks.
  async status() {
    return { wait: await this.wait(), quota: this.quota() };
  }
  async progress() {
    if (this.running) await this.done;
    const counts = this.rows(`SELECT id, ${COUNTS} FROM channels c`).map((r) => [r.id, [r.saved, r.failed, r.pending]]);
    return { channels: Object.fromEntries(counts), quota: this.quota(), wait: await this.wait() };
  }

  // The loop

  async alarm() {
    if (!this.ready()) return;
    let next = 5 * MIN;
    this.running = true;
    this.done = new Promise((r) => (this.finish = r));
    try {
      next = await this.run();
    } finally {
      this.running = false;
      await this.ctx.storage.setAlarm(Date.now() + next);
      this.finish();
    }
  }

  async run() {
    if (this.get('paused') === 'arena') return 5 * MIN;
    const b = { fetch: 0, submit: 0, write: 0 };
    const ok = (s) => (Number(this.get(`${s}_until`)) || 0) <= Date.now();
    this.fresh = new Map();
    try {
      if (ok('arena')) {
        await this.writeBack(b);
        if (Date.now() - (Number(this.get('discovered_at')) || 0) >= 5 * MIN) {
          await this.discover(b);
          this.set('discovered_at', Date.now());
        }
        await this.backfill(b);
        if (ok('ia') && this.get('ia_keys')) await this.capture(b);
        await this.writeBack(b);
        await this.fillThumbs(b);
      }
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
    }
    const due =
      this.rows("SELECT count(*) n FROM jobs WHERE state != 'queued' OR (next_at <= ? AND (existing = 0 OR attempts > 0 OR ?))", Date.now(), this.left() > 0 ? 1 : 0)[0].n +
      this.rows('SELECT count(*) n FROM channels WHERE backfill = 1')[0].n;
    console.log(JSON.stringify({ ...b, due, arena_until: this.get('arena_until'), ia_until: this.get('ia_until'), paused: this.get('paused') }));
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

  async discover(b) {
    for (const ch of this.rows('SELECT * FROM channels')) {
      const live = await this.checkChannel(b, ch.id);
      if (!live || (ch.checked_at && live.updated_at <= ch.checked_at)) continue;
      let newest = ch.watermark;
      for (let page = 1; ; page++) {
        const { data } = await this.arena(b, `/channels/${ch.id}/contents?sort=created_at_desc&per=100&page=${page}`);
        if (!data) return;
        let reached = !data.meta.has_more_pages;
        for (const item of data.data) {
          if (!item.connection) continue;
          if (item.connection.connected_at <= ch.watermark) {
            reached = true;
            break;
          }
          if (item.connection.connected_at > newest) newest = item.connection.connected_at;
          this.consider(item, ch.id);
        }
        if (reached) break;
      }
      this.rows('UPDATE channels SET watermark = ?, checked_at = ? WHERE id = ?', newest, live.updated_at, ch.id);
    }
  }

  // Finds every existing block of a channel before any of them is counted as pending,
  // up to 20 pages a run, leaving room in the run for captures.
  async backfill(b) {
    for (const ch of this.rows('SELECT * FROM channels WHERE backfill = 1')) {
      if (!(await this.checkChannel(b, ch.id))) continue;
      for (let page = ch.backfill_page; b.fetch < 20; page++) {
        const { data } = await this.arena(b, `/channels/${ch.id}/contents?sort=created_at_asc&per=100&page=${page}`);
        if (!data) return;
        for (const item of data.data) if (item.connection) this.consider(item, ch.id, 1);
        this.rows('UPDATE channels SET backfill = ?, backfill_page = ? WHERE id = ?', data.meta.has_more_pages ? 1 : 2, page + 1, ch.id);
        if (!data.meta.has_more_pages) break;
      }
    }
  }

  // Existing blocks are limited per UTC day; new blocks are not.
  limit() {
    return Number(this.env.DAILY_EXISTING_LIMIT) || 750;
  }
  left() {
    const today = now().slice(0, 10);
    return this.get('existing_day') === today ? this.limit() - Number(this.get('existing_done')) : this.limit();
  }
  // Today's use of the limit, while any channel includes existing blocks; resume is set once it is used up.
  quota() {
    if (!this.rows('SELECT 1 FROM channels WHERE backfill > 0 LIMIT 1').length) return null;
    const used = this.limit() - this.left();
    return { used, limit: this.limit(), resume: used >= this.limit() ? new Date().setUTCHours(24, 0, 0, 0) : 0 };
  }
  useExisting() {
    this.set('existing_done', this.limit() - this.left() + 1);
    this.set('existing_day', now().slice(0, 10));
  }

  consider(item, channelId, existing = 0) {
    const c = item.connection;
    const thumb = item.image?.small?.src ?? '';
    const md = c.metadata;
    if (md?.wayback_status) {
      this.rows(`INSERT OR REPLACE INTO results (${RESULT}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, c.id, channelId, item.id, item.title, md.wayback_source ?? item.source?.url, c.connected_at, md.wayback_status, md.wayback_url, md.wayback_at, md.wayback_error, thumb);
      return;
    }
    const url = item.source?.url;
    let host;
    try {
      host = new URL(url).hostname;
    } catch {
      return;
    }
    if (!/^https?:/i.test(url) || /(^|\.)are\.na$/i.test(host)) return;
    if (this.get('trigger') === 'my_new_blocks' && String(item.user?.id) !== this.get('user_id')) return;
    this.rows("INSERT INTO jobs (connection_id, channel_id, block_id, title, url, created_at, connected_at, thumb, existing, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued') ON CONFLICT DO UPDATE SET thumb = excluded.thumb WHERE thumb IS NOT excluded.thumb", c.id, channelId, item.id, item.title, url, item.created_at, c.connected_at, thumb, existing);
  }

  async capture(b) {
    for (const j of this.rows("SELECT * FROM jobs WHERE state = 'submitted' LIMIT 10")) {
      const s = await this.wayback(b, `${WAYBACK}/save/status/${j.spn_job}`);
      if (s.status === 'success') this.settle(j, 'saved', `${WAYBACK}/web/${s.timestamp}/${s.original_url}`, iso(s.timestamp));
      else if (s.status === 'error' && ACCOUNT_ERROR.test(`${s.status_ext} ${s.message}`)) this.backoff(j, s);
      else if (s.status === 'error') await this.fail(b, j, s);
      else if (Date.now() - j.next_at > 60 * MIN) this.retry(j, 'timed out');
    }
    // New blocks first; existing ones only while today's limit lasts.
    const queued = this.rows("SELECT * FROM jobs WHERE state = 'queued' AND next_at <= ? AND (existing = 0 OR attempts > 0 OR ?) ORDER BY existing, connected_at LIMIT 10", Date.now(), this.left() > 0 ? 1 : 0);
    if (!queued.length || (Number(this.get('ia_until')) || 0) > Date.now()) return;
    // Sliding one-minute window across runs, and only as many as archive.org says are free.
    const recent = JSON.parse(this.get('spn_times') ?? '[]').filter((t) => t > Date.now() - MIN);
    const slots = Math.min(CAP.submit - recent.length, (await this.wayback(b, `${WAYBACK}/save/status/user?_t=${Date.now()}`)).available ?? 0);
    for (const j of queued) {
      if (!(await this.checkChannel(b, j.channel_id))) continue;
      // An existing block counts against today's limit only once it is settled or submitted.
      const counts = j.existing && !j.attempts;
      if (counts && this.left() <= 0) continue;
      if (this.get('older') === 'original' && j.created_at && Date.parse(j.created_at) < Date.now() - DAY) {
        const hit = await this.closest(b, j);
        if (hit) {
          if (counts) this.useExisting();
          this.settle(j, 'saved', hit.url, hit.at);
          continue;
        }
      }
      if (b.submit >= slots) continue;
      if (counts) this.useExisting();
      b.submit++;
      recent.push(Date.now());
      this.set('spn_times', JSON.stringify(recent));
      const s = await this.wayback(b, `${WAYBACK}/save`, { method: 'POST', body: new URLSearchParams({ url: j.url, if_not_archived_within: '1d' }) });
      if (s.job_id) {
        this.rows("UPDATE jobs SET state = 'submitted', spn_job = ?, attempts = attempts + 1, next_at = ? WHERE connection_id = ?", s.job_id, Date.now(), j.connection_id);
      } else if (ACCOUNT_ERROR.test(`${s.status_ext} ${s.message}`)) {
        this.backoff(j, s);
        return;
      } else {
        this.rows('UPDATE jobs SET attempts = attempts + 1 WHERE connection_id = ?', j.connection_id);
        await this.fail(b, { ...j, attempts: j.attempts + 1 }, s);
      }
    }
  }

  // Snapshot closest to when the block was first saved, if within 30 days of it.
  async closest(b, j) {
    const hit = await this.snapshot(b, j.url, j.created_at.replace(/\D/g, '').slice(0, 14));
    return hit && Math.abs(Date.parse(hit.at) - Date.parse(j.created_at)) <= 30 * DAY ? hit : null;
  }

  // An existing snapshot: the one closest to ts, or the latest.
  async snapshot(b, url, ts = '') {
    const res = await this.call(b, 'ia', `https://archive.org/wayback/available?url=${encodeURIComponent(url)}${ts && `&timestamp=${ts}`}`, { headers: { 'User-Agent': UA } });
    const c = (await res.json().catch(() => null))?.archived_snapshots?.closest;
    return c?.available && c.status === '200' ? { url: c.url.replace(/^http:/, 'https:'), at: iso(c.timestamp) } : null;
  }

  // Known archive.org refusals: a recent copy counts as saved, a host's daily limit waits
  // for tomorrow, and a site archive.org won't capture falls back to an older snapshot.
  async fail(b, j, s) {
    const text = `${s.status_ext ?? ''} ${s.message ?? ''}`;
    if (/same snapshot had been made/i.test(text)) {
      const hit = await this.snapshot(b, j.url);
      if (hit) return this.settle(j, 'saved', hit.url, hit.at);
    }
    if (/times today/i.test(text)) {
      this.rows("UPDATE jobs SET state = 'queued', attempts = ?, next_at = ? WHERE connection_id = ?", j.attempts - 1, new Date().setUTCHours(24, 0, 0, 0), j.connection_id);
      return;
    }
    const reason = /archiving this site|blocked-url/i.test(text) ? "archive.org doesn't capture this site." : /blocks access|no-access/i.test(text) ? 'The site blocked archive.org.' : null;
    if (reason) {
      const hit = await this.snapshot(b, j.url);
      return hit ? this.settle(j, 'saved', hit.url, hit.at) : this.settle(j, 'failed', null, null, reason);
    }
    this.retry(j, s.message || s.status_ext || 'submit failed');
  }

  // Requeue without using up an attempt; wait until tomorrow (UTC) for daily limits, else 10 minutes.
  backoff(j, s) {
    console.log('spn backoff', s.status_ext, s.message);
    const daily = /daily|per day/i.test(`${s.status_ext} ${s.message}`);
    this.set('ia_until', daily ? new Date().setUTCHours(24, 0, 0, 0) : Date.now() + 10 * MIN);
    this.rows("UPDATE jobs SET attempts = attempts - (state = 'submitted'), state = 'queued', next_at = 0 WHERE connection_id = ?", j.connection_id);
  }

  retry(j, error) {
    if (j.attempts > RETRY_AFTER.length) return this.settle(j, 'failed', null, null, error);
    this.rows("UPDATE jobs SET state = 'queued', next_at = ?, error = ? WHERE connection_id = ?", Date.now() + RETRY_AFTER[j.attempts - 1], error, j.connection_id);
  }

  settle(j, status, waybackUrl, waybackAt, error = null) {
    this.rows("UPDATE jobs SET state = 'write', status = ?, wayback_url = ?, wayback_at = ?, error = ? WHERE connection_id = ?", status, waybackUrl, waybackAt, error, j.connection_id);
  }

  async writeBack(b) {
    for (const j of this.rows("SELECT * FROM jobs WHERE state = 'write' LIMIT 25")) {
      if (b.write >= CAP.write) return;
      b.write++;
      const metadata = { wayback_status: j.status, wayback_url: j.wayback_url, wayback_at: j.wayback_at, wayback_source: j.url, wayback_error: j.error };
      const { res } = await this.arena(b, `/connections/${j.connection_id}`, { method: 'PUT', body: JSON.stringify({ metadata }) });
      if (res.ok) this.rows(`INSERT OR REPLACE INTO results (${RESULT}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, j.connection_id, j.channel_id, j.block_id, j.title, j.url, j.connected_at, j.status, j.wayback_url, j.wayback_at, j.error, j.thumb);
      if (res.ok || res.status === 403 || res.status === 404) this.rows('DELETE FROM jobs WHERE connection_id = ?', j.connection_id);
    }
  }

  // Rows stored before thumbnails were recorded: look each block up once. '' means it has no image.
  async fillThumbs(b) {
    const ids = this.rows('SELECT block_id FROM results WHERE thumb IS NULL UNION SELECT block_id FROM jobs WHERE thumb IS NULL LIMIT 10');
    for (const { block_id } of ids) {
      const { res, data } = await this.arena(b, `/blocks/${block_id}`);
      if (!data && res.status !== 404) return;
      const thumb = data?.image?.small?.src ?? '';
      for (const t of ['results', 'jobs']) this.rows(`UPDATE ${t} SET thumb = ? WHERE block_id = ?`, thumb, block_id);
    }
  }

  // Puts a failed block back in the queue for a fresh capture.
  async retryBlock(id) {
    const n = this.rows("INSERT OR IGNORE INTO jobs (connection_id, channel_id, block_id, title, url, connected_at, thumb, state) SELECT connection_id, channel_id, block_id, title, url, connected_at, thumb, 'queued' FROM results WHERE connection_id = ? AND status = 'failed' RETURNING connection_id", id).length;
    if (!n) return;
    this.rows('DELETE FROM results WHERE connection_id = ?', id);
    await this.wake();
  }

  purge(id) {
    for (const t of ['channels', 'jobs', 'results']) this.rows(`DELETE FROM ${t} WHERE ${t === 'channels' ? 'id' : 'channel_id'} = ?`, id);
  }
}
