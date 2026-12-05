// Simulator minimal Google Apps Script untuk menjalankan gas/Code.gs di Node (tes & server lokal).
// Hanya meniru API yang dipakai Code.gs. Bukan untuk produksi.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const CODE_PATH = path.join(here, '..', 'gas', 'Code.gs');

class FakeRange {
  constructor(sheet, row, col, nRows, nCols) {
    Object.assign(this, { sheet, row, col, nRows, nCols });
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.nRows; r++) {
      const line = [];
      for (let c = 0; c < this.nCols; c++) {
        const v = (this.sheet.data[this.row - 1 + r] || [])[this.col - 1 + c];
        line.push(v === undefined ? '' : v);
      }
      out.push(line);
    }
    return out;
  }
  setValues(values) {
    if (values.length !== this.nRows || values.some(l => l.length !== this.nCols)) {
      throw new Error(`setValues dimension mismatch: range ${this.nRows}x${this.nCols}`);
    }
    values.forEach((line, r) => {
      const rr = this.row - 1 + r;
      while (this.sheet.data.length <= rr) this.sheet.data.push([]);
      line.forEach((v, c) => {
        // Tiru perilaku Sheets: teks diawali apostrof disimpan tanpa apostrof.
        if (typeof v === 'string' && v.startsWith("'")) v = v.slice(1);
        this.sheet.data[rr][this.col - 1 + c] = v;
      });
    });
    return this;
  }
  setValue(v) { this.sheet.setCell(this.row, this.col, v); return this; }
  setFormula(f) { this.sheet.formulas.set(`${this.row},${this.col}`, f); return this; }
  offset(dr, dc) { return new FakeRange(this.sheet, this.row + dr, this.col + dc, this.nRows, this.nCols); }
  getA1Notation() { return `R${this.row}C${this.col}:${this.nRows}x${this.nCols}`; }
  protect() { return fakeProtection(this.sheet); }
  applyRowBanding() { return { remove() {} }; }
  createFilter() { return {}; }
}
// Metode format yang hanya mengubah tampilan: cukup bisa dirangkai (chaining).
chainable(FakeRange.prototype, ['setFontWeight', 'setNumberFormat', 'setBackground', 'setFontColor', 'setFontSize',
  'setFontStyle', 'setVerticalAlignment', 'setHorizontalAlignment', 'setNote', 'setDataValidation', 'setWrap', 'merge', 'setBorder']);

function chainable(target, names) {
  names.forEach(n => { target[n] = function () { return this; }; });
  return target;
}

function fakeProtection(sheet) {
  const p = chainable({ remove() {} }, ['setWarningOnly', 'setDescription', 'setUnprotectedRanges']);
  sheet.protections.push(p);
  return p;
}

/** 'B4', 'L16:M16', 'A2:A' → [row, col, nRows, nCols] */
function parseA1(a1) {
  const colNum = l => [...l].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
  const [a, b] = a1.split(':');
  const A1 = /^([A-Z]+)([0-9]*)$/;
  const m1 = A1.exec(a), m2 = b ? A1.exec(b) : m1;
  if (!m1 || !m2) throw new Error('A1 tidak dikenal: ' + a1);
  const r1 = Number(m1[2] || 1), c1 = colNum(m1[1]);
  const r2 = m2[2] ? Number(m2[2]) : 1000, c2 = colNum(m2[1]);
  return [r1, c1, r2 - r1 + 1, c2 - c1 + 1];
}

class FakeSheet {
  constructor(name, ss) {
    Object.assign(this, { name, ss, data: [], formulas: new Map(), protections: [], charts: [], hiddenColumns: [] });
  }
  getName() { return this.name; }
  getParent() { return this.ss; }
  setCell(r, c, v) {
    while (this.data.length < r) this.data.push([]);
    this.data[r - 1][c - 1] = v;
  }
  getRange(row, col, nRows = 1, nCols = 1) {
    if (typeof row === 'string') return new FakeRange(this, ...parseA1(row));
    return new FakeRange(this, row, col, nRows, nCols);
  }
  getBandings() { return []; }
  getProtections() { return []; }
  protect() { return fakeProtection(this); }
  hideColumns(c) { this.hiddenColumns.push(c); }
  newChart() {
    const sheet = this;
    const b = chainable({}, ['setChartType', 'addRange', 'setPosition', 'setOption']);
    b.build = () => ({ sheet });
    return b;
  }
  insertChart(c) { this.charts.push(c); }
  getLastRow() {
    for (let i = this.data.length - 1; i >= 0; i--) {
      if ((this.data[i] || []).some(v => v !== '' && v !== undefined && v !== null)) return i + 1;
    }
    return 0;
  }
  getLastColumn() { return Math.max(0, ...this.data.map(r => r.length)); }
  getMaxRows() { return 1000; }
  getDataRange() { return this.getRange(1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn())); }
  deleteRow(r) { this.data.splice(r - 1, 1); }
}

chainable(FakeSheet.prototype, ['setFrozenRows', 'setFrozenColumns', 'setTabColor', 'setColumnWidth', 'setRowHeight',
  'setHiddenGridlines', 'setConditionalFormatRules']);

class FakeSpreadsheet {
  constructor(id = 'sim-sheet-id') { this.id = id; this.list = [new FakeSheet('Sheet1', this)]; this.active = null; }
  get sheets() { return new Map(this.list.map(s => [s.name, s])); }
  getSheets() { return this.list.slice(); }
  getSheetByName(n) { return this.list.find(s => s.name === n) || null; }
  insertSheet(n) {
    if (this.getSheetByName(n)) throw new Error('Sheet sudah ada: ' + n);
    const s = new FakeSheet(n, this); this.list.push(s); return s;
  }
  deleteSheet(sh) {
    if (this.list.length === 1) throw new Error('Tidak bisa menghapus satu-satunya sheet');
    this.list = this.list.filter(s => s !== sh);
  }
  setActiveSheet(sh) { this.active = sh; return sh; }
  moveActiveSheet(pos) {
    this.list = this.list.filter(s => s !== this.active);
    this.list.splice(pos - 1, 0, this.active);
  }
  getRange(a1) {
    const [name, ref] = a1.split('!');
    const sh = this.getSheetByName(name);
    if (!sh) throw new Error('Sheet tidak ada: ' + name);
    return sh.getRange(ref);
  }
  getId() { return this.id; }
  getSpreadsheetTimeZone() { return 'Asia/Jakarta'; }
}

export function createGas({ token = 'test-token' } = {}) {
  const ss = new FakeSpreadsheet();
  const others = new Map(); // spreadsheet lain (mis. data Capo lama untuk tes impor)
  const props = new Map();
  if (token) props.set('CAPO_TOKEN', token);
  const logs = [];
  let locked = false;

  const context = {
    SpreadsheetApp: {
      openById: id => {
        if (id === ss.getId()) return ss;
        if (others.has(id)) return others.get(id);
        throw new Error('Spreadsheet tidak ditemukan: ' + id);
      },
      getActiveSpreadsheet: () => ss,
      BandingTheme: { LIGHT_GREY: 'LIGHT_GREY' },
      ProtectionType: { RANGE: 'RANGE', SHEET: 'SHEET' },
      BorderStyle: { SOLID: 'SOLID' },
      newDataValidation: () => chainable({ build() { return {}; } }, ['requireValueInList', 'requireValueInRange', 'setAllowInvalid']),
      newConditionalFormatRule: () => chainable({ build() { return {}; } },
        ['whenTextEqualTo', 'whenNumberGreaterThanOrEqualTo', 'setBackground', 'setFontColor', 'setRanges'])
    },
    Charts: { ChartType: { COLUMN: 'COLUMN' } },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => props.set(k, v)
      })
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => { if (locked) throw new Error('lock busy'); locked = true; },
        releaseLock: () => { locked = false; }
      })
    },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      formatDate: (d, _tz, fmt) => {
        const p = n => String(n).padStart(2, '0');
        const ymd = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        return fmt === 'yyyy-MM-dd' ? ymd : `${ymd}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
      }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: text => ({ text, setMimeType() { return this; }, getContent() { return text; } })
    },
    Logger: { log: m => logs.push(String(m)) }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(CODE_PATH, 'utf8'), context, { filename: 'Code.gs' });

  return {
    ss,
    logs,
    props,
    setup: () => context.setup(),
    call: (name, ...args) => context[name](...args),
    addSpreadsheet: id => { const s = new FakeSpreadsheet(id); s.list = []; others.set(id, s); return s; },
    doGet: () => JSON.parse(context.doGet().getContent()),
    post: body => JSON.parse(context.doPost({ postData: { contents: typeof body === 'string' ? body : JSON.stringify(body) } }).getContent()),
    sheetRows: name => (ss.getSheetByName(name) || { data: [] }).data
  };
}
