/**
 * Capo v2 — logika aplikasi (diadaptasi dari index.html versi lama).
 * Perubahan utama: penyimpanan per baris via src/sync.js, saldo dompet & isi tabungan dihitung
 * dari riwayat (lihat deriveComputed), tanggal lokal (bukan UTC), pilar kategori eksplisit.
 */
import Chart from 'chart.js/auto';
import { jsPDF } from 'jspdf';
import { applyPlugin } from 'jspdf-autotable';
import * as sync from './sync.js';
import { savePdf, onResume } from './native.js';

applyPlugin(jsPDF);

/** Tanggal hari ini (zona waktu HP) format yyyy-mm-dd. Versi lama memakai toISOString() (UTC)
 *  sehingga transaksi pukul 00.00–07.00 WIB tercatat di tanggal kemarin. */
function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * =========================================================================
 * STATE MANAGEMENT & INISIALISASI (AWAL Rp 0)
 * =========================================================================
 */
const STORAGE_KEY = 'capo_finance_os_v4';
const PILLAR_KEYS = ['pokok', 'keinginan', 'tabungan', 'sedekah'];
const PULL_INTERVAL_MS = 60000;
const MONTH_NAMES = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

let dailyChartInstance = null;
let yearlyChartInstance = null;
let categoryChartInstance = null;
let budgetPieChartInstance = null;

function getEmptyInitialState() {
  return {
    activeUser: 'Ponta',
    hideBalance: false,
    wallets: [
      { id: 'w1', name: 'Rekening Utama', type: 'Bank', initialBalance: 0, balance: 0 },
      { id: 'w2', name: 'E-Wallet / QRIS', type: 'E-Wallet', initialBalance: 0, balance: 0 },
      { id: 'w3', name: 'Uang Tunai', type: 'Cash', initialBalance: 0, balance: 0 },
      { id: 'w4', name: 'Tabungan', type: 'Investasi', initialBalance: 0, balance: 0 }
    ],
    categories: [
      { id: 'c_inc1', name: 'Gaji Bulanan', kind: 'income', percentage: 0, defaultPerson: 'Bersama', pillar: '' },
      { id: 'c_inc2', name: 'Pemasukan Lainnya (Bonus / Dll)', kind: 'income', percentage: 0, defaultPerson: 'Bersama', pillar: '' },
      { id: 'c_exp_ponta', name: 'Kebutuhan Pokok (Ponta)', kind: 'expense', percentage: 20, defaultPerson: 'Ponta', pillar: 'pokok' },
      { id: 'c_exp_caca', name: 'Kebutuhan Pokok (Caca)', kind: 'expense', percentage: 20, defaultPerson: 'Caca', pillar: 'pokok' },
      { id: 'c_exp_want', name: 'Keinginan', kind: 'expense', percentage: 25, defaultPerson: 'Bersama', pillar: 'keinginan' },
      { id: 'c_exp_save', name: 'Tabungan', kind: 'expense', percentage: 25, defaultPerson: 'Bersama', pillar: 'tabungan' },
      { id: 'c_exp_charity', name: 'Sedekah', kind: 'expense', percentage: 10, defaultPerson: 'Bersama', pillar: 'sedekah' }
    ],
    transactions: [],
    savingsGoals: [],
    savingsDeposits: [],
    plannedItems: [],
    keinginanWishlist: [],
    // Diturunkan dari savingsDeposits (rolloverPeriod) di deriveComputed(); tidak disimpan.
    allocatedRolloverPeriods: {}
  };
}

/**
 * Hitung nilai turunan dari data mentah. Saldo dompet = saldo awal + riwayat transaksi;
 * isi tabungan = dana awal + setoran; sisa bulan lalu yang sudah dipindah = jumlah setoran rollover.
 * Dengan begini saldo tidak bisa "melenceng" karena satu penyimpanan gagal/tertimpa.
 */
function deriveComputed() {
  const bal = {};
  appState.wallets.forEach(w => { bal[w.id] = Number(w.initialBalance) || 0; });
  appState.transactions.forEach(tx => {
    const amt = Number(tx.amount) || 0;
    if (tx.type === 'income' && tx.walletId in bal) bal[tx.walletId] += amt;
    else if (tx.type === 'expense' && tx.walletId in bal) bal[tx.walletId] -= amt;
    else if (tx.type === 'transfer') {
      if (tx.walletId in bal) bal[tx.walletId] -= amt;
      if (tx.walletToId in bal) bal[tx.walletToId] += amt;
    }
  });
  appState.wallets.forEach(w => { w.balance = bal[w.id]; });

  const dep = {};
  const rollover = {};
  (appState.savingsDeposits || []).forEach(d => {
    const amt = Number(d.amount) || 0;
    dep[d.savingsId] = (dep[d.savingsId] || 0) + amt;
    if (d.rolloverPeriod) rollover[d.rolloverPeriod] = (rollover[d.rolloverPeriod] || 0) + amt;
  });
  appState.savingsGoals.forEach(g => { g.current = (Number(g.initial) || 0) + (dep[g.id] || 0); });
  appState.allocatedRolloverPeriods = rollover;
}

/** Jumlah bersih transaksi sebuah dompet (tanpa saldo awal). Dipakai saat user mengoreksi saldo. */
function walletTxNet(walletId) {
  return appState.transactions.reduce((s, tx) => {
    const amt = Number(tx.amount) || 0;
    if (tx.type === 'income' && tx.walletId === walletId) return s + amt;
    if (tx.type === 'expense' && tx.walletId === walletId) return s - amt;
    if (tx.type === 'transfer') {
      if (tx.walletId === walletId) s -= amt;
      if (tx.walletToId === walletId) s += amt;
    }
    return s;
  }, 0);
}

let appState = getEmptyInitialState();

window.onload = function () {
  initPeriodSelectors();
  loadInitialData();
};

function initPeriodSelectors() {
  const now = new Date();
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();

  const yearSel = document.getElementById('filter-year');
  const startYear = Math.min(2024, currentYear - 1);
  const endYear = Math.max(2030, currentYear + 2);
  let opts = '';
  for (let y = startYear; y <= endYear; y++) {
    opts += `<option value="${y}" class="bg-surface">${y}</option>`;
  }
  yearSel.innerHTML = opts;

  document.getElementById('filter-month').value = String(currentMonth);
  yearSel.value = String(currentYear);
  updateHeaderAndPeriodLabels();
}

function getSelectedPeriod() {
  const month = parseInt(document.getElementById('filter-month').value, 10);
  const year = parseInt(document.getElementById('filter-year').value, 10);
  return {
    month: isNaN(month) ? new Date().getMonth() : month,
    year: isNaN(year) ? new Date().getFullYear() : year
  };
}

function handlePeriodChange() {
  updateHeaderAndPeriodLabels();
  renderAll();
}

function updateHeaderAndPeriodLabels() {
  const { month, year } = getSelectedPeriod();
  const hour = new Date().getHours();
  let greeting = 'Selamat Malam';
  if (hour >= 4 && hour < 11) greeting = 'Selamat Pagi';
  else if (hour >= 11 && hour < 15) greeting = 'Selamat Siang';
  else if (hour >= 15 && hour < 18) greeting = 'Selamat Sore';

  const greetEl = document.getElementById('header-greeting');
  if (greetEl) greetEl.textContent = `${greeting}, ${appState.activeUser || 'Ponta'} 👋`;

  const userLabel = document.getElementById('active-user-label');
  if (userLabel) userLabel.textContent = appState.activeUser || 'Ponta';
  const userAvatar = document.getElementById('active-user-avatar');
  if (userAvatar) userAvatar.src = appState.activeUser === 'Caca' ? './img/caca.webp' : './img/ponta.webp';

  const sidePeriod = document.getElementById('sidebar-period-label');
  if (sidePeriod) sidePeriod.textContent = `${MONTH_NAMES[month]} ${year}`;

  const repYear = document.getElementById('report-year-label');
  if (repYear) repYear.textContent = String(year);
}

/** Layar masuk tampil setiap aplikasi dibuka (markup-nya terlihat sejak awal, sebelum JS jalan). */
function showLoginScreen() {
  const last = appState.activeUser;
  document.querySelectorAll('.login-btn').forEach(btn => {
    btn.classList.toggle('ring-2', btn.dataset.login === last);
    btn.classList.toggle('ring-limeaccent/40', btn.dataset.login === last);
  });
  const lastEl = document.getElementById('login-last-user');
  if (lastEl) lastEl.textContent = last ? `Terakhir dipakai: ${last}` : '';
  document.getElementById('login-screen').classList.remove('hidden');
}

function loginAs(user) {
  document.getElementById('login-screen').classList.add('hidden');
  const changed = appState.activeUser !== user;
  // Form catat yang sedang terbuka ikut berganti ke pengguna yang baru masuk.
  if (changed && !document.getElementById('modal-transaction').classList.contains('hidden')) {
    setTxPerson(user, true);
  }
  switchActiveUser(user);
  showToast(`Masuk sebagai ${user}`);
}

function switchActiveUser(user) {
  appState.activeUser = user || 'Ponta';
  updateHeaderAndPeriodLabels();
  persistData();
}

function toggleBalanceVisibility() {
  appState.hideBalance = !appState.hideBalance;
  persistData();
}

function setLoading(isLoading) {
  const bar = document.getElementById('loading-bar');
  if (bar) bar.classList.toggle('hidden', !isLoading);
}

function saveLocal() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appState));
  } catch (e) {
    console.error('Gagal menyimpan localStorage:', e);
  }
}

function loadInitialData() {
  sync.ensureBaseline(getEmptyInitialState());
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) mergeLoadedState(JSON.parse(raw));
  } catch (e) {
    console.error('Gagal memuat localStorage:', e);
  }

  renderAll();
  renderSyncSettings();
  showLoginScreen();
  syncWithServer({ silent: true });

  // Setiap kembali ke aplikasi: minta pilih pengguna lagi (kecuali kembali dari lembar Bagikan PDF).
  // Form yang sedang diisi tidak hilang; layar masuk hanya menutupinya.
  onResume(fromOwnAction => {
    if (!fromOwnAction) showLoginScreen();
    syncWithServer({ silent: true });
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') syncWithServer({ silent: true });
  }, PULL_INTERVAL_MS);
  window.addEventListener('online', () => syncWithServer({ silent: true }));
}

function mergeLoadedState(parsed) {
  if (!parsed || typeof parsed !== 'object') return;
  const base = getEmptyInitialState();
  const arr = k => (Array.isArray(parsed[k]) ? parsed[k] : []);
  appState = {
    // activeUser & hideBalance adalah pilihan per-HP, tidak ikut ke server.
    activeUser: parsed.activeUser || appState.activeUser || base.activeUser,
    hideBalance: 'hideBalance' in parsed ? Boolean(parsed.hideBalance) : Boolean(appState.hideBalance),
    wallets: arr('wallets').length > 0 ? arr('wallets') : base.wallets,
    categories: arr('categories').length > 0 ? arr('categories') : base.categories,
    transactions: arr('transactions'),
    savingsGoals: arr('savingsGoals'),
    savingsDeposits: arr('savingsDeposits'),
    plannedItems: arr('plannedItems'),
    keinginanWishlist: arr('keinginanWishlist').map(normalizeWishlistItem),
    allocatedRolloverPeriods: {}
  };
  deriveComputed();
  updateHeaderAndPeriodLabels();
}

function normalizeWishlistItem(item) {
  const volume = Math.max(1, Math.round(Number(item.volume) || Number(item.coefficient) || 1));
  let purchases = [];
  if (Array.isArray(item.purchases)) {
    purchases = item.purchases;
  } else if (typeof item.purchasesJson === 'string' && item.purchasesJson.trim()) {
    try {
      const parsed = JSON.parse(item.purchasesJson);
      if (Array.isArray(parsed)) purchases = parsed;
    } catch (e) {}
  } else if (item.isPurchased) {
    purchases = [{
      actualPrice: Number(item.actualPrice) || 0,
      purchasedDate: item.purchasedDate || '',
      person: item.person || 'Bersama',
      linkedTxId: item.linkedTxId || ''
    }];
  }

  const totalActual = purchases.reduce((s, p) => s + (Number(p.actualPrice) || 0), 0);
  const isPurchased = purchases.length >= volume;
  const lastDate = purchases.length > 0 ? (purchases[purchases.length - 1].purchasedDate || '') : '';

  return {
    ...item,
    volume,
    predictedPrice: Number(item.predictedPrice) || 0,
    actualPrice: totalActual,
    isPurchased,
    purchasedDate: lastDate,
    purchases,
    purchasesJson: JSON.stringify(purchases)
  };
}

/**
 * Simpan lokal dulu (langsung terasa di UI), catat perubahan per baris, lalu kirim ke server di belakang.
 * Kalau offline, perubahan menunggu di antrean dan terkirim saat sinkron berikutnya.
 */
function persistData(callback) {
  deriveComputed();
  saveLocal();
  sync.recordChanges(appState);
  renderAll();
  if (typeof callback === 'function') callback();
  pushChanges();
}

let syncInFlight = false;
let pushAfterSync = false;
let lastSyncErrorShown = '';

function pushChanges() {
  if (!sync.isConfigured()) return renderSyncSettings();
  if (syncInFlight) {
    pushAfterSync = true;
    return;
  }
  setLoading(true);
  sync.flush()
    .then(() => { lastSyncErrorShown = ''; })
    .catch(err => {
      // Jangan spam toast yang sama saat offline berkepanjangan.
      if (err.message !== lastSyncErrorShown) showToast('Tersimpan di HP, belum terkirim: ' + err.message, 'error');
      lastSyncErrorShown = err.message;
    })
    .finally(() => { setLoading(false); renderSyncSettings(); });
}

async function syncWithServer({ silent = false } = {}) {
  if (!sync.isConfigured()) {
    renderSyncSettings();
    if (!silent) showToast('Isi URL Web App & token di Pengaturan dulu.', 'error');
    return false;
  }
  if (syncInFlight) return false;
  syncInFlight = true;
  setLoading(true);
  try {
    const tables = await sync.syncNow();
    mergeLoadedState(tables);
    saveLocal();
    renderAll();
    lastSyncErrorShown = '';
    if (!silent) showToast('Sinkron dengan Google Sheet selesai.');
    return true;
  } catch (err) {
    if (!silent || err.message !== lastSyncErrorShown) showToast('Sinkron gagal: ' + err.message, 'error');
    lastSyncErrorShown = err.message;
    return false;
  } finally {
    syncInFlight = false;
    setLoading(false);
    renderSyncSettings();
    if (pushAfterSync) {
      pushAfterSync = false;
      pushChanges();
    }
  }
}

/* ---------- Pengaturan koneksi Google Sheet ---------- */

function renderSyncSettings() {
  const urlEl = document.getElementById('sync-url');
  if (!urlEl) return;
  const cfg = sync.getConfig();
  if (document.activeElement !== urlEl && !urlEl.dataset.dirty) urlEl.value = cfg.url;
  const tokEl = document.getElementById('sync-token');
  if (document.activeElement !== tokEl && !tokEl.dataset.dirty) tokEl.value = cfg.token;

  const meta = sync.getMeta();
  const statusEl = document.getElementById('sync-status');
  const dotEl = document.getElementById('sync-dot');
  let text;
  let color;
  if (!sync.isConfigured()) {
    text = 'Belum terhubung — data hanya tersimpan di HP ini.';
    color = 'bg-slate-500';
  } else if (meta.lastError) {
    text = `Gagal: ${meta.lastError}`;
    color = 'bg-rose-400';
  } else if (meta.pending > 0) {
    text = `${meta.pending} perubahan menunggu dikirim.`;
    color = 'bg-amber-400';
  } else {
    text = meta.lastSync ? `Tersinkron • ${new Date(meta.lastSync).toLocaleString('id-ID')}` : 'Terhubung.';
    color = 'bg-limeaccent';
  }
  statusEl.textContent = text;
  dotEl.className = `w-2 h-2 rounded-full shrink-0 ${color}`;
  const headerDot = document.getElementById('header-sync-dot');
  if (headerDot) headerDot.className = `absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full ${color}`;
}

async function saveSyncSettings(e) {
  e.preventDefault();
  const urlEl = document.getElementById('sync-url');
  const tokEl = document.getElementById('sync-token');
  const url = urlEl.value.trim();
  const token = tokEl.value.trim();
  if (/github\.io/i.test(url)) {
    showToast('Itu alamat aplikasinya, bukan server. Ambil URL dari Apps Script: Terapkan → Kelola deployment → URL aplikasi web (…/exec).', 'error');
    return;
  }
  if (/script\.google\.com\/.*\/dev$/.test(url)) {
    showToast('URL berakhiran /dev hanya untuk uji coba. Pakai URL deployment yang berakhiran /exec.', 'error');
    return;
  }
  if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url)) {
    showToast('URL harus berbentuk https://script.google.com/macros/s/…/exec', 'error');
    return;
  }
  if (!token) {
    showToast('Token wajib diisi.', 'error');
    return;
  }
  sync.setConfig({ url, token });
  delete urlEl.dataset.dirty;
  delete tokEl.dataset.dirty;
  setLoading(true);
  try {
    await sync.ping();
  } catch (err) {
    setLoading(false);
    showToast('Tidak bisa terhubung: ' + err.message, 'error');
    renderSyncSettings();
    return;
  }
  setLoading(false);
  showToast('Terhubung! Menyinkronkan data…');
  await syncWithServer();
}

function manualSync() {
  return syncWithServer();
}

/**
 * =========================================================================
 * NAVIGASI TAB & SCROLL HELPERS
 * =========================================================================
 */
function switchTab(tabName) {
  const tabs = ['dashboard', 'transactions', 'budget', 'savings', 'planned', 'reports', 'settings'];
  tabs.forEach(t => {
    const el = document.getElementById(`tab-${t}`);
    if (el) el.classList.toggle('hidden', t !== tabName);
  });

  document.querySelectorAll('.nav-btn').forEach(btn => {
    const isTarget = btn.getAttribute('data-nav') === tabName;
    btn.className = isTarget
      ? 'nav-btn w-full flex items-center gap-3.5 px-4 py-2.5 rounded-xl text-sm font-medium transition-all bg-limeaccent/15 text-limeaccent'
      : 'nav-btn w-full flex items-center gap-3.5 px-4 py-2.5 rounded-xl text-sm font-medium text-slate-400 hover:text-slate-200 hover:bg-surface transition-all';
  });

  document.querySelectorAll('.nav-btn-mobile').forEach(btn => {
    const isTarget = btn.getAttribute('data-nav') === tabName;
    btn.className = isTarget
      ? 'nav-btn-mobile flex flex-col items-center justify-center flex-1 py-1 text-limeaccent'
      : 'nav-btn-mobile flex flex-col items-center justify-center flex-1 py-1 text-slate-400';
  });

  renderAll();
}

function openPlannedWithPillar(pillarKey) {
  switchTab('planned');
  const filterEl = document.getElementById('wish-filter-pillar');
  if (filterEl) {
    filterEl.value = pillarKey || 'all';
    renderKeinginanWishlist();
  }
}

function togglePillarFilterCard(pillarKey) {
  const filterEl = document.getElementById('wish-filter-pillar');
  if (!filterEl) return;
  filterEl.value = filterEl.value === pillarKey ? 'all' : pillarKey;
  renderKeinginanWishlist();
}

function scrollToAlerts() {
  switchTab('dashboard');
  const panel = document.getElementById('alerts-panel');
  if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/**
 * =========================================================================
 * HELPER FORMAT RUPIAH, TANGGAL, ID & PEMETAAN 4 PILAR ALOKASI
 * =========================================================================
 */
function formatRupiah(num) {
  const val = Math.round(Number(num) || 0);
  const sign = val < 0 ? '-' : '';
  const absStr = Math.abs(val).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}Rp${absStr}`;
}

function formatTanggalIndo(dateStr) {
  if (!dateStr) return '-';
  const parts = String(dateStr).split('-');
  if (parts.length !== 3) return dateStr;
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);
  if (isNaN(y) || isNaN(m) || isNaN(d) || !MONTH_NAMES[m]) return dateStr;
  return `${d} ${MONTH_NAMES[m]} ${y}`;
}

function generateId(prefix = 'id') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
}

function getCategoryPillarKey(cat) {
  if (!cat) return 'keinginan';
  // Pilar eksplisit (dipilih di form kategori) diutamakan. Tebakan dari nama hanya cadangan
  // untuk data lama, karena rapuh: "Kebutuhan Kucing" akan dianggap Pokok.
  if (PILLAR_KEYS.includes(cat.pillar)) return cat.pillar;
  const id =String(cat.id || '').toLowerCase();
  const name = String(cat.name || '').toLowerCase();

  if (id.includes('ponta') || id.includes('caca') || id.includes('pokok') || name.includes('pokok') || name.includes('kebutuhan')) {
    return 'pokok';
  }
  if (id.includes('save') || id.includes('tabung') || name.includes('tabung') || name.includes('invest') || name.includes('darurat')) {
    return 'tabungan';
  }
  if (id.includes('charity') || id.includes('sedekah') || name.includes('sedekah') || name.includes('zakat') || name.includes('infaq') || name.includes('amal')) {
    return 'sedekah';
  }
  return 'keinginan';
}

function getPillarBadgeStyle(pillarKey) {
  const styles = {
    pokok: 'bg-limeaccent/15 text-limeaccent border-limeaccent/30',
    keinginan: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
    tabungan: 'bg-purple-500/15 text-purple-400 border-purple-500/30',
    sedekah: 'bg-amber-500/15 text-amber-400 border-amber-500/30'
  };
  return styles[pillarKey] || styles.keinginan;
}

function getMonthlyTotals(month, year) {
  let monthIncome = 0;
  let monthSalary = 0;
  let monthBonusOther = 0;
  let monthExpense = 0;
  let yearIncome = 0;
  let yearExpense = 0;
  let prevMonthsBalance = 0;

  appState.transactions.forEach(tx => {
    if (!tx.date) return;
    const p = tx.date.split('-');
    const txYear = parseInt(p[0], 10);
    const txMonth = parseInt(p[1], 10) - 1;
    const amt = Number(tx.amount) || 0;

    // Hitung sisa uang dari seluruh bulan sebelum periode aktif (untuk Tabungan Lain)
    if (txYear < year || (txYear === year && txMonth < month)) {
      if (tx.type === 'income') prevMonthsBalance += amt;
      if (tx.type === 'expense') prevMonthsBalance -= amt;
    }

    if (txYear === year) {
      if (tx.type === 'income') yearIncome += amt;
      if (tx.type === 'expense') yearExpense += amt;

      if (txMonth === month) {
        if (tx.type === 'income') {
          monthIncome += amt;
          const cat = appState.categories.find(c => c.id === tx.categoryId);
          const catNameLower = cat ? String(cat.name || '').toLowerCase() : '';
          // Hanya Gaji Bulanan (c_inc1 atau nama mengandung 'gaji') yang menjadi patokan pembagian %
          if (tx.categoryId === 'c_inc1' || catNameLower.includes('gaji')) {
            monthSalary += amt;
          } else {
            monthBonusOther += amt;
          }
        }
        if (tx.type === 'expense') monthExpense += amt;
      }
    }
  });

  const periodKey = `${year}-${String(month + 1).padStart(2, '0')}`;
  const alreadyAllocated = Number((appState.allocatedRolloverPeriods || {})[periodKey]) || 0;
  const availablePrevRollover = Math.max(0, prevMonthsBalance - alreadyAllocated);

  return {
    monthIncome,
    monthSalary,
    monthBonusOther,
    monthExpense,
    yearIncome,
    yearExpense,
    prevMonthsBalance,
    availablePrevRollover
  };
}

/**
 * =========================================================================
 * RENDER MASTER & DASHBOARD
 * =========================================================================
 */
/* ======================= CEK ITEM BULANAN ======================= */

function normalizeItem(str) {
  return String(str || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function isInMonth(dateStr, month, year) {
  if (!dateStr) return false;
  const p = String(dateStr).split('-');
  return parseInt(p[0], 10) === year && parseInt(p[1], 10) - 1 === month;
}

/** Pengeluaran bulan tsb yang keterangannya mengandung kata kunci (tanpa beda huruf besar/kecil). */
function getItemStats(query, month, year) {
  const q = normalizeItem(query);
  const list = q
    ? appState.transactions
        .filter(tx => tx.type === 'expense' && isInMonth(tx.date, month, year) && normalizeItem(tx.note).includes(q))
        .sort((x, y) => String(x.date).localeCompare(String(y.date)))
    : [];
  const total = list.reduce((sum, tx) => sum + (Number(tx.amount) || 0), 0);
  const byPerson = {};
  list.forEach(tx => {
    const p = tx.person || 'Bersama';
    byPerson[p] = byPerson[p] || { count: 0, total: 0 };
    byPerson[p].count += 1;
    byPerson[p].total += Number(tx.amount) || 0;
  });
  return { list, count: list.length, total, byPerson };
}

function renderItemCheck() {
  const resultEl = document.getElementById('item-check-result');
  if (!resultEl) return;
  const { month, year } = getSelectedPeriod();
  document.getElementById('item-check-period').textContent = `${MONTH_NAMES[month]} ${year}`;
  const query = document.getElementById('item-check-query').value;

  // Item paling sering bulan ini
  const groups = {};
  appState.transactions.forEach(tx => {
    if (tx.type !== 'expense' || !isInMonth(tx.date, month, year)) return;
    const key = normalizeItem(tx.note);
    if (!key) return;
    groups[key] = groups[key] || { label: tx.note.trim(), count: 0, total: 0 };
    groups[key].count += 1;
    groups[key].total += Number(tx.amount) || 0;
  });
  const top = Object.values(groups).sort((x, y) => y.count - x.count || y.total - x.total).slice(0, 8);
  document.getElementById('item-check-top').innerHTML = top.length
    ? top.map(g => `<button type="button" data-q="${escapeHtml(g.label)}" onclick="pickItemCheck(this.dataset.q)" class="px-3 py-1.5 rounded-lg bg-base border border-borderdark hover:border-limeaccent text-xs text-slate-200 transition-colors">${escapeHtml(g.label)} <span class="text-limeaccent font-semibold">${g.count}x</span></button>`).join('')
    : '<span class="text-xs text-slate-500">Belum ada pengeluaran bulan ini.</span>';

  if (!normalizeItem(query)) {
    resultEl.innerHTML = '<p class="text-xs text-slate-500">Ketik nama item atau ketuk salah satu item di bawah.</p>';
    return;
  }

  const cur = getItemStats(query, month, year);
  const prevM = month === 0 ? 11 : month - 1;
  const prevY = month === 0 ? year - 1 : year;
  const prev = getItemStats(query, prevM, prevY);
  const last = cur.list[cur.list.length - 1];
  const stat = (label, value, cls = 'text-white') => `<div class="bg-base border border-borderdark rounded-xl p-3"><p class="text-[11px] text-slate-400">${label}</p><p class="text-base font-bold ${cls} mt-0.5">${value}</p></div>`;

  resultEl.innerHTML = `
    <div class="space-y-3">
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        ${stat('Dibeli', `${cur.count}x`, 'text-limeaccent')}
        ${stat('Total', formatRupiah(cur.total), 'text-rose-400')}
        ${stat('Rata-rata', formatRupiah(cur.count ? cur.total / cur.count : 0))}
        ${stat('Terakhir', last ? formatTanggalIndo(last.date) : '-')}
      </div>
      <p class="text-[11px] text-slate-400">
        ${Object.entries(cur.byPerson).map(([p, v]) => `${escapeHtml(p)}: <strong class="text-slate-200">${v.count}x</strong> (${formatRupiah(v.total)})`).join(' • ') || 'Belum pernah dibeli bulan ini.'}
        <span class="text-slate-500"> • Bulan lalu: ${prev.count}x (${formatRupiah(prev.total)})</span>
      </p>
      ${cur.count ? `<div class="divide-y divide-borderdark/60 border border-borderdark rounded-xl overflow-hidden">${cur.list.map((tx, i) => `
        <div class="flex items-start gap-2 px-3 py-2 bg-base text-xs">
          <span class="text-slate-500 w-5 shrink-0">${i + 1}.</span>
          <div class="flex-1 min-w-0">
            <p class="text-slate-200 truncate">${escapeHtml(tx.note || '-')} <span class="text-slate-500">• ${escapeHtml(tx.person || 'Bersama')}</span></p>
            <p class="text-[11px] text-slate-500">${formatTanggalIndo(tx.date)}</p>
          </div>
          <span class="text-rose-400 font-semibold shrink-0">${formatRupiah(tx.amount)}</span>
        </div>`).join('')}</div>` : ''}
    </div>`;
}

function pickItemCheck(label) {
  document.getElementById('item-check-query').value = label;
  renderItemCheck();
}

/** Saran keterangan (autocomplete) agar penamaan konsisten — hitungan "berapa kali" bergantung pada nama yang sama. */
function renderNoteSuggestions() {
  const dl = document.getElementById('tx-note-suggestions');
  if (!dl) return;
  const freq = {};
  appState.transactions.forEach(tx => {
    const key = normalizeItem(tx.note);
    if (!key) return;
    freq[key] = freq[key] || { label: tx.note.trim(), count: 0 };
    freq[key].count += 1;
  });
  dl.innerHTML = Object.values(freq)
    .sort((x, y) => y.count - x.count)
    .slice(0, 300)
    .map(f => `<option value="${escapeHtml(f.label)}"></option>`)
    .join('');
}

/** Petunjuk di form catat: "Bulan ini sudah 3x beli 'bensin' (Rp150.000)". */
function updateTxNoteHint() {
  const hint = document.getElementById('tx-note-hint');
  if (!hint) return;
  const note = document.getElementById('tx-note').value;
  const date = document.getElementById('tx-date').value;
  const type = document.getElementById('tx-type').value;
  if (type !== 'expense' || normalizeItem(note).length < 3 || !date) {
    hint.classList.add('hidden');
    return;
  }
  const [y, m] = date.split('-').map(n => parseInt(n, 10));
  const stats = getItemStats(note, m - 1, y);
  hint.textContent = stats.count
    ? `${MONTH_NAMES[m - 1]}: sudah ${stats.count}x dibeli ("${note.trim()}"), total ${formatRupiah(stats.total)}. Ini akan jadi ke-${stats.count + 1}.`
    : `Belum pernah dibeli di ${MONTH_NAMES[m - 1]} ${y}.`;
  hint.classList.remove('hidden');
}

function renderAll() {
  renderDashboard();
  renderTransactionsTable();
  renderItemCheck();
  renderNoteSuggestions();
  renderBudgetViews();
  renderSavingsViews();
  renderKeinginanWishlist();
  renderPlannedView();
  renderReportsChartsAndTable();
  renderSettingsWallets();
}

function renderDashboard() {
  const { month, year } = getSelectedPeriod();
  const {
    monthIncome,
    monthSalary,
    monthBonusOther,
    monthExpense,
    availablePrevRollover
  } = getMonthlyTotals(month, year);
  const monthNet = monthIncome - monthExpense;

  const prevMonth = month === 0 ? 11 : month - 1;
  const prevYear = month === 0 ? year - 1 : year;
  const prevTotals = getMonthlyTotals(prevMonth, prevYear);
  const prevNet = prevTotals.monthIncome - prevTotals.monthExpense;

  const totalBalance = appState.wallets.reduce((sum, w) => sum + (Number(w.balance) || 0), 0);
  document.getElementById('kpi-total-balance').textContent = appState.hideBalance ? '••••••••' : formatRupiah(totalBalance);
  document.getElementById('kpi-month-income').textContent = appState.hideBalance ? '••••••' : formatRupiah(monthIncome);
  document.getElementById('kpi-month-salary').textContent = appState.hideBalance ? '••••••' : formatRupiah(monthSalary);
  document.getElementById('kpi-month-bonus').textContent = appState.hideBalance ? '••••••' : formatRupiah(monthBonusOther);
  document.getElementById('kpi-month-expense').textContent = appState.hideBalance ? '••••••' : formatRupiah(monthExpense);
  document.getElementById('kpi-month-net').textContent = appState.hideBalance ? '••••••' : formatRupiah(monthNet);
  document.getElementById('kpi-prev-rollover').textContent = appState.hideBalance ? '••••••' : formatRupiah(availablePrevRollover);

  const badgeEl = document.getElementById('kpi-growth-badge');
  if (prevNet > 0) {
    const pct = (((monthNet - prevNet) / prevNet) * 100).toFixed(1);
    const isUp = Number(pct) >= 0;
    badgeEl.textContent = `${isUp ? '↑' : '↓'} ${Math.abs(pct)}%`;
    badgeEl.className = isUp
      ? 'inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-limeaccent/15 text-limeaccent text-[11px] font-semibold'
      : 'inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/15 text-rose-400 text-[11px] font-semibold';
  } else if (monthNet > 0) {
    badgeEl.textContent = '↑ +100%';
    badgeEl.className = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-limeaccent/15 text-limeaccent text-[11px] font-semibold';
  } else {
    badgeEl.textContent = '0%';
    badgeEl.className = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800 text-slate-400 text-[11px] font-semibold';
  }

  const spentMap = {};
  appState.transactions.forEach(tx => {
    if (tx.type !== 'expense' || !tx.date) return;
    const p = tx.date.split('-');
    if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
      spentMap[tx.categoryId] = (spentMap[tx.categoryId] || 0) + (Number(tx.amount) || 0);
    }
  });

  const expenseCats = appState.categories.filter(c => c.kind === 'expense');
  const totalAllocatedPct = expenseCats.reduce((s, c) => s + (Number(c.percentage) || 0), 0);
  // Patokan pembagian persentase HANYA menggunakan Uang Gaji (monthSalary)
  const totalBudgetRp = Math.round((totalAllocatedPct / 100) * monthSalary);
  document.getElementById('total-budget-header').textContent = formatRupiah(totalBudgetRp);

  const pillars = [
    { key: 'pokok', title: 'Kebutuhan Pokok', badgeBg: 'bg-limeaccent/15 text-limeaccent', barColor: 'bg-limeaccent', iconColor: 'text-limeaccent bg-limeaccent/10' },
    { key: 'keinginan', title: 'Keinginan', badgeBg: 'bg-sky-500/15 text-sky-400', barColor: 'bg-sky-400', iconColor: 'text-sky-400 bg-sky-500/10' },
    { key: 'tabungan', title: 'Tabungan', badgeBg: 'bg-purple-500/15 text-purple-400', barColor: 'bg-purple-400', iconColor: 'text-purple-400 bg-purple-500/10' },
    { key: 'sedekah', title: 'Sedekah', badgeBg: 'bg-amber-500/15 text-amber-400', barColor: 'bg-amber-400', iconColor: 'text-amber-400 bg-amber-500/10' }
  ];

  const alerts = [];
  if (availablePrevRollover > 0) {
    alerts.push({
      type: 'info',
      title: `Tabungan Lain (Sisa Bulan Lalu): ${formatRupiah(availablePrevRollover)}`,
      desc: 'Dana dari bulan sebelumnya otomatis dipisahkan agar tidak bercampur dengan Gaji bulan ini.'
    });
  }
  if (monthBonusOther > 0) {
    alerts.push({
      type: 'tip',
      title: `Bonus / Pemasukan Lain: ${formatRupiah(monthBonusOther)}`,
      desc: 'Dicatat terpisah di Pemasukan Lainnya sehingga pembagian % Gaji tidak tumpang tindih.'
    });
  }

  document.getElementById('dashboard-budget-cards').innerHTML = pillars.map(p => {
    const cats = expenseCats.filter(c => getCategoryPillarKey(c) === p.key);
    const pct = cats.reduce((s, c) => s + (Number(c.percentage) || 0), 0);
    // Dihitung murni dari monthSalary (Gaji Bulanan)
    const jatah = Math.round((pct / 100) * monthSalary);
    const terpakai = cats.reduce((s, c) => s + (spentMap[c.id] || 0), 0);
    const sisa = jatah - terpakai;
    const usedRatio = jatah > 0 ? Math.min(100, Math.round((terpakai / jatah) * 100)) : 0;

    if (jatah > 0 && terpakai > jatah) {
      alerts.push({
        type: 'danger',
        title: `Anggaran ${p.title} melebihi jatah Gaji!`,
        desc: `Terpakai ${formatRupiah(terpakai)} dari patokan ${formatRupiah(jatah)}.`
      });
    } else if (jatah > 0 && usedRatio >= 80) {
      alerts.push({
        type: 'warn',
        title: `Anggaran ${p.title} terpakai ${usedRatio}%`,
        desc: `Sisa jatah Gaji bulan ini tinggal ${formatRupiah(sisa)}.`
      });
    }

    let subDetail = '';
    if (p.key === 'pokok' && cats.length > 1) {
      subDetail = `<div class="text-[10px] text-slate-400 pt-1 flex items-center justify-between border-t border-borderdark/60 mt-2">
        ${cats.map(mc => {
          const mcJatah = Math.round(((Number(mc.percentage) || 0) / 100) * monthSalary);
          const mcSisa = mcJatah - (spentMap[mc.id] || 0);
          const mcPct = Number(mc.percentage) || 0;
          const label = mc.name.includes('Ponta') ? `Ponta (${mcPct}%)` : (mc.name.includes('Caca') ? `Caca (${mcPct}%)` : `${mc.name} (${mcPct}%)`);
          return `<span>${label}: <strong class="text-slate-200">${formatRupiah(mcSisa)}</strong></span>`;
        }).join('')}
      </div>`;
    }

    return `
      <div onclick="openPlannedWithPillar('${p.key}')" class="cursor-pointer bg-surface hover:bg-surfaceHover border border-borderdark rounded-2xl p-4 flex flex-col justify-between transition-all">
        <div>
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <div class="w-8 h-8 rounded-xl ${p.iconColor} flex items-center justify-center shrink-0">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
              </div>
              <span class="text-xs font-semibold text-slate-200 truncate">${p.title}</span>
            </div>
            <span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${p.badgeBg} shrink-0">${pct}%</span>
          </div>

          <p class="text-lg sm:text-xl font-extrabold text-white mt-3 tracking-tight">${formatRupiah(jatah)}</p>
          <span class="text-[11px] text-slate-400 block mt-0.5">Terpakai: ${formatRupiah(terpakai)}</span>

          <div class="flex items-center gap-2 mt-2.5">
            <div class="flex-1 h-1.5 bg-slate-800 rounded-full overflow-hidden">
              <div class="${terpakai > jatah && jatah > 0 ? 'bg-rose-500' : p.barColor} h-full rounded-full transition-all duration-500" style="width: ${usedRatio}%"></div>
            </div>
            <span class="text-[11px] text-slate-400 font-medium">${usedRatio}%</span>
          </div>
        </div>

        <div class="mt-2.5">
          <span class="text-[11px] ${sisa < 0 ? 'text-rose-400 font-semibold' : 'text-slate-300'} block">Sisa: ${formatRupiah(sisa)}</span>
          ${subDetail}
        </div>
      </div>
    `;
  }).join('');

  renderDailyCashflowChart(month, year);

  const savContainer = document.getElementById('dashboard-savings-list');
  if (appState.savingsGoals.length === 0) {
    savContainer.innerHTML = `<p class="text-xs text-slate-500 py-6 text-center">Belum ada target tabungan (Rp0).</p>`;
  } else {
    savContainer.innerHTML = appState.savingsGoals.slice(0, 3).map(g => {
      const pct = g.target > 0 ? Math.min(100, Math.round((g.current / g.target) * 100)) : 0;
      return `
        <div class="bg-base border border-borderdark rounded-xl p-3 space-y-1.5">
          <div class="flex items-center justify-between text-xs">
            <span class="font-semibold text-white truncate">${escapeHtml(g.name)}</span>
            <span class="text-purple-400 font-bold">${pct}%</span>
          </div>
          <p class="text-[11px] text-slate-400">${formatRupiah(g.current)} / ${formatRupiah(g.target)}</p>
          <div class="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
            <div class="bg-purple-400 h-full rounded-full" style="width: ${pct}%"></div>
          </div>
        </div>
      `;
    }).join('');
  }

  const recentContainer = document.getElementById('dashboard-recent-tx');
  const sortedTx = appState.transactions.slice().sort((a, b) => b.date.localeCompare(a.date));
  if (sortedTx.length === 0) {
    recentContainer.innerHTML = `<p class="text-xs text-slate-500 py-8 text-center">Belum ada catatan transaksi (Rp0).</p>`;
  } else {
    recentContainer.innerHTML = sortedTx.slice(0, 5).map(tx => {
      const cat = appState.categories.find(c => c.id === tx.categoryId);
      const isInc = tx.type === 'income';
      const isExp = tx.type === 'expense';
      const sign = isInc ? '+' : (isExp ? '-' : '⇄');
      const amtClass = isInc ? 'text-limeaccent' : (isExp ? 'text-rose-400' : 'text-sky-400');
      const iconBg = isInc ? 'bg-limeaccent/15 text-limeaccent' : (isExp ? 'bg-rose-500/15 text-rose-400' : 'bg-sky-500/15 text-sky-400');

      return `
        <div class="py-3 flex items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-9 h-9 rounded-xl ${iconBg} flex items-center justify-center font-bold text-xs shrink-0">
              ${sign}
            </div>
            <div class="min-w-0">
              <p class="text-xs sm:text-sm font-semibold text-white truncate">${escapeHtml(tx.note || '-')}</p>
              <p class="text-[11px] text-slate-400 truncate">${tx.type === 'transfer' ? 'Transfer Dompet' : (cat ? escapeHtml(cat.name) : '-')} • ${escapeHtml(tx.person || 'Bersama')}</p>
            </div>
          </div>
          <div class="text-right shrink-0">
            <p class="text-xs sm:text-sm font-bold ${amtClass}">${sign}${formatRupiah(tx.amount)}</p>
            <p class="text-[10px] text-slate-500">${formatTanggalIndo(tx.date)}</p>
          </div>
        </div>
      `;
    }).join('');
  }

  appState.plannedItems.slice(0, 2).forEach(pl => {
    alerts.push({
      type: 'info',
      title: `Rencana pembelian: ${pl.name}`,
      desc: `Target: ${formatTanggalIndo(pl.date)} • Estimasi: ${formatRupiah(pl.amount)}`
    });
  });

  const savePct = expenseCats.filter(c => getCategoryPillarKey(c) === 'tabungan').reduce((s, c) => s + (Number(c.percentage) || 0), 0);
  const saveJatah = Math.round((savePct / 100) * monthSalary);
  if (saveJatah > 0) {
    alerts.push({
      type: 'tip',
      title: `Alokasi Tabungan dari Gaji (${savePct}%)`,
      desc: `Patokan Tabungan Gaji bulan ini: ${formatRupiah(saveJatah)}.`
    });
  }

  const bellDot = document.getElementById('bell-dot');
  if (bellDot) bellDot.classList.toggle('hidden', alerts.length === 0);

  const alertList = document.getElementById('dashboard-alerts-list');
  if (alerts.length === 0) {
    alertList.innerHTML = `
      <div class="bg-base border border-borderdark rounded-xl p-4 text-xs text-slate-400 leading-relaxed">
        Semua pos anggaran dalam kondisi aman (Rp0). Mulai catat pemasukan gaji untuk melihat pembagian persentase otomatis.
      </div>
    `;
  } else {
    alertList.innerHTML = alerts.slice(0, 4).map(al => {
      const iconStyle = al.type === 'danger'
        ? 'bg-rose-500/15 text-rose-400'
        : (al.type === 'warn' ? 'bg-amber-500/15 text-amber-400' : 'bg-sky-500/15 text-sky-400');
      return `
        <div class="bg-base border border-borderdark rounded-xl p-3 flex items-start gap-3">
          <div class="w-8 h-8 rounded-lg ${iconStyle} flex items-center justify-center text-xs font-bold shrink-0">!</div>
          <div class="min-w-0">
            <p class="text-xs font-semibold text-white truncate">${escapeHtml(al.title)}</p>
            <p class="text-[11px] text-slate-400 mt-0.5">${escapeHtml(al.desc)}</p>
          </div>
        </div>
      `;
    }).join('');
  }
}

function renderDailyCashflowChart(month, year) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const labels = Array.from({ length: daysInMonth }, (_, i) => String(i + 1));
  const incDaily = new Array(daysInMonth).fill(0);
  const expDaily = new Array(daysInMonth).fill(0);

  appState.transactions.forEach(tx => {
    if (!tx.date) return;
    const p = tx.date.split('-');
    if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
      const dayIdx = parseInt(p[2], 10) - 1;
      if (dayIdx >= 0 && dayIdx < daysInMonth) {
        const amt = Number(tx.amount) || 0;
        if (tx.type === 'income') incDaily[dayIdx] += amt;
        if (tx.type === 'expense') expDaily[dayIdx] += amt;
      }
    }
  });

  const canvas = document.getElementById('dailyCashflowChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (dailyChartInstance) dailyChartInstance.destroy();

  dailyChartInstance = new Chart(ctx, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Pemasukan', data: incDaily, backgroundColor: '#A3E635', borderRadius: 4 },
        { label: 'Pengeluaran', data: expDaily, backgroundColor: '#F43F5E', borderRadius: 4 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${formatRupiah(c.raw)}` } }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#64748B', font: { size: 10 } } },
        y: {
          grid: { color: '#1D2536' },
          ticks: {
            color: '#64748B',
            font: { size: 10 },
            callback: (v) => v >= 1000000 ? (v / 1000000).toFixed(1).replace(/\.0$/, '') + ' jt' : (v >= 1000 ? Math.round(v / 1000) + ' rb' : v)
          }
        }
      }
    }
  });
}

/**
 * =========================================================================
 * RENDER TAB TRANSACTIONS
 * =========================================================================
 */
function renderTransactionsTable() {
  const { month, year } = getSelectedPeriod();
  const typeFilter = document.getElementById('tx-filter-type').value;
  const personFilter = document.getElementById('tx-filter-person').value;
  const keyword = (document.getElementById('tx-search').value || '').toLowerCase().trim();

  const monthTx = appState.transactions.filter(tx => {
    if (!tx.date) return false;
    const p = tx.date.split('-');
    return parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month;
  });

  const persons = ['Ponta', 'Caca', 'Bersama'];
  document.getElementById('person-summary-grid').innerHTML = persons.map(person => {
    let inc = 0;
    let exp = 0;
    monthTx.forEach(tx => {
      if ((tx.person || 'Bersama') === person) {
        if (tx.type === 'income') inc += Number(tx.amount) || 0;
        if (tx.type === 'expense') exp += Number(tx.amount) || 0;
      }
    });
    return `
      <div class="bg-surface border border-borderdark rounded-2xl p-4 flex items-center justify-between">
        <div>
          <span class="text-xs font-semibold text-white">${person}</span>
          <p class="text-[11px] text-slate-400 mt-1">Masuk: <span class="text-limeaccent font-medium">${formatRupiah(inc)}</span></p>
          <p class="text-[11px] text-slate-400">Keluar: <span class="text-rose-400 font-medium">${formatRupiah(exp)}</span></p>
        </div>
        <div class="text-right">
          <span class="text-[10px] text-slate-500 block">Selisih</span>
          <span class="text-sm font-bold ${inc - exp >= 0 ? 'text-white' : 'text-rose-400'}">${formatRupiah(inc - exp)}</span>
        </div>
      </div>
    `;
  }).join('');

  const filtered = monthTx
    .filter(tx => {
      if (typeFilter !== 'all' && tx.type !== typeFilter) return false;
      if (personFilter !== 'all' && (tx.person || 'Bersama') !== personFilter) return false;
      if (keyword && !(tx.note || '').toLowerCase().includes(keyword)) return false;
      return true;
    })
    .sort((a, b) => b.date.localeCompare(a.date));

  const tbody = document.getElementById('transactions-tbody');
  const emptyEl = document.getElementById('transactions-empty');

  if (filtered.length === 0) {
    tbody.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  const pBadge = {
    Ponta: 'bg-sky-500/15 text-sky-400',
    Caca: 'bg-pink-500/15 text-pink-400',
    Bersama: 'bg-amber-500/15 text-amber-400'
  };

  tbody.innerHTML = filtered.map(tx => {
    const cat = appState.categories.find(c => c.id === tx.categoryId);
    const wFrom = appState.wallets.find(w => w.id === tx.walletId);
    const wTo = appState.wallets.find(w => w.id === tx.walletToId);
    const person = tx.person || 'Bersama';

    const isInc = tx.type === 'income';
    const isExp = tx.type === 'expense';
    const sign = isInc ? '+' : (isExp ? '-' : '⇄');
    const amtColor = isInc ? 'text-limeaccent' : (isExp ? 'text-rose-400' : 'text-sky-400');
    const walletLabel = tx.type === 'transfer'
      ? `${wFrom ? escapeHtml(wFrom.name) : '?'} → ${wTo ? escapeHtml(wTo.name) : '?'}`
      : (wFrom ? escapeHtml(wFrom.name) : '-');

    return `
      <tr class="hover:bg-surfaceHover/60 transition-colors">
        <td class="py-3.5 px-4 text-right font-bold ${amtColor} whitespace-nowrap">${sign}${formatRupiah(tx.amount)}</td>
        <td class="py-3.5 px-4 font-medium text-white">${escapeHtml(tx.note || '-')}</td>
        <td class="py-3.5 px-4 text-slate-300">${tx.type === 'transfer' ? 'Pindah Saldo' : (cat ? escapeHtml(cat.name) : '-')}</td>
        <td class="py-3.5 px-4"><span class="px-2.5 py-0.5 rounded-full text-[11px] font-medium ${pBadge[person] || pBadge.Bersama}">${escapeHtml(person)}</span></td>
        <td class="py-3.5 px-4 text-slate-400 whitespace-nowrap">${formatTanggalIndo(tx.date)}</td>
        <td class="py-3.5 px-4 text-slate-400 whitespace-nowrap">${walletLabel}</td>
        <td class="py-3.5 px-4 text-center">
          <button onclick="deleteTransaction('${tx.id}')" class="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10" title="Hapus Transaksi">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

/**
 * =========================================================================
 * RENDER TAB BUDGET & PIE CHART PERSENTASE BULANAN
 * =========================================================================
 */
function renderBudgetViews() {
  const { month, year } = getSelectedPeriod();
  const { monthSalary } = getMonthlyTotals(month, year);

  const spentMap = {};
  appState.transactions.forEach(tx => {
    if (tx.type !== 'expense' || !tx.date) return;
    const p = tx.date.split('-');
    if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
      spentMap[tx.categoryId] = (spentMap[tx.categoryId] || 0) + (Number(tx.amount) || 0);
    }
  });

  const expenseCats = appState.categories.filter(c => c.kind === 'expense');
  const totalPct = expenseCats.reduce((s, c) => s + (Number(c.percentage) || 0), 0);
  const badge = document.getElementById('total-percentage-badge');
  badge.textContent = `${totalPct}%`;
  badge.className = totalPct === 100 ? 'text-limeaccent font-bold' : 'text-amber-400 font-bold';

  document.getElementById('budget-detail-list').innerHTML = appState.categories.map(cat => {
    const isInc = cat.kind === 'income';
    const pct = Number(cat.percentage) || 0;
    // Patokan persentase hanya membagi Uang Gaji (monthSalary)
    const jatah = Math.round((pct / 100) * monthSalary);
    const spent = spentMap[cat.id] || 0;
    const sisa = jatah - spent;
    const ratio = jatah > 0 ? Math.min(100, Math.round((spent / jatah) * 100)) : 0;
    const pillarKey = getCategoryPillarKey(cat);

    const incomeBadgeDesc = (cat.id === 'c_inc1' || cat.name.toLowerCase().includes('gaji'))
      ? 'Patokan utama pembagian anggaran % bulan ini'
      : 'Dicatat terpisah sebagai Dana Tambahan / Bonus (tidak masuk pembagian %)';

    return `
      <div class="bg-surface border border-borderdark rounded-2xl p-4 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-sm font-semibold text-white truncate">${escapeHtml(cat.name)}</span>
            ${isInc
              ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-400">Income</span>`
              : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${getPillarBadgeStyle(pillarKey)}">${pct}%</span>`}
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            ${!isInc ? `<button onclick="openPlannedWithPillar('${pillarKey}')" class="px-2.5 py-1 rounded-lg bg-base border border-borderdark hover:border-limeaccent text-[11px] text-limeaccent">Rencana Belanja →</button>` : ''}
            <button onclick="openCategoryModal('${cat.id}')" class="px-2.5 py-1 rounded-lg bg-base border border-borderdark hover:border-slate-500 text-[11px] text-slate-300">Edit</button>
            <button onclick="deleteCategory('${cat.id}')" class="px-2 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-[11px] text-rose-400">Hapus</button>
          </div>
        </div>

        ${!isInc ? `
          <div class="grid grid-cols-3 gap-2 text-xs pt-1">
            <div><span class="text-[10px] text-slate-400 block">Jatah Gaji (${pct}%)</span><strong class="text-white">${formatRupiah(jatah)}</strong></div>
            <div><span class="text-[10px] text-slate-400 block">Terpakai</span><strong class="text-rose-400">${formatRupiah(spent)}</strong></div>
            <div class="text-right"><span class="text-[10px] text-slate-400 block">Sisa</span><strong class="${sisa < 0 ? 'text-rose-400' : 'text-limeaccent'}">${formatRupiah(sisa)}</strong></div>
          </div>
          <div class="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
            <div class="${spent > jatah && jatah > 0 ? 'bg-rose-500' : 'bg-limeaccent'} h-full rounded-full" style="width: ${ratio}%"></div>
          </div>
        ` : `<p class="text-xs text-slate-400">${incomeBadgeDesc}</p>`}
      </div>
    `;
  }).join('');

  renderPieChartToCanvas('budgetPieChart', 'budget-pie-empty', budgetPieChartInstance, (inst) => {
    budgetPieChartInstance = inst;
  });
}

function renderPieChartToCanvas(canvasId, emptyId, existingChart, setChartCallback) {
  const { month, year } = getSelectedPeriod();
  const canvas = document.getElementById(canvasId);
  const emptyEl = document.getElementById(emptyId);
  if (!canvas) return;

  const catTotals = {};
  appState.transactions.forEach(tx => {
    if (tx.type !== 'expense' || !tx.date) return;
    const p = tx.date.split('-');
    if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
      const cat = appState.categories.find(c => c.id === tx.categoryId);
      const label = cat ? cat.name : 'Lainnya';
      catTotals[label] = (catTotals[label] || 0) + (Number(tx.amount) || 0);
    }
  });

  const labels = Object.keys(catTotals);
  const values = Object.values(catTotals);
  const total = values.reduce((s, v) => s + v, 0);

  if (existingChart) existingChart.destroy();

  if (total <= 0) {
    if (emptyEl) emptyEl.classList.remove('hidden');
    setChartCallback(null);
    return;
  }

  if (emptyEl) emptyEl.classList.add('hidden');
  const ctx = canvas.getContext('2d');
  const colors = ['#A3E635', '#38BDF8', '#C084FC', '#FBBF24', '#F43F5E', '#34D399', '#FB923C'];

  const inst = new Chart(ctx, {
    type: 'pie',
    data: {
      labels: labels.map((lbl, idx) => `${lbl} (${((values[idx] / total) * 100).toFixed(1)}%)`),
      datasets: [{
        data: values,
        backgroundColor: colors.slice(0, labels.length),
        borderColor: '#111622',
        borderWidth: 2
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { color: '#CBD5E1', font: { size: 11 }, padding: 12 } },
        tooltip: {
          callbacks: {
            label: (c) => {
              const pct = ((c.raw / total) * 100).toFixed(1);
              return `${formatRupiah(c.raw)} (${pct}%)`;
            }
          }
        }
      }
    }
  });

  setChartCallback(inst);
}

/**
 * =========================================================================
 * RENDER TAB SAVINGS
 * =========================================================================
 */
function renderSavingsViews() {
  const grid = document.getElementById('savings-full-grid');
  if (appState.savingsGoals.length === 0) {
    grid.innerHTML = `
      <div class="col-span-full bg-surface border border-borderdark rounded-2xl p-10 text-center">
        <p class="text-sm text-slate-300 font-medium">Belum ada target tabungan (Rp0)</p>
        <p class="text-xs text-slate-500 mt-1">Buat target tabungan seperti Dana Darurat, DP Rumah, atau Liburan.</p>
      </div>
    `;
    return;
  }

  grid.innerHTML = appState.savingsGoals.map(goal => {
    const pct = goal.target > 0 ? Math.min(100, Math.round((goal.current / goal.target) * 100)) : 0;
    const sisa = Math.max(0, (Number(goal.target) || 0) - (Number(goal.current) || 0));
    return `
      <div class="bg-surface border border-borderdark rounded-2xl p-5 flex flex-col justify-between gap-4">
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <h3 class="text-sm font-semibold text-white truncate">${escapeHtml(goal.name)}</h3>
            <span class="px-2 py-0.5 rounded-full text-xs font-bold bg-purple-500/15 text-purple-300">${pct}%</span>
          </div>
          <p class="text-lg font-extrabold text-white">${formatRupiah(goal.current)} <span class="text-xs font-normal text-slate-400">/ ${formatRupiah(goal.target)}</span></p>
          <div class="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
            <div class="bg-purple-400 h-full rounded-full transition-all" style="width: ${pct}%"></div>
          </div>
          <p class="text-[11px] text-slate-400">Kurang: ${formatRupiah(sisa)}</p>
        </div>
        <div class="flex items-center gap-2 pt-2 border-t border-borderdark/70">
          <button onclick="openSavingsDepositModal('${goal.id}')" class="flex-1 py-2 rounded-xl bg-limeaccent hover:bg-lime-300 text-slate-950 font-semibold text-xs">+ Setor</button>
          <button onclick="deleteSavingsGoal('${goal.id}')" class="px-3 py-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 text-xs">Hapus</button>
        </div>
      </div>
    `;
  }).join('');
}

/**
 * =========================================================================
 * RENDER TAB PLANNED — RENCANA BELANJA MULTI-ALOKASI & VOLUME CHECKLIST
 * =========================================================================
 */
function renderKeinginanWishlist() {
  const { month, year } = getSelectedPeriod();
  const { monthSalary } = getMonthlyTotals(month, year);

  const spentMap = {};
  appState.transactions.forEach(tx => {
    if (tx.type !== 'expense' || !tx.date) return;
    const p = tx.date.split('-');
    if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
      spentMap[tx.categoryId] = (spentMap[tx.categoryId] || 0) + (Number(tx.amount) || 0);
    }
  });

  const list = (appState.keinginanWishlist || []).map(normalizeWishlistItem);
  appState.keinginanWishlist = list;

  const pillarDefs = [
    { key: 'pokok', title: 'Kebutuhan Pokok', badgeClass: 'bg-limeaccent/15 text-limeaccent', borderActive: 'border-limeaccent' },
    { key: 'keinginan', title: 'Keinginan', badgeClass: 'bg-sky-500/15 text-sky-400', borderActive: 'border-sky-400' },
    { key: 'tabungan', title: 'Tabungan', badgeClass: 'bg-purple-500/15 text-purple-400', borderActive: 'border-purple-400' },
    { key: 'sedekah', title: 'Sedekah', badgeClass: 'bg-amber-500/15 text-amber-400', borderActive: 'border-amber-400' }
  ];

  const activePillarFilter = document.getElementById('wish-filter-pillar').value;
  const pillarPlanTotals = { pokok: 0, keinginan: 0, tabungan: 0, sedekah: 0 };

  document.getElementById('wish-pillar-cards').innerHTML = pillarDefs.map(pDef => {
    const matchingCats = appState.categories.filter(c => c.kind === 'expense' && getCategoryPillarKey(c) === pDef.key);
    const totalPct = matchingCats.reduce((s, c) => s + (Number(c.percentage) || 0), 0);
    // Jatah Rencana Belanja dihitung murni dari Uang Gaji (monthSalary)
    const jatah = Math.round((totalPct / 100) * monthSalary);
    const terpakai = matchingCats.reduce((s, c) => s + (spentMap[c.id] || 0), 0);
    const sisaDana = jatah - terpakai;

    const itemsForPillar = list.filter(item => {
      const catObj = appState.categories.find(c => c.id === item.categoryId);
      return getCategoryPillarKey(catObj) === pDef.key;
    });

    let remainingPlannedCost = 0;
    let remainingQtyCount = 0;
    itemsForPillar.forEach(item => {
      const remQty = Math.max(0, item.volume - item.purchases.length);
      remainingQtyCount += remQty;
      remainingPlannedCost += remQty * (Number(item.predictedPrice) || 0);
    });
    pillarPlanTotals[pDef.key] = remainingPlannedCost;

    const sisaAkhir = sisaDana - remainingPlannedCost;
    const isSelected = activePillarFilter === pDef.key;

    let subPontaCacaHtml = '';
    if (pDef.key === 'pokok' && matchingCats.length > 1) {
      const detailParts = matchingCats.map(mc => {
        const mcJatah = Math.round(((Number(mc.percentage) || 0) / 100) * monthSalary);
        const mcSisa = mcJatah - (spentMap[mc.id] || 0);
        const mcPlan = itemsForPillar
          .filter(it => it.categoryId === mc.id)
          .reduce((s, it) => s + Math.max(0, it.volume - it.purchases.length) * (Number(it.predictedPrice) || 0), 0);
        const shortName = mc.name.includes('Ponta') ? 'Ponta' : (mc.name.includes('Caca') ? 'Caca' : mc.name);
        return `${shortName}: Sisa ${formatRupiah(mcSisa)} (Plan ${formatRupiah(mcPlan)})`;
      });
      subPontaCacaHtml = `<p class="text-[10px] text-slate-500 leading-snug">${detailParts.join(' • ')}</p>`;
    }

    let statusLine = '';
    if (remainingQtyCount === 0) {
      statusLine = `<span class="text-slate-500">0x sisa direncanakan</span>`;
    } else if (sisaAkhir >= 0) {
      statusLine = `<span class="text-limeaccent">Sisa akhir: ${formatRupiah(sisaAkhir)}</span>`;
    } else {
      statusLine = `<span class="text-rose-400">Kurang: ${formatRupiah(Math.abs(sisaAkhir))}</span>`;
    }

    return `
      <div onclick="togglePillarFilterCard('${pDef.key}')" class="cursor-pointer bg-base hover:bg-surfaceHover border ${isSelected ? pDef.borderActive : 'border-borderdark'} rounded-xl p-3.5 transition-all space-y-2 flex flex-col justify-between">
        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-semibold text-white">${pDef.title}</span>
            <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${pDef.badgeClass}">${totalPct}%</span>
          </div>
          <div class="flex items-baseline justify-between text-xs pt-0.5">
            <span class="text-slate-400">Sisa Dana Pos:</span>
            <span class="font-bold ${sisaDana < 0 ? 'text-rose-400' : 'text-white'}">${formatRupiah(sisaDana)}</span>
          </div>
          <div class="flex items-baseline justify-between text-xs">
            <span class="text-slate-400">Sisa Rencana (${remainingQtyCount}x):</span>
            <span class="font-semibold text-amber-300">${formatRupiah(remainingPlannedCost)}</span>
          </div>
          ${subPontaCacaHtml}
        </div>
        <div class="text-[11px] pt-1.5 border-t border-borderdark/70 flex items-center justify-between">
          ${statusLine}
          <span class="text-[10px] text-slate-500">${isSelected ? '✓ Terfilter' : 'Filter'}</span>
        </div>
      </div>
    `;
  }).join('');

  const grandTotalPlanned = Object.values(pillarPlanTotals).reduce((s, v) => s + v, 0);
  document.getElementById('wish-bar-total-label').innerHTML = `Sisa Rencana Belum Terbeli: <strong class="text-white">${formatRupiah(grandTotalPlanned)}</strong>`;
  const barContainer = document.getElementById('wish-allocation-bar');
  if (grandTotalPlanned <= 0) {
    barContainer.innerHTML = `<div class="w-full h-full bg-slate-800"></div>`;
  } else {
    const barColors = {
      pokok: 'bg-limeaccent',
      keinginan: 'bg-sky-400',
      tabungan: 'bg-purple-400',
      sedekah: 'bg-amber-400'
    };
    barContainer.innerHTML = ['pokok', 'keinginan', 'tabungan', 'sedekah']
      .filter(k => pillarPlanTotals[k] > 0)
      .map(k => {
        const wPct = ((pillarPlanTotals[k] / grandTotalPlanned) * 100).toFixed(1);
        return `<div class="${barColors[k]} h-full transition-all duration-500" style="width: ${wPct}%" title="${k.toUpperCase()}: ${formatRupiah(pillarPlanTotals[k])} (${wPct}%)"></div>`;
      })
      .join('');
  }

  const statusFilter = document.getElementById('wish-filter-status').value;
  const personFilter = document.getElementById('wish-filter-person').value;
  const sortBy = document.getElementById('wish-sort-by').value;

  const filtered = list
    .filter(item => {
      const catObj = appState.categories.find(c => c.id === item.categoryId);
      const itemPillar = getCategoryPillarKey(catObj);
      if (activePillarFilter !== 'all' && itemPillar !== activePillarFilter) return false;

      const isComplete = item.purchases.length >= item.volume;
      if (statusFilter === 'pending' && isComplete) return false;
      if (statusFilter === 'purchased' && !isComplete) return false;

      const person = item.person || 'Bersama';
      if (personFilter !== 'all' && person !== personFilter) return false;
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'vol_desc') return b.volume - a.volume;
      if (sortBy === 'price_asc') return (a.predictedPrice * a.volume) - (b.predictedPrice * b.volume);
      if (sortBy === 'price_desc') return (b.predictedPrice * b.volume) - (a.predictedPrice * a.volume);
      return 0;
    });

  let totalRemainingPredicted = 0;
  let totalRemainingChecks = 0;
  let totalActualBought = 0;
  let totalCheckedCount = 0;
  let totalPredictedForChecked = 0;

  filtered.forEach(item => {
    const boughtCount = item.purchases.length;
    const remCount = Math.max(0, item.volume - boughtCount);
    totalRemainingChecks += remCount;
    totalRemainingPredicted += remCount * item.predictedPrice;

    totalCheckedCount += boughtCount;
    totalActualBought += item.purchases.reduce((s, p) => s + (Number(p.actualPrice) || 0), 0);
    totalPredictedForChecked += boughtCount * item.predictedPrice;
  });

  const priceVariance = totalPredictedForChecked - totalActualBought;

  document.getElementById('wish-kpi-predicted').textContent = formatRupiah(totalRemainingPredicted);
  document.getElementById('wish-kpi-affordability').textContent = `${totalRemainingChecks}x pembelian menunggu dicentang`;

  document.getElementById('wish-kpi-actual').textContent = formatRupiah(totalActualBought);
  document.getElementById('wish-kpi-bought-count').textContent = `${totalCheckedCount}x pembelian sudah tercentang`;

  const diffEl = document.getElementById('wish-kpi-diff');
  const diffNoteEl = document.getElementById('wish-kpi-diff-note');
  if (totalCheckedCount === 0) {
    diffEl.textContent = 'Rp0';
    diffEl.className = 'text-base sm:text-lg font-bold text-white mt-1';
    diffNoteEl.textContent = 'Belum ada pembelian tercentang';
  } else if (priceVariance >= 0) {
    diffEl.textContent = `+${formatRupiah(priceVariance)}`;
    diffEl.className = 'text-base sm:text-lg font-bold text-limeaccent mt-1';
    diffNoteEl.textContent = 'Lebih hemat dari harga prediksi';
  } else {
    diffEl.textContent = `-${formatRupiah(Math.abs(priceVariance))}`;
    diffEl.className = 'text-base sm:text-lg font-bold text-rose-400 mt-1';
    diffNoteEl.textContent = 'Lebih tinggi dari harga prediksi';
  }

  const tbody = document.getElementById('wishlist-keinginan-tbody');
  const emptyEl = document.getElementById('wishlist-keinginan-empty');

  if (filtered.length === 0) {
    tbody.innerHTML = '';
    emptyEl.classList.remove('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  const pBadgeColors = {
    Ponta: 'bg-sky-500/15 text-sky-400',
    Caca: 'bg-pink-500/15 text-pink-400',
    Bersama: 'bg-amber-500/15 text-amber-400'
  };

  tbody.innerHTML = filtered.map(item => {
    const volume = item.volume;
    const boughtCount = item.purchases.length;
    const isComplete = boughtCount >= volume;
    const unitPred = Number(item.predictedPrice) || 0;
    const totalPred = unitPred * volume;
    const totalActual = item.purchases.reduce((s, p) => s + (Number(p.actualPrice) || 0), 0);
    const person = item.person || 'Bersama';

    const catObj = appState.categories.find(c => c.id === item.categoryId);
    const catName = catObj ? catObj.name : 'Keinginan';
    const catPct = catObj ? (Number(catObj.percentage) || 0) : 25;
    const pillarKey = getCategoryPillarKey(catObj);
    const pillarBadgeClass = getPillarBadgeStyle(pillarKey);
    const expenseCats = appState.categories.filter(c => c.kind === 'expense');

    const maxBoxesToShow = Math.min(volume, 12);
    let checkboxesHtml = '<div class="flex flex-wrap items-center gap-1.5">';
    for (let idx = 0; idx < maxBoxesToShow; idx++) {
      const purchaseRecord = item.purchases[idx];
      if (purchaseRecord) {
        checkboxesHtml += `
          <button type="button" onclick="handleWishlistSlotClick('${item.id}', ${idx})" class="w-6 h-6 rounded-md bg-limeaccent border border-limeaccent text-slate-950 font-bold text-[11px] inline-flex items-center justify-center shadow-sm hover:bg-lime-300 transition-all" title="✓ Ke-${idx + 1}: ${formatRupiah(purchaseRecord.actualPrice)} (${formatTanggalIndo(purchaseRecord.purchasedDate)}) — Klik untuk batalkan">
            ✓
          </button>
        `;
      } else {
        checkboxesHtml += `
          <button type="button" onclick="handleWishlistSlotClick('${item.id}', ${idx})" class="w-6 h-6 rounded-md bg-base border border-slate-600 hover:border-limeaccent text-slate-400 hover:text-limeaccent font-semibold text-[10px] inline-flex items-center justify-center transition-all" title="Klik untuk centang pembelian ke-${idx + 1}">
            ${idx + 1}
          </button>
        `;
      }
    }
    if (volume > 12 && !isComplete) {
      checkboxesHtml += `
        <button type="button" onclick="handleWishlistSlotClick('${item.id}', ${boughtCount})" class="px-2 h-6 rounded-md bg-base border border-limeaccent/50 hover:bg-limeaccent/15 text-limeaccent text-[10px] font-semibold">
          + Ke-${boughtCount + 1}
        </button>
      `;
    }
    checkboxesHtml += '</div>';
    checkboxesHtml += `<span class="block text-[10px] mt-1 font-medium ${isComplete ? 'text-limeaccent' : 'text-slate-400'}">${boughtCount} / ${volume} terbeli</span>`;

    let varianceTag = '';
    if (boughtCount > 0 && unitPred > 0) {
      const expectedForBought = unitPred * boughtCount;
      const diff = expectedForBought - totalActual;
      if (diff > 0) varianceTag = `<span class="block text-[10px] text-limeaccent">Hemat ${formatRupiah(diff)}</span>`;
      else if (diff < 0) varianceTag = `<span class="block text-[10px] text-rose-400">+${formatRupiah(Math.abs(diff))} dr prediksi</span>`;
      else varianceTag = `<span class="block text-[10px] text-slate-400">Sesuai prediksi</span>`;
    }

    let datesHtml = `<span class="text-[11px] px-2 py-0.5 rounded bg-base border border-borderdark text-slate-500">Belum terbeli</span>`;
    if (boughtCount > 0) {
      datesHtml = `<div class="space-y-0.5">${item.purchases.map((p, i) => `
        <div class="text-[11px] text-slate-200 flex items-center gap-1.5">
          <span class="text-limeaccent font-semibold">#${i + 1}:</span>
          <span>${formatTanggalIndo(p.purchasedDate)}</span>
          <span class="text-slate-500">(${formatRupiah(p.actualPrice)})</span>
        </div>
      `).join('')}</div>`;
    }

    return `
      <tr class="transition-colors ${isComplete ? 'bg-base/40 opacity-85' : 'hover:bg-surfaceHover/60'}">
        <td class="py-3.5 px-4 align-top">
          ${checkboxesHtml}
        </td>
        <td class="py-3.5 px-4 align-top">
          <div class="font-semibold ${isComplete ? 'line-through text-slate-400' : 'text-white'}">${escapeHtml(item.productName)}</div>
          <span class="inline-block mt-1 px-2 py-0.5 rounded-full text-[10px] font-medium ${pBadgeColors[person] || pBadgeColors.Bersama}">${escapeHtml(person)}</span>
        </td>
        <td class="py-3.5 px-4 whitespace-nowrap align-top">
          ${boughtCount > 0
            ? `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold border ${pillarBadgeClass}">${escapeHtml(catName)} (${catPct}%)</span>`
            : `<select onchange="quickChangeWishlistCategory('${item.id}', this.value)" class="px-2.5 py-1.5 rounded-lg text-xs font-semibold border cursor-pointer focus:outline-none ${pillarBadgeClass}">
                ${expenseCats.map(ec => `<option value="${ec.id}" class="bg-surface text-slate-200" ${ec.id === item.categoryId ? 'selected' : ''}>${escapeHtml(ec.name)} (${Number(ec.percentage) || 0}%)</option>`).join('')}
              </select>`}
        </td>
        <td class="py-3.5 px-4 text-center whitespace-nowrap align-top">
          <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold border ${isComplete ? 'bg-limeaccent/15 text-limeaccent border-limeaccent/30' : 'bg-sky-500/15 text-sky-300 border-sky-500/30'}">
            ${volume}x <span class="font-normal text-[10px] opacity-85">(${isComplete ? 'Selesai' : `Sisa ${volume - boughtCount}x`})</span>
          </span>
        </td>
        <td class="py-3.5 px-4 text-right whitespace-nowrap align-top">
          <div class="font-semibold text-slate-200">${formatRupiah(totalPred)}</div>
          ${volume > 1 ? `<span class="block text-[10px] text-slate-400">@ ${formatRupiah(unitPred)} × ${volume}</span>` : ''}
        </td>
        <td class="py-3.5 px-4 text-right whitespace-nowrap align-top">
          ${boughtCount > 0
            ? `<span class="font-bold text-limeaccent">${formatRupiah(totalActual)}</span>${varianceTag}`
            : `<span class="text-xs text-slate-500">-</span>`}
        </td>
        <td class="py-3.5 px-4 whitespace-nowrap align-top">
          ${datesHtml}
        </td>
        <td class="py-3.5 px-4 text-center whitespace-nowrap align-top">
          <div class="inline-flex items-center gap-1">
            <button onclick="openWishlistModal('${item.id}')" class="px-2.5 py-1 rounded-lg bg-base border border-borderdark hover:border-slate-500 text-xs text-slate-300 hover:text-white">Edit</button>
            <button onclick="deleteWishlistItem('${item.id}')" class="p-1.5 rounded-lg text-slate-500 hover:text-rose-400 hover:bg-rose-500/10" title="Hapus">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function populateWishlistCategoryOptions(selectEl, selectedCatId) {
  const expenseCats = appState.categories.filter(c => c.kind === 'expense');
  selectEl.innerHTML = expenseCats
    .map(c => `<option value="${c.id}" ${c.id === selectedCatId ? 'selected' : ''}>${escapeHtml(c.name)} (${Number(c.percentage) || 0}%)</option>`)
    .join('');
}

function selectWishlistPillar(pillarKey) {
  const matchingCat = appState.categories.find(c => c.kind === 'expense' && getCategoryPillarKey(c) === pillarKey);
  if (matchingCat) {
    document.getElementById('wish-category').value = matchingCat.id;
    handleWishlistCategoryChange();
  }
}

function syncWishlistPillarButtons() {
  const catId = document.getElementById('wish-category').value;
  const cat = appState.categories.find(c => c.id === catId);
  const activePillar = getCategoryPillarKey(cat);

  const activeClasses = {
    pokok: 'wish-pillar-btn p-2.5 rounded-xl border border-limeaccent bg-limeaccent/10 text-left transition-all',
    keinginan: 'wish-pillar-btn p-2.5 rounded-xl border border-sky-400 bg-sky-500/10 text-left transition-all',
    tabungan: 'wish-pillar-btn p-2.5 rounded-xl border border-purple-400 bg-purple-500/10 text-left transition-all',
    sedekah: 'wish-pillar-btn p-2.5 rounded-xl border border-amber-400 bg-amber-500/10 text-left transition-all'
  };
  const defaultClass = 'wish-pillar-btn p-2.5 rounded-xl border border-borderdark bg-base hover:bg-surfaceHover text-left transition-all';

  document.querySelectorAll('.wish-pillar-btn').forEach(btn => {
    const key = btn.getAttribute('data-wish-pillar');
    btn.className = key === activePillar ? (activeClasses[key] || defaultClass) : defaultClass;
  });
}

function updateWishlistModalBudgetPreview() {
  const previewEl = document.getElementById('wish-modal-budget-preview');
  if (!previewEl) return;

  const { month, year } = getSelectedPeriod();
  const { monthSalary } = getMonthlyTotals(month, year);
  const catId = document.getElementById('wish-category').value;
  const cat = appState.categories.find(c => c.id === catId);
  const volume = Math.max(1, Math.round(parseFloat(document.getElementById('wish-volume').value) || 1));
  const unitPredPrice = parseFloat(document.getElementById('wish-predicted').value) || 0;
  const totalPredPrice = volume * unitPredPrice;

  if (!cat) {
    previewEl.innerHTML = '';
    return;
  }

  const pct = Number(cat.percentage) || 0;
  const jatah = Math.round((pct / 100) * monthSalary);
  let spent = 0;
  appState.transactions.forEach(tx => {
    if (tx.type === 'expense' && tx.categoryId === cat.id && tx.date) {
      const p = tx.date.split('-');
      if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
        spent += Number(tx.amount) || 0;
      }
    }
  });

  const sisaPos = jatah - spent;
  const sisaSetelahBeli = sisaPos - totalPredPrice;
  const isEnough = sisaSetelahBeli >= 0;

  previewEl.innerHTML = `
    <div class="flex items-center justify-between text-slate-400">
      <span>Total Harga Prediksi (${volume}x × ${formatRupiah(unitPredPrice)}):</span>
      <span class="font-bold text-amber-300">${formatRupiah(totalPredPrice)}</span>
    </div>
    <div class="flex items-center justify-between text-slate-400">
      <span>Sisa Pos <strong class="text-slate-200">${escapeHtml(cat.name)} (${pct}%)</strong> Bulan Ini:</span>
      <span class="font-bold ${sisaPos < 0 ? 'text-rose-400' : 'text-white'}">${formatRupiah(sisaPos)}</span>
    </div>
    <div class="flex items-center justify-between pt-1 border-t border-borderdark/70">
      <span class="text-slate-400">Estimasi Sisa Setelah Alokasi Ini:</span>
      <span class="font-bold ${isEnough ? 'text-limeaccent' : 'text-amber-400'}">
        ${isEnough ? `${formatRupiah(sisaSetelahBeli)} (Cukup)` : `Kurang ${formatRupiah(Math.abs(sisaSetelahBeli))}`}
      </span>
    </div>
  `;
}

function handleWishlistCategoryChange() {
  const catId = document.getElementById('wish-category').value;
  const cat = appState.categories.find(c => c.id === catId);
  if (cat && cat.defaultPerson) {
    document.getElementById('wish-person').value = cat.defaultPerson;
  }
  syncWishlistPillarButtons();
  updateWishlistModalBudgetPreview();
}

function quickChangeWishlistCategory(itemId, newCatId) {
  const item = (appState.keinginanWishlist || []).find(w => w.id === itemId);
  if (!item) return;
  item.categoryId = newCatId;
  const cat = appState.categories.find(c => c.id === newCatId);
  persistData(() => showToast(`Alokasi "${item.productName}" dipindah ke ${cat ? cat.name : 'pos baru'}.`));
}

function openWishlistModal(itemId = null) {
  const titleEl = document.getElementById('modal-wishlist-title');
  const catSelect = document.getElementById('wish-category');
  const histWrap = document.getElementById('wish-modal-history-wrap');

  if (itemId) {
    const rawItem = (appState.keinginanWishlist || []).find(w => w.id === itemId);
    if (!rawItem) return;
    const item = normalizeWishlistItem(rawItem);

    titleEl.textContent = 'Edit Rencana Belanja';
    document.getElementById('wish-id').value = item.id;
    document.getElementById('wish-name').value = item.productName;
    populateWishlistCategoryOptions(catSelect, item.categoryId || 'c_exp_want');
    document.getElementById('wish-volume').value = item.volume;
    document.getElementById('wish-predicted').value = item.predictedPrice;
    document.getElementById('wish-person').value = item.person || 'Bersama';

    if (item.purchases.length > 0) {
      histWrap.classList.remove('hidden');
      document.getElementById('wish-modal-history-badge').textContent = `${item.purchases.length} / ${item.volume} terbeli`;
      document.getElementById('wish-modal-history-list').innerHTML = item.purchases.map((p, idx) => `
        <div class="flex items-center justify-between bg-surface border border-borderdark rounded-lg px-2.5 py-1.5">
          <span><strong class="text-limeaccent">#${idx + 1}</strong> • ${formatTanggalIndo(p.purchasedDate)} • <strong>${formatRupiah(p.actualPrice)}</strong></span>
          <button type="button" onclick="closeModal('modal-wishlist-item'); uncheckWishlistPurchase('${item.id}', ${idx})" class="text-[11px] text-rose-400 hover:underline">Batalkan</button>
        </div>
      `).join('');
    } else {
      histWrap.classList.add('hidden');
    }
  } else {
    titleEl.textContent = 'Tambah Rencana Belanja';
    document.getElementById('wish-id').value = '';
    document.getElementById('wish-name').value = '';

    const activeFilter = document.getElementById('wish-filter-pillar').value;
    let defaultCatId = 'c_exp_want';
    if (activeFilter !== 'all') {
      const found = appState.categories.find(c => c.kind === 'expense' && getCategoryPillarKey(c) === activeFilter);
      if (found) defaultCatId = found.id;
    }
    populateWishlistCategoryOptions(catSelect, defaultCatId);

    document.getElementById('wish-volume').value = 1;
    document.getElementById('wish-predicted').value = '';
    document.getElementById('wish-person').value = appState.activeUser || 'Bersama';
    histWrap.classList.add('hidden');
  }
  syncWishlistPillarButtons();
  updateWishlistModalBudgetPreview();
  document.getElementById('modal-wishlist-item').classList.remove('hidden');
}

function setWishlistVolume(val) {
  document.getElementById('wish-volume').value = val;
  updateWishlistModalBudgetPreview();
}

function submitWishlistItem(e) {
  e.preventDefault();
  if (!appState.keinginanWishlist) appState.keinginanWishlist = [];

  const id = document.getElementById('wish-id').value;
  const productName = document.getElementById('wish-name').value.trim();
  const categoryId = document.getElementById('wish-category').value || 'c_exp_want';
  const volume = Math.max(1, Math.round(parseFloat(document.getElementById('wish-volume').value) || 1));
  const predictedPrice = parseFloat(document.getElementById('wish-predicted').value) || 0;
  const person = document.getElementById('wish-person').value || 'Bersama';

  if (!productName) return;

  if (id) {
    const idx = appState.keinginanWishlist.findIndex(w => w.id === id);
    if (idx !== -1) {
      const existing = normalizeWishlistItem(appState.keinginanWishlist[idx]);
      existing.productName = productName;
      existing.categoryId = categoryId;
      existing.volume = volume;
      existing.predictedPrice = predictedPrice;
      existing.person = person;
      appState.keinginanWishlist[idx] = normalizeWishlistItem(existing);
    }
  } else {
    appState.keinginanWishlist.push(normalizeWishlistItem({
      id: generateId('wish'),
      productName,
      categoryId,
      volume,
      predictedPrice,
      actualPrice: 0,
      isPurchased: false,
      purchasedDate: '',
      person,
      purchases: []
    }));
  }

  closeModal('modal-wishlist-item');
  persistData(() => showToast('Rencana belanja berhasil disimpan!'));
}

function handleWishlistSlotClick(itemId, slotIndex) {
  const rawItem = (appState.keinginanWishlist || []).find(w => w.id === itemId);
  if (!rawItem) return;
  const item = normalizeWishlistItem(rawItem);

  if (slotIndex < item.purchases.length) {
    uncheckWishlistPurchase(item.id, slotIndex);
    return;
  }

  const nextPurchaseNum = item.purchases.length + 1;
  const catId = item.categoryId || 'c_exp_want';
  const catSel = document.getElementById('buy-wish-category');
  populateWishlistCategoryOptions(catSel, catId);
  const selectedCat = appState.categories.find(c => c.id === catId);

  document.getElementById('buy-wish-id').value = item.id;
  document.getElementById('buy-wish-title').textContent = `Konfirmasi Pembelian ke-${nextPurchaseNum} dari ${item.volume}`;
  document.getElementById('buy-wish-subtitle').textContent = `${item.productName} • Sisa ${item.volume - item.purchases.length}x lagi`;
  document.getElementById('buy-wish-pred-display').textContent = formatRupiah(item.predictedPrice);
  document.getElementById('buy-wish-actual-label').textContent = `Harga Saat Beli ke-${nextPurchaseNum} (Rp)`;
  document.getElementById('buy-wish-cat-label').textContent = selectedCat ? `${selectedCat.name} (${selectedCat.percentage}%)` : 'Keinginan (25%)';
  document.getElementById('buy-wish-actual').value = Number(item.predictedPrice) || '';
  document.getElementById('buy-wish-date').value = todayLocal();
  document.getElementById('buy-wish-person').value = item.person || 'Bersama';

  const walletSel = document.getElementById('buy-wish-wallet');
  walletSel.innerHTML = appState.wallets
    .map(w => `<option value="${w.id}">${escapeHtml(w.name)} (${formatRupiah(w.balance)})</option>`)
    .join('');
  document.getElementById('buy-wish-record-tx').checked = appState.wallets.length > 0;
  document.getElementById('buy-wish-wallet-wrap').classList.toggle('hidden', appState.wallets.length === 0);

  document.getElementById('modal-wishlist-buy').classList.remove('hidden');
}

function uncheckWishlistPurchase(itemId, purchaseIdx) {
  const idx = (appState.keinginanWishlist || []).findIndex(w => w.id === itemId);
  if (idx === -1) return;
  const item = normalizeWishlistItem(appState.keinginanWishlist[idx]);
  const targetPurchase = item.purchases[purchaseIdx];
  if (!targetPurchase) return;

  openConfirm(
    `Batalkan Centang Pembelian ke-${purchaseIdx + 1}?`,
    `Pembelian "${item.productName}" ke-${purchaseIdx + 1} (${formatRupiah(targetPurchase.actualPrice)} pada ${formatTanggalIndo(targetPurchase.purchasedDate)}) akan dibatalkan dan saldo dompet terkait dikembalikan.`,
    () => {
      if (targetPurchase.linkedTxId) {
        appState.transactions = appState.transactions.filter(t => t.id !== targetPurchase.linkedTxId);
      }
      item.purchases.splice(purchaseIdx, 1);
      appState.keinginanWishlist[idx] = normalizeWishlistItem(item);
      persistData(() => showToast(`Centang pembelian ke-${purchaseIdx + 1} dibatalkan.`));
    }
  );
}

function submitWishlistBuyConfirm(e) {
  e.preventDefault();
  const id = document.getElementById('buy-wish-id').value;
  const idx = (appState.keinginanWishlist || []).findIndex(w => w.id === id);
  if (idx === -1) return;

  const item = normalizeWishlistItem(appState.keinginanWishlist[idx]);
  const purchaseNum = item.purchases.length + 1;
  const selectedCatId = document.getElementById('buy-wish-category').value || item.categoryId || 'c_exp_want';
  const actualPrice = parseFloat(document.getElementById('buy-wish-actual').value) || 0;
  const purchasedDate = document.getElementById('buy-wish-date').value || todayLocal();
  const person = document.getElementById('buy-wish-person').value || 'Bersama';
  const recordTx = document.getElementById('buy-wish-record-tx').checked;

  let linkedTxId = '';
  if (recordTx && appState.wallets.length > 0 && actualPrice > 0) {
    const walletId = document.getElementById('buy-wish-wallet').value;
    const wallet = appState.wallets.find(w => w.id === walletId);
    const catObj = appState.categories.find(c => c.id === selectedCatId);

    if (wallet) {
      linkedTxId = generateId('tx');
      appState.transactions.push({
        id: linkedTxId,
        date: purchasedDate,
        type: 'expense',
        categoryId: selectedCatId,
        person,
        walletId: wallet.id,
        walletToId: '',
        amount: actualPrice,
        note: `Beli (${catObj ? catObj.name : 'Rencana'}) [${purchaseNum}/${item.volume}]: ${item.productName}`
      });
    }
  }

  item.categoryId = selectedCatId;
  item.purchases.push({
    actualPrice,
    purchasedDate,
    person,
    linkedTxId
  });
  appState.keinginanWishlist[idx] = normalizeWishlistItem(item);

  closeModal('modal-wishlist-buy');
  persistData(() => showToast(`"${item.productName}" tercentang (${item.purchases.length}/${item.volume})!`));
}

function deleteWishlistItem(itemId) {
  openConfirm('Hapus Rencana Belanja?', 'Item ini akan dihapus dari daftar rencana belanja.', () => {
    appState.keinginanWishlist = (appState.keinginanWishlist || []).filter(w => w.id !== itemId);
    persistData(() => showToast('Item rencana belanja dihapus.'));
  });
}

/**
 * =========================================================================
 * RENDER TAB PLANNED (JADWAL TAGIHAN)
 * =========================================================================
 */
function renderPlannedView() {
  const container = document.getElementById('planned-full-list');
  if (appState.plannedItems.length === 0) {
    container.innerHTML = `
      <div class="col-span-full bg-surface border border-borderdark rounded-2xl p-10 text-center">
        <p class="text-sm text-slate-300 font-medium">Belum ada jadwal tagihan mendatang</p>
        <p class="text-xs text-slate-500 mt-1">Tambahkan jadwal pengeluaran rutin mendatang agar otomatis muncul di peringatan Dashboard.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = appState.plannedItems
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(item => {
      const cat = appState.categories.find(c => c.id === item.categoryId);
      return `
        <div class="bg-surface border border-borderdark rounded-2xl p-5 flex items-center justify-between gap-4">
          <div class="space-y-1 min-w-0">
            <div class="flex items-center gap-2">
              <span class="text-sm font-semibold text-white truncate">${escapeHtml(item.name)}</span>
              <span class="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300">${escapeHtml(item.person || 'Bersama')}</span>
            </div>
            <p class="text-xs text-slate-400">Target: ${formatTanggalIndo(item.date)} • ${cat ? escapeHtml(cat.name) : '-'}</p>
            <p class="text-base font-bold text-limeaccent pt-0.5">${formatRupiah(item.amount)}</p>
          </div>
          <div class="flex flex-col gap-1.5 shrink-0">
            <button onclick="realizePlannedItem('${item.id}')" class="px-3 py-1.5 rounded-xl bg-limeaccent hover:bg-lime-300 text-slate-950 font-semibold text-xs transition-all">
              Realisasikan
            </button>
            <button onclick="deletePlannedItem('${item.id}')" class="px-3 py-1.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 text-xs font-medium">
              Hapus
            </button>
          </div>
        </div>
      `;
    }).join('');
}

/**
 * =========================================================================
 * RENDER TAB REPORTS
 * =========================================================================
 */
function renderReportsChartsAndTable() {
  const { year } = getSelectedPeriod();

  const monthlyIncome = new Array(12).fill(0);
  const monthlyExpense = new Array(12).fill(0);

  appState.transactions.forEach(tx => {
    if (!tx.date) return;
    const p = tx.date.split('-');
    if (parseInt(p[0], 10) === year) {
      const m = parseInt(p[1], 10) - 1;
      const amt = Number(tx.amount) || 0;
      if (tx.type === 'income') monthlyIncome[m] += amt;
      if (tx.type === 'expense') monthlyExpense[m] += amt;
    }
  });

  const ctxYear = document.getElementById('yearlyChart').getContext('2d');
  if (yearlyChartInstance) yearlyChartInstance.destroy();
  yearlyChartInstance = new Chart(ctxYear, {
    type: 'bar',
    data: {
      labels: MONTH_NAMES.map(m => m.substring(0, 3)),
      datasets: [
        { label: 'Pemasukan', data: monthlyIncome, backgroundColor: '#A3E635', borderRadius: 6 },
        { label: 'Pengeluaran', data: monthlyExpense, backgroundColor: '#F43F5E', borderRadius: 6 }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { labels: { color: '#94A3B8', font: { size: 11 } } },
        tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${formatRupiah(ctx.raw)}` } }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#94A3B8', font: { size: 11 } } },
        y: {
          grid: { color: '#1D2536' },
          ticks: {
            color: '#94A3B8',
            font: { size: 11 },
            callback: (val) => {
              if (val >= 1000000) return 'Rp ' + (val / 1000000).toFixed(1).replace(/\.0$/, '') + 'jt';
              if (val >= 1000) return 'Rp ' + Math.round(val / 1000) + 'rb';
              return 'Rp ' + val;
            }
          }
        }
      }
    }
  });

  renderPieChartToCanvas('categoryChart', 'category-chart-empty', categoryChartInstance, (inst) => {
    categoryChartInstance = inst;
  });

  const tbody = document.getElementById('yearly-recap-tbody');
  tbody.innerHTML = MONTH_NAMES.map((mName, idx) => {
    const { monthIncome, monthExpense } = getMonthlyTotals(idx, year);
    const diff = monthIncome - monthExpense;
    return `
      <tr class="hover:bg-surfaceHover/60 transition-colors">
        <td class="py-3 px-4 font-medium text-slate-200">${mName} ${year}</td>
        <td class="py-3 px-4 text-right text-limeaccent font-medium">${formatRupiah(monthIncome)}</td>
        <td class="py-3 px-4 text-right text-rose-400 font-medium">${formatRupiah(monthExpense)}</td>
        <td class="py-3 px-4 text-right font-semibold ${diff >= 0 ? 'text-white' : 'text-rose-400'}">${formatRupiah(diff)}</td>
      </tr>
    `;
  }).join('');
}

function renderSettingsWallets() {
  const wList = document.getElementById('manage-wallets-list');
  wList.innerHTML = appState.wallets.map(w => `
    <div class="bg-base border border-borderdark rounded-xl p-4 flex flex-col justify-between gap-3">
      <div>
        <div class="flex items-center justify-between">
          <span class="text-sm font-semibold text-white">${escapeHtml(w.name)}</span>
          <span class="text-[10px] px-2 py-0.5 rounded bg-surface text-slate-400">${escapeHtml(w.type)}</span>
        </div>
        <p class="text-base text-limeaccent font-bold mt-2">${formatRupiah(w.balance)}</p>
      </div>
      <div class="flex items-center gap-1.5 pt-1 border-t border-borderdark/60">
        <button onclick="openWalletModal('${w.id}')" class="flex-1 py-1.5 rounded-lg bg-surface hover:bg-surfaceHover text-xs text-slate-300">Edit</button>
        <button onclick="deleteWallet('${w.id}')" class="flex-1 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-xs text-rose-400">Hapus</button>
      </div>
    </div>
  `).join('');
}

/**
 * =========================================================================
 * CRUD TRANSAKSI HARIAN
 * =========================================================================
 */
function openTransactionModal(defaultType = 'expense') {
  if (appState.wallets.length === 0) {
    showToast('Tambahkan minimal 1 dompet di menu Settings.', 'error');
    switchTab('settings');
    return;
  }

  document.getElementById('form-transaction').reset();
  document.getElementById('tx-date').value = todayLocal();
  document.getElementById('tx-person').value = appState.activeUser || 'Bersama';
  setTxType(defaultType);
  setTxPerson(appState.activeUser || 'Bersama', true);
  updateTxNoteHint();
  document.getElementById('modal-transaction').classList.remove('hidden');
}

function setTxType(type) {
  document.getElementById('tx-type').value = type;

  const btnExp = document.getElementById('btn-type-expense');
  const btnInc = document.getElementById('btn-type-income');
  const btnTrf = document.getElementById('btn-type-transfer');

  const baseClass = 'py-2 rounded-lg text-xs font-semibold transition-all text-slate-400 hover:text-white';
  btnExp.className = type === 'expense' ? 'py-2 rounded-lg text-xs font-semibold transition-all bg-rose-500 text-white' : baseClass;
  btnInc.className = type === 'income' ? 'py-2 rounded-lg text-xs font-semibold transition-all bg-limeaccent text-slate-950' : baseClass;
  btnTrf.className = type === 'transfer' ? 'py-2 rounded-lg text-xs font-semibold transition-all bg-sky-500 text-slate-950' : baseClass;

  const catField = document.getElementById('field-tx-category');
  const personField = document.getElementById('field-tx-person');
  const walletToField = document.getElementById('field-tx-wallet-to');
  const walletLabel = document.getElementById('label-tx-wallet');

  // Label orang tetap tampil untuk semua jenis (termasuk transfer), karena selalu diisi pertama.
  personField.classList.remove('hidden');
  if (type === 'transfer') {
    catField.classList.add('hidden');
    walletToField.classList.remove('hidden');
    walletLabel.textContent = 'Dari Dompet Asal';
  } else {
    catField.classList.remove('hidden');
    walletToField.classList.add('hidden');
    walletLabel.textContent = type === 'income' ? 'Masuk ke Dompet / Rekening' : 'Sumber Dana (Dompet)';
  }

  populateTransactionDropdowns(type);
  preselectCategoryForPerson(document.getElementById('tx-person').value);
  updateTxNoteHint();
}

function populateTransactionDropdowns(type) {
  const walletSelect = document.getElementById('tx-wallet');
  const walletToSelect = document.getElementById('tx-wallet-to');
  const walletOptions = appState.wallets
    .map(w => `<option value="${w.id}">${escapeHtml(w.name)} (${formatRupiah(w.balance)})</option>`)
    .join('');

  walletSelect.innerHTML = walletOptions;
  walletToSelect.innerHTML = walletOptions;
  if (appState.wallets.length > 1) walletToSelect.selectedIndex = 1;

  if (type !== 'transfer') {
    const catSelect = document.getElementById('tx-category');
    const filteredCats = appState.categories.filter(c => c.kind === type);
    catSelect.innerHTML = filteredCats
      .map(c => {
        const pctInfo = type === 'expense' ? ` (${Number(c.percentage) || 0}%)` : '';
        return `<option value="${c.id}">${escapeHtml(c.name)}${pctInfo}</option>`;
      })
      .join('');
    handleCategorySelectionChange();
  }
}

/** Label orang diisi pertama, jadi kategori TIDAK lagi mengganti orang (versi lama melakukannya). */
function handleCategorySelectionChange() {}

/** Pilih otomatis kategori milik orang tsb (mis. Ponta -> "Kebutuhan Pokok (Ponta)"); tetap bisa diganti. */
function preselectCategoryForPerson(person) {
  if (document.getElementById('tx-type').value !== 'expense') return;
  const cat = appState.categories.find(c => c.kind === 'expense' && c.defaultPerson === person);
  if (cat) document.getElementById('tx-category').value = cat.id;
}

function setTxPerson(person, fromUser = false) {
  document.getElementById('tx-person').value = person;
  document.querySelectorAll('.person-btn').forEach(btn => {
    const isSelected = btn.getAttribute('data-person') === person;
    btn.className = isSelected
      ? 'person-btn py-2.5 rounded-xl text-xs font-semibold border border-limeaccent bg-limeaccent/15 text-limeaccent transition-all'
      : 'person-btn py-2.5 rounded-xl text-xs font-semibold border border-borderdark bg-base text-slate-300 hover:border-limeaccent/50 transition-all';
  });
  if (fromUser) preselectCategoryForPerson(person);
}

function submitTransaction(e) {
  e.preventDefault();
  const type = document.getElementById('tx-type').value;
  const amount = parseFloat(document.getElementById('tx-amount').value);
  const date = document.getElementById('tx-date').value;
  const categoryId = type === 'transfer' ? '' : document.getElementById('tx-category').value;
  const person = document.getElementById('tx-person').value || appState.activeUser || 'Bersama';
  const walletId = document.getElementById('tx-wallet').value;
  const walletToId = type === 'transfer' ? document.getElementById('tx-wallet-to').value : '';
  const note = document.getElementById('tx-note').value.trim();

  if (!amount || amount <= 0) {
    showToast('Nominal transaksi harus lebih dari Rp 0.', 'error');
    return;
  }

  if (type === 'transfer' && walletId === walletToId) {
    showToast('Dompet asal dan tujuan tidak boleh sama.', 'error');
    return;
  }

  const walletFrom = appState.wallets.find(w => w.id === walletId);
  if (!walletFrom) return;
  if (type === 'transfer' && !appState.wallets.find(w => w.id === walletToId)) return;
  // Saldo dompet tidak diubah manual lagi: dihitung ulang dari transaksi di deriveComputed().

  appState.transactions.push({
    id: generateId('tx'),
    date,
    type,
    categoryId,
    person,
    walletId,
    walletToId,
    amount,
    note
  });

  closeModal('modal-transaction');
  persistData(() => showToast('Transaksi berhasil dicatat!'));
}

function deleteTransaction(txId) {
  const tx = appState.transactions.find(t => t.id === txId);
  if (!tx) return;

  openConfirm(
    'Hapus Catatan Transaksi?',
    `Transaksi "${tx.note || '-'}" senilai ${formatRupiah(tx.amount)} akan dihapus dan saldo dompet akan dikembalikan.`,
    () => {
      // Saldo dompet otomatis kembali karena dihitung dari transaksi yang tersisa.
      appState.transactions = appState.transactions.filter(t => t.id !== txId);
      persistData(() => showToast('Transaksi berhasil dihapus.'));
    }
  );
}

/**
 * =========================================================================
 * CRUD TARGET TABUNGAN
 * =========================================================================
 */
function openSavingsModal() {
  document.getElementById('sav-id').value = '';
  document.getElementById('sav-name').value = '';
  document.getElementById('sav-target').value = '';
  document.getElementById('sav-current').value = 0;
  document.getElementById('modal-savings').classList.remove('hidden');
}

function submitSavingsGoal(e) {
  e.preventDefault();
  const name = document.getElementById('sav-name').value.trim();
  const target = parseFloat(document.getElementById('sav-target').value) || 0;
  const current = parseFloat(document.getElementById('sav-current').value) || 0;
  if (!name || target <= 0) return;

  appState.savingsGoals.push({
    id: generateId('sav'),
    name,
    target,
    initial: current,
    current
  });

  closeModal('modal-savings');
  persistData(() => showToast('Target tabungan ditambahkan!'));
}

function openSavingsDepositModal(savId) {
  const goal = appState.savingsGoals.find(g => g.id === savId);
  if (!goal) return;
  document.getElementById('sav-deposit-id').value = goal.id;
  document.getElementById('sav-deposit-label').textContent = `Target: ${goal.name} (${formatRupiah(goal.current)} / ${formatRupiah(goal.target)})`;
  document.getElementById('sav-deposit-amount').value = '';
  document.getElementById('modal-savings-deposit').classList.remove('hidden');
}

function submitSavingsDeposit(e) {
  e.preventDefault();
  const id = document.getElementById('sav-deposit-id').value;
  const amt = parseFloat(document.getElementById('sav-deposit-amount').value) || 0;
  const goal = appState.savingsGoals.find(g => g.id === id);
  if (!goal || amt <= 0) return;

  // Setoran disimpan sebagai baris sendiri (bukan menambah angka), jadi setoran dari dua HP tidak saling menimpa.
  appState.savingsDeposits.push({
    id: generateId('dep'),
    savingsId: goal.id,
    date: todayLocal(),
    amount: amt,
    person: appState.activeUser || 'Bersama',
    rolloverPeriod: '',
    note: ''
  });
  closeModal('modal-savings-deposit');
  persistData(() => showToast(`Berhasil menambah ${formatRupiah(amt)} ke ${goal.name}!`));
}

function deleteSavingsGoal(savId) {
  openConfirm('Hapus Target Tabungan?', 'Target tabungan ini akan dihapus dari daftar.', () => {
    appState.savingsGoals = appState.savingsGoals.filter(g => g.id !== savId);
    persistData(() => showToast('Target tabungan dihapus.'));
  });
}

/**
 * =========================================================================
 * PEMINDAHAN TABUNGAN LAIN (SISA BULAN SEBELUMNYA)
 * =========================================================================
 */
function openTransferPrevRolloverModal() {
  const { month, year } = getSelectedPeriod();
  const { availablePrevRollover } = getMonthlyTotals(month, year);

  if (availablePrevRollover <= 0) {
    showToast('Tidak ada sisa dana dari bulan sebelumnya (Rp0).', 'error');
    return;
  }

  document.getElementById('rollover-modal-amount').textContent = formatRupiah(availablePrevRollover);
  document.getElementById('rollover-move-amount').value = availablePrevRollover;
  document.getElementById('rollover-move-amount').max = availablePrevRollover;

  const goalSel = document.getElementById('rollover-target-goal');
  let opts = appState.savingsGoals.map(g => `<option value="${g.id}">${escapeHtml(g.name)} (${formatRupiah(g.current)} / ${formatRupiah(g.target)})</option>`).join('');
  opts += `<option value="__new__">+ Buat Target Tabungan Lain Baru</option>`;
  goalSel.innerHTML = opts;

  const toggleNewGoalInput = () => {
    document.getElementById('rollover-new-goal-wrap').classList.toggle('hidden', goalSel.value !== '__new__');
  };
  goalSel.onchange = toggleNewGoalInput;
  toggleNewGoalInput();

  document.getElementById('modal-rollover-transfer').classList.remove('hidden');
}

function submitRolloverToSavings(e) {
  e.preventDefault();
  const { month, year } = getSelectedPeriod();
  const { availablePrevRollover } = getMonthlyTotals(month, year);
  const moveAmt = parseFloat(document.getElementById('rollover-move-amount').value) || 0;

  if (moveAmt <= 0 || moveAmt > availablePrevRollover) {
    showToast('Nominal melebihi sisa dana bulan sebelumnya.', 'error');
    return;
  }

  const targetId = document.getElementById('rollover-target-goal').value;
  let targetGoalName = '';
  let goalId = targetId;

  if (targetId === '__new__') {
    const newName = (document.getElementById('rollover-new-goal-name').value || '').trim() || 'Tabungan Lain (Sisa Bulan Lalu)';
    goalId = generateId('sav');
    appState.savingsGoals.push({ id: goalId, name: newName, target: moveAmt, initial: 0, current: 0 });
    targetGoalName = newName;
  } else {
    const goal = appState.savingsGoals.find(g => g.id === targetId);
    if (!goal) return;
    targetGoalName = goal.name;
  }

  // Dicatat sebagai setoran bertanda periode. Jumlah yang sudah dipindah per periode dihitung dari sini
  // (versi lama menyimpannya hanya di HP, jadi HP lain bisa memindahkan sisa yang sama dua kali).
  const periodKey = `${year}-${String(month + 1).padStart(2, '0')}`;
  appState.savingsDeposits.push({
    id: generateId('dep'),
    savingsId: goalId,
    date: todayLocal(),
    amount: moveAmt,
    person: appState.activeUser || 'Bersama',
    rolloverPeriod: periodKey,
    note: 'Sisa bulan lalu'
  });

  closeModal('modal-rollover-transfer');
  persistData(() => showToast(`${formatRupiah(moveAmt)} berhasil masuk ke "${targetGoalName}"!`));
}

/**
 * =========================================================================
 * CRUD RENCANA PEMBELIAN (PLANNED)
 * =========================================================================
 */
function openPlannedModal() {
  document.getElementById('plan-name').value = '';
  document.getElementById('plan-amount').value = '';
  document.getElementById('plan-date').value = todayLocal();

  const catSelect = document.getElementById('plan-category');
  const expCats = appState.categories.filter(c => c.kind === 'expense');
  catSelect.innerHTML = expCats.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');

  document.getElementById('modal-planned').classList.remove('hidden');
}

function submitPlannedItem(e) {
  e.preventDefault();
  const name = document.getElementById('plan-name').value.trim();
  const amount = parseFloat(document.getElementById('plan-amount').value) || 0;
  const date = document.getElementById('plan-date').value;
  const categoryId = document.getElementById('plan-category').value;
  const person = document.getElementById('plan-person').value;

  if (!name || amount <= 0) return;

  appState.plannedItems.push({
    id: generateId('plan'),
    name,
    amount,
    date,
    categoryId,
    person
  });

  closeModal('modal-planned');
  persistData(() => showToast('Rencana pembelian ditambahkan!'));
}

function realizePlannedItem(planId) {
  const item = appState.plannedItems.find(p => p.id === planId);
  if (!item) return;

  if (appState.wallets.length === 0) {
    showToast('Tambahkan dompet terlebih dahulu.', 'error');
    return;
  }

  const defaultWallet = appState.wallets[0];

  appState.transactions.push({
    id: generateId('tx'),
    date: todayLocal(),
    type: 'expense',
    categoryId: item.categoryId,
    person: item.person || 'Bersama',
    walletId: defaultWallet.id,
    walletToId: '',
    amount: Number(item.amount),
    note: item.name
  });

  appState.plannedItems = appState.plannedItems.filter(p => p.id !== planId);
  persistData(() => showToast(`"${item.name}" berhasil dicatat sebagai transaksi!`));
}

function deletePlannedItem(planId) {
  appState.plannedItems = appState.plannedItems.filter(p => p.id !== planId);
  persistData(() => showToast('Rencana pembelian dihapus.'));
}

/**
 * =========================================================================
 * CRUD DOMPET & KATEGORI
 * =========================================================================
 */
function openWalletModal(walletId = null) {
  const titleEl = document.getElementById('modal-wallet-title');
  if (walletId) {
    const w = appState.wallets.find(item => item.id === walletId);
    if (!w) return;
    titleEl.textContent = 'Edit Dompet / Rekening';
    document.getElementById('wallet-id').value = w.id;
    document.getElementById('wallet-name').value = w.name;
    document.getElementById('wallet-type').value = w.type;
    document.getElementById('wallet-balance').value = w.balance;
  } else {
    titleEl.textContent = 'Tambah Dompet Baru';
    document.getElementById('wallet-id').value = '';
    document.getElementById('wallet-name').value = '';
    document.getElementById('wallet-type').value = 'Bank';
    document.getElementById('wallet-balance').value = 0;
  }
  document.getElementById('modal-wallet').classList.remove('hidden');
}

function submitWallet(e) {
  e.preventDefault();
  const id = document.getElementById('wallet-id').value;
  const name = document.getElementById('wallet-name').value.trim();
  const type = document.getElementById('wallet-type').value;
  const balance = parseFloat(document.getElementById('wallet-balance').value) || 0;

  if (!name) return;

  if (id) {
    const existing = appState.wallets.find(w => w.id === id);
    if (existing) {
      existing.name = name;
      existing.type = type;
      // User mengisi saldo SAAT INI; simpan sebagai saldo awal = saldo saat ini − efek transaksi.
      existing.initialBalance = balance - walletTxNet(id);
    }
  } else {
    appState.wallets.push({ id: generateId('w'), name, type, initialBalance: balance, balance });
  }

  closeModal('modal-wallet');
  persistData(() => showToast('Data dompet disimpan!'));
}

function deleteWallet(walletId) {
  if (appState.wallets.length <= 1) {
    showToast('Minimal harus ada 1 dompet aktif.', 'error');
    return;
  }
  openConfirm('Hapus Dompet Ini?', 'Dompet akan dihapus dari daftar.', () => {
    appState.wallets = appState.wallets.filter(w => w.id !== walletId);
    persistData(() => showToast('Dompet dihapus.'));
  });
}

function openCategoryModal(catId = null) {
  const titleEl = document.getElementById('modal-category-title');
  if (catId) {
    const c = appState.categories.find(item => item.id === catId);
    if (!c) return;
    titleEl.textContent = 'Edit Kategori Pos';
    document.getElementById('cat-id').value = c.id;
    document.getElementById('cat-name').value = c.name;
    document.getElementById('cat-kind').value = c.kind;
    document.getElementById('cat-percentage').value = Number(c.percentage) || 0;
    document.getElementById('cat-pillar').value = getCategoryPillarKey(c);
  } else {
    document.getElementById('cat-pillar').value = 'keinginan';
    titleEl.textContent = 'Tambah Kategori Pos';
    document.getElementById('cat-id').value = '';
    document.getElementById('cat-name').value = '';
    document.getElementById('cat-kind').value = 'expense';
    document.getElementById('cat-percentage').value = 0;
  }
  toggleBudgetField();
  document.getElementById('modal-category').classList.remove('hidden');
}

function toggleBudgetField() {
  const kind = document.getElementById('cat-kind').value;
  document.getElementById('field-cat-budget').classList.toggle('hidden', kind === 'income');
}

function submitCategory(e) {
  e.preventDefault();
  const id = document.getElementById('cat-id').value;
  const name = document.getElementById('cat-name').value.trim();
  const kind = document.getElementById('cat-kind').value;
  const percentage = kind === 'income' ? 0 : (parseFloat(document.getElementById('cat-percentage').value) || 0);
  const pillar = kind === 'income' ? '' : document.getElementById('cat-pillar').value;

  if (!name) return;

  const lower = name.toLowerCase();
  const defaultPerson = lower.includes('ponta') ? 'Ponta' : (lower.includes('caca') ? 'Caca' : 'Bersama');

  if (id) {
    const existing = appState.categories.find(c => c.id === id);
    if (existing) {
      existing.name = name;
      existing.kind = kind;
      existing.percentage = percentage;
      existing.defaultPerson = defaultPerson;
      existing.pillar = pillar;
    }
  } else {
    appState.categories.push({ id: generateId('cat'), name, kind, percentage, defaultPerson, pillar });
  }

  closeModal('modal-category');
  persistData(() => showToast('Pos kategori disimpan!'));
}

function deleteCategory(catId) {
  openConfirm('Hapus Kategori Pos?', 'Kategori ini akan dihapus dari daftar.', () => {
    appState.categories = appState.categories.filter(c => c.id !== catId);
    persistData(() => showToast('Kategori dihapus.'));
  });
}

function confirmResetAllData() {
  openConfirm(
    'Kosongkan Seluruh Nominal ke Rp 0?',
    'Semua riwayat transaksi, target tabungan, rencana pembelian akan dihapus dan saldo dompet dikembalikan ke Rp 0.',
    () => {
      appState = getEmptyInitialState();
      persistData(() => showToast('Seluruh data di-reset ke Rp 0.'));
    }
  );
}

/**
 * =========================================================================
 * EXPORT REKAPAN KEUANGAN KE PDF (BULANAN & TAHUNAN)
 * =========================================================================
 */
function openExportPdfModal() {
  const { month, year } = getSelectedPeriod();
  document.getElementById('export-period-label').textContent = `${MONTH_NAMES[month]} ${year} / Tahun ${year}`;
  document.getElementById('modal-export-pdf').classList.remove('hidden');
}

function getJsPdfInstance() {
  return new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
}

function exportMonthlyPDF() {
  const doc = getJsPdfInstance();
  if (!doc) return;
  closeModal('modal-export-pdf');

  const { month, year } = getSelectedPeriod();
  const monthName = MONTH_NAMES[month];
  const {
    monthIncome,
    monthSalary,
    monthBonusOther,
    monthExpense,
    availablePrevRollover
  } = getMonthlyTotals(month, year);
  const monthNet = monthIncome - monthExpense;
  const totalWalletBalance = appState.wallets.reduce((s, w) => s + (Number(w.balance) || 0), 0);
  const printedAt = formatTanggalIndo(todayLocal());

  doc.setFillColor(12, 16, 24);
  doc.rect(0, 0, 210, 32, 'F');
  doc.setTextColor(163, 230, 53);
  doc.setFontSize(16);
  doc.setFont('helvetica', 'bold');
  doc.text('CAPO — REKAP KEUANGAN BULANAN', 14, 14);
  doc.setTextColor(226, 232, 240);
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text(`Periode: ${monthName} ${year}   |   Dicetak: ${printedAt}`, 14, 23);

  doc.setTextColor(15, 23, 42);
  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text('1. Ringkasan Arus Kas Bulan Ini (Gaji vs Bonus & Tabungan Lain)', 14, 42);

  doc.autoTable({
    startY: 45,
    head: [['Gaji Pokok (Patokan %)', 'Bonus / Pemasukan Lain', 'Pengeluaran Bulan Ini', 'Tabungan Lain (Bln Lalu)', 'Saldo Gabungan']],
    body: [[
      formatRupiah(monthSalary),
      formatRupiah(monthBonusOther),
      formatRupiah(monthExpense),
      formatRupiah(availablePrevRollover),
      formatRupiah(totalWalletBalance)
    ]],
    theme: 'grid',
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 7.5, halign: 'center' },
    bodyStyles: { fontSize: 8.5, fontStyle: 'bold', halign: 'center', textColor: [15, 23, 42] },
    margin: { left: 14, right: 14 }
  });

  const spentMap = {};
  appState.transactions.forEach(tx => {
    if (tx.type !== 'expense' || !tx.date) return;
    const p = tx.date.split('-');
    if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
      spentMap[tx.categoryId] = (spentMap[tx.categoryId] || 0) + (Number(tx.amount) || 0);
    }
  });

  const expenseCats = appState.categories.filter(c => c.kind === 'expense');
  const allocRows = expenseCats.map(cat => {
    const pct = Number(cat.percentage) || 0;
    const budget = Math.round((pct / 100) * monthSalary);
    const spent = spentMap[cat.id] || 0;
    const sisa = budget - spent;
    const actualPct = monthSalary > 0 ? ((spent / monthSalary) * 100).toFixed(1) + '%' : '0.0%';
    return [
      cat.name,
      `${pct}%`,
      actualPct,
      formatRupiah(budget),
      formatRupiah(spent),
      formatRupiah(sisa),
      sisa >= 0 ? 'Aman' : 'Overbudget'
    ];
  });

  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text('2. Alokasi Persentase & Realisasi Pos Pengeluaran', 14, doc.lastAutoTable.finalY + 10);

  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 13,
    head: [['Pos Kategori', 'Patokan %', 'Aktual %', 'Jatah (Rp)', 'Terpakai (Rp)', 'Sisa (Rp)', 'Status']],
    body: allocRows.length > 0 ? allocRows : [['Belum ada kategori', '-', '-', 'Rp0', 'Rp0', 'Rp0', '-']],
    theme: 'striped',
    headStyles: { fillColor: [132, 204, 22], textColor: [15, 23, 42], fontSize: 8, fontStyle: 'bold' },
    bodyStyles: { fontSize: 8, textColor: [30, 41, 59] },
    columnStyles: {
      1: { halign: 'center' },
      2: { halign: 'center' },
      3: { halign: 'right' },
      4: { halign: 'right' },
      5: { halign: 'right' },
      6: { halign: 'center' }
    },
    margin: { left: 14, right: 14 }
  });

  const persons = ['Ponta', 'Caca', 'Bersama'];
  const personRows = persons.map(person => {
    let inc = 0;
    let exp = 0;
    appState.transactions.forEach(tx => {
      if (!tx.date) return;
      const p = tx.date.split('-');
      if (parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month) {
        if ((tx.person || 'Bersama') === person) {
          if (tx.type === 'income') inc += Number(tx.amount) || 0;
          if (tx.type === 'expense') exp += Number(tx.amount) || 0;
        }
      }
    });
    return [person, formatRupiah(inc), formatRupiah(exp), formatRupiah(inc - exp)];
  });

  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text('3. Rekap Penggunaan Dana per Label Orang', 14, doc.lastAutoTable.finalY + 10);

  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 13,
    head: [['Label Orang', 'Total Pemasukan', 'Total Pengeluaran', 'Selisih']],
    body: personRows,
    theme: 'grid',
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 8 },
    bodyStyles: { fontSize: 8.5, textColor: [30, 41, 59] },
    columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
    margin: { left: 14, right: 14 }
  });

  const monthTx = appState.transactions
    .filter(tx => {
      if (!tx.date) return false;
      const p = tx.date.split('-');
      return parseInt(p[0], 10) === year && (parseInt(p[1], 10) - 1) === month;
    })
    .sort((a, b) => a.date.localeCompare(b.date));

  const txRows = monthTx.map(tx => {
    const cat = appState.categories.find(c => c.id === tx.categoryId);
    const wFrom = appState.wallets.find(w => w.id === tx.walletId);
    const wTo = appState.wallets.find(w => w.id === tx.walletToId);
    const typeLabel = tx.type === 'income' ? 'Income' : (tx.type === 'expense' ? 'Outcome' : 'Transfer');
    const catName = tx.type === 'transfer' ? 'Pindah Saldo' : (cat ? cat.name : '-');
    const walletName = tx.type === 'transfer'
      ? `${wFrom ? wFrom.name : '?'} -> ${wTo ? wTo.name : '?'}`
      : (wFrom ? wFrom.name : '-');
    return [
      formatTanggalIndo(tx.date),
      typeLabel,
      tx.note || '-',
      catName,
      tx.person || 'Bersama',
      walletName,
      formatRupiah(tx.amount)
    ];
  });

  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text(`4. Rincian Catatan Transaksi (${monthTx.length} Transaksi)`, 14, doc.lastAutoTable.finalY + 10);

  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 13,
    head: [['Tanggal', 'Tipe', 'Keterangan', 'Kategori / Pos', 'Orang', 'Dompet', 'Nominal']],
    body: txRows.length > 0 ? txRows : [['-', '-', 'Belum ada transaksi pada bulan ini', '-', '-', '-', 'Rp0']],
    theme: 'striped',
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 7.5 },
    bodyStyles: { fontSize: 7.5, textColor: [30, 41, 59] },
    columnStyles: { 6: { halign: 'right', fontStyle: 'bold' } },
    margin: { left: 14, right: 14 }
  });

  const wishlistItems = (appState.keinginanWishlist || []).map(normalizeWishlistItem);
  if (wishlistItems.length > 0) {
    const wishRows = wishlistItems
      .slice()
      .sort((a, b) => b.volume - a.volume)
      .map(w => {
        const catObj = appState.categories.find(c => c.id === (w.categoryId || 'c_exp_want'));
        const boughtCount = w.purchases.length;
        const totalPred = w.predictedPrice * w.volume;
        const totalActual = w.purchases.reduce((s, p) => s + (Number(p.actualPrice) || 0), 0);
        const datesList = boughtCount > 0
          ? w.purchases.map((p, i) => `#${i + 1}: ${formatTanggalIndo(p.purchasedDate)}`).join(', ')
          : '-';
        return [
          w.productName,
          catObj ? `${catObj.name} (${catObj.percentage}%)` : 'Keinginan (25%)',
          `${boughtCount}/${w.volume}x`,
          formatRupiah(totalPred),
          boughtCount > 0 ? formatRupiah(totalActual) : '-',
          boughtCount >= w.volume ? 'Lunas (✓)' : `Sisa ${w.volume - boughtCount}x`,
          datesList
        ];
      });

    doc.setFontSize(11);
    doc.setFont('helvetica', 'bold');
    doc.text('5. Rencana Belanja & Alokasi Dana', 14, doc.lastAutoTable.finalY + 10);

    doc.autoTable({
      startY: doc.lastAutoTable.finalY + 13,
      head: [['Nama Produk', 'Alokasi Dana', 'Volume', 'Total Prediksi', 'Total Beli', 'Progress', 'Tgl Terbeli']],
      body: wishRows,
      theme: 'grid',
      headStyles: { fillColor: [2, 132, 199], textColor: 255, fontSize: 7 },
      bodyStyles: { fontSize: 7, textColor: [30, 41, 59] },
      columnStyles: {
        2: { halign: 'center' },
        3: { halign: 'right' },
        4: { halign: 'right' },
        5: { halign: 'center' }
      },
      margin: { left: 14, right: 14 }
    });
  }

  const fileName = `Capo_Rekap_Bulanan_${monthName}_${year}.pdf`;
  savePdf(doc, fileName).catch(err => showToast('Gagal menyimpan PDF: ' + err.message, 'error'));
  showToast(`Berhasil mengunduh ${fileName}`);
}

function exportYearlyPDF() {
  const doc = getJsPdfInstance();
  if (!doc) return;
  closeModal('modal-export-pdf');

  const { year } = getSelectedPeriod();
  const { yearIncome, yearExpense } = getMonthlyTotals(0, year);
  const yearNet = yearIncome - yearExpense;
  const yearSavingRate = yearIncome > 0 ? ((yearNet / yearIncome) * 100).toFixed(1) + '%' : '0.0%';
  const printedAt = formatTanggalIndo(todayLocal());

  doc.setFillColor(12, 16, 24);
  doc.rect(0, 0, 210, 32, 'F');
  doc.setTextColor(163, 230, 53);
  doc.setFontSize(16);
  doc.setFont('helvetica', 'bold');
  doc.text(`CAPO — REKAP KEUANGAN TAHUNAN (${year})`, 14, 14);
  doc.setTextColor(226, 232, 240);
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text(`Periode: Januari – Desember ${year}   |   Dicetak: ${printedAt}`, 14, 23);

  doc.setTextColor(15, 23, 42);
  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text(`1. Ringkasan Akumulasi Tahun ${year}`, 14, 42);

  doc.autoTable({
    startY: 45,
    head: [['Total Pemasukan Setahun', 'Total Pengeluaran Setahun', 'Akumulasi Surplus / Tabungan', 'Rasio Tabungan']],
    body: [[
      formatRupiah(yearIncome),
      formatRupiah(yearExpense),
      formatRupiah(yearNet),
      yearSavingRate
    ]],
    theme: 'grid',
    headStyles: { fillColor: [30, 41, 59], textColor: 255, fontSize: 8.5, halign: 'center' },
    bodyStyles: { fontSize: 9.5, fontStyle: 'bold', halign: 'center', textColor: [15, 23, 42] },
    margin: { left: 14, right: 14 }
  });

  const monthlyRows = MONTH_NAMES.map((mName, idx) => {
    const { monthIncome, monthExpense } = getMonthlyTotals(idx, year);
    const diff = monthIncome - monthExpense;
    const ratio = monthIncome > 0 ? Math.round((diff / monthIncome) * 100) + '%' : '0%';
    return [
      `${mName} ${year}`,
      formatRupiah(monthIncome),
      formatRupiah(monthExpense),
      formatRupiah(diff),
      ratio
    ];
  });

  monthlyRows.push([
    `TOTAL TAHUN ${year}`,
    formatRupiah(yearIncome),
    formatRupiah(yearExpense),
    formatRupiah(yearNet),
    yearSavingRate
  ]);

  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.text('2. Rekapitulasi Bulanan (Januari – Desember)', 14, doc.lastAutoTable.finalY + 10);

  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 13,
    head: [['Bulan', 'Pemasukan', 'Pengeluaran', 'Selisih (Tabungan)', 'Rasio']],
    body: monthlyRows,
    theme: 'striped',
    headStyles: { fillColor: [79, 70, 229], textColor: 255, fontSize: 8.5 },
    bodyStyles: { fontSize: 8.5, textColor: [30, 41, 59] },
    didParseCell: (data) => {
      if (data.row.index === monthlyRows.length - 1) {
        data.cell.styles.fontStyle = 'bold';
        data.cell.styles.fillColor = [226, 232, 240];
      }
    },
    columnStyles: {
      1: { halign: 'right' },
      2: { halign: 'right' },
      3: { halign: 'right' },
      4: { halign: 'center' }
    },
    margin: { left: 14, right: 14 }
  });

  const fileName = `Capo_Rekap_Tahunan_${year}.pdf`;
  savePdf(doc, fileName).catch(err => showToast('Gagal menyimpan PDF: ' + err.message, 'error'));
  showToast(`Berhasil mengunduh ${fileName}`);
}

/**
 * =========================================================================
 * UTILITIES
 * =========================================================================
 */
function closeModal(modalId) {
  document.getElementById(modalId).classList.add('hidden');
}

function openConfirm(title, message, onConfirmCallback) {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-message').textContent = message;
  const btn = document.getElementById('confirm-action-btn');
  btn.onclick = () => {
    closeModal('modal-confirm');
    onConfirmCallback();
  };
  document.getElementById('modal-confirm').classList.remove('hidden');
}

let toastTimeout = null;
function showToast(msg, type = 'success') {
  const toast = document.getElementById('toast');
  const dot = document.getElementById('toast-dot');
  const text = document.getElementById('toast-msg');

  text.textContent = msg;
  dot.className = `w-2 h-2 rounded-full ${type === 'error' ? 'bg-rose-400' : 'bg-limeaccent'}`;

  toast.classList.remove('translate-y-20', 'opacity-0');
  if (toastTimeout) clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    toast.classList.add('translate-y-20', 'opacity-0');
  }, 3000);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

Object.assign(window, {
  switchTab,
  openPlannedWithPillar,
  switchActiveUser,
  toggleBalanceVisibility,
  handlePeriodChange,
  scrollToAlerts,
  openTransactionModal,
  setTxType,
  handleCategorySelectionChange,
  setTxPerson,
  submitTransaction,
  deleteTransaction,
  renderTransactionsTable,
  openSavingsModal,
  submitSavingsGoal,
  openSavingsDepositModal,
  submitSavingsDeposit,
  deleteSavingsGoal,
  openTransferPrevRolloverModal,
  submitRolloverToSavings,
  openPlannedModal,
  submitPlannedItem,
  realizePlannedItem,
  deletePlannedItem,
  togglePillarFilterCard,
  renderKeinginanWishlist,
  selectWishlistPillar,
  updateWishlistModalBudgetPreview,
  quickChangeWishlistCategory,
  handleWishlistCategoryChange,
  openWishlistModal,
  setWishlistVolume,
  submitWishlistItem,
  handleWishlistSlotClick,
  uncheckWishlistPurchase,
  submitWishlistBuyConfirm,
  deleteWishlistItem,
  openWalletModal,
  submitWallet,
  deleteWallet,
  openCategoryModal,
  toggleBudgetField,
  submitCategory,
  deleteCategory,
  confirmResetAllData,
  openExportPdfModal,
  exportMonthlyPDF,
  exportYearlyPDF,
  closeModal,
  saveSyncSettings,
  manualSync,
  showLoginScreen,
  loginAs,
  renderItemCheck,
  pickItemCheck,
  updateTxNoteHint
});
