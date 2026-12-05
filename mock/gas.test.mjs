// Tes backend gas/Code.gs memakai simulator. Jalankan: npm run test:gas
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGas } from './gas-sim.mjs';

const T = 'test-token';

test('tanpa token / token salah ditolak', () => {
  const gas = createGas();
  assert.equal(gas.post({ action: 'getAll' }).error, 'unauthorized');
  assert.equal(gas.post({ token: 'salah', action: 'getAll' }).error, 'unauthorized');
  assert.equal(gas.post('bukan json').error, 'bad_json');
});

test('server tanpa CAPO_TOKEN menolak semua permintaan', () => {
  const gas = createGas({ token: null });
  assert.equal(gas.post({ token: '', action: 'ping' }).error, 'unauthorized');
});

test('setup membuat token dan sheet + data awal', () => {
  const gas = createGas({ token: null });
  const tok = gas.setup();
  assert.ok(tok.length >= 32);
  const res = gas.post({ token: tok, action: 'getAll' });
  assert.equal(res.ok, true);
  assert.equal(res.data.wallets.length, 4);
  assert.equal(res.data.categories.length, 7);
  assert.equal(res.data.categories.find(c => c.id === 'c_exp_ponta').pillar, 'pokok');
  assert.deepEqual(res.data.transactions, []);
  assert.equal(gas.setup(), tok, 'setup kedua tidak mengganti token');
  assert.equal(gas.props.get('SHEET_ID'), 'sim-sheet-id', 'setup menyimpan ID spreadsheet di Script Properties');
});

test('upsert menambah, mengubah, dan delete menghapus per baris', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  const tx = { id: 'tx_1', date: '2026-01-15', type: 'expense', categoryId: 'c_exp_want', person: 'Ponta', walletId: 'w1', walletToId: '', amount: 50000, note: 'kopi' };
  assert.equal(gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'transactions', row: tx }] }).ok, true);
  let data = gas.post({ token: T, action: 'getAll' }).data;
  assert.deepEqual(data.transactions, [tx]);

  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'transactions', row: { ...tx, amount: 75000 } }] });
  data = gas.post({ token: T, action: 'getAll' }).data;
  assert.equal(data.transactions.length, 1);
  assert.equal(data.transactions[0].amount, 75000);

  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'delete', table: 'transactions', id: 'tx_1' }] });
  data = gas.post({ token: T, action: 'getAll' }).data;
  assert.deepEqual(data.transactions, []);
});

test('dua HP menyimpan bergantian tidak saling menimpa (bug versi lama)', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  const base = { date: '2026-01-01', type: 'expense', categoryId: 'c_exp_want', walletId: 'w1', walletToId: '', note: '' };
  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'transactions', row: { ...base, id: 'tx_ponta', person: 'Ponta', amount: 1 } }] });
  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'transactions', row: { ...base, id: 'tx_caca', person: 'Caca', amount: 2 } }] });
  const ids = gas.post({ token: T, action: 'getAll' }).data.transactions.map(t => t.id).sort();
  assert.deepEqual(ids, ['tx_caca', 'tx_ponta']);
});

test('beberapa op untuk id sama dalam satu kiriman: yang terakhir menang; hapus banyak baris benar', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  const mk = (id, amount) => ({ op: 'upsert', table: 'plannedItems', row: { id, name: id, amount, date: '2026-02-01', categoryId: 'c_exp_want', person: 'Bersama' } });
  gas.post({ token: T, action: 'applyOps', ops: [mk('p1', 1), mk('p2', 2), mk('p3', 3), mk('p4', 4)] });
  const r = gas.post({ token: T, action: 'applyOps', ops: [
    mk('p2', 20), { op: 'delete', table: 'plannedItems', id: 'p1' }, { op: 'delete', table: 'plannedItems', id: 'p3' },
    mk('p5', 5), { op: 'delete', table: 'plannedItems', id: 'p5' }
  ] });
  assert.equal(r.ok, true);
  const items = gas.post({ token: T, action: 'getAll' }).data.plannedItems;
  assert.deepEqual(items.map(i => [i.id, i.amount]), [['p2', 20], ['p4', 4]]);
});

test('teks diawali = + - @ tidak menjadi rumus, tanggal tetap yyyy-mm-dd', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  const row = { id: 'tx_f', date: '2026-03-05', type: 'income', categoryId: 'c_inc1', person: 'Caca', walletId: 'w2', walletToId: '', amount: 10, note: '=HYPERLINK("x")' };
  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'transactions', row }] });
  const got = gas.post({ token: T, action: 'getAll' }).data.transactions[0];
  assert.equal(got.note, '=HYPERLINK("x")');
  assert.equal(got.date, '2026-03-05');
});

test('tanggal yang terlanjur jadi Date di sheet dibaca kembali sebagai yyyy-mm-dd', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  gas.ss.getSheetByName('Data_Transaksi').data.push(['tx_d', new Date(2026, 4, 9), 'expense', 'c_exp_want', 'Ponta', 'w1', '', 5, '']);
  const got = gas.post({ token: T, action: 'getAll' }).data.transactions[0];
  assert.equal(got.date, '2026-05-09');
});

test('op tidak valid ditolak tanpa mengubah data', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  assert.match(gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'hack', row: { id: 'x' } }] }).error, /unknown_table/);
  assert.equal(gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'wallets', row: { name: 'x' } }] }).error, 'missing_id');
  assert.match(gas.post({ token: T, action: 'applyOps', ops: [{ op: 'drop', table: 'wallets', id: 'w1' }] }).error, /unknown_op/);
  assert.equal(gas.post({ token: T, action: 'getAll' }).data.wallets.length, 4);
});

test('wishlist: boolean & purchasesJson bolak-balik utuh', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  const purchases = [{ actualPrice: 12000, purchasedDate: '2026-01-02', person: 'Ponta', linkedTxId: 'tx_9' }];
  const row = { id: 'wish_1', productName: 'Susu', categoryId: 'c_exp_ponta', volume: 1, predictedPrice: 10000, actualPrice: 12000, isPurchased: true, purchasedDate: '2026-01-02', person: 'Ponta', linkedTxId: 'tx_9', purchasesJson: JSON.stringify(purchases) };
  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'keinginanWishlist', row }] });
  const got = gas.post({ token: T, action: 'getAll' }).data.keinginanWishlist[0];
  assert.deepEqual(got, row);
});

const VIEWS = ['Ringkasan', 'Transaksi Lengkap', 'Rekap Bulanan', 'Panduan'];
const DATA_TABS = ['Data_Transaksi', 'Data_Kategori', 'Data_Dompet', 'Data_Tabungan', 'Data_Setoran', 'Data_Tagihan', 'Data_Wishlist'];

test('setup merapikan spreadsheet: laporan dibuat, urutan tab benar, Sheet1 kosong dihapus', () => {
  const gas = createGas({ token: null });
  gas.setup();
  assert.ok(!gas.logs.some(l => l.includes('Gagal merapikan')), gas.logs.join('\n'));
  assert.deepEqual(gas.ss.getSheets().map(s => s.getName()), [...VIEWS, ...DATA_TABS]);
  assert.equal(gas.ss.active.getName(), 'Ringkasan');
  // Jalankan ulang: tetap aman dan tidak menggandakan lembar
  gas.setup();
  assert.deepEqual(gas.ss.getSheets().map(s => s.getName()), [...VIEWS, ...DATA_TABS]);
  assert.equal(gas.ss.getSheetByName('Rekap Bulanan').charts.length, 1);
});

test('rumus laporan: kurung & tanda kutip seimbang, hanya merujuk lembar yang ada', () => {
  const gas = createGas({ token: null });
  gas.setup();
  const names = new Set(gas.ss.getSheets().map(s => s.getName()));
  let count = 0;
  for (const sh of gas.ss.getSheets()) {
    for (const [cell, f] of sh.formulas) {
      count++;
      const where = `${sh.getName()}!${cell}: ${f}`;
      assert.ok(f.startsWith('='), where);
      assert.equal((f.match(/"/g) || []).length % 2, 0, 'kutip ganjil ' + where);
      const outside = f.replace(/"[^"]*"/g, '');
      let depth = 0, braces = 0;
      for (const ch of outside) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === '{') braces++;
        if (ch === '}') braces--;
        assert.ok(depth >= 0 && braces >= 0, 'kurung tutup berlebih ' + where);
      }
      assert.equal(depth, 0, 'kurung tidak seimbang ' + where);
      assert.equal(braces, 0, 'kurawal tidak seimbang ' + where);
      for (const [, ref] of outside.matchAll(/([A-Za-z_]+)!/g)) assert.ok(names.has(ref), `lembar ${ref} tidak ada: ${where}`);
    }
  }
  assert.ok(count > 50, 'rumus terlalu sedikit: ' + count);
  const ring = gas.ss.getSheetByName('Ringkasan');
  assert.match(ring.formulas.get('7,1'), /^=SUMIFS\(Data_Transaksi!\$H:\$H,Data_Transaksi!\$C:\$C,"income"/);
});

test('kolom tambahan buatan pengguna di kanan lembar data tidak ditimpa aplikasi', () => {
  const gas = createGas();
  gas.post({ token: T, action: 'getAll' });
  const tx = { id: 'tx_x', date: '2026-01-15', type: 'expense', categoryId: 'c_exp_want', person: 'Ponta', walletId: 'w1', walletToId: '', amount: 5, note: 'a' };
  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'transactions', row: tx }] });
  const sh = gas.ss.getSheetByName('Data_Transaksi');
  sh.data[0][9] = 'Catatan Saya';
  sh.data[1][9] = 'cek struk';
  gas.post({ token: T, action: 'applyOps', ops: [{ op: 'upsert', table: 'transactions', row: { ...tx, amount: 9 } }] });
  assert.equal(sh.data[1][9], 'cek struk');
  assert.equal(sh.data[1][7], 9);
  assert.equal(gas.post({ token: T, action: 'getAll' }).data.transactions[0].amount, 9);
});
