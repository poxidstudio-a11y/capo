/**
 * Sinkronisasi Capo <-> Google Sheet (lewat API Apps Script di gas/Code.gs).
 *
 * Cara kerja:
 *  - Setiap kali data disimpan, recordChanges() membandingkan state sekarang dengan "snapshot"
 *    (versi terakhir yang diketahui ada di server) PER BARIS, lalu memasukkan op upsert/delete ke outbox.
 *  - flush() mengirim outbox ke server. Kalau offline, outbox tetap tersimpan dan dikirim nanti.
 *  - pull() mengambil data server lalu menerapkan ulang outbox yang belum terkirim di atasnya,
 *    sehingga perubahan lokal yang belum terkirim tidak hilang.
 *
 * Konflik: kalau dua HP mengubah BARIS YANG SAMA, yang terakhir sampai di server yang menang.
 * Baris berbeda tidak pernah saling menimpa.
 */

export const TABLES = {
  wallets: ['id', 'name', 'type', 'initialBalance'],
  categories: ['id', 'name', 'kind', 'percentage', 'defaultPerson', 'pillar'],
  transactions: ['id', 'date', 'type', 'categoryId', 'person', 'walletId', 'walletToId', 'amount', 'note'],
  savingsGoals: ['id', 'name', 'target', 'initial'],
  savingsDeposits: ['id', 'savingsId', 'date', 'amount', 'person', 'rolloverPeriod', 'note'],
  plannedItems: ['id', 'name', 'amount', 'date', 'categoryId', 'person'],
  keinginanWishlist: ['id', 'productName', 'categoryId', 'volume', 'predictedPrice', 'actualPrice', 'isPurchased', 'purchasedDate', 'person', 'linkedTxId', 'purchasesJson']
};

const NUMBER_COLS = new Set(['initialBalance', 'percentage', 'amount', 'target', 'initial', 'volume', 'predictedPrice', 'actualPrice']);
const BOOL_COLS = new Set(['isPurchased']);

const K_CFG = 'capo_cfg_v1';
const K_OUTBOX = 'capo_outbox_v1';
const K_SNAP = 'capo_snapshot_v1';
const K_META = 'capo_sync_meta_v1';
const BATCH = 150;
const TIMEOUT_MS = 30000;

const readJson = (k, fallback) => {
  try {
    const v = localStorage.getItem(k);
    return v ? JSON.parse(v) : fallback;
  } catch (e) {
    return fallback;
  }
};
const writeJson = (k, v) => localStorage.setItem(k, JSON.stringify(v));

/* ---------------- konfigurasi ---------------- */

export function getConfig() {
  return readJson(K_CFG, { url: '', token: '' });
}

export function setConfig({ url, token }) {
  writeJson(K_CFG, { url: String(url || '').trim(), token: String(token || '').trim() });
}

export function isConfigured() {
  const c = getConfig();
  // http hanya diizinkan untuk server tiruan lokal (npm run mock).
  return (/^https:\/\//.test(c.url) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(c.url)) && c.token.length > 0;
}

export function getMeta() {
  return { lastSync: '', lastError: '', ...readJson(K_META, {}), pending: readJson(K_OUTBOX, []).length };
}

function setMeta(patch) {
  writeJson(K_META, { ...readJson(K_META, {}), ...patch });
}

/* ---------------- normalisasi baris ---------------- */

export function toRow(table, obj) {
  const row = {};
  for (const c of TABLES[table]) {
    let v = obj[c];
    if (table === 'keinginanWishlist' && Array.isArray(obj.purchases)) {
      if (c === 'purchasesJson') v = JSON.stringify(obj.purchases);
      if (c === 'linkedTxId') v = obj.purchases.length ? (obj.purchases[obj.purchases.length - 1].linkedTxId || '') : '';
    }
    if (NUMBER_COLS.has(c)) v = Number(v) || 0;
    else if (BOOL_COLS.has(c)) v = v === true || String(v).toUpperCase() === 'TRUE';
    else v = v === null || v === undefined ? '' : String(v);
    row[c] = v;
  }
  return row;
}

function snapshotOf(state) {
  const snap = {};
  for (const table of Object.keys(TABLES)) {
    snap[table] = {};
    for (const obj of state[table] || []) {
      if (!obj || !obj.id) continue;
      snap[table][obj.id] = JSON.stringify(toRow(table, obj));
    }
  }
  return snap;
}

/** Dipanggil sekali saat aplikasi pertama kali dipasang, supaya data bawaan tidak dianggap "perubahan". */
export function ensureBaseline(defaultState) {
  if (localStorage.getItem(K_SNAP) === null) writeJson(K_SNAP, snapshotOf(defaultState));
}

/** Bandingkan state dengan snapshot, catat op ke outbox. Mengembalikan jumlah op baru. */
export function recordChanges(state) {
  const prev = readJson(K_SNAP, {});
  const next = snapshotOf(state);
  const ops = [];
  for (const table of Object.keys(TABLES)) {
    const before = prev[table] || {};
    const after = next[table];
    for (const id of Object.keys(after)) {
      if (before[id] !== after[id]) ops.push({ op: 'upsert', table, row: JSON.parse(after[id]) });
    }
    for (const id of Object.keys(before)) {
      if (!(id in after)) ops.push({ op: 'delete', table, id });
    }
  }
  if (ops.length) writeJson(K_OUTBOX, readJson(K_OUTBOX, []).concat(ops));
  writeJson(K_SNAP, next);
  return ops.length;
}

/* ---------------- jaringan ---------------- */

async function post(action, extra = {}) {
  const { url, token } = getConfig();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    // text/plain = "simple request": tidak memicu preflight CORS, yang tidak didukung Apps Script.
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ token, action, ...extra }),
      redirect: 'follow',
      signal: ctrl.signal
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch (e) {
      throw new Error(res.ok ? 'Respons server bukan JSON. Cek URL Web App & akses "Anyone".' : `HTTP ${res.status}`);
    }
    if (!body.ok) {
      throw new Error(body.error === 'unauthorized' ? 'Token salah / belum diatur di server.' : body.error || 'Server error');
    }
    return body;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Waktu habis menghubungi server.');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function ping() {
  return post('ping');
}

let flushing = null;

/** Kirim outbox. Aman dipanggil berkali-kali; panggilan bersamaan digabung. */
export function flush() {
  if (!isConfigured()) return Promise.resolve(0);
  if (flushing) return flushing;
  const run = async () => {
    let sent = 0;
    try {
      for (;;) {
        const ops = readJson(K_OUTBOX, []).slice(0, BATCH);
        if (!ops.length) break;
        await post('applyOps', { ops });
        // Op baru yang tercatat selama pengiriman berada di belakang, jadi aman dipotong dari depan.
        writeJson(K_OUTBOX, readJson(K_OUTBOX, []).slice(ops.length));
        sent += ops.length;
      }
      setMeta({ lastError: '' });
      return sent;
    } catch (e) {
      setMeta({ lastError: e.message });
      throw e;
    }
  };
  // Reset lewat .finally() SETELAH assignment. (Kalau di dalam run(), saat outbox kosong run() selesai
  // sinkron sehingga reset terjadi sebelum assignment dan flush() macet selamanya.)
  flushing = run().finally(() => { flushing = null; });
  return flushing;
}

function applyOpsLocally(tables, ops) {
  for (const o of ops) {
    const list = tables[o.table] || (tables[o.table] = []);
    const id = o.op === 'delete' ? o.id : o.row.id;
    const i = list.findIndex(r => r.id === id);
    if (o.op === 'delete') {
      if (i !== -1) list.splice(i, 1);
    } else if (i === -1) list.push({ ...o.row });
    else list[i] = { ...o.row };
  }
  return tables;
}

/** Ambil semua data server + terapkan outbox yang belum terkirim. Mengembalikan tabel siap dipakai. */
export async function pull() {
  const res = await post('getAll');
  const tables = {};
  for (const t of Object.keys(TABLES)) tables[t] = Array.isArray(res.data[t]) ? res.data[t] : [];
  applyOpsLocally(tables, readJson(K_OUTBOX, []));
  writeJson(K_SNAP, snapshotOf(tables));
  setMeta({ lastSync: new Date().toISOString(), lastError: '' });
  return tables;
}

/** Kirim lalu tarik. */
export async function syncNow() {
  await flush();
  return pull();
}
