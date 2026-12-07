/**
 * CAPO — Backend API (Google Apps Script) v2
 *
 * Beda dengan versi lama:
 *  - Bukan lagi web app HTML, tapi API JSON untuk aplikasi Android/iOS.
 *  - Simpan PER BARIS berdasarkan id (upsert/delete). Tidak ada lagi "hapus semua lalu tulis ulang",
 *    jadi dua HP yang menyimpan bersamaan tidak saling menimpa data.
 *  - Saldo dompet & isi tabungan TIDAK disimpan sebagai angka berjalan; dihitung di aplikasi dari
 *    saldo awal + riwayat transaksi/setoran.
 *  - Dilindungi token (Script Properties: CAPO_TOKEN).
 *
 * Cara pasang: lihat README.md di folder capo-app.
 */

const API_VERSION = 2;

// Nama tabel di aplikasi -> nama sheet + urutan kolom. Kolom "id" wajib di posisi pertama.
const SCHEMA = {
  wallets:           { sheet: 'Data_Dompet',    cols: ['id', 'name', 'type', 'initialBalance'] },
  categories:        { sheet: 'Data_Kategori',  cols: ['id', 'name', 'kind', 'percentage', 'defaultPerson', 'pillar'] },
  transactions:      { sheet: 'Data_Transaksi', cols: ['id', 'date', 'type', 'categoryId', 'person', 'walletId', 'walletToId', 'amount', 'note'] },
  savingsGoals:      { sheet: 'Data_Tabungan',  cols: ['id', 'name', 'target', 'initial'] },
  savingsDeposits:   { sheet: 'Data_Setoran',   cols: ['id', 'savingsId', 'date', 'amount', 'person', 'rolloverPeriod', 'note'] },
  plannedItems:      { sheet: 'Data_Tagihan',   cols: ['id', 'name', 'amount', 'date', 'categoryId', 'person'] },
  keinginanWishlist: { sheet: 'Data_Wishlist',  cols: ['id', 'productName', 'categoryId', 'volume', 'predictedPrice', 'actualPrice', 'isPurchased', 'purchasedDate', 'person', 'linkedTxId', 'purchasesJson'] }
};

const NUMBER_COLS = ['initialBalance', 'percentage', 'amount', 'target', 'initial', 'volume', 'predictedPrice', 'actualPrice'];
const BOOL_COLS = ['isPurchased'];
const DATE_COLS = ['date', 'purchasedDate'];

const SEED = {
  wallets: [
    ['w1', 'Rekening Utama', 'Bank', 0],
    ['w2', 'E-Wallet / QRIS', 'E-Wallet', 0],
    ['w3', 'Uang Tunai', 'Cash', 0],
    ['w4', 'Tabungan', 'Investasi', 0]
  ],
  categories: [
    ['c_inc1', 'Gaji Bulanan', 'income', 0, 'Bersama', ''],
    ['c_inc2', 'Pemasukan Lainnya (Bonus / Dll)', 'income', 0, 'Bersama', ''],
    ['c_exp_ponta', 'Kebutuhan Pokok (Ponta)', 'expense', 20, 'Ponta', 'pokok'],
    ['c_exp_caca', 'Kebutuhan Pokok (Caca)', 'expense', 20, 'Caca', 'pokok'],
    ['c_exp_want', 'Keinginan', 'expense', 25, 'Bersama', 'keinginan'],
    ['c_exp_save', 'Tabungan', 'expense', 25, 'Bersama', 'tabungan'],
    ['c_exp_charity', 'Sedekah', 'expense', 10, 'Bersama', 'sedekah']
  ]
};

/* ============================ ENTRY POINTS ============================ */

/**
 * Jalankan SEKALI dari editor Apps Script: membuat sheet data, merapikan tampilan, membuat lembar laporan,
 * dan membuat token. Token tampil di Log eksekusi (dan lewat menu Capo → Tampilkan token).
 */
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SHEET_ID')) {
    const active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) props.setProperty('SHEET_ID', active.getId());
  }
  initSheets_();
  let token = props.getProperty('CAPO_TOKEN');
  if (!token) {
    token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
    props.setProperty('CAPO_TOKEN', token);
  }
  try {
    rapikanSpreadsheet();
  } catch (err) {
    // Token tetap dibuat walau perapian gagal; data aplikasi tidak bergantung pada perapian.
    Logger.log('Gagal merapikan tampilan: ' + ((err && err.stack) || err));
  }
  Logger.log('Sheet siap. TOKEN aplikasi Capo: ' + token);
  return token;
}

/** Menu "Capo" di spreadsheet (muncul setiap spreadsheet dibuka). */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Capo')
    .addItem('Rapikan tampilan & perbarui laporan', 'rapikanSpreadsheet')
    .addItem('Tampilkan token aplikasi', 'tampilkanToken')
    .addSeparator()
    .addItem('Impor data dari Capo lama…', 'imporDataLama')
    .addToUi();
}

function tampilkanToken() {
  const token = PropertiesService.getScriptProperties().getProperty('CAPO_TOKEN');
  SpreadsheetApp.getUi().alert(token ? 'Token aplikasi Capo:\n\n' + token : 'Token belum dibuat. Jalankan fungsi setup dulu.');
}

/** Cek hidup (tanpa data). Buka URL web app di browser untuk tes. */
function doGet() {
  return json_({ ok: true, app: 'capo', version: API_VERSION });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_json' });
  }
  if (!isAuthorized_(req.token)) return json_({ ok: false, error: 'unauthorized' });

  try {
    switch (req.action) {
      case 'ping':
        return json_({ ok: true, version: API_VERSION });
      case 'getAll':
        return json_({ ok: true, version: API_VERSION, data: getAll_() });
      case 'applyOps':
        return json_(applyOps_(req.ops));
      default:
        return json_({ ok: false, error: 'unknown_action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/* ============================ CORE ============================ */

function isAuthorized_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('CAPO_TOKEN');
  return Boolean(expected) && typeof token === 'string' && token === expected;
}

/**
 * Spreadsheet database. ID-nya sengaja tidak ditulis di kode (repo publik):
 * setup() menyimpannya di Script Properties "SHEET_ID" dari spreadsheet tempat script ini ditempel
 * (Ekstensi → Apps Script). Untuk proyek Apps Script terpisah, isi SHEET_ID secara manual.
 */
function openSpreadsheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (id) return SpreadsheetApp.openById(id);
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) throw new Error('Spreadsheet tidak ditemukan. Jalankan setup dari Apps Script milik spreadsheet "Capo Satan".');
  return active;
}

function initSheets_() {
  const ss = openSpreadsheet_();
  Object.keys(SCHEMA).forEach(function (table) {
    const def = SCHEMA[table];
    let sh = ss.getSheetByName(def.sheet);
    if (!sh) {
      sh = ss.insertSheet(def.sheet);
      sh.getRange(1, 1, 1, def.cols.length).setValues([def.cols]).setFontWeight('bold');
      sh.setFrozenRows(1);
      // Kolom teks (termasuk tanggal yyyy-mm-dd) dipaksa format teks agar tidak diubah jadi Date oleh Sheets.
      def.cols.forEach(function (c, i) {
        if (NUMBER_COLS.indexOf(c) === -1 && BOOL_COLS.indexOf(c) === -1) {
          sh.getRange(2, i + 1, sh.getMaxRows() - 1, 1).setNumberFormat('@');
        }
      });
      if (SEED[table]) {
        sh.getRange(2, 1, SEED[table].length, def.cols.length).setValues(SEED[table]);
      }
    }
  });
  return ss;
}

function getAll_() {
  const ss = initSheets_();
  const tz = ss.getSpreadsheetTimeZone();
  const out = {};
  Object.keys(SCHEMA).forEach(function (table) {
    out[table] = readTable_(ss.getSheetByName(SCHEMA[table].sheet), SCHEMA[table].cols, tz);
  });
  return out;
}

function readTable_(sh, cols, tz) {
  const values = sh.getDataRange().getValues();
  if (values.length <= 1) return [];
  const header = values[0].map(String);
  const idx = cols.map(function (c) { return header.indexOf(c); });
  const rows = [];
  for (let r = 1; r < values.length; r++) {
    const raw = values[r];
    if (!raw.some(function (c) { return c !== '' && c !== null; })) continue;
    const obj = {};
    cols.forEach(function (c, i) {
      let v = idx[i] >= 0 ? raw[idx[i]] : '';
      if (NUMBER_COLS.indexOf(c) !== -1) v = Number(v) || 0;
      else if (BOOL_COLS.indexOf(c) !== -1) v = (v === true || String(v).toUpperCase() === 'TRUE');
      else if (Object.prototype.toString.call(v) === '[object Date]') v = Utilities.formatDate(v, tz, DATE_COLS.indexOf(c) !== -1 ? 'yyyy-MM-dd' : "yyyy-MM-dd'T'HH:mm:ss");
      else v = (v === null || v === undefined) ? '' : String(v);
      obj[c] = v;
    });
    if (obj.id) rows.push(obj);
  }
  return rows;
}

/**
 * ops: [{ op: 'upsert', table, row: {...} } | { op: 'delete', table, id }]
 * Kalau ada beberapa op untuk id yang sama dalam satu kiriman, yang terakhir yang dipakai.
 */
function applyOps_(ops) {
  if (!Array.isArray(ops)) return { ok: false, error: 'ops_not_array' };
  if (ops.length === 0) return { ok: true, applied: 0 };

  const finalOps = {};
  const order = [];
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i] || {};
    if (!SCHEMA[o.table]) return { ok: false, error: 'unknown_table:' + o.table };
    if (o.op !== 'upsert' && o.op !== 'delete') return { ok: false, error: 'unknown_op:' + o.op };
    const id = o.op === 'delete' ? o.id : (o.row && o.row.id);
    if (!id || typeof id !== 'string') return { ok: false, error: 'missing_id' };
    const key = o.table + '\u0000' + id;
    if (!(key in finalOps)) order.push(key);
    finalOps[key] = o;
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = initSheets_();
    const byTable = {};
    order.forEach(function (key) {
      const o = finalOps[key];
      (byTable[o.table] = byTable[o.table] || []).push(o);
    });

    Object.keys(byTable).forEach(function (table) {
      const def = SCHEMA[table];
      const sh = ss.getSheetByName(def.sheet);
      const lastRow = sh.getLastRow();
      const header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
      const colIdx = def.cols.map(function (c) { return header.indexOf(c); });
      const idCol = header.indexOf('id') + 1;
      const ids = lastRow > 1 ? sh.getRange(2, idCol, lastRow - 1, 1).getValues().map(function (r) { return String(r[0]); }) : [];
      const rowOf = {};
      ids.forEach(function (id, i) { if (id) rowOf[id] = i + 2; });

      // Hanya tulis sampai kolom data terakhir, supaya kolom tambahan buatan user di sebelah kanan tidak terhapus.
      const width = Math.max.apply(null, colIdx) + 1;
      const appends = [];
      const deletes = [];
      byTable[table].forEach(function (o) {
        if (o.op === 'delete') {
          if (rowOf[o.id]) deletes.push(rowOf[o.id]);
          return;
        }
        const line = toSheetRow_(o.row, width, def.cols, colIdx);
        if (rowOf[o.row.id]) {
          sh.getRange(rowOf[o.row.id], 1, 1, width).setValues([line]);
        } else {
          appends.push(line);
        }
      });

      if (appends.length) {
        sh.getRange(sh.getLastRow() + 1, 1, appends.length, width).setValues(appends);
      }
      deletes.sort(function (a, b) { return b - a; }).forEach(function (r) { sh.deleteRow(r); });
    });

    return { ok: true, applied: order.length };
  } finally {
    lock.releaseLock();
  }
}

function toSheetRow_(row, width, cols, colIdx) {
  const line = [];
  for (let i = 0; i < width; i++) line.push('');
  cols.forEach(function (c, i) {
    if (colIdx[i] < 0) return;
    let v = row[c];
    if (NUMBER_COLS.indexOf(c) !== -1) v = Number(v) || 0;
    else if (BOOL_COLS.indexOf(c) !== -1) v = Boolean(v);
    else {
      v = (v === null || v === undefined) ? '' : String(v);
      // Cegah teks dibaca sebagai rumus (=, +, -, @) oleh Sheets.
      if (/^[=+\-@]/.test(v)) v = "'" + v;
    }
    line[colIdx[i]] = v;
  });
  return line;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* =====================================================================================
 * TAMPILAN SPREADSHEET (untuk dibaca manusia)
 * - Lembar data (Data_*) dirapikan: warna judul, lebar kolom, format Rupiah, catatan arti kolom, dropdown.
 * - Lembar laporan dibuat dari rumus (otomatis ikut data): Ringkasan, Transaksi Lengkap, Rekap Bulanan, Panduan.
 * Aman dijalankan berulang (menu Capo → Rapikan tampilan & perbarui laporan).
 * ===================================================================================== */

const VIEW = { ringkasan: 'Ringkasan', transaksi: 'Transaksi Lengkap', rekap: 'Rekap Bulanan', panduan: 'Panduan' };
const COLOR = { dark: '#0C1018', lime: '#A3E635', input: '#FEF9C3', muted: '#8A94A6', viewTab: '#A3E635', dataTab: '#64748B' };
const MONEY_FMT = '"Rp"#,##0;[Red]-"Rp"#,##0';
const MONEY_COLS = ['initialBalance', 'amount', 'target', 'initial', 'predictedPrice', 'actualPrice'];
const MONTHS_ID = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const PERSONS = ['Ponta', 'Caca', 'Bersama'];

const SHEET_DESC = {
  transactions: 'Semua transaksi (pemasukan, pengeluaran, transfer antar dompet).',
  categories: 'Kategori pos anggaran beserta persentase jatah dari Gaji Bulanan.',
  wallets: 'Dompet / rekening. Saldo sekarang TIDAK disimpan di sini, tapi dihitung (lihat Ringkasan).',
  savingsGoals: 'Target tabungan.',
  savingsDeposits: 'Riwayat setoran ke target tabungan (termasuk pindahan sisa bulan lalu).',
  plannedItems: 'Jadwal tagihan / rencana pembelian bertanggal.',
  keinginanWishlist: 'Rencana belanja (wishlist) beserta riwayat pembeliannya.'
};

const COL_NOTES = {
  id: 'ID unik buatan aplikasi. Jangan diubah atau dihapus.',
  'wallets.name': 'Nama dompet / rekening',
  'wallets.type': 'Bank / E-Wallet / Cash / Investasi',
  initialBalance: 'Saldo awal. Saldo sekarang = saldo awal + semua transaksi (lihat lembar Ringkasan).',
  'categories.name': 'Nama kategori pos',
  kind: 'income = kategori pemasukan, expense = kategori pengeluaran',
  percentage: 'Persentase jatah dari Gaji Bulanan (khusus pengeluaran)',
  defaultPerson: 'Pemilik bawaan kategori: Ponta / Caca / Bersama',
  pillar: 'Pilar anggaran: pokok / keinginan / tabungan / sedekah',
  date: 'Tanggal, teks berformat yyyy-mm-dd (contoh 2026-12-06)',
  'transactions.type': 'income = pemasukan, expense = pengeluaran, transfer = pindah antar dompet',
  categoryId: 'ID kategori (lihat Data_Kategori). Kosong untuk transfer.',
  person: 'Ponta / Caca / Bersama',
  walletId: 'ID dompet asal / tujuan pemasukan (lihat Data_Dompet)',
  walletToId: 'ID dompet tujuan (khusus transfer)',
  amount: 'Nominal (Rupiah)',
  note: 'Keterangan / nama item',
  'savingsGoals.name': 'Nama target tabungan',
  target: 'Target dana',
  initial: 'Dana awal saat target dibuat. Terkumpul = dana awal + setoran.',
  savingsId: 'ID target tabungan (lihat Data_Tabungan)',
  rolloverPeriod: 'Diisi yyyy-mm bila setoran berasal dari sisa bulan lalu',
  'plannedItems.name': 'Nama tagihan / rencana pembelian',
  productName: 'Nama barang',
  volume: 'Berapa kali akan dibeli',
  predictedPrice: 'Perkiraan harga per pembelian',
  actualPrice: 'Total harga sebenarnya dari semua pembelian',
  isPurchased: 'TRUE bila semua pembelian sudah dilakukan',
  purchasedDate: 'Tanggal pembelian terakhir',
  linkedTxId: 'ID transaksi pembelian terakhir',
  purchasesJson: 'Riwayat pembelian (data teknis untuk aplikasi; jangan diubah)'
};

const COL_WIDTHS = { id: 150, name: 220, productName: 220, note: 280, purchasesJson: 280, date: 105, purchasedDate: 110, type: 100, person: 90 };

function rapikanSpreadsheet() {
  const ss = initSheets_();
  Object.keys(SCHEMA).forEach(function (table) {
    formatDataSheet_(ss.getSheetByName(SCHEMA[table].sheet), table);
  });
  buildRingkasan_(ss);
  buildTransaksiLengkap_(ss);
  buildRekapBulanan_(ss);
  buildPanduan_(ss);
  arrangeTabs_(ss);
}

/* ---------- lembar data ---------- */

function validationList_(table, col) {
  if (col === 'person' || col === 'defaultPerson') return PERSONS;
  if (table === 'transactions' && col === 'type') return ['income', 'expense', 'transfer'];
  if (table === 'wallets' && col === 'type') return ['Bank', 'E-Wallet', 'Cash', 'Investasi'];
  if (col === 'kind') return ['income', 'expense'];
  if (col === 'pillar') return ['pokok', 'keinginan', 'tabungan', 'sedekah'];
  return null;
}

function formatDataSheet_(sh, table) {
  const cols = SCHEMA[table].cols;
  const n = cols.length;
  const rows = sh.getMaxRows();
  const ss = sh.getParent();
  const body = function (i) { return sh.getRange(2, i + 1, rows - 1, 1); };

  sh.getBandings().forEach(function (b) { b.remove(); });
  sh.getRange(1, 1, rows, n).applyRowBanding(SpreadsheetApp.BandingTheme.LIGHT_GREY, true, false);

  sh.getRange(1, 1, 1, n)
    .setBackground(COLOR.dark).setFontColor(COLOR.lime).setFontWeight('bold').setVerticalAlignment('middle');
  sh.setRowHeight(1, 30);
  sh.setFrozenRows(1);
  sh.setFrozenColumns(1);
  sh.setTabColor(COLOR.dataTab);

  cols.forEach(function (c, i) {
    sh.setColumnWidth(i + 1, COL_WIDTHS[c] || 125);
    const r = body(i);
    if (MONEY_COLS.indexOf(c) !== -1) r.setNumberFormat(MONEY_FMT);
    else if (c === 'percentage') r.setNumberFormat('0"%"');
    else if (c === 'volume') r.setNumberFormat('0"x"');
    else if (BOOL_COLS.indexOf(c) === -1) r.setNumberFormat('@');

    const note = COL_NOTES[table + '.' + c] || COL_NOTES[c];
    if (note) sh.getRange(1, i + 1).setNote(note);

    let rule = null;
    const list = validationList_(table, c);
    if (list) rule = SpreadsheetApp.newDataValidation().requireValueInList(list, true);
    else if (c === 'categoryId') rule = SpreadsheetApp.newDataValidation().requireValueInRange(ss.getRange(SCHEMA.categories.sheet + '!A2:A'), true);
    else if (c === 'walletId' || c === 'walletToId') rule = SpreadsheetApp.newDataValidation().requireValueInRange(ss.getRange(SCHEMA.wallets.sheet + '!A2:A'), true);
    else if (c === 'savingsId') rule = SpreadsheetApp.newDataValidation().requireValueInRange(ss.getRange(SCHEMA.savingsGoals.sheet + '!A2:A'), true);
    if (rule) r.setDataValidation(rule.setAllowInvalid(true).build());
  });

  // Kolom id dibuat samar: penting untuk aplikasi, tidak penting untuk dibaca.
  body(0).setFontColor(COLOR.muted).setFontSize(9);
  sh.getRange(1, 1).setNote(COL_NOTES.id + '\n\n' + SHEET_DESC[table]);

  // Warna jenis transaksi
  if (table === 'transactions') {
    const typeRange = body(cols.indexOf('type'));
    sh.setConditionalFormatRules([
      condText_(typeRange, 'income', '#DCFCE7', '#166534'),
      condText_(typeRange, 'expense', '#FFE4E6', '#9F1239'),
      condText_(typeRange, 'transfer', '#E0F2FE', '#075985')
    ]);
  }

  // Judul kolom dilindungi (peringatan saja): mengganti judul membuat aplikasi tidak menemukan kolomnya.
  sh.getProtections(SpreadsheetApp.ProtectionType.RANGE).forEach(function (p) { p.remove(); });
  sh.getRange(1, 1, 1, n).protect().setWarningOnly(true)
    .setDescription('Judul kolom dipakai aplikasi Capo. Jangan diubah.');
}

function condText_(range, text, bg, fg) {
  return SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(text)
    .setBackground(bg).setFontColor(fg).setRanges([range]).build();
}

/* ---------- utilitas lembar laporan ---------- */

/** Buat ulang lembar laporan dari nol (rumus & format selalu versi terbaru). */
function freshSheet_(ss, name) {
  const old = ss.getSheetByName(name);
  if (old) ss.deleteSheet(old);
  const sh = ss.insertSheet(name);
  sh.setTabColor(COLOR.viewTab);
  sh.setHiddenGridlines(true);
  return sh;
}

function title_(sh, a1, text, sub) {
  sh.getRange(a1).setValue(text).setFontSize(18).setFontWeight('bold').setFontColor(COLOR.dark);
  if (sub) sh.getRange(a1).offset(1, 0).setValue(sub).setFontColor(COLOR.muted).setFontStyle('italic');
}

function section_(sh, a1, text) {
  sh.getRange(a1).setValue(text).setFontSize(12).setFontWeight('bold').setFontColor(COLOR.dark);
}

function headerRow_(range, labels) {
  range.setValues([labels]).setBackground(COLOR.dark).setFontColor(COLOR.lime).setFontWeight('bold').setVerticalAlignment('middle');
}

function inputCell_(range, value, note) {
  range.setValue(value).setBackground(COLOR.input).setFontWeight('bold').setHorizontalAlignment('center')
    .setBorder(true, true, true, true, false, false, '#CA8A04', SpreadsheetApp.BorderStyle.SOLID);
  if (note) range.setNote(note);
}

function protectView_(sh, exceptRanges) {
  const p = sh.protect().setWarningOnly(true).setDescription('Lembar laporan otomatis (rumus). Ubah data lewat aplikasi atau lembar Data_*.');
  if (exceptRanges && exceptRanges.length) p.setUnprotectedRanges(exceptRanges);
}

/** Rumus total gaji (kategori c_inc1 atau nama kategori mengandung "gaji"), sama dengan aturan di aplikasi. */
function gajiFormula_(periodRef) {
  const TX = SCHEMA.transactions.sheet;
  const CAT = SCHEMA.categories.sheet;
  return '=SUMPRODUCT((' + TX + '!$C$2:$C="income")*(LEFT(' + TX + '!$B$2:$B,7)=' + periodRef + ')*(((' + TX + '!$D$2:$D="c_inc1")+ISNUMBER(SEARCH("gaji",IFERROR(VLOOKUP(' + TX + '!$D$2:$D,' + CAT + '!$A:$B,2,FALSE),""))))>0)*' + TX + '!$H$2:$H)';
}

function sumTx_(type, periodRef, extra) {
  const TX = SCHEMA.transactions.sheet;
  return '=SUMIFS(' + TX + '!$H:$H,' + TX + '!$C:$C,"' + type + '",' + TX + '!$B:$B,' + periodRef + '&"*"' + (extra || '') + ')';
}

/* ---------- Ringkasan ---------- */

function buildRingkasan_(ss) {
  const TX = SCHEMA.transactions.sheet, CAT = SCHEMA.categories.sheet, WAL = SCHEMA.wallets.sheet;
  const SAV = SCHEMA.savingsGoals.sheet, DEP = SCHEMA.savingsDeposits.sheet;
  const sh = freshSheet_(ss, VIEW.ringkasan);
  const now = new Date();
  const P = '$G$4';

  title_(sh, 'A1', 'CAPO — Ringkasan Keuangan', 'Laporan otomatis dari data aplikasi. Ganti bulan/tahun di sel kuning.');

  sh.getRange('A4').setValue('Bulan').setFontWeight('bold');
  inputCell_(sh.getRange('B4'), MONTHS_ID[now.getMonth()], 'Pilih bulan laporan');
  sh.getRange('B4').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(MONTHS_ID, true).build());
  sh.getRange('C4').setValue('Tahun').setFontWeight('bold').setHorizontalAlignment('right');
  inputCell_(sh.getRange('D4'), now.getFullYear(), 'Ketik tahun, contoh 2026');
  sh.getRange('F4').setValue('Kode periode').setFontColor(COLOR.muted).setHorizontalAlignment('right');
  sh.getRange('G4').setFormula('=$D$4&"-"&TEXT(MATCH($B$4,{"' + MONTHS_ID.join('","') + '"},0),"00")').setFontColor(COLOR.muted);

  // KPI
  headerRow_(sh.getRange('A6:E6'), ['Pemasukan', 'Gaji Bulanan (patokan %)', 'Pengeluaran', 'Selisih Bulan Ini', 'Total Saldo Semua Dompet']);
  sh.getRange('A7').setFormula(sumTx_('income', P));
  sh.getRange('B7').setFormula(gajiFormula_(P));
  sh.getRange('C7').setFormula(sumTx_('expense', P));
  sh.getRange('D7').setFormula('=A7-C7');
  sh.getRange('E7').setFormula('=SUM(H11:H30)');
  sh.getRange('A7:E7').setNumberFormat(MONEY_FMT).setFontSize(14).setFontWeight('bold');
  sh.setRowHeight(7, 34);

  // Saldo dompet (semua waktu). Kolom I = id bantu (disembunyikan).
  section_(sh, 'A9', 'Saldo Dompet (sejak awal)');
  headerRow_(sh.getRange('A10:H10'), ['Dompet', 'Tipe', 'Saldo Awal', 'Pemasukan', 'Pengeluaran', 'Transfer Masuk', 'Transfer Keluar', 'Saldo Sekarang']);
  const W = '$I$11:$I$30';
  const walFilter = function (col) { return '=IFERROR(FILTER(' + WAL + '!$' + col + '$2:$' + col + ',' + WAL + '!$A$2:$A<>""),"")'; };
  sh.getRange('I11').setFormula(walFilter('A'));
  sh.getRange('A11').setFormula(walFilter('B'));
  sh.getRange('B11').setFormula(walFilter('C'));
  sh.getRange('C11').setFormula(walFilter('D'));
  const walSum = function (walletCol, type) {
    // SUMIF (bukan SUMIFS): hanya SUMIF yang dihitung per baris di dalam ARRAYFORMULA.
    // Dua syarat (dompet + jenis) digabung jadi satu kunci "id|jenis".
    return '=ARRAYFORMULA(IF(' + W + '="","",SUMIF(' + TX + '!$' + walletCol + ':$' + walletCol + '&"|"&' + TX + '!$C:$C,' + W + '&"|' + type + '",' + TX + '!$H:$H)))';
  };
  sh.getRange('D11').setFormula(walSum('F', 'income'));
  sh.getRange('E11').setFormula(walSum('F', 'expense'));
  sh.getRange('F11').setFormula(walSum('G', 'transfer'));
  sh.getRange('G11').setFormula(walSum('F', 'transfer'));
  sh.getRange('H11').setFormula('=ARRAYFORMULA(IF(' + W + '="","",C11:C30+D11:D30-E11:E30+F11:F30-G11:G30))');
  sh.getRange('C11:H30').setNumberFormat(MONEY_FMT);
  sh.getRange('H11:H30').setFontWeight('bold');

  // Anggaran bulan ini per kategori pengeluaran
  section_(sh, 'A32', 'Anggaran Bulan Ini (jatah dibagi dari Gaji Bulanan)');
  headerRow_(sh.getRange('A33:G33'), ['Kategori', 'Pilar', 'Persen', 'Jatah', 'Terpakai', 'Sisa', 'Terpakai %']);
  const C = '$I$34:$I$63';
  const isExp = CAT + '!$C$2:$C="expense"';
  sh.getRange('I34').setFormula('=IFERROR(FILTER(' + CAT + '!$A$2:$A,' + isExp + '),"")');
  sh.getRange('A34').setFormula('=IFERROR(FILTER(' + CAT + '!$B$2:$B,' + isExp + '),"")');
  sh.getRange('B34').setFormula('=IFERROR(FILTER(ARRAYFORMULA(PROPER(' + CAT + '!$F$2:$F)),' + isExp + '),"")');
  sh.getRange('C34').setFormula('=IFERROR(FILTER(' + CAT + '!$D$2:$D,' + isExp + '),"")');
  sh.getRange('D34').setFormula('=ARRAYFORMULA(IF(' + C + '="","",ROUND(C34:C63/100*$B$7)))');
  sh.getRange('E34').setFormula('=ARRAYFORMULA(IF(' + C + '="","",SUMIF(' + TX + '!$D:$D&"|"&' + TX + '!$C:$C&"|"&' + TX + '!$B:$B,' + C + '&"|expense|"&' + P + '&"*",' + TX + '!$H:$H)))');
  sh.getRange('F34').setFormula('=ARRAYFORMULA(IF(' + C + '="","",D34:D63-E34:E63))');
  sh.getRange('G34').setFormula('=ARRAYFORMULA(IF(' + C + '="","",IF(D34:D63>0,E34:E63/D34:D63,0)))');
  sh.getRange('A64').setValue('Total');
  ['C', 'D', 'E', 'F'].forEach(function (col) { sh.getRange(col + '64').setFormula('=SUM(' + col + '34:' + col + '63)'); });
  sh.getRange('A64:G64').setFontWeight('bold').setBorder(true, false, false, false, false, false);
  sh.getRange('C34:C64').setNumberFormat('0"%"');
  sh.getRange('D34:F64').setNumberFormat(MONEY_FMT);
  sh.getRange('G34:G63').setNumberFormat('0%');

  // Target tabungan
  section_(sh, 'A66', 'Target Tabungan');
  headerRow_(sh.getRange('A67:E67'), ['Target', 'Nominal Target', 'Terkumpul', 'Kurang', 'Progres']);
  const S = '$I$68:$I$87';
  sh.getRange('I68').setFormula('=IFERROR(FILTER(' + SAV + '!$A$2:$A,' + SAV + '!$A$2:$A<>""),"")');
  sh.getRange('A68').setFormula('=IFERROR(FILTER(' + SAV + '!$B$2:$B,' + SAV + '!$A$2:$A<>""),"")');
  sh.getRange('B68').setFormula('=IFERROR(FILTER(' + SAV + '!$C$2:$C,' + SAV + '!$A$2:$A<>""),"")');
  sh.getRange('C68').setFormula('=ARRAYFORMULA(IF(' + S + '="","",IFERROR(VLOOKUP(' + S + ',' + SAV + '!$A:$D,4,FALSE),0)+SUMIF(' + DEP + '!$B:$B,' + S + ',' + DEP + '!$D:$D)))');
  sh.getRange('D68').setFormula('=ARRAYFORMULA(IF(' + S + '="","",IF(B68:B87-C68:C87>0,B68:B87-C68:C87,0)))');
  sh.getRange('E68').setFormula('=ARRAYFORMULA(IF(' + S + '="","",IF(B68:B87>0,C68:C87/B68:B87,0)))');
  sh.getRange('B68:D87').setNumberFormat(MONEY_FMT);
  sh.getRange('E68:E87').setNumberFormat('0%');

  // Per orang (bulan ini)
  section_(sh, 'K9', 'Per Orang (bulan ini)');
  headerRow_(sh.getRange('K10:N10'), ['Orang', 'Pemasukan', 'Pengeluaran', 'Selisih']);
  PERSONS.forEach(function (p, i) {
    const r = 11 + i;
    sh.getRange('K' + r).setValue(p).setFontWeight('bold');
    sh.getRange('L' + r).setFormula(sumTx_('income', P, ',' + TX + '!$E:$E,$K' + r));
    sh.getRange('M' + r).setFormula(sumTx_('expense', P, ',' + TX + '!$E:$E,$K' + r));
    sh.getRange('N' + r).setFormula('=L' + r + '-M' + r);
  });
  sh.getRange('L11:N13').setNumberFormat(MONEY_FMT);

  // Cek item (sama dengan fitur di aplikasi)
  section_(sh, 'K15', 'Cek Item (bulan ini)');
  sh.getRange('K16').setValue('Ketik item').setFontWeight('bold');
  inputCell_(sh.getRange('L16:M16').merge(), 'bensin', 'Ketik sebagian nama item; huruf besar/kecil tidak berpengaruh');
  const itemCrit = ',' + TX + '!$I:$I,"*"&$L$16&"*"';
  sh.getRange('K17').setValue('Dibeli');
  sh.getRange('L17').setFormula('=IF($L$16="","",COUNTIFS(' + TX + '!$C:$C,"expense",' + TX + '!$B:$B,' + P + '&"*"' + itemCrit + '))').setNumberFormat('0"x"');
  sh.getRange('K18').setValue('Total');
  sh.getRange('L18').setFormula('=IF($L$16="","",SUMIFS(' + TX + '!$H:$H,' + TX + '!$C:$C,"expense",' + TX + '!$B:$B,' + P + '&"*"' + itemCrit + '))').setNumberFormat(MONEY_FMT);
  sh.getRange('K19').setValue('Rata-rata');
  sh.getRange('L19').setFormula('=IF(N(L17)>0,L18/L17,"")').setNumberFormat(MONEY_FMT);
  sh.getRange('L17:L19').setFontWeight('bold');

  // Item paling sering
  section_(sh, 'K21', 'Item Paling Sering Dibeli (bulan ini)');
  sh.getRange('K22').setFormula('=IFERROR(QUERY({ARRAYFORMULA(LOWER(TRIM(' + TX + '!$I$2:$I))),' + TX + '!$H$2:$H,' + TX + '!$C$2:$C,' + TX + '!$B$2:$B},'
    + '"select Col1, count(Col2), sum(Col2) where Col3 = \'expense\' and Col4 starts with \'"&' + P + '&"\' and Col1 <> \'\' group by Col1 order by count(Col2) desc limit 20 label Col1 \'Item\', count(Col2) \'Berapa kali\', sum(Col2) \'Total\'",0),'
    + '"Belum ada pengeluaran bulan ini")');
  sh.getRange('K22:M22').setBackground(COLOR.dark).setFontColor(COLOR.lime).setFontWeight('bold');
  sh.getRange('L23:L42').setNumberFormat('0"x"');
  sh.getRange('M23:M42').setNumberFormat(MONEY_FMT);

  // Warna: anggaran ≥80% kuning, ≥100% merah; target tabungan tercapai hijau.
  sh.setConditionalFormatRules([
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThanOrEqualTo(1).setBackground('#FFE4E6').setFontColor('#9F1239').setRanges([sh.getRange('G34:G63')]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThanOrEqualTo(0.8).setBackground('#FEF3C7').setFontColor('#92400E').setRanges([sh.getRange('G34:G63')]).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThanOrEqualTo(1).setBackground('#DCFCE7').setFontColor('#166534').setRanges([sh.getRange('E68:E87')]).build()
  ]);

  sh.setColumnWidth(1, 230);
  for (let c = 2; c <= 8; c++) sh.setColumnWidth(c, 135);
  sh.setColumnWidth(10, 24);
  sh.setColumnWidth(11, 200);
  for (let c = 12; c <= 14; c++) sh.setColumnWidth(c, 125);
  sh.hideColumns(9);
  sh.setFrozenRows(4);

  protectView_(sh, [sh.getRange('B4'), sh.getRange('D4'), sh.getRange('L16:M16')]);
}

/* ---------- Transaksi Lengkap ---------- */

function buildTransaksiLengkap_(ss) {
  const TX = SCHEMA.transactions.sheet, CAT = SCHEMA.categories.sheet, WAL = SCHEMA.wallets.sheet;
  const sh = freshSheet_(ss, VIEW.transaksi);
  headerRow_(sh.getRange('A1:I1'), ['Tanggal', 'Jenis', 'Kategori', 'Orang', 'Dompet', 'Ke Dompet', 'Nominal', 'Keterangan', 'Periode']);
  sh.getRange('A2').setFormula('=IFERROR(SORT(FILTER(ARRAYFORMULA({'
    + 'IFERROR(DATEVALUE(' + TX + '!$B$2:$B),' + TX + '!$B$2:$B),'
    + 'IF(' + TX + '!$C$2:$C="income","Pemasukan",IF(' + TX + '!$C$2:$C="expense","Pengeluaran","Transfer")),'
    + 'IFERROR(VLOOKUP(' + TX + '!$D$2:$D,' + CAT + '!$A:$B,2,FALSE),""),'
    + TX + '!$E$2:$E,'
    + 'IFERROR(VLOOKUP(' + TX + '!$F$2:$F,' + WAL + '!$A:$B,2,FALSE),""),'
    + 'IFERROR(VLOOKUP(' + TX + '!$G$2:$G,' + WAL + '!$A:$B,2,FALSE),""),'
    + TX + '!$H$2:$H,'
    + TX + '!$I$2:$I,'
    + 'LEFT(' + TX + '!$B$2:$B,7)'
    + '}),' + TX + '!$A$2:$A<>""),1,FALSE),"")');

  const rows = sh.getMaxRows();
  sh.getRange(2, 1, rows - 1, 1).setNumberFormat('d mmm yyyy');
  sh.getRange(2, 7, rows - 1, 1).setNumberFormat(MONEY_FMT);
  [110, 110, 210, 90, 160, 160, 130, 300, 90].forEach(function (w, i) { sh.setColumnWidth(i + 1, w); });
  sh.setFrozenRows(1);
  sh.setRowHeight(1, 30);

  const jenis = sh.getRange(2, 2, rows - 1, 1);
  sh.setConditionalFormatRules([
    condText_(jenis, 'Pemasukan', '#DCFCE7', '#166534'),
    condText_(jenis, 'Pengeluaran', '#FFE4E6', '#9F1239'),
    condText_(jenis, 'Transfer', '#E0F2FE', '#075985')
  ]);
  sh.getRange(1, 1, rows, 9).createFilter();
  sh.getRange('K1').setValue('Tips: pakai tombol filter di judul kolom (mis. Periode = 2026-12, Orang = Ponta).')
    .setFontColor(COLOR.muted).setFontStyle('italic');
  protectView_(sh);
}

/* ---------- Rekap Bulanan ---------- */

function buildRekapBulanan_(ss) {
  const TX = SCHEMA.transactions.sheet;
  const sh = freshSheet_(ss, VIEW.rekap);
  title_(sh, 'A1', 'Rekap Bulanan', 'Pemasukan & pengeluaran per bulan. Ganti tahun di sel kuning.');
  sh.getRange('A4').setValue('Tahun').setFontWeight('bold');
  inputCell_(sh.getRange('B4'), new Date().getFullYear(), 'Ketik tahun, contoh 2026');

  headerRow_(sh.getRange('A6:F6'), ['Bulan', 'Pemasukan', 'Gaji Bulanan', 'Pengeluaran', 'Selisih', 'Jumlah Transaksi']);
  MONTHS_ID.forEach(function (m, i) {
    const r = 7 + i;
    const per = '$G' + r;
    sh.getRange('A' + r).setValue(m);
    sh.getRange('G' + r).setFormula('=$B$4&"-"&TEXT(' + (i + 1) + ',"00")');
    sh.getRange('B' + r).setFormula(sumTx_('income', per));
    sh.getRange('C' + r).setFormula(gajiFormula_(per));
    sh.getRange('D' + r).setFormula(sumTx_('expense', per));
    sh.getRange('E' + r).setFormula('=B' + r + '-D' + r);
    sh.getRange('F' + r).setFormula('=COUNTIFS(' + TX + '!$B:$B,' + per + '&"*")');
  });
  sh.getRange('A19').setValue('Total');
  ['B', 'C', 'D', 'E', 'F'].forEach(function (col) { sh.getRange(col + '19').setFormula('=SUM(' + col + '7:' + col + '18)'); });
  sh.getRange('A19:F19').setFontWeight('bold').setBorder(true, false, false, false, false, false);
  sh.getRange('B7:E19').setNumberFormat(MONEY_FMT);
  sh.getRange('A7:F18').applyRowBanding(SpreadsheetApp.BandingTheme.LIGHT_GREY, false, false);
  sh.setColumnWidth(1, 130);
  for (let c = 2; c <= 6; c++) sh.setColumnWidth(c, 140);
  sh.hideColumns(7);

  const chart = sh.newChart()
    .setChartType(Charts.ChartType.COLUMN)
    .addRange(sh.getRange('A6:B18'))
    .addRange(sh.getRange('D6:D18'))
    .setPosition(4, 9, 0, 0)
    .setOption('title', 'Pemasukan vs Pengeluaran')
    .setOption('colors', ['#65A30D', '#E11D48'])
    .setOption('legend', { position: 'bottom' })
    .setOption('width', 640)
    .setOption('height', 360)
    .build();
  sh.insertChart(chart);

  protectView_(sh, [sh.getRange('B4')]);
}

/* ---------- Panduan ---------- */

function buildPanduan_(ss) {
  const sh = freshSheet_(ss, VIEW.panduan);
  title_(sh, 'A1', 'Panduan Spreadsheet Capo', 'Spreadsheet ini adalah database aplikasi Capo (Android/iOS).');

  const editData = 'Boleh mengoreksi nilai. Jangan mengubah kolom id & judul kolom.';
  const rows = [
    ['Lembar', 'Isi', 'Boleh diedit?'],
    [VIEW.ringkasan, 'Ringkasan bulan terpilih: pemasukan, gaji, pengeluaran, saldo tiap dompet, anggaran per kategori, target tabungan, per orang, cek item, dan item paling sering dibeli.', 'Hanya sel kuning (bulan, tahun, item).'],
    [VIEW.transaksi, 'Semua transaksi dengan nama kategori & dompet (bukan ID), terbaru di atas. Gunakan filter di judul kolom.', 'Tidak (otomatis).'],
    [VIEW.rekap, 'Pemasukan, gaji, pengeluaran, dan selisih per bulan dalam satu tahun, plus grafik.', 'Hanya sel kuning (tahun).'],
    ['', '', ''],
    [SCHEMA.transactions.sheet, SHEET_DESC.transactions, editData],
    [SCHEMA.categories.sheet, SHEET_DESC.categories, editData],
    [SCHEMA.wallets.sheet, SHEET_DESC.wallets, editData],
    [SCHEMA.savingsGoals.sheet, SHEET_DESC.savingsGoals, editData],
    [SCHEMA.savingsDeposits.sheet, SHEET_DESC.savingsDeposits, editData],
    [SCHEMA.plannedItems.sheet, SHEET_DESC.plannedItems, editData],
    [SCHEMA.keinginanWishlist.sheet, SHEET_DESC.keinginanWishlist, 'Boleh mengoreksi nilai kecuali purchasesJson.']
  ];
  sh.getRange(4, 1, rows.length, 3).setValues(rows).setWrap(true).setVerticalAlignment('top');
  headerRow_(sh.getRange(4, 1, 1, 3), rows[0]);
  sh.getRange(5, 1, rows.length - 1, 1).setFontWeight('bold');

  const notes = [
    ['Arti kode', ''],
    ['income', 'Pemasukan'],
    ['expense', 'Pengeluaran'],
    ['transfer', 'Pindah uang antar dompet (tidak dihitung sebagai pemasukan/pengeluaran)'],
    ['pokok / keinginan / tabungan / sedekah', 'Empat pilar anggaran'],
    ['Ponta / Caca / Bersama', 'Label orang pada transaksi'],
    ['', ''],
    ['Catatan penting', ''],
    ['1', 'Saldo dompet & isi tabungan tidak diketik, tapi dihitung dari saldo awal + riwayat. Kalau saldo terasa salah, cek transaksinya.'],
    ['2', 'Perubahan yang diketik langsung di lembar Data_* akan muncul di aplikasi pada sinkron berikutnya (buka ulang aplikasi atau tunggu ±1 menit).'],
    ['3', 'Jangan mengganti nama lembar Data_* atau judul kolomnya: aplikasi mencari data berdasarkan nama itu.'],
    ['4', 'Boleh menambah kolom sendiri di sebelah KANAN kolom terakhir lembar Data_*; aplikasi tidak akan menimpanya.'],
    ['5', 'Kalau tampilan/laporan rusak atau terhapus: menu Capo → Rapikan tampilan & perbarui laporan.']
  ];
  const start = 4 + rows.length + 2;
  sh.getRange(start, 1, notes.length, 2).setValues(notes).setWrap(true).setVerticalAlignment('top');
  sh.getRange(start, 1, 1, 2).setFontWeight('bold').setFontSize(12);
  sh.getRange(start + 7, 1, 1, 2).setFontWeight('bold').setFontSize(12);

  sh.setColumnWidth(1, 260);
  sh.setColumnWidth(2, 520);
  sh.setColumnWidth(3, 300);
  protectView_(sh);
}

/* ---------- urutan tab ---------- */

function arrangeTabs_(ss) {
  const order = [VIEW.ringkasan, VIEW.transaksi, VIEW.rekap, VIEW.panduan,
    SCHEMA.transactions.sheet, SCHEMA.categories.sheet, SCHEMA.wallets.sheet, SCHEMA.savingsGoals.sheet,
    SCHEMA.savingsDeposits.sheet, SCHEMA.plannedItems.sheet, SCHEMA.keinginanWishlist.sheet];
  order.forEach(function (name, i) {
    const sh = ss.getSheetByName(name);
    if (!sh) return;
    ss.setActiveSheet(sh);
    ss.moveActiveSheet(i + 1);
  });
  // Hapus lembar bawaan yang kosong ("Sheet1").
  ss.getSheets().forEach(function (sh) {
    if (order.indexOf(sh.getName()) === -1 && /^(Sheet|Lembar) ?\d+$/.test(sh.getName()) && sh.getLastRow() === 0 && ss.getSheets().length > 1) {
      ss.deleteSheet(sh);
    }
  });
  ss.setActiveSheet(ss.getSheetByName(VIEW.ringkasan));
}

/* =====================================================================================
 * IMPOR DATA DARI CAPO VERSI LAMA
 * Menu Capo → "Impor data dari Capo lama…" → tempel link spreadsheet lama.
 * Membaca lembar lama (Wallets, Categories, Transactions, Savings, Planned, WishlistKeinginan)
 * lalu menulis ke lembar Data_* lewat applyOps_ (upsert per id: aman dijalankan ulang, tidak membuat data ganda).
 * Perbedaan format yang dikonversi:
 *  - Wallets.balance (saldo sekarang) → initialBalance = saldo lama − efek semua transaksi lama,
 *    sehingga saldo yang dihitung aplikasi sama persis dengan saldo lama.
 *  - Savings.current → initial (dana awal).
 *  - Categories tanpa kolom pillar → pilar ditebak dari id/nama.
 *  - Tanggal campuran ("2026-11-07", "Sun Nov 08 2026 …", atau sel tanggal) → yyyy-mm-dd.
 * ===================================================================================== */

const OLD_SHEETS = {
  wallets: ['Wallets'],
  categories: ['Categories'],
  transactions: ['Transactions'],
  savingsGoals: ['Savings'],
  plannedItems: ['Planned'],
  keinginanWishlist: ['WishlistKeinginan', 'Wishlist']
};
const MONTH_ABBR = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

function imporDataLama() {
  const ui = SpreadsheetApp.getUi();
  const ask = ui.prompt('Impor data dari Capo versi lama',
    'Tempel link (atau ID) spreadsheet lama yang berisi lembar Wallets, Transactions, dst:', ui.ButtonSet.OK_CANCEL);
  if (ask.getSelectedButton() !== ui.Button.OK) return;
  const m = String(ask.getResponseText()).match(/[-\w]{25,}/);
  if (!m) {
    ui.alert('Link / ID spreadsheet tidak dikenali.');
    return;
  }
  const ok = ui.alert('Lanjutkan impor?',
    'Data spreadsheet lama akan dimasukkan ke database ini.\n\n' +
    '• Kategori & nama dompet yang sudah ada TIDAK diubah (persentase Anda tetap). Hanya saldo awal dompet yang diisi.\n' +
    '• Target tabungan dengan nama sama digabung (tidak dobel); dana lama masuk ke saldo awalnya.\n' +
    '• Transaksi yang sudah dicatat di aplikasi baru TETAP ada.\n' +
    '• Aman dijalankan ulang: tidak membuat data ganda.\n' +
    '• Spreadsheet lama tidak diubah sama sekali.', ui.ButtonSet.YES_NO);
  if (ok !== ui.Button.YES) return;
  const r = imporDariSpreadsheet_(m[0]);
  ui.alert('Impor selesai', ringkasanImpor_(r), ui.ButtonSet.OK);
}

function imporDariSpreadsheet_(oldId) {
  const old = SpreadsheetApp.openById(oldId);
  const tz = old.getSpreadsheetTimeZone();
  const read = function (table) {
    const names = OLD_SHEETS[table];
    for (let i = 0; i < names.length; i++) {
      const sh = old.getSheetByName(names[i]);
      if (sh) return rowsAsObjects_(sh);
    }
    return [];
  };

  const ops = [];
  const counts = {};
  const skipped = [];
  const merged = [];
  const push = function (table, row) {
    ops.push({ op: 'upsert', table: table, row: row });
    counts[table] = (counts[table] || 0) + 1;
  };
  // Data yang sudah ada di database baru: pengaturan pengguna di sini didahulukan.
  const cur = getAll_();
  const byId = function (table) {
    const m = {};
    cur[table].forEach(function (r) { m[r.id] = r; });
    return m;
  };
  const curCats = byId('categories');
  const curWallets = byId('wallets');
  const curSavings = byId('savingsGoals');
  const savByName = {};
  cur.savingsGoals.forEach(function (g) { savByName[str_(g.name).toLowerCase()] = g; });

  read('categories').forEach(function (c) {
    if (curCats[c.id]) return; // sudah ada: jangan timpa persentase/nama yang diatur di aplikasi baru
    const kind = String(c.kind).trim() === 'income' ? 'income' : 'expense';
    push('categories', {
      id: c.id, name: str_(c.name), kind: kind, percentage: num_(c.percentage),
      defaultPerson: person_(c.defaultPerson),
      pillar: str_(c.pillar) || (kind === 'expense' ? guessPillar_(c.id, c.name) : '')
    });
  });

  const txs = [];
  read('transactions').forEach(function (t) {
    const type = str_(t.type).toLowerCase();
    const date = normDate_(t.date, tz);
    if (['income', 'expense', 'transfer'].indexOf(type) === -1 || !date) {
      skipped.push(t.id + ' (' + (date ? 'jenis "' + t.type + '"' : 'tanggal "' + t.date + '"') + ')');
      return;
    }
    const row = {
      id: t.id, date: date, type: type, categoryId: str_(t.categoryId), person: person_(t.person),
      walletId: str_(t.walletId), walletToId: str_(t.walletToId), amount: num_(t.amount), note: str_(t.note)
    };
    txs.push(row);
    push('transactions', row);
  });

  // Efek transaksi lama ke tiap dompet, untuk menghitung saldo awal.
  const net = {};
  const add = function (w, v) { if (w) net[w] = (net[w] || 0) + v; };
  txs.forEach(function (t) {
    if (t.type === 'income') add(t.walletId, t.amount);
    else if (t.type === 'expense') add(t.walletId, -t.amount);
    else { add(t.walletId, -t.amount); add(t.walletToId, t.amount); }
  });

  const balances = [];
  read('wallets').forEach(function (w) {
    const hasCurrent = Object.prototype.hasOwnProperty.call(w, 'balance');
    const current = num_(hasCurrent ? w.balance : w.initialBalance);
    const initialBalance = hasCurrent ? current - (net[w.id] || 0) : current;
    const ada = curWallets[w.id];
    const name = ada ? ada.name : str_(w.name);
    push('wallets', { id: w.id, name: name, type: ada ? ada.type : str_(w.type), initialBalance: initialBalance });
    balances.push({ name: name, balance: initialBalance + (net[w.id] || 0) });
  });

  read('savingsGoals').forEach(function (s) {
    const hasCurrent = Object.prototype.hasOwnProperty.call(s, 'current');
    const initial = num_(hasCurrent ? s.current : s.initial);
    // Target dengan nama sama yang dibuat di aplikasi baru (ID lain): gabungkan, jangan dobel.
    const sama = curSavings[s.id] ? null : savByName[str_(s.name).toLowerCase()];
    if (sama) {
      push('savingsGoals', { id: sama.id, name: sama.name, target: num_(sama.target) || num_(s.target), initial: initial });
      merged.push(str_(s.name));
      return;
    }
    push('savingsGoals', { id: s.id, name: str_(s.name), target: num_(s.target), initial: initial });
  });

  read('plannedItems').forEach(function (p) {
    push('plannedItems', {
      id: p.id, name: str_(p.name), amount: num_(p.amount), date: normDate_(p.date, tz),
      categoryId: str_(p.categoryId), person: person_(p.person)
    });
  });

  read('keinginanWishlist').forEach(function (w) {
    push('keinginanWishlist', {
      id: w.id, productName: str_(w.productName), categoryId: str_(w.categoryId), volume: num_(w.volume) || 1,
      predictedPrice: num_(w.predictedPrice), actualPrice: num_(w.actualPrice),
      isPurchased: w.isPurchased === true || String(w.isPurchased).toUpperCase() === 'TRUE',
      purchasedDate: normDate_(w.purchasedDate, tz), person: person_(w.person),
      linkedTxId: str_(w.linkedTxId), purchasesJson: str_(w.purchasesJson)
    });
  });

  const res = applyOps_(ops);
  if (!res.ok) throw new Error('Impor gagal: ' + res.error);
  return { counts: counts, skipped: skipped, balances: balances, merged: merged };
}

function ringkasanImpor_(r) {
  const label = { transactions: 'Transaksi', wallets: 'Dompet', categories: 'Kategori', savingsGoals: 'Target tabungan', plannedItems: 'Tagihan', keinginanWishlist: 'Wishlist' };
  const lines = Object.keys(label).map(function (t) { return label[t] + ': ' + (r.counts[t] || 0); });
  lines.push('', 'Saldo dompet setelah impor:');
  r.balances.forEach(function (b) { lines.push('• ' + b.name + ': Rp' + Math.round(b.balance).toLocaleString('id-ID')); });
  if (r.merged && r.merged.length) lines.push('', 'Target tabungan digabung ke yang sudah ada: ' + r.merged.join(', '));
  if (r.skipped.length) lines.push('', 'Dilewati (' + r.skipped.length + '): ' + r.skipped.slice(0, 10).join(', '));
  lines.push('', 'Buka ulang aplikasi (atau Settings → Sinkron Sekarang) untuk menarik data ini.');
  return lines.join('\n');
}

/** Baris lembar → objek berdasarkan judul kolom di baris 1. Baris tanpa id dilewati. */
function rowsAsObjects_(sh) {
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return [];
  const header = values[0].map(function (h) { return String(h).trim(); });
  const out = [];
  for (let r = 1; r < values.length; r++) {
    const obj = {};
    header.forEach(function (h, c) { if (h) obj[h] = values[r][c]; });
    obj.id = String(obj.id == null ? '' : obj.id).trim();
    if (obj.id) out.push(obj);
  }
  return out;
}

function str_(v) {
  return v == null ? '' : String(v).trim();
}

/** Angka dari sel angka atau teks seperti "Rp6,466,632" / "Rp 6.466.632" (rupiah tanpa desimal). */
function num_(v) {
  if (typeof v === 'number') return v;
  const s = str_(v);
  if (!s) return 0;
  const n = Number(s.replace(/[^\d-]/g, ''));
  return isNaN(n) ? 0 : n;
}

function person_(v) {
  const s = str_(v).toLowerCase();
  if (s === 'ponta') return 'Ponta';
  if (s === 'caca') return 'Caca';
  if (s === 'bersama' || s === '') return 'Bersama';
  return str_(v);
}

function guessPillar_(id, name) {
  const s = (String(id) + ' ' + String(name)).toLowerCase();
  if (/charity|sedekah|zakat|infaq|infak/.test(s)) return 'sedekah';
  if (/save|tabung|invest/.test(s)) return 'tabungan';
  if (/want|keinginan|hiburan|jajan/.test(s)) return 'keinginan';
  return 'pokok';
}

/** "2026-11-07", "Sun Nov 08 2026 00:00:00 GMT+0700 (…)", atau sel tanggal → "yyyy-mm-dd". */
function normDate_(v, tz) {
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  }
  const s = str_(v);
  if (!s) return '';
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  // Teks hasil Date.toString(): ambil tanggal yang tertulis, jangan dikonversi zona waktu.
  m = s.match(/^[A-Za-z]{3},? ([A-Za-z]{3}) (\d{1,2}) (\d{4})/);
  if (m && MONTH_ABBR[m[1]]) return m[3] + '-' + ('0' + MONTH_ABBR[m[1]]).slice(-2) + '-' + ('0' + m[2]).slice(-2);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); // dd/mm/yyyy
  if (m) return m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
  return '';
}
