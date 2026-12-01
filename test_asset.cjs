/**
 * 「資產管理」試算表的本機回歸測試。
 *
 * 用 Node 模擬 Apps Script（含一個小型公式求值器），拿舊試算表的**真實資料**
 * 跑完整流程：建表 → 遷移 → 重算 → 對帳，並驗證新表算出來的數字與舊表一致。
 *
 * 執行：node test_asset.cjs
 *
 * ⚠️ 副檔名用 .cjs：.clasp.json 的 scriptExtensions 含 .js，
 *    叫 .js 會被 clasp push 當成 GAS 原始碼推上去。
 */
const fs = require('fs');
const path = require('path');
// 副檔名不用 .json：.clasp.json 的 jsonExtensions 含 .json，會被 clasp push 推上 GAS
const LEGACY = JSON.parse(fs.readFileSync(path.join(__dirname, 'legacy_fixture.data'), 'utf8'));

// ═══ 期望值與假報價，一律從 fixture 推導 ═════════════════════════
//
// ⚠️ 真實金額不可以寫進這個檔案 —— 它會進 GitHub，fixture 不會（見 .gitignore）。
//    要驗證的是「新表算出來 == 舊表本來就有的數字」，所以兩邊都從 fixture 取，
//    寫死反而讓斷言和資料脫鉤。
const L_STOCK = LEGACY['所有股票'];
const L_PANEL = LEGACY['面板'];
const L_ALLOC = LEGACY['配置'];

const HOLD = L_STOCK.slice(2).map(r => ({
  code: String(r[0]), name: r[1], shares: +r[4], cost: +r[5], price: +r[6], dividend: +r[10]
}));
const H0 = HOLD[0];                       // 拿來跑細節斷言的那一檔

const EXP = {
  totalCost:      +L_PANEL[0][1],         // 面板 B1
  unrealized:     +L_PANEL[1][1],         // 面板 B2 收益
  stockValue:     +L_PANEL[2][1],         // 面板 B3 總價值
  totalAssets:    +L_PANEL[3][3],         // 面板 D4 總資產
  legacyDividend: +L_STOCK[1][10],        // 舊表「總股利」（只 SUMIF 到現有持股）
  dividendAll:    LEGACY['@股利'].slice(1).reduce((a, r) => a + (+r[2] || 0), 0),
  cash:           L_PANEL.map(r => ({ label: r[4], value: +r[5], origin: +r[6], fx: +r[7] })).filter(x => x.label),
  twValue:        L_ALLOC.slice(1).filter(r => r[4] === '台').reduce((a, r) => a + (+r[3] || 0), 0)
};
const GOLD = EXP.cash[EXP.cash.length - 1];

// 用舊表當天的收盤價，新表算出來的市值才對得起舊表
const PRICES = {};
HOLD.forEach(h => { PRICES[h.code] = h.price; });
// XAUTWD 不是 Google Finance 認得的貨幣對，只有 XAUUSD 是 —— 台幣要自己乘。
// 這裡從舊表的每公克台幣價反推回每盎司美金價，讓假報價和真實 API 的形狀一致。
const FX = {
  USDTWD: +L_PANEL[2][7],
  JPYTWD: +L_PANEL[3][7],
  XAUUSD: (+L_PANEL[7][7] * 31.1035) / (+L_PANEL[2][7])
};

// ═══ Apps Script mock ════════════════════════════════════════════
const A1 = (c) => { let n = 0; for (const ch of c) n = n * 26 + ch.charCodeAt(0) - 64; return n; };
const L1 = (n) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const padTo = (a, n) => { const b = a.slice(); while (b.length < n) b.push(''); return b; };

class Sheet {
  constructor(name, rows = []) {
    this.name = name;
    this.rows = rows.map(r => r.slice());
    this.width = Math.max(1, ...this.rows.map(r => r.length));
    this.rows = this.rows.map(r => padTo(r, this.width));
    this.frozen = 0;
    this.formats = {};        // 1-based 欄號 → 數值格式
  }
  getMaxRows() { return Math.max(this.rows.length, 1000); }
  getMaxColumns() { return this.width; }
  getFrozenRows() { return this.frozen; }
  /**
   * 模擬 Sheets 寫入時的型別轉換：看起來像整數的字串會被存成數字，
   * 除非該欄的格式是純文字 '@'。台股代號 '0056' 就是這樣變成 56 的。
   */
  _coerce(v, col) {
    if (typeof v !== 'string' || this.formats[col] === '@') return v;
    return /^\d+$/.test(v) ? Number(v) : v;
  }
  _grow(row, col) {
    this.width = Math.max(this.width, col);
    while (this.rows.length < row) this.rows.push([]);
    this.rows = this.rows.map(r => padTo(r, this.width));
  }
  getLastRow() {
    for (let i = this.rows.length - 1; i >= 0; i--)
      if (this.rows[i].some(v => v !== '' && v !== null && v !== undefined)) return i + 1;
    return 0;
  }
  /**
   * 資產層一律走 getRange().setValues()，所以這個 mock 本來沒有 appendRow ——
   * 但系統層（GoogleSheet 的 chat 與日誌）用的是它。
   * 少了它的症狀是那些模組**安靜地回失敗**：它們都包在 try/catch 裡，
   * 例外被吞掉，測試只看到「寫入回傳 false」而看不出原因。
   */
  appendRow(values) {
    const r = this.getLastRow() + 1;
    this._grow(r, values.length);
    values.forEach((v, i) => { this.rows[r - 1][i] = this._coerce(v, i + 1); });
    EVAL.reset();
    return this;
  }
  getLastColumn() {
    let last = 0;
    this.rows.forEach(r => r.forEach((v, j) => { if (v !== '' && v !== null && v !== undefined) last = Math.max(last, j + 1); }));
    return last;
  }
  getRange(a, b, nr, nc) {
    if (typeof a === 'string') {
      let m = a.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
      if (m) { b = A1(m[1]); nc = A1(m[3]) - b + 1; a = +m[2]; nr = +m[4] - a + 1; }
      else { m = a.match(/^([A-Z]+)(\d+)$/); b = A1(m[1]); a = +m[2]; nr = 1; nc = 1; }
    }
    nr = nr || 1; nc = nc || 1;
    const self = this;
    const api = {
      getValues() {
        self._grow(a + nr - 1, b + nc - 1);
        const out = [];
        for (let i = 0; i < nr; i++) {
          const row = [];
          for (let j = 0; j < nc; j++) row.push(EVAL.cell(self, a + i, b + j));
          out.push(row);
        }
        return out;
      },
      getValue() { return api.getValues()[0][0]; },
      getDisplayValues() { return api.getValues().map(r => r.map(v => String(v == null ? '' : v))); },
      setValues(vals) {
        self._grow(a + nr - 1, b + nc - 1);
        for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) {
          self.rows[a + i - 1][b + j - 1] = self._coerce(vals[i][j], b + j);
        }
        EVAL.reset();
      },
      setNumberFormat(fmt) {
        for (let j = 0; j < nc; j++) self.formats[b + j] = fmt;
        return api;
      },
      setFormulas(vals) { return api.setValues(vals); },
      setFormula(v) { return api.setValues([[v]]); },
      setValue(v) { return api.setValues([[v]]); },
      clearContent() {
        self._grow(a + nr - 1, b + nc - 1);
        for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) self.rows[a + i - 1][b + j - 1] = '';
        EVAL.reset();
      },
      setFontWeight() { return api; }
    };
    return api;
  }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  /** 複製整張表到 ss（Sheets 會叫它「XXX 的副本」，呼叫端再 setName） */
  copyTo(ss) { const c = new Sheet(this.name + ' 的副本', this.rows); c.formats = Object.assign({}, this.formats); ss.sheets.push(c); return c; }
  setFrozenRows(n) { this.frozen = n; }
  setFrozenColumns() { }
  clear() { this.rows = []; this.width = 1; this.formats = {}; EVAL.reset(); }
  clearNotes() { }
  insertRowsAfter(after, n) { this._grow(after + n, this.width); }
  /** 在第 col 欄（1-based）後面插一欄：右邊的值與格式整片往右移 */
  insertColumnAfter(col) {
    this.rows.forEach(r => r.splice(col, 0, ''));
    this.width++;
    const f = {};
    Object.keys(this.formats).forEach(k => { f[+k > col ? +k + 1 : +k] = this.formats[k]; });
    this.formats = f;
    EVAL.reset();
  }
  deleteRow(r) { this.rows.splice(r - 1, 1); EVAL.reset(); }
  deleteRows(r, n) { this.rows.splice(r - 1, n); EVAL.reset(); }
  /** 取原始儲存格內容（不求值） */
  raw(row, col) { const r = this.rows[row - 1]; return r ? (r[col - 1] === undefined ? '' : r[col - 1]) : ''; }
}

class SS {
  constructor(id) { this.id = id; this.sheets = []; }
  getSheetByName(n) { return this.sheets.find(s => s.name === n) || null; }
  getSheets() { return this.sheets.slice(); }
  insertSheet(n) { const s = new Sheet(n); this.sheets.push(s); return s; }
  deleteSheet(s) { this.sheets = this.sheets.filter(x => x !== s); }
  getSpreadsheetTimeZone() { return 'Asia/Taipei'; }
}

// ═══ 公式求值器 ═══════════════════════════════════════════════════
// 只支援本專案實際產生的那些公式；不是通用試算表引擎。
const EVAL = {
  memo: new Map(),
  stack: new Set(),
  reset() { this.memo.clear(); },
  cell(sheet, row, col) {
    const raw = sheet.raw(row, col);
    if (typeof raw !== 'string' || raw.charAt(0) !== '=') return raw;
    const key = sheet.name + '!' + col + ':' + row;
    if (this.memo.has(key)) return this.memo.get(key);
    if (this.stack.has(key)) return 0;               // 循環參照
    this.stack.add(key);
    let v;
    try { v = evalFormula(raw.slice(1), sheet, row); }
    catch (e) { v = '#ERR:' + e.message; }
    this.stack.delete(key);
    this.memo.set(key, v);
    return v;
  }
};

const NA = Symbol('NA');
const isErr = (v) => v === NA || (typeof v === 'number' && !isFinite(v)) || (typeof v === 'string' && v.startsWith('#'));
const num = (v) => {
  if (v === NA || v === '' || v === null || v === undefined) return 0;
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const n = parseFloat(String(v).replace(/[,$%]/g, ''));
  return isNaN(n) ? 0 : n;
};

function evalFormula(src, sheet, row) {
  const F = {
    IF: (c, a, b) => (c ? a : (b === undefined ? false : b)),
    IFS: (...a) => { for (let i = 0; i < a.length; i += 2) if (a[i]) return a[i + 1]; return NA; },
    OR: (...a) => a.some(Boolean),
    AND: (...a) => a.every(Boolean),
    IFERROR: (a, b) => (isErr(a) ? (b === undefined ? '' : b) : a),
    N: (v) => num(v),
    SUM: (...a) => a.flat(Infinity).reduce((s, v) => s + num(v), 0),
    SUMIF: (range, crit, sumRange) => {
      const r = range.flat(Infinity), s = (sumRange || range).flat(Infinity);
      let t = 0;
      for (let i = 0; i < r.length; i++) if (String(r[i]) === String(crit)) t += num(s[i]);
      return t;
    },
    VLOOKUP: (key, table, idx) => {
      for (const r of table) if (String(r[0]) === String(key)) return r[idx - 1];
      return NA;
    },
    GOOGLEFINANCE: (q) => {
      const s = String(q);
      let m = s.match(/^CURRENCY:(\w{3})(\w{3})$/);
      if (m) return FX[m[1] + m[2]] !== undefined ? FX[m[1] + m[2]] : NA;
      m = s.match(/^[A-Z]+:(.+)$/);
      if (m && PRICES[m[1]] !== undefined) return PRICES[m[1]];
      return NA;
    },
    // GOOGLEFINANCE 在夾具裡對所有現存持股都查得到，所以 IFERROR 的第一分支
    // 永遠會贏 —— 底下這五個只需要「不丟例外」，TWSE 那條備援路徑本身的語意
    // 對測試沒有影響，本機也沒有網路可以真的打 TWSE。
    ISNUMBER: (v) => typeof v === 'number' && isFinite(v),
    TODAY: () => new Date(),
    TEXT: (v) => String(v),
    IMPORTDATA: () => NA,
    CONCATENATE: (...a) => a.flat(Infinity).map(v => (v === NA ? '' : String(v))).join(''),
    REGEXEXTRACT: () => NA,
    VALUE: (v) => (v === NA ? NA : num(v)),
    // 範圍與儲存格存取
    _R1: (sheetName, colLetter, fromRow) => {
      const sh = sheetName ? CURRENT_SS.getSheetByName(sheetName) : sheet;
      if (!sh) return [];
      const c = A1(colLetter), out = [];
      for (let r = fromRow || 1; r <= Math.max(sh.getLastRow(), 1); r++) out.push(EVAL.cell(sh, r, c));
      return out;
    },
    _R2: (sheetName, c1, c2) => {
      const sh = sheetName ? CURRENT_SS.getSheetByName(sheetName) : sheet;
      if (!sh) return [];
      const a = A1(c1), b = A1(c2), out = [];
      for (let r = 1; r <= Math.max(sh.getLastRow(), 1); r++) {
        const line = [];
        for (let c = a; c <= b; c++) line.push(EVAL.cell(sh, r, c));
        out.push(line);
      }
      return out;
    },
    _C: (sheetName, colLetter, r) => {
      const sh = sheetName ? CURRENT_SS.getSheetByName(sheetName) : sheet;
      return sh ? EVAL.cell(sh, r, A1(colLetter)) : '';
    }
  };

  // ── 轉成 JS 運算式 ──
  // 先把字串常值抽走，否則 "CURRENCY:XAUTWD" 會被當成 A:B 範圍。
  // Sheets 的字串跳脫是連續兩個雙引號，不是反斜線，所以要用 (?:[^"]|"")*
  // 才吃得完整段 —— 單純 [^"]* 會在第一個 "" 就提早斷掉，把 REGEXEXTRACT 的
  // pattern 從中間切開。抽出來之後還要還原成真字元、再用 JSON.stringify 包成
  // 合法的 JS 字面值，否則 pattern 裡的反斜線會被 JS 自己的跳脫規則吃掉，
  // 組出來的運算式編譯不過。
  const lits = [];
  let js = src.replace(/"(?:[^"]|"")*"/g, m => {
    lits.push(JSON.stringify(m.slice(1, -1).replace(/""/g, '"')));
    return '' + (lits.length - 1) + '';
  });

  const SH = '(?:([\\u4e00-\\u9fa5A-Za-z_][\\u4e00-\\u9fa5\\w]*)!)?';
  // 兩欄範圍 A:B
  js = js.replace(new RegExp(SH + '\\$?([A-Z]+):\\$?([A-Z]+)(?![0-9])', 'g'),
    (_, sh, c1, c2) => `F._R2(${sh ? JSON.stringify(sh) : 'null'},"${c1}","${c2}")`);
  // 單欄自某列起 $I$2:$I
  js = js.replace(new RegExp(SH + '\\$?([A-Z]+)\\$?(\\d+):\\$?([A-Z]+)(?![0-9])', 'g'),
    (_, sh, c1, r1) => `F._R1(${sh ? JSON.stringify(sh) : 'null'},"${c1}",${r1})`);
  // 單一儲存格 $C2。前置的 lookbehind 是為了不去咬 F._R1 / F._R2 這種產物
  js = js.replace(new RegExp('(?<![\\w.$])' + SH + '\\$?([A-Z]{1,2})\\$?(\\d+)(?![\\w(])', 'g'),
    (_, sh, c, r) => `F._C(${sh ? JSON.stringify(sh) : 'null'},"${c}",${r})`);
  // 函式名
  js = js.replace(/\b(IFERROR|IFS|IF|OR|AND|SUMIF|SUM|VLOOKUP|GOOGLEFINANCE|ISNUMBER|TODAY|TEXT|IMPORTDATA|CONCATENATE|REGEXEXTRACT|VALUE|N)\(/g, 'F.$1(');
  // 比較運算子（& 是字串連接）
  js = js.replace(/<>/g, '!==').replace(/&/g, '+');
  js = js.replace(/([^<>!=])=([^=])/g, '$1==$2');
  js = js.replace(/\bTRUE\b/g, 'true').replace(/\bFALSE\b/g, 'false');

  js = js.replace(/(\d+)/g, (_, i) => lits[+i]);

  // eslint-disable-next-line no-new-func
  return new Function('F', 'return (' + js + ');')(F);
}

// ═══ 全域環境 ════════════════════════════════════════════════════
let CURRENT_SS = null;
const STORE = {};
let NOW = new Date('2026-08-03T18:00:00+08:00');

global.SpreadsheetApp = {
  openById(id) {
    if (!STORE[id]) { STORE[id] = new SS(id); }
    CURRENT_SS = STORE[id];
    return STORE[id];
  },
  flush() { EVAL.reset(); }
};
global.Utilities = {
  formatDate(d, tz, fmt) {
    const p = n => String(n).padStart(2, '0');
    const t = new Date(d.getTime() + 8 * 3600e3);
    return fmt.replace('yyyy', t.getUTCFullYear()).replace('MM', p(t.getUTCMonth() + 1))
      .replace('dd', p(t.getUTCDate())).replace('HH', p(t.getUTCHours()))
      .replace('mm', p(t.getUTCMinutes())).replace('ss', p(t.getUTCSeconds()));
  }
};
// AssetSchema.SHEET_ID 是指回這裡的 getter（正式環境讀指令碼屬性），
// 所以 mock 一定要在第一次讀取試算表之前就位。值本身是什麼不重要，
// 只要跟 LEGACY_SHEET_ID 不同、能當 STORE 的鍵就行。
global.Config = { SHEET_ID: 'assets' };
const LOGS = [];
global.Logger = {
  info: (...a) => LOGS.push(['INFO', ...a]),
  warning: (...a) => LOGS.push(['WARN', ...a]),
  error: (...a) => LOGS.push(['ERROR', ...a])
};
const RealDate = Date;
global.Date = class extends RealDate {
  constructor(...a) { return a.length ? new RealDate(...a) : new RealDate(NOW); }
};
global.Date.now = RealDate.now;

// 用間接 eval 讓 .gs 的 var 宣告落在全域，跟 Apps Script 的平坦命名空間一致
const load = f => (0, eval)(fs.readFileSync(path.join(__dirname, f), 'utf8'));

// Utils 要在資產層之前 —— 真正寫進試算表的地方會叫 Utils.noteLedgerWrite()，
// 那是「模型說已記錄到底有沒有寫」的唯一證據，載真的比 stub 有意義（見 T27）
load('Utils.gs');
load('AssetSchema.gs');
load('Position.gs');
load('AssetMigrate.gs');
load('AssetTools.gs');
load('Receivable.gs');
load('AssetImport.gs');
// Snapshot 需要 StockPrice（TWSE 即時報價），本機測試不打外網
global.StockPrice = { getRawPrices: () => [] };
load('Snapshot.gs');

// 用真實資料建好舊試算表
const legacySS = SpreadsheetApp.openById(AssetSchema.LEGACY_SHEET_ID);
Object.keys(LEGACY).forEach(name => { legacySS.sheets.push(new Sheet(name, LEGACY[name])); });

// ═══ 測試 ════════════════════════════════════════════════════════
let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (detail !== undefined ? '  → ' + detail : '')); }
};
const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 1 : tol);
// T6 用的賣出情境：賣價刻意設成比市價高 0.02，用來驗總資產的變動方向
const SELL_QTY = 3000, SELL_FEE = 21;
const SELL_PRICE = Math.round((HOLD[0].price + 0.02) * 100) / 100;
const money = n => Math.round(n).toLocaleString();

// ─── T1  加權平均成本與已實現損益（獨立單元）─────────────────────
console.log('\nT1  加權平均成本與已實現損益');
{
  const t = (日期, 動作, 代號, 股數, 單價, 手續費, 交易稅, 金額) =>
    ({ 日期, 動作, 代號, 股數, 單價, 手續費: 手續費 || 0, 交易稅: 交易稅 || 0, 金額: 金額 || '' });
  const r = Position.replay([
    t('2026-01-05', '買進', 'X', 1000, 10, 20),      // 成本 10,020
    t('2026-02-05', '買進', 'X', 1000, 20, 40),      // 成本 20,040 → 累計 30,060 / 2000 股 = 15.03
    t('2026-03-05', '賣出', 'X', 500, 25, 30, 40),   // 收 12,500-70=12,430；沖銷 500*15.03=7,515
    t('2026-04-05', '股利', 'X', '', '', 0, 0, 1234)
  ]);
  const p = r.positions['X'];
  check('剩餘股數 1500', p.shares === 1500, p.shares);
  check('沖銷成本 7,515（均價 15.03 × 500）', near(p.cost, 30060 - 7515, 1e-6), p.cost);
  check('已實現損益 4,915', near(p.realized, 4915, 1e-6), p.realized);
  check('剩餘總成本 22,545', near(p.cost, 22545, 1e-6), p.cost);
  check('累計股利 1,234', p.dividend === 1234, p.dividend);

  // 出清後再買回，均價不該被舊部位污染
  const r2 = Position.replay([
    t('2026-01-01', '買進', 'Y', 100, 50),
    t('2026-02-01', '賣出', 'Y', 100, 60),
    t('2026-03-01', '買進', 'Y', 100, 30)
  ]);
  check('出清後重建倉均價 = 30', near(r2.positions['Y'].cost / r2.positions['Y'].shares, 30, 1e-9),
    r2.positions['Y'].cost / r2.positions['Y'].shares);

  // 同日先買後賣：順序必須保留
  const r3 = Position.replay([
    t('2026-05-01', '買進', 'Z', 100, 10),
    t('2026-05-01', '買進', 'Z', 100, 30),
    t('2026-05-01', '賣出', 'Z', 100, 40)
  ]);
  // 均價 20 → 沖銷 2,000、賣得 4,000
  check('同日多筆依輸入順序沖銷（均價 20）', near(r3.positions['Z'].realized, 2000, 1e-9), r3.positions['Z'].realized);

  // 賣超只賣得掉手上有的
  const r4 = Position.replay([t('2026-01-01', '買進', 'W', 100, 10), t('2026-02-01', '賣出', 'W', 500, 20)]);
  // 只沖得掉 100 股：100 × (20 − 10) = 1,000，不是 500 股的量
  check('賣出股數超過持股時以持股為準', near(r4.positions['W'].realized, 1000, 1e-9) && r4.positions['W'].shares === 0,
    r4.positions['W'].realized);
}

// ─── T2  XIRR ────────────────────────────────────────────────────
console.log('\nT2  XIRR');
{
  const d = s => new RealDate(s);
  check('一年翻倍 → 100%', near(Position.xirr([
    { date: d('2025-01-01'), amount: -1000 }, { date: d('2026-01-01'), amount: 2000 }]), 1.0, 1e-3));
  check('一年打平 → 0%', near(Position.xirr([
    { date: d('2025-01-01'), amount: -1000 }, { date: d('2026-01-01'), amount: 1000 }]), 0, 1e-6));
  check('虧損 → 負值', Position.xirr([
    { date: d('2025-01-01'), amount: -1000 }, { date: d('2026-01-01'), amount: 500 }]) < -0.4);
  check('現金流全同號 → null', Position.xirr([
    { date: d('2025-01-01'), amount: -1000 }, { date: d('2026-01-01'), amount: -500 }]) === null);
}

// ─── T3  建表 ────────────────────────────────────────────────────
console.log('\nT3  建表');

// 試算表 ID 只能有一個來源。這裡以前寫死一個常數，而系統分頁走指令碼屬性 ——
// 兩者分岔的話資產數字讀舊表、系統分頁讀新表，不會有任何錯誤。
{
  check('SHEET_ID 讀的是指令碼屬性，不是寫死的常數',
    AssetSchema.SHEET_ID === Config.SHEET_ID, AssetSchema.SHEET_ID);
  const orig = Config.SHEET_ID;
  Config.SHEET_ID = 'somewhere-else';
  check('改了屬性，AssetSchema 就跟著改（沒有第二份真相）',
    AssetSchema.SHEET_ID === 'somewhere-else', AssetSchema.SHEET_ID);
  Config.SHEET_ID = '';
  let threw = '';
  try { AssetSchema.open(); } catch (e) { threw = e.message; }
  check('屬性沒設時 open() 自己擋下來並講清楚原因', /SHEET_ID/.test(threw), threw);
  Config.SHEET_ID = orig;
}

const target = SpreadsheetApp.openById(AssetSchema.SHEET_ID);
target.sheets.push(new Sheet('工作表1'));          // 模擬新試算表的預設分頁
let r3 = AssetSchema.build();
check('建立 TABS 定義的每一個分頁', r3.created.length === AssetSchema.TABS.length, r3.created.length);
check('分類對照建表時就有預設值', AssetSchema.readObjects(target.getSheetByName('分類對照')).length > 0);
check('預設的「工作表1」被移除', !target.getSheetByName('工作表1'));
check('交易表標題正確', target.getSheetByName('交易').raw(1, 2) === '動作', target.getSheetByName('交易').raw(1, 2));
// 公式只填到有資料的最後一列。空表就該是空的 —— 預灌公式會讓 getLastRow()
// 跳到公式底部，之後 appendTrade 的新交易會落在公式範圍外，現金流永遠算不出來。
check('空的交易表不預灌公式', target.getSheetByName('交易').raw(2, 10) === '', JSON.stringify(target.getSheetByName('交易').raw(2, 10)));
const before = target.getSheetByName('交易').getLastColumn();
r3 = AssetSchema.build();
check('重複執行不會重建（冪等）', r3.created.length === 0 && target.getSheetByName('交易').getLastColumn() === before, JSON.stringify(r3.created));

// ─── T4  遷移 ────────────────────────────────────────────────────
console.log('\nT4  從舊表遷移');
const mig = AssetMigrate.run();
// 「標的」退役遷移（2026-10-08）：跟線上一樣，先重算長出持倉，再把標的的分類搬進持倉
Position.rebuild();
const retiredInst = AssetSchema.retireInstrumentsTab(target);
check('標的 11 檔（8 在持 + 3 已出清）', mig.counts['標的'] === 11, mig.counts['標的']);
check('帳戶 7 個（黃金不算帳戶）', mig.counts['帳戶'] === 7, mig.counts['帳戶']);
check('實體資產 8 筆黃金', mig.counts['實體資產'] === 8, mig.counts['實體資產']);
check('交易 58 筆（8 期初 + 50 股利）', mig.counts['交易'] === 58, mig.counts['交易']);
check('補建 3 檔已出清標的（舊表股利表裡有、持股表裡沒有）', mig.counts['已出清標的'] === 3, mig.counts['已出清標的']);
check('每日快照 = 950 天 × 18 列', mig.counts['每日快照'] === 950 * 18, mig.counts['每日快照']);
{
  const acct = AssetSchema.readObjects(target.getSheetByName('帳戶'));
  const usd = acct.find(a => a['帳戶'] === '國泰外幣戶(美)');
  const twd = acct.find(a => a['帳戶'] === '國泰證券戶');
  check('外幣帳戶存的是原幣不是台幣值', near(usd['期初餘額'], EXP.cash[2].origin, 0.01) && usd['幣別'] === 'USD', usd['期初餘額'] + ' ' + usd['幣別']);
  check('台幣帳戶不誤用 G 欄雜訊', near(twd['期初餘額'], EXP.cash[0].value, 1), twd['期初餘額']);
  check('證券戶類型判定為「證券」', twd['類型'] === '證券', twd['類型']);

  const inst = AssetSchema.readObjects(target.getSheetByName('標的'));
  const i646 = inst.find(x => x['代號'] === '00646') || {};
  check('00646 分類帶入 區域=美 / 類型=指', i646['區域'] === '美' && i646['類型'] === '指', i646['區域'] + '/' + i646['類型']);

  const trades = AssetSchema.readObjects(target.getSheetByName('交易'));
  const seed = trades.filter(t => t['動作'] === '期初');
  const s56 = seed.find(t => t['代號'] === H0.code) || {};
  check('期初股數與舊表一致', near(s56['股數'], H0.shares, 0), s56['股數']);
  check('期初單價 = 總成本/股數', near(s56['單價'] * H0.shares, H0.cost, 1), s56['單價'] * H0.shares);
  check('期初列的現金流 = 0（不動帳戶餘額）', near(num(s56['現金流']), 0, 1e-9), s56['現金流']);
  check('遷移列的帳戶留空', String(s56['帳戶']) === '', JSON.stringify(s56['帳戶']));
  check('名稱由標的遷移帶出（凍結成文字）', s56['名稱'] === '元大高股息', s56['名稱']);
}
{
  const snap = target.getSheetByName('每日快照');
  const hdr = snap.rows[0].filter(v => v !== '');
  check('快照是長表 6 欄（日期 類型 鍵 單價 市值 狀態）', hdr.join('|') === '日期|類型|鍵|單價|市值|狀態', hdr.join('|'));
  const rows = AssetSchema.readObjects(snap);
  const last = rows.filter(x => x['日期'] === '2026-08-02');
  const total = last.find(x => x['鍵'] === '總資產');
  check('最後一天總資產與舊表一致', near(num(total['市值']), EXP.totalAssets, 1), total['市值']);
  check('持股列有單價、無市值（舊表沒有歷史股數）',
    last.filter(x => x['類型'] === '持股').every(x => num(x['單價']) > 0 && x['市值'] === ''), '');
}

// 重跑遷移不該疊加
const mig2 = AssetMigrate.run({ skipSnapshot: true });
check('重跑遷移不會產生重複交易列',
  AssetSchema.readObjects(target.getSheetByName('交易')).filter(t => t['來源'] === 'migration').length === 58,
  AssetSchema.readObjects(target.getSheetByName('交易')).filter(t => t['來源'] === 'migration').length);

// ─── T5  重算並與舊表對帳 ────────────────────────────────────────
console.log('\nT5  重算持倉並與舊表對帳');
const reb = Position.rebuild();
check('重算成功', reb.ok === true, JSON.stringify(reb));
check('持倉 8 檔（只列在持的；3 檔已出清的不留列）', reb.positions === 8, reb.positions);
{
  const pos = AssetSchema.readObjects(target.getSheetByName('持倉'));
  const legacyStocks = LEGACY['所有股票'].slice(2);
  let allOk = true, detail = [];
  legacyStocks.forEach(row => {
    const code = String(row[0]), shares = row[4], cost = row[5], div = row[10];
    const np = pos.find(x => String(x['代號']) === code);
    if (!np || !near(num(np['股數']), shares, 0.001) || !near(num(np['總成本']), cost, 1)
        || !near(num(np['累計股利']), div, 1)) {
      allOk = false; detail.push(code);
    }
  });
  check('8 檔的股數／成本／累計股利都與舊表一致', allOk, detail.join(','));

  const p56 = pos.find(x => x['代號'] === H0.code) || {};
  check('市值 = 股數 × 市價', near(num(p56['市值']), H0.shares * H0.price, 1), money(num(p56['市值'])));

  const stockValue = pos.reduce((s, x) => s + num(x['市值']), 0);
  check('股票市值合計 = 舊表面板 B3', near(stockValue, EXP.stockValue, 2), money(stockValue));
}
{
  const cash = AssetSchema.readObjects(target.getSheetByName('現金'));
  const usd = cash.find(c => c['帳戶'] === '國泰外幣戶(美)');
  check('美元帳戶換算台幣與舊表一致', near(num(usd['台幣值']), EXP.cash[2].value, 1), money(num(usd['台幣值'])));
  const cashTotal = cash.reduce((s, c) => s + num(c['台幣值']), 0);
  // 舊表面板 F1..F7（不含黃金）
  const legacyCash = EXP.cash.slice(0, EXP.cash.length - 1).reduce((a, c) => a + c.value, 0);
  check('現金合計與舊表一致', near(cashTotal, legacyCash, 2), money(cashTotal) + ' vs ' + money(legacyCash));
}
{
  const panel = AssetSchema.readObjects(target.getSheetByName('指標'));
  const get = k => num((panel.find(x => x['指標'] === k) || {})['數值']);
  check('指標總資產 = 舊表面板 D4', near(get('總資產'), EXP.totalAssets, 3), money(get('總資產')));
  check('指標股票市值 = 舊表面板 B3', near(get('股票市值'), EXP.stockValue, 2), money(get('股票市值')));
  check('指標未實現損益 = 舊表收益', near(get('未實現損益'), EXP.unrealized, 2), money(get('未實現損益')));
  // 舊表的「總股利」只 SUMIF 到還在持股表裡的持股，已出清標的領過的息從沒被算進去。
  // 新表把整本股利帳都算回來，所以會比舊表大 —— 這是修正不是 bug。
  check('指標累計股利 = 整本股利帳（含已出清標的）',
    near(get('累計股利'), EXP.dividendAll, 2), money(get('累計股利')));
  check('而且確實大於舊表的總股利', get('累計股利') > EXP.legacyDividend,
    money(get('累計股利')) + ' vs ' + money(EXP.legacyDividend));
  check('實體資產 = 舊表黃金市值', near(get('實體資產'), GOLD.value, 2), money(get('實體資產')));
  check('XIRR 留空（期初日 = 今天，時間跨度為 0，不假裝有歷史）',
    String((panel.find(x => x['指標'] === 'XIRR（年化）') || {})['數值']) === '', '');
}
{
  // 「配置」2026-10-13 退役。總資產怎麼切只剩指標的三個佔比，它們相加要是 1。
  check('不再建「配置」分頁', !target.getSheetByName('配置'));
  const panel = AssetSchema.readObjects(target.getSheetByName('指標'));
  const v = (k) => num((panel.find(x => x['指標'] === k) || {})['數值']);
  check('股票／現金／實體佔比相加 = 1', near(v('股票佔比') + v('現金佔比') + v('實體佔比'), 1, 1e-3),
    v('股票佔比') + v('現金佔比') + v('實體佔比'));
}

// ─── T6  加一筆真實賣出，驗證全鏈路 ──────────────────────────────
console.log('\nT6  記一筆賣出（模擬 Telegram 輸入）');
{
  // 走 appendTrade（工具層之後也走這條），它會順手補上該列的公式
  AssetSchema.appendTrade({
    日期: '2026-08-03', 動作: '賣出', 代號: H0.code, 股數: SELL_QTY, 單價: SELL_PRICE,
    手續費: 21, 交易稅: 0, 幣別: 'TWD', 帳戶: '國泰證券戶', 分類: '投資',
    備註: '測試賣出', 來源: 'telegram', 建立時間: '2026-08-03 18:00:00'
  }, target);
  const reb2 = Position.rebuild();
  const pos = AssetSchema.readObjects(target.getSheetByName('持倉'));
  const p56 = pos.find(x => x['代號'] === '0056');

  const AVG = H0.cost / H0.shares;            // 加權平均成本
  const OUT = AVG * SELL_QTY;                 // 沖銷成本
  const NET = SELL_QTY * SELL_PRICE - SELL_FEE;

  check('賣出後股數 = 期初 − 賣出', near(num(p56['股數']), H0.shares - SELL_QTY, 0), p56['股數']);
  check('已實現損益 = 淨額 − 沖銷成本', near(num(p56['已實現損益']), NET - OUT, 1),
    money(num(p56['已實現損益'])));
  check('剩餘成本 = 總成本 − 沖銷成本', near(num(p56['總成本']), H0.cost - OUT, 1), money(num(p56['總成本'])));
  check('平均成本不變（加權平均法）', near(num(p56['平均成本']), AVG, 1e-4), p56['平均成本']);

  const cash = AssetSchema.readObjects(target.getSheetByName('現金'));
  const broker = cash.find(c => c['帳戶'] === '國泰證券戶');
  check('券商戶餘額 = 期初 + 賣出淨額', near(num(broker['餘額']), EXP.cash[0].value + NET, 1), money(num(broker['餘額'])));

  const panel = AssetSchema.readObjects(target.getSheetByName('指標'));
  const get = k => num((panel.find(x => x['指標'] === k) || {})['數值']);
  check('指標已實現損益跟著出現', near(get('已實現損益'), NET - OUT, 1), money(get('已實現損益')));
  // 期初日就是今天，離開帳日只有幾天 → 不年化，但說明要講出真正的原因
  // （舊版一律寫「時間跨度不足」，那句話在三種情況裡有兩種是騙人的）
  const xirrNote = String((panel.find(x => x['指標'] === 'XIRR（年化）') || {})['說明']);
  check('短期間的 XIRR 仍為空，且說明講清楚原因（不年化，但給期間報酬）',
    String((panel.find(x => x['指標'] === 'XIRR（年化）') || {})['數值']) === '' &&
    /年化沒有意義|開帳市值無從取得|無解/.test(xirrNote), xirrNote);
  check('說明沒有再謊稱「時間跨度不足」', !/時間跨度不足/.test(xirrNote), xirrNote);
  // 賣價比評價用的市價高一點，所以總資產不是原地不動：
  // 股票市值 −股數×市價、現金 +股數×賣價−手續費
  check('總資產守恆：只差在賣價與市價的價差扣掉手續費',
    near(get('總資產'), EXP.totalAssets + SELL_QTY * (SELL_PRICE - H0.price) - SELL_FEE, 3),
    money(get('總資產')));
}

// ─── T7b  代號必須維持文字型別 ───────────────────────────────────
// 台股代號有前導零。寫進「自動」格式的欄位會被 Sheets 轉成數字（0056 → 56），
// GOOGLEFINANCE("TPE:"&代號) 就查無此股，市值整欄靜默變 0。
console.log('\nT7b  代號的前導零不能被吃掉');
{
  // 先驗 mock 本身：它必須真的複製 Sheets 的型別轉換，
  // 否則下面那些保護等於沒測到（這個 bug 就是這樣從 84 個測試底下溜過去的）。
  const probe = new Sheet('probe');
  probe.getRange(1, 1).setValue('0056');
  check('mock 會把像數字的字串轉成數字（與 Sheets 相同）',
    probe.raw(1, 1) === 56, JSON.stringify(probe.raw(1, 1)));
  probe.getRange(1, 2).setNumberFormat('@');
  probe.getRange(1, 2).setValue('0056');
  check('設成純文字格式後就不再轉換',
    probe.raw(1, 2) === '0056', JSON.stringify(probe.raw(1, 2)));

  const inst = AssetSchema.readObjects(target.getSheetByName('標的'));
  const codes = inst.map(x => String(x['代號']));
  check('標的表的代號與舊表逐字相同',
    HOLD.every(h => codes.includes(h.code)), codes.slice(0, 4).join(','));

  const pos = AssetSchema.readObjects(target.getSheetByName('持倉'));
  check('持倉表的代號也沒被轉成數字',
    HOLD.every(h => pos.some(p => String(p['代號']) === h.code)),
    pos.map(p => p['代號']).slice(0, 4).join(','));

  const held = pos.filter(p => num(p['股數']) > 0);
  check('每一檔在持部位都抓得到市價（代號正確才查得到）',
    held.every(p => num(p['市價']) > 0), held.map(p => p['代號'] + '=' + p['市價']).join(' '));

  // 修復情境：某一列的代號已經被轉成數字了，重跑遷移必須「覆寫那一列」，
  // 而不是把正確的文字代號當成新標的再append一列。
  const instSheet = target.getSheetByName('標的');
  const rowOf = (code) => AssetSchema.readObjects(instSheet)
    .findIndex(x => String(x['代號']) === code) + 2;
  const before = AssetSchema.readObjects(instSheet).length;
  instSheet.getRange(rowOf(H0.code), 1).setValue(Number(H0.code));   // 模擬被吃掉前導零
  AssetMigrate.run({ skipSnapshot: true });
  const after = AssetSchema.readObjects(instSheet);
  check('重跑遷移會修好被轉成數字的代號，不是再長一列',
    after.length === before, before + ' → ' + after.length);
  check('該列的代號已修回文字',
    after.some(x => String(x['代號']) === H0.code), after.map(x => x['代號']).slice(0, 3).join(','));
}

// ─── T8  標題列契約 ──────────────────────────────────────────────
// 寫入是位置對應（公式裡的欄位字母也寫死），所以標題列一旦錯位就必須擋下來，
// 不能像舊 sheet 那樣把缺的欄補在最後面然後繼續寫。
console.log('\nT8  標題列與寫入位置必須一致');
{
  const panelSheet = target.getSheetByName('指標');
  panelSheet.getRange(1, 1).setValue('亂改的欄名');
  let threw = false;
  try { Position.rebuild(); } catch (e) { threw = /指標.*第 1 欄/.test(e.message); }
  check('generated 分頁標題錯位 → 寫入被擋下', threw);

  const r8 = AssetSchema.build();
  check('build() 把 generated 分頁的標題列修回來',
    panelSheet.getRange(1, 1).getValue() === '指標', String(panelSheet.getRange(1, 1).getValue()));
  check('修復動作有回報', r8.patched.some(x => /指標/.test(x)), JSON.stringify(r8.patched));

  // 輸入層有人工資料，程式不可以自作主張搬欄位
  const tradeSheet = target.getSheetByName('交易');
  tradeSheet.getRange(1, 2).setValue('動做');       // 錯字
  let threw2 = false;
  try { AssetSchema.build(); } catch (e) { threw2 = /交易.*第 2 欄/.test(e.message); }
  check('輸入層分頁標題錯位 → build() 丟例外而不是亂補', threw2);

  tradeSheet.getRange(1, 2).setValue('動作');
  AssetSchema.build();
  check('修回來之後 build() 恢復正常',
    AssetSchema.checkHeader(tradeSheet, AssetSchema.expected('交易')).ok);
  check('持倉標題列與 TABS 逐格對齊',
    AssetSchema.checkHeader(target.getSheetByName('持倉'), AssetSchema.expected('持倉')).ok);
}

// ─── T9  賣超股數 ────────────────────────────────────────────────
// 程式會把股數夾到實際持股，但交易列的「現金流」公式用的是原始股數 ——
// 兩邊會對不起來，所以這件事必須浮到指標表，不能只寫進 consolelog。
console.log('\nT9  賣超股數必須浮上來');
{
  AssetSchema.appendTrade({
    日期: '2026-08-03', 動作: '賣出', 代號: '0056', 股數: 999999, 單價: 49.5,
    手續費: 21, 交易稅: 0, 幣別: 'TWD', 帳戶: '國泰證券戶', 分類: '投資',
    備註: '打錯一個 0', 來源: 'telegram'
  });
  const r9 = Position.rebuild();
  check('rebuild 的結果帶出警告', (r9.warnings || []).length === 1, JSON.stringify(r9.warnings));
  check('警告講明現金流會對不起來', /現金流/.test((r9.warnings || [])[0] || ''), (r9.warnings || [])[0]);

  const panel = AssetSchema.readObjects(target.getSheetByName('指標'));
  check('指標表最上面出現待修正列', /待修正/.test(String(panel[0]['指標'])), String(panel[0]['指標']));
  check('插在最前面不影響 VLOOKUP 取總資產',
    num((panel.find(x => x['指標'] === '總資產') || {})['數值']) > 0);
}

// ─── T10  期初日 ─────────────────────────────────────────────────
// 期初列是成本基礎與 XIRR 的起算點。重跑遷移若把它改成「今天」，
// 就可能排到已記錄的真實交易之後，那些賣出會被當成「無持股」跳過。
console.log('\nT10  期初日不能因為重跑遷移而移動');
{
  const tradeSheet = target.getSheetByName('交易');
  const epochOf = () => AssetSchema.readObjects(tradeSheet)
    .filter(t => String(t['來源']) === 'migration' && String(t['動作']) === '期初')
    .map(t => String(t['日期']))[0];

  const before10 = epochOf();
  NOW = new RealDate('2026-09-15T10:00:00+08:00');
  AssetMigrate.run({ skipSnapshot: true });
  check('隔了一個多月重跑，期初日沿用原本的',
    epochOf() === before10, epochOf() + ' vs ' + before10);

  AssetSchema.appendTrade({
    日期: '2026-07-01', 動作: '買進', 代號: '0056', 股數: 1000, 單價: 48,
    手續費: 20, 幣別: 'TWD', 帳戶: '國泰證券戶', 來源: 'telegram', 備註: '回補的舊交易'
  });
  let threw = false;
  try { AssetMigrate.run({ skipSnapshot: true }); } catch (e) { threw = /早於期初日/.test(e.message); }
  check('有早於期初日的真實交易 → 擋下重跑', threw);

  let forced = false;
  try { AssetMigrate.run({ skipSnapshot: true, force: true }); forced = true; } catch (e) { forced = false; }
  check('force:true 可以覆蓋這個保護', forced);
}

// ─── T11  recordTrade（Telegram 講一句話就記一筆）──────────────────
console.log('\nT11  recordTrade 的驗證與寫入');
{
  const tradeSheet = target.getSheetByName('交易');
  const instSheet  = target.getSheetByName('標的');
  const countTrades = () => AssetSchema.readObjects(tradeSheet).length;
  const sharesOf = (code) => {
    const p = AssetSchema.readObjects(target.getSheetByName('持倉'))
      .find(x => String(x['代號']) === code);
    return p ? num(p['股數']) : 0;
  };

  // 拒絕的情況都不可以寫進表裡
  const n0 = countTrades();
  check('不認識的動作被擋下',
    /不認識的動作/.test(AssetTools.recordTrade({ action: '亂寫一通' })), '');
  check('買賣缺股數會說缺什麼',
    /股數/.test(AssetTools.recordTrade({ action: '賣出', symbol: H0.code, price: 50 })), '');
  check('未知帳戶會列出可用的帳戶',
    /沒有這個帳戶/.test(AssetTools.recordTrade({
      action: '買進', symbol: H0.code, shares: 1000, price: 50, account: '火星銀行' })), '');
  check('賣出未登記的標的被擋下',
    /標的/.test(AssetTools.recordTrade({ action: '賣出', symbol: '9999', shares: 1, price: 1 })), '');
  check('被擋下的四筆都沒有寫進交易表', countTrades() === n0, countTrades() + ' vs ' + n0);

  // 正常買進
  const before = sharesOf(H0.code);
  const r1 = AssetTools.recordTrade({
    action: '買進', symbol: H0.code, shares: 1000, price: 50, fee: 20, note: '測試買進'
  });
  check('買進有記錄成功', /已記錄第 \d+ 列/.test(r1), r1.split('\n')[0]);
  check('交易表多一列', countTrades() === n0 + 1, countTrades() + ' vs ' + (n0 + 1));
  check('持倉股數增加 1000', sharesOf(H0.code) === before + 1000, sharesOf(H0.code) + ' vs ' + (before + 1000));
  check('只有一個證券戶時自動帶入帳戶', /國泰證券戶/.test(r1), r1);
  check('回覆帶回重算後的持倉與帳戶餘額', /均價/.test(r1) && /餘額/.test(r1), r1);

  // 新代號只有買進能帶進來；重算後持倉自己長出那一列（「標的」分頁已退役），代號必須是文字
  const posRows = () => AssetSchema.readObjects(target.getSheetByName('持倉'));
  const posBefore = posRows().length;
  const r2 = AssetTools.recordTrade({ action: '買進', symbol: '00929', shares: 500, price: 20 });
  const p929 = posRows().find(x => x['代號'] === '00929');
  check('新標的重算後出現在持倉', posRows().length === posBefore + 1 && !!p929,
    posRows().length + ' vs ' + (posBefore + 1));
  check('新標的的代號保留前導零', !!p929, JSON.stringify(posRows().map(x => x['代號']).slice(-2)));
  check('持倉不再有 區域／類型／目標配置% 欄（2026-10-13 退役）',
    !!p929 && !('區域' in p929) && !('類型' in p929) && !('目標配置%' in p929), JSON.stringify(p929));
  check('回覆點名新標的', /新標的/.test(r2) && /持倉/.test(r2), r2);
  check('沒持有過的代號不能直接記股利',
    /持倉裡沒有/.test(AssetTools.recordTrade({ action: '股利', symbol: '9999', amount: 1 })), '');

  // 股利只是動作欄不同的一列交易，走同一條路才會觸發重算
  const divBefore = num((AssetSchema.readObjects(target.getSheetByName('持倉'))
    .find(x => x['代號'] === H0.code) || {})['累計股利']);
  const r3 = AssetTools.recordTrade({ action: '股利', symbol: H0.code, amount: 12345, date: '2026-09-01' });
  const divRow = AssetSchema.readObjects(target.getSheetByName('交易'))
    .filter(t => t['動作'] === '股利' && String(t['代號']) === H0.code).slice(-1)[0] || {};
  check('股利寫成「交易」的一列', num(divRow['金額']) === 12345, JSON.stringify(divRow['金額']));
  check('日期正規化成 yyyy-MM-dd', String(divRow['日期']) === '2026-09-01', divRow['日期']);
  check('重算後累計股利跟著加上去',
    near(num((AssetSchema.readObjects(target.getSheetByName('持倉'))
      .find(x => x['代號'] === H0.code) || {})['累計股利']), divBefore + 12345, 1),
    r3);
}

// ─── T12  券商已實現損益 CSV 匯入 ─────────────────────────────────
// 用合成的數字，不放真實成交（見 .gitignore 的說明）。
console.log('\nT12  券商 CSV 匯入');
{
  const H1 = HOLD[1];
  const CSV = '﻿股票名稱,日期,股數,損益,交易別,買進日期,賣出日期,買進單價,賣出單價,手續費,交易稅,買進價金,賣出價金,報酬率,幣別\n' +
    H1.name + ',2026/08/03,"2,000","3,000",現股,2025/07/08,2026/08/03,20,31.5,40,63,"40,000","62,897",7.5%,台幣\n' +
    H1.name + ',2026/08/03,500,"1,000",現股,2025/08/06,2026/08/03,21,31.5,12,15,"10,500","15,723",9.5%,台幣\n' +
    '不存在的標的,2026/08/03,100,"50",現股,2025/08/06,2026/08/03,10,11,1,1,"1,000","1,098",9.8%,台幣\n';

  const tradeSheet = target.getSheetByName('交易');
  const countTrades = () => AssetSchema.readObjects(tradeSheet).length;

  // 解析
  const parsed = AssetImport.parseRealized(CSV);
  check('解析出 2 列（第 3 列的標的不存在）', parsed.rows.length === 2, parsed.rows.length);
  check('名稱有對應回代號', parsed.rows.every(r => r.code === H1.code),
    parsed.rows.map(r => r.code).join(','));
  check('找不到的標的有列進 errors', parsed.errors.some(e => /不存在的標的/.test(e)),
    JSON.stringify(parsed.errors));
  // 單價要能還原券商的入帳金額：(賣出價金 + 手續費 + 交易稅) / 股數
  check('單價是反推的，不是報表上顯示的',
    Math.abs(parsed.rows[0].price - (62897 + 40 + 63) / 2000) < 1e-6, parsed.rows[0].price);

  // 預覽不可寫入
  const n0 = countTrades();
  const preview = AssetImport.importRealized(CSV, { dryRun: true });
  check('預覽不寫入任何一列', countTrades() === n0, countTrades() + ' vs ' + n0);
  check('預覽有列出彙總', /賣出 2,500 股/.test(preview), preview.split('\n').find(l => /賣出/.test(l)));

  // 正式匯入
  const sharesBefore = num((AssetSchema.readObjects(target.getSheetByName('持倉'))
    .find(x => String(x['代號']) === H1.code) || {})['股數']);
  const out = AssetImport.importRealized(CSV);
  check('匯入 2 列', countTrades() === n0 + 2, countTrades() + ' vs ' + (n0 + 2));
  const sharesAfter = num((AssetSchema.readObjects(target.getSheetByName('持倉'))
    .find(x => String(x['代號']) === H1.code) || {})['股數']);
  check('持股減少 2,500', sharesBefore - sharesAfter === 2500, sharesBefore + ' → ' + sharesAfter);
  check('有說明損益算法與券商不同', /加權平均/.test(out), '');

  // 同一份檔案重匯不可以重複記帳
  const again = AssetImport.importRealized(CSV);
  check('重複匯入被去重擋下', countTrades() === n0 + 2, countTrades() + ' vs ' + (n0 + 2));
  check('回覆有說略過幾列', /略過 2 列/.test(again), again.split('\n')[1]);

  // 券商自己的損益要留在備註裡，之後才對得回去
  const last = AssetSchema.readObjects(tradeSheet).slice(-1)[0];
  check('備註保留券商損益與去重鍵',
    /券商損益/.test(String(last['備註'])) && /imp:/.test(String(last['備註'])),
    String(last['備註']).slice(0, 60));

  // ── 從 Telegram 收檔案 ──
  const CSV2 = '﻿股票名稱,日期,股數,損益,交易別,買進日期,賣出日期,買進單價,賣出單價,手續費,交易稅,買進價金,賣出價金,報酬率,幣別\n' +
    H1.name + ',2026/08/04,100,"120",現股,2025/07/08,2026/08/04,20,31.5,3,4,"2,000","3,143",6%,台幣\n';
  global.Telegram = { fetchFileText: () => CSV2 };
  const upload = (fileName, size, caption) => AssetImport.fromUpload({
    platform: 'TELEGRAM',
    message: { type: 'document', text: caption || '', document: { fileId: 'f1', fileName: fileName, fileSize: size || 500 } }
  });

  check('非 csv 檔名被拒絕，並說出認得哪兩種', /看不懂/.test(upload('報表.pdf')) && /\.xlsx/.test(upload('報表.pdf')), '');
  check('過大的檔案被拒絕', /檔案太大/.test(upload('a.csv', 5 * 1024 * 1024)), '');

  const n1 = countTrades();
  check('附註寫「預覽」時不寫入',
    /預覽/.test(upload('a.csv', 500, '先預覽一下')) && countTrades() === n1, countTrades());
  const up = upload('證券已實現20260804.csv');
  check('正常上傳會匯入', countTrades() === n1 + 1, countTrades() + ' vs ' + (n1 + 1));
  check('重傳同一份不會重複記', (upload('證券已實現20260804.csv'), countTrades() === n1 + 1), countTrades());
}

// ─── T13  Snapshot 讀新表 ─────────────────────────────────────────
// Snapshot 是 Dashboard / MiniApp / GoogleSheet 共用的接縫，
// 輸出形狀不能變，只換資料來源。
console.log('\nT13  Snapshot 改讀新表');
{
  const ss = Snapshot._open();
  check('_open 指向資產管理表', ss === target, String(ss && ss.id));

  const h = Snapshot._holdings(ss);
  check('_holdings 只回在持部位', h.length > 0 && h.every(x => x.shares > 0), h.length);
  check('_holdings 欄位形狀不變',
    h[0] && ['code', 'name', 'shares', 'price', 'marketValue', 'costBasis',
             'totalDividendReceived', 'pnl', 'pnlPct', 'ratioOfPortfolio']
      .every(k => k in h[0]), JSON.stringify(Object.keys(h[0] || {})));
  check('佔比加總約等於 1',
    Math.abs(h.reduce((s, x) => s + x.ratioOfPortfolio, 0) - 1) < 0.01,
    h.reduce((s, x) => s + x.ratioOfPortfolio, 0));

  const c = Snapshot._cash(ss);
  check('_cash 帳戶數與現金表一致',
    c && c.accounts.length === AssetSchema.readObjects(target.getSheetByName('現金')).length,
    c && c.accounts.length);
  check('_cash 合計 = 各帳戶台幣值加總',
    near(c.total, c.accounts.reduce((s, a) => s + a.amount, 0), 2), c.total);

  const t = Snapshot._totals(ss);
  const panelTotal = num((AssetSchema.readObjects(target.getSheetByName('指標'))
    .find(x => x['指標'] === '總資產') || {})['數值']);
  check('_totals 的今天取指標的即時總資產', near(t.today, panelTotal, 2),
    t.today + ' vs ' + panelTotal);
  check('_totals 有歷史比較欄位', 'dayChangePct' in t && 'monthChangePct' in t, JSON.stringify(t));

  const d = Snapshot._dividends(ss);
  check('_dividends 讀得到交易表裡的股利', d && d.thisYear.count > 0, d && d.thisYear.count);

  const series = Snapshot.totalSeries(365, ss);
  check('totalSeries 讀每日快照的合計列', series.length > 0 && series[0].date < series[series.length - 1].date,
    series.length);
  const ds = Snapshot.dividendSeries(ss);
  check('dividendSeries 有年度分佈', ds.byYear.length > 0, JSON.stringify(ds.byYear.map(x => x.year)));

  // ── _metrics：儀表板的績效條靠這支把「指標」接出來 ──
  const panelSheet = target.getSheetByName('指標');
  const panelVal = (k) => num((AssetSchema.readObjects(panelSheet)
    .find(x => x['指標'] === k) || {})['數值']);

  const mt = Snapshot._metrics(ss);
  check('_metrics 讀得到績效欄位', !!mt && Array.isArray(mt.warnings), mt && Object.keys(mt).length);
  check('_metrics 的未實現損益就是指標那一列',
    near(mt.unrealized, panelVal('未實現損益'), 2), mt.unrealized);
  check('_metrics 淨損益 = 未實現 + 已實現 + 股利',
    near(mt.netPnl, mt.unrealized + mt.realized + mt.dividendTotal, 2), mt.netPnl);
  check('_metrics 不把分隔列與警告列當成指標',
    mt.lastRebuild !== '' && !('——' in mt), mt.lastRebuild);

  // 空字串必須讀成 null。XIRR 算不出來時「指標」寫的就是空字串，
  // 直接 _num 會變成 0 —— 畫面上會顯示「年化 0%」而不是「還算不出來」。
  {
    const colA = panelSheet.getRange(1, 1, panelSheet.getLastRow(), 1)
      .getValues().map(r => String(r[0]).trim());
    const rowNo = colA.indexOf('XIRR（年化）') + 1;
    check('指標表上找得到 XIRR 那一列', rowNo > 0, rowNo);
    const cell = panelSheet.getRange(rowNo, 2);
    const keep = cell.getValue();
    cell.setValue('');
    check('_metrics 把空字串讀成 null 而不是 0', Snapshot._metrics(ss).xirr === null,
      String(Snapshot._metrics(ss).xirr));
    cell.setValue(keep);
  }
}

// ─── T14  每日快照改寫長表 ────────────────────────────────────────
console.log('\nT14  DataSync 寫長表快照');
load('DataSync.gs');
{
  const snapSheet = target.getSheetByName('每日快照');
  const rowsOn = (date) => AssetSchema.readObjects(snapSheet)
    .filter(r => String(r['日期']) === date);

  NOW = new RealDate('2026-09-16T18:00:00+08:00');   // 週三
  const today = '2026-09-16';

  // dryRun 不可以寫入
  const before = snapSheet.getLastRow();
  const dry = DataSync.run({ dryRun: true });
  check('dryRun 不寫入', snapSheet.getLastRow() === before, snapSheet.getLastRow());
  check('dryRun 回報要寫幾列', dry.ok && dry.rows > 0, JSON.stringify({ ok: dry.ok, rows: dry.rows }));

  const r = DataSync.run();
  const written = rowsOn(today);
  check('寫入當日的列', r.ok && written.length === r.rows, written.length + ' vs ' + r.rows);

  const panelTotal = num((AssetSchema.readObjects(target.getSheetByName('指標'))
    .find(x => x['指標'] === '總資產') || {})['數值']);
  const snapTotal = written.find(x => x['類型'] === '合計' && x['鍵'] === '總資產');
  check('合計/總資產 = 指標的總資產', near(num(snapTotal['市值']), panelTotal, 2),
    snapTotal && snapTotal['市值']);

  const heldCount = AssetSchema.readObjects(target.getSheetByName('持倉'))
    .filter(x => num(x['股數']) > 0).length;
  check('持股列只記在持部位',
    written.filter(x => x['類型'] === '持股').length === heldCount,
    written.filter(x => x['類型'] === '持股').length + ' vs ' + heldCount);
  // 2026-10-08 起不再寫現金／實體列：從來沒有讀者
  check('新的快照不寫現金與實體列',
    written.every(x => x['類型'] === '合計' || x['類型'] === '持股'),
    written.map(x => x['類型']).filter((v, i, a) => a.indexOf(v) === i).join(','));
  // 前面測試加過一檔沒有報價的合成標的，所以這裡本來就該是「報價異常」——
  // 抓不到價的那檔要被點名，其餘照常寫入，而不是整天不寫。
  check('有持股抓不到市價時標記報價異常',
    r.status === '報價異常' && r.badPrices.length > 0, r.status + ' ' + r.badPrices.join(','));
  check('抓不到價的那檔市值留空',
    written.filter(x => x['類型'] === '持股' && r.badPrices.indexOf(String(x['鍵'])) >= 0)
           .every(x => x['市值'] === ''), '');
  check('其他檔照常有市值',
    written.filter(x => x['類型'] === '持股' && r.badPrices.indexOf(String(x['鍵'])) < 0)
           .every(x => num(x['市值']) > 0), '');
  check('狀態整天一致', new Set(written.map(x => x['狀態'])).size === 1, '');

  // 同日重跑要覆寫，不可以長出第二份
  const total1 = snapSheet.getLastRow();
  const r2 = DataSync.run();
  check('同日重跑覆寫', snapSheet.getLastRow() === total1 && rowsOn(today).length === written.length,
    snapSheet.getLastRow() + ' vs ' + total1);
  check('回報有刪掉幾列', r2.replaced === written.length, r2.replaced);

  // 週末標休市
  NOW = new RealDate('2026-09-19T18:00:00+08:00');   // 週六
  const r3 = DataSync.run();
  check('週末狀態為休市', r3.status === '休市', r3.status);

  // 代號的前導零在快照裡也不能掉
  check('快照的持股鍵保留前導零',
    rowsOn(today).filter(x => x['類型'] === '持股').some(x => /^0\d/.test(String(x['鍵']))),
    rowsOn(today).filter(x => x['類型'] === '持股').map(x => x['鍵']).join(','));
}

// ─── T16  對帳單匯入（買賣都有 + 跨格式去重）──────────────────────
console.log('\nT16  證券對帳單匯入');
{
  const H2 = HOLD[2];
  const STM = '股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n' +
    // 賣出（錢進來）
    H2.name + ',2026/08/20,"1,000","31,437",31.5,"31,500",20,43,0,A0001,台幣,\n' +
    // 買進（錢出去）
    H2.name + ',2026/08/20,500,"-15,772",31.5,"15,750",22,0,0,A0002,台幣,\n' +
    // 同一張委託分兩批成交，書號相同、股數不同
    H2.name + ',2026/08/21,300,"-9,463",31.5,"9,450",13,0,0,B0001,台幣,\n' +
    H2.name + ',2026/08/21,200,"-6,308",31.5,"6,300",8,0,0,B0001,台幣,\n' +
    '沒登記過的標的,2026/08/21,100,"-1,010",10,"1,000",10,0,0,C0001,台幣,\n';

  const tradeSheet = target.getSheetByName('交易');
  const countTrades = () => AssetSchema.readObjects(tradeSheet).length;

  const parsed = AssetImport.parseStatement(STM);
  check('解析出 4 列（未登記的標的不算）', parsed.rows.length === 4, parsed.rows.length);
  check('淨收付為正判為賣出、為負判為買進',
    parsed.rows[0].action === '賣出' && parsed.rows[1].action === '買進',
    parsed.rows.map(r => r.action).join(','));
  check('單價由成交價金反推', Math.abs(parsed.rows[0].price - 31500 / 1000) < 1e-6, parsed.rows[0].price);
  check('同書號不同批次是兩筆不同的鍵',
    parsed.rows[2].key !== parsed.rows[3].key, parsed.rows[2].key + ' / ' + parsed.rows[3].key);
  check('未登記的標的有回報且要求先補代號',
    parsed.errors.some(e => /沒登記過的標的/.test(e) && /代號/.test(e)), JSON.stringify(parsed.errors));

  const n0 = countTrades();
  AssetImport.importStatement(STM, { dryRun: true });
  check('預覽不寫入', countTrades() === n0, countTrades());

  const out = AssetImport.importStatement(STM);
  check('匯入 4 列', countTrades() === n0 + 4, countTrades() + ' vs ' + (n0 + 4));
  check('重傳同一份被鍵值擋下',
    (AssetImport.importStatement(STM), countTrades() === n0 + 4), countTrades());

  // 跨格式去重：同一批賣出改用「已實現損益」的拆法再送一次，不可以重複記
  const REALIZED = '股票名稱,日期,股數,損益,交易別,買進日期,賣出日期,買進單價,賣出單價,手續費,交易稅,買進價金,賣出價金,報酬率,幣別\n' +
    H2.name + ',2026/08/20,600,"100",現股,2025/01/01,2026/08/20,20,31.5,12,26,"12,000","18,862",5%,台幣\n' +
    H2.name + ',2026/08/20,400,"80",現股,2025/01/01,2026/08/20,20,31.5,8,17,"8,000","12,575",5%,台幣\n';
  const n1 = countTrades();
  const dup = AssetImport.importRealized(REALIZED);
  check('已實現格式的同一批賣出不會再記一次（數量比對）',
    countTrades() === n1, countTrades() + ' vs ' + n1);

  // 反向也要成立：對帳單再送一次也不能因為換格式就漏掉去重
  const again = AssetImport.importStatement(STM);
  check('反向重送仍然不重複', countTrades() === n1, countTrades());
  check('回覆有說明略過的原因', /略過/.test(again), again.split('\n')[1]);
}

// 選用：拿真實的對帳單跑一次解析，只印不斷言（檔案不進版控）
//   STATEMENT_CSV=path/to.csv node test_asset.cjs
if (process.env.STATEMENT_CSV && fs.existsSync(process.env.STATEMENT_CSV)) {
  console.log('\n[對帳單解析預覽] ' + process.env.STATEMENT_CSV);
  const st = AssetImport.parseStatement(fs.readFileSync(process.env.STATEMENT_CSV, 'utf8'));
  console.log('  解析 ' + st.rows.length + ' 列，錯誤 ' + st.errors.length + ' 項');
  st.rows.forEach(r => console.log('  ' + r.date + ' ' + r.action + ' ' + r.code + ' ' +
    r.name + ' ' + r.shares.toLocaleString() + ' 股 @' + r.price +
    ' 淨收付 ' + Math.round(r.net).toLocaleString() + '  ' + r.key));
  st.errors.forEach(e => console.log('  WARN ' + e));
}

// ─── T18  市價的 TWSE 備援 ────────────────────────────────────────
// GOOGLEFINANCE 抓不到時退到 TWSE 的 STOCK_DAY_AVG。本機沒有網路也打不到 TWSE，
// 所以這裡驗的是**公式長相**：代號必須是指向 $A 欄的參照，不能是寫死的某一檔 ——
// 寫死的話每一列都會去抓同一支股票的價格，而且完全不會報錯。
console.log('\nT18  市價抓不到時退到 TWSE');
{
  const posSheet = target.getSheetByName('持倉');
  const rows = AssetSchema.readObjects(posSheet);
  const at = rows.findIndex(x => num(x['股數']) > 0) + 2;
  const f = String(posSheet.raw(at, 8));

  check('第一順位仍然是 GOOGLEFINANCE',
    /^=IFERROR\(GOOGLEFINANCE\(/.test(f), f.slice(0, 40));
  check('備援打的是 TWSE STOCK_DAY_AVG', /STOCK_DAY_AVG/.test(f));
  // STOCK_DAY_AVG 回整個月、由舊到新，沒有貪婪前綴會抓到月初那天
  check('正則用貪婪前綴抓最後一筆，不是月初第一筆',
    f.indexOf('".*' + String.fromCharCode(92) + 'd{3}/') >= 0);
  check('stockNo 是指向本列代號的參照，不是寫死的代號',
    f.indexOf('&stockNo="&$A' + at) >= 0, f.slice(f.indexOf('stockNo') - 6, f.indexOf('stockNo') + 18));
  check('備援自己有收尾，失敗時回空字串而不是錯誤值（$I 靠 $H="" 判斷）',
    /,""\)\)$/.test(f), f.slice(-12));

  // 出清的標的整格是空字串（不抓價），所以只檢查還有部位的那幾列
  check('每一列抓的是自己的代號（沒有兩列共用同一個 stockNo）',
    rows.every((x, i) => num(x['股數']) <= 0 ||
      String(posSheet.raw(i + 2, 8)).indexOf('&stockNo="&$A' + (i + 2)) >= 0));
}

// ─── T19  抓不到市價時不能靜默少算 ────────────────────────────────
// 2026-08-04 的真實事故：剛匯入的 009826 當下抓不到報價，市值被讀成 0，
// 於是 302 萬憑空消失、指標寫下死值、儀表板顯示單日 −20%，而且沒有任何錯誤。
// 修法有兩層：頭四個數字改用公式（報價回來會自己好），其餘死值則要出聲。
console.log('\nT19  抓不到市價時要出聲，不要靜默少算');
{
  const posSheet = target.getSheetByName('持倉');
  const before = AssetSchema.readObjects(posSheet);
  const victim = before.findIndex(x => num(x['股數']) > 0) + 2;
  const code = String(posSheet.getRange(victim, 1).getValue());

  // 模擬「GOOGLEFINANCE 這一刻沒有這檔的資料」：市價整格空白
  const saved = String(posSheet.raw(victim, 8));
  posSheet.getRange(victim, 8).setValue('');

  const r = Position._writeMetrics(target, [],
    { positions: Position.replay(AssetSchema.readTrades(target)).positions, warnings: [] });
  const panel = AssetSchema.readObjects(target.getSheetByName('指標'));
  const warn = panel.filter(x => /待修正/.test(String(x['指標'])));

  check('指標最上面出現缺價警告', warn.length === 1, JSON.stringify(warn[0] || {}));
  check('警告點名是哪一檔',
    String((warn[0] || {})['說明']).indexOf(code) >= 0,
    String((warn[0] || {})['說明']).slice(0, 40));

  // 頭四個數字是公式 —— 缺價當下算出來會偏低，但公式本身不會被凍住，
  // 報價一回來就自己對了。這裡驗的是「它是公式」而不是「值正確」。
  const rowOf = (k) => {
    const sh = target.getSheetByName('指標');
    for (let i = 2; i <= sh.getLastRow(); i++)
      if (String(sh.getRange(i, 1).getValue()) === k) return i;
    return 0;
  };
  ['總資產', '股票市值', '現金', '實體資產'].forEach(k => {
    const at = rowOf(k);
    check(k + ' 是公式，不是重算當下的死值',
      at > 0 && String(target.getSheetByName('指標').raw(at, 2)).charAt(0) === '=',
      k + ' @' + at + ' = ' + String(target.getSheetByName('指標').raw(at, 2)).slice(0, 24));
  });

  // 還原，後面的測試還要用
  posSheet.getRange(victim, 8).setValue(saved);
  Position.rebuild();
  const after = AssetSchema.readObjects(target.getSheetByName('指標'));
  // 夾具裡另有一檔測試用標的沒有假報價，所以警告不會整個消失 ——
  // 要驗的是「這一檔的報價回來之後就不再被點名」
  // 只看缺價那一類警告 —— 前面 T9 的賣超警告也點名同一檔，但那是另一回事
  const stillNamed = after
    .filter(x => /待修正/.test(String(x['指標'])) && /抓不到市價/.test(String(x['說明'])))
    .some(x => String(x['說明']).indexOf(code) >= 0);
  check('報價回來之後就不再點名這一檔', !stillNamed);
  check('總資產回到正常量級', num((after.find(x => x['指標'] === '總資產') || {})['數值']) > 0);
}

// ─── T20  持倉的手填欄位重算後原樣保留 ─────────────────────────────
// 2026-10-08「標的」退役：名稱由主人直接在持倉改（區域／類型／目標配置% 2026-10-13 退役）。
// 持倉每次重算都整張重寫，沒有依代號帶回名稱的話，主人改的名稱記一筆帳就消失。
console.log('\nT20  持倉的手填欄位重算後保留');
{
  const posSheet = target.getSheetByName('持倉');
  const H = AssetSchema.expected('持倉');
  const col = (k) => H.indexOf(k) + 1;
  const rowOf = (code) => AssetSchema.readObjects(posSheet).findIndex(x => String(x['代號']) === code) + 2;
  const objOf = (code) => AssetSchema.readObjects(posSheet).find(x => String(x['代號']) === code) || {};
  const code = String((AssetSchema.readObjects(posSheet).find(x => num(x['股數']) > 0) || {})['代號']);
  const saved = {};
  ['名稱', '股利近3年'].forEach(k => { saved[k] = objOf(code)[k]; });

  const at = rowOf(code);
  posSheet.getRange(at, col('名稱')).setValue('我自己取的名字');
  posSheet.getRange(at, col('股利近3年')).setValue(1.5);

  Position.rebuild();
  const after = objOf(code);
  check('名稱重算後保留', after['名稱'] === '我自己取的名字', after['名稱']);
  check('股利近3年重算後保留', num(after['股利近3年']) === 1.5, after['股利近3年']);
  const at1 = rowOf(code);
  const L = (k) => AssetSchema.colLetter(col(k));
  const annual = String(posSheet.raw(at1, col('每年股利')));
  check('每年股利是 股數 × 股利近3年 的公式',
    annual.indexOf('$' + L('股數') + at1) >= 0 && annual.indexOf('$' + L('股利近3年') + at1) >= 0, annual);
  // 改名只影響顯示：記帳照代號走
  const r = AssetTools.recordTrade({ action: '股利', symbol: code, amount: 1, date: '2026-09-02' });
  check('改過名稱之後照樣能用代號記帳', /已記錄第 \d+ 列/.test(r), r.split('\n')[0]);
  const lastTrade = AssetSchema.readObjects(target.getSheetByName('交易')).slice(-1)[0];
  check('交易表寫進去的名稱是持倉當下的名稱（文字，不是公式）', lastTrade['名稱'] === '我自己取的名字', lastTrade['名稱']);
  AssetTools.voidTrade({ row: Number((r.match(/第 (\d+) 列/) || [])[1]), reason: '測試' });

  // 還原
  const at2 = rowOf(code);
  Object.keys(saved).forEach(k => posSheet.getRange(at2, col(k)).setValue(saved[k] === undefined ? '' : saved[k]));
  Position.rebuild();
}

// ─── T21  現金餘額校正（絕對值 → 一列差額）────────────────────────
// 主人講的是「現在是多少」，帳本能記的只有「差多少」。所以校正不是去改「現金」
// 那一格（generated，下一次 rebuild 就蓋掉），而是往「交易」加一列「調整」。
// 減法必須在 AssetTools 裡做：模型看到的現金是換算過的台幣值，外幣戶差一個匯率。
console.log('\nT21  講絕對值也能改餘額');
{
  const cashSheet   = target.getSheetByName('現金');
  const tradeSheet  = target.getSheetByName('交易');
  const countTrades = () => AssetSchema.readObjects(tradeSheet).length;
  const lastTrade   = () => AssetSchema.readObjects(tradeSheet).slice(-1)[0] || {};
  const balanceOf   = (name) => {
    const r = AssetSchema.readObjects(cashSheet).find(x => String(x['帳戶']) === name);
    return r ? num(r['餘額']) : null;
  };
  const sharesOf = (code) => {
    const p = AssetSchema.readObjects(target.getSheetByName('持倉'))
      .find(x => String(x['代號']) === code);
    return p ? num(p['股數']) : 0;
  };

  const TWD = '國泰證券戶';
  const USD = '國泰外幣戶(美)';
  const heldShares = sharesOf(H0.code);

  // 擋下的情況都不可以寫進表裡
  const n0 = countTrades();
  check('未知帳戶會列出可用的帳戶',
    /沒有這個帳戶/.test(AssetTools.setCashBalance({ account: '火星銀行', balance: 1 })), '');
  check('沒給餘額時會問，不會當成 0',
    /要校正成多少/.test(AssetTools.setCashBalance({ account: TWD })), '');
  check('被擋下的都沒有寫進交易表', countTrades() === n0, countTrades() + ' vs ' + n0);

  // 往上校正（差額是合成數字，不是真實餘額）
  const before = balanceOf(TWD);
  const up = Math.round(before) + 12345;
  const r1 = AssetTools.setCashBalance({ account: TWD, balance: up, note: '對帳後補差額' });
  check('校正後餘額就是指定的數字', near(balanceOf(TWD), up, 0.01), balanceOf(TWD) + ' vs ' + up);
  const t1 = lastTrade();
  check('帳本記的是差額，不是絕對值', near(num(t1['金額']), up - before, 0.01), t1['金額']);
  check('動作是「調整」', String(t1['動作']) === '調整', t1['動作']);
  check('現金流公式認得「調整」', near(num(t1['現金流']), up - before, 0.01), t1['現金流']);
  check('備註留下校正前後的數字與原因',
    /餘額校正/.test(String(t1['備註'])) && /對帳後補差額/.test(String(t1['備註'])), t1['備註']);
  check('回覆帶回列號與校正後的餘額', /已記錄第 \d+ 列/.test(r1) && /餘額/.test(r1), r1.split('\n')[0]);

  // 往下校正 —— 「調整」是全表唯一允許負金額的動作
  const down = up - 20000;
  AssetTools.setCashBalance({ account: TWD, balance: down });
  check('往下校正寫成負的金額', num(lastTrade()['金額']) < 0, lastTrade()['金額']);
  check('往下校正後餘額仍等於指定的數字', near(balanceOf(TWD), down, 0.01), balanceOf(TWD));

  // 已經對上就不該再寫一列
  const n1 = countTrades();
  check('餘額已經對了就不寫任何一列',
    /不用校正/.test(AssetTools.setCashBalance({ account: TWD, balance: balanceOf(TWD) })) &&
    countTrades() === n1, countTrades() + ' vs ' + n1);

  // 外幣戶：填的是原幣，不是模型看得到的台幣值
  const usdBefore = balanceOf(USD);
  AssetTools.setCashBalance({ account: USD, balance: usdBefore + 100 });
  const usdRow = AssetSchema.readObjects(cashSheet).find(x => String(x['帳戶']) === USD);
  check('外幣戶校正的是原幣餘額', near(num(usdRow['餘額']), usdBefore + 100, 0.01), usdRow['餘額']);
  check('台幣值仍然是餘額 × 匯率',
    near(num(usdRow['台幣值']), (usdBefore + 100) * FX.USDTWD, 1), usdRow['台幣值']);

  // 差額只能由 setCashBalance 算出來，不能讓呼叫端自己填
  const n2 = countTrades();
  check('recordTrade 拒絕「調整」並指路到 setCashBalance',
    /setCashBalance/.test(AssetTools.recordTrade({ action: '調整', amount: 100, account: TWD })) &&
    countTrades() === n2, countTrades() + ' vs ' + n2);

  // 交易表不再存幣別（2026-10-08）：金額的幣別就是帳戶的幣別，存提照樣記得進外幣戶
  AssetTools.recordTrade({ action: '存入', amount: 50, account: USD });
  check('存入外幣戶照樣記得進去', num(lastTrade()['金額']) === 50 && String(lastTrade()['帳戶']) === USD, JSON.stringify(lastTrade()));

  // 校正只動現金
  check('校正不會碰到持倉', sharesOf(H0.code) === heldShares, sharesOf(H0.code) + ' vs ' + heldShares);
}

// ─── T22  開新帳戶 ───────────────────────────────────────────────
// 「帳戶」是輸入層，在 addAccount 之前只能手改 —— 模型碰到「我開了一個新戶頭」
// 無路可走，於是編了一句「已建立完成」。缺工具的代價是它說謊，不是它拒絕。
console.log('\nT22  開新帳戶');
{
  const acctSheet = target.getSheetByName('帳戶');
  const cashSheet = target.getSheetByName('現金');
  const countAccounts = () => AssetSchema.readObjects(acctSheet).length;
  const cashRowOf = (name) =>
    AssetSchema.readObjects(cashSheet).find(x => String(x['帳戶']) === name);

  const n0 = countAccounts();
  check('沒給名字時會問，不會建一列空的',
    /要叫什麼名字/.test(AssetTools.addAccount({})), '');
  check('重複的帳戶名被擋下',
    /已經在/.test(AssetTools.addAccount({ name: '國泰證券戶' })), '');
  check('看不懂的幣別被擋下',
    /幣別/.test(AssetTools.addAccount({ name: '測試戶A', currency: '美金' })), '');
  check('不合法的類型被擋下',
    /類型只能/.test(AssetTools.addAccount({ name: '測試戶A', type: '定存' })), '');
  check('被擋下的都沒有寫進帳戶表', countAccounts() === n0, countAccounts() + ' vs ' + n0);

  // 台幣戶
  const r1 = AssetTools.addAccount({ name: '台新銀行', balance: 2131 });
  check('建立成功並回報類型與幣別', /已建立帳戶/.test(r1) && /現金／TWD/.test(r1), r1.split('\n')[0]);
  check('帳戶表多一列', countAccounts() === n0 + 1, countAccounts() + ' vs ' + (n0 + 1));
  const newAcct = AssetSchema.readObjects(acctSheet).find(x => x['帳戶'] === '台新銀行') || {};
  check('狀態預設啟用', String(newAcct['狀態']) === '啟用', newAcct['狀態']);
  check('重算後「現金」跟著多一列', !!cashRowOf('台新銀行'), '');
  check('新帳戶餘額 = 期初餘額', near(num(cashRowOf('台新銀行')['餘額']), 2131, 0.01),
    cashRowOf('台新銀行')['餘額']);
  check('回覆提醒期初餘額之後不要再改', /setCashBalance/.test(r1), r1);

  // 建完就能直接記帳與校正
  AssetTools.recordTrade({ action: '存入', amount: 869, account: '台新銀行' });
  check('新帳戶馬上可以記交易', near(num(cashRowOf('台新銀行')['餘額']), 3000, 0.01),
    cashRowOf('台新銀行')['餘額']);
  AssetTools.setCashBalance({ account: '台新銀行', balance: 2500 });
  check('新帳戶馬上可以校正餘額', near(num(cashRowOf('台新銀行')['餘額']), 2500, 0.01),
    cashRowOf('台新銀行')['餘額']);

  // 外幣戶：幣別轉大寫、類型跟著推成「外幣」、台幣值走匯率
  const r2 = AssetTools.addAccount({ name: '測試外幣戶', currency: 'usd', balance: 100 });
  check('幣別轉成大寫', /外幣／USD/.test(r2), r2.split('\n')[0]);
  check('外幣戶的台幣值 = 餘額 × 匯率',
    near(num(cashRowOf('測試外幣戶')['台幣值']), 100 * FX.USDTWD, 1),
    cashRowOf('測試外幣戶')['台幣值']);
  check('推出來的類型有講明是推的', /照名稱與幣別推/.test(r2), r2);

  // 名稱含「證券」→ 類型推成證券（買賣自動選戶就是看這個）
  const r3 = AssetTools.addAccount({ name: '測試證券戶' });
  check('名稱含證券時類型推成證券', /證券／TWD/.test(r3), r3.split('\n')[0]);
  check('多了第二個證券戶之後，買賣就必須講清楚記在哪',
    /要記在哪個帳戶/.test(AssetTools.recordTrade({
      action: '買進', symbol: H0.code, shares: 1000, price: 50 })), '');
}

// ─── T23  作廢記錯的交易 ──────────────────────────────────────────
// 帳本是 append-only，但 append-only 需要的是「撤銷的方法」而不是「不准動」。
// 作廢打的是墓碑：列留著、原始數字留著，只是不再計入任何統計。
// ⚠️ 不能用「反手記一筆相反的交易」代替 —— 那在股票上會被算成真的處分。
console.log('\nT23  作廢記錯的交易');
{
  const tradeSheet = target.getSheetByName('交易');
  const cashSheet  = target.getSheetByName('現金');
  const posSheet   = target.getSheetByName('持倉');
  const ACC  = '國泰證券戶';
  const code = H0.code;

  const countRows  = () => AssetSchema.readObjects(tradeSheet).length;
  const posOf      = (c) => AssetSchema.readObjects(posSheet).find(x => String(x['代號']) === c) || {};
  const balanceOf  = (n) => {
    const r = AssetSchema.readObjects(cashSheet).find(x => String(x['帳戶']) === n);
    return r ? num(r['餘額']) : null;
  };
  const rowOf      = (r) => AssetSchema.readTrades(target, { includeVoid: true }).find(x => x.__row === r);
  const rowNumOf   = (out) => { const m = out.match(/已記錄第 (\d+) 列/); return m ? +m[1] : 0; };
  const divTotal   = () => Snapshot.dividendSeries(target).byYear.reduce((s, y) => s + y.total, 0);

  // ── 買進記錯：持倉與餘額都必須回到原點 ──
  const shares0 = num(posOf(code)['股數']);
  const cost0   = num(posOf(code)['總成本']);
  const bal0    = balanceOf(ACC);
  const rows0   = countRows();

  const BUY_QTY = 1000, BUY_PRICE = 20, BUY_FEE = 30;
  const buyRow = rowNumOf(AssetTools.recordTrade({
    action: '買進', symbol: code, shares: BUY_QTY, price: BUY_PRICE, fee: BUY_FEE, account: ACC }));
  check('買進有回報列號', buyRow >= 2, buyRow);
  check('買進後股數增加', num(posOf(code)['股數']) === shares0 + BUY_QTY, num(posOf(code)['股數']));
  check('買進後餘額減少',
    near(balanceOf(ACC), bal0 - (BUY_QTY * BUY_PRICE + BUY_FEE), 0.01), balanceOf(ACC));

  const v1 = AssetTools.voidTrade({ row: buyRow, reason: '股數打錯' });
  check('作廢後股數回到原本', num(posOf(code)['股數']) === shares0, num(posOf(code)['股數']));
  check('作廢後總成本回到原本', near(num(posOf(code)['總成本']), cost0, 0.01), num(posOf(code)['總成本']));
  check('作廢後餘額回到原本', near(balanceOf(ACC), bal0, 0.01), balanceOf(ACC));
  check('回覆帶回列號與原因', /已作廢第 \d+ 列/.test(v1) && /股數打錯/.test(v1), v1.split('\n')[0]);

  // ── 墓碑：列還在，數字也還在 ──
  const dead = rowOf(buyRow);
  check('那一列沒有被刪掉', countRows() === rows0 + 1, countRows() + ' vs ' + (rows0 + 1));
  check('原始股數仍留在表上', num(dead['股數']) === BUY_QTY, dead['股數']);
  check('狀態標成作廢', String(dead['狀態']) === AssetSchema.VOID, dead['狀態']);
  // ⚠️ 這一格是整個作廢機制的關鍵：現金表的「交易淨流」是整欄 SUMIF，
  //    它不知道 JS 那邊過濾掉了什麼 —— 公式沒失效就會變成「列跳過了、錢還在」
  check('現金流失效成空字串（不是留著死值）', String(dead['現金流']) === '', JSON.stringify(dead['現金流']));
  check('備註保留原因', /股數打錯/.test(String(dead['備註'])), dead['備註']);
  check('readTrades 預設讀不到作廢的列',
    !AssetSchema.readTrades(target).some(x => x.__row === buyRow), '');

  // ── 股利：Snapshot 的統計也要跟著退回去 ──
  const div0 = num(posOf(code)['累計股利']);
  const divSum0 = divTotal();
  const DIV = 1234;
  const divRow = rowNumOf(AssetTools.recordTrade({
    action: '股利', symbol: code, amount: DIV, account: ACC }));
  check('股利入帳', near(num(posOf(code)['累計股利']), div0 + DIV, 0.01), num(posOf(code)['累計股利']));
  AssetTools.voidTrade({ row: divRow, reason: '重複登記' });
  check('作廢股利後累計股利回到原本', near(num(posOf(code)['累計股利']), div0, 0.01), num(posOf(code)['累計股利']));
  check('股利統計（Snapshot）也不再算它', near(divTotal(), divSum0, 0.01), divTotal() + ' vs ' + divSum0);

  // ── 賣出：已實現損益退回原本，不是多一筆反向的 ──
  const real0 = num(posOf(code)['已實現損益']);
  const sellRow = rowNumOf(AssetTools.recordTrade({
    action: '賣出', symbol: code, shares: 100, price: SELL_PRICE, fee: 20, tax: 5, account: ACC }));
  check('賣出產生已實現損益',
    !near(num(posOf(code)['已實現損益']), real0, 0.01), num(posOf(code)['已實現損益']));
  AssetTools.voidTrade({ row: sellRow, reason: '根本沒賣' });
  check('作廢賣出後已實現損益回到原本', near(num(posOf(code)['已實現損益']), real0, 0.01), num(posOf(code)['已實現損益']));

  // ── 沒有的股票不給賣：擋在寫入之前，不是寫完再警告 ──
  // 持倉那邊會跳過賣不掉的部分，但那一列的現金流是自己的公式算的、看不到持倉 ——
  // 硬記下去就是股票沒動、錢卻入帳。作廢買進之後那檔就該賣不掉了。
  const NEW2 = '0002T';
  const buy2 = rowNumOf(AssetTools.recordTrade({
    action: '買進', symbol: NEW2, shares: 500, price: 10, account: ACC }));
  const nBefore = countRows();
  check('賣超持股被擋下，並講出實際有幾股',
    /只有 500 股/.test(AssetTools.recordTrade({
      action: '賣出', symbol: NEW2, shares: 600, price: 12, account: ACC })), '');
  AssetTools.voidTrade({ row: buy2, reason: '這筆買進是假的' });
  check('把買進作廢之後，那一檔就賣不掉了',
    /手上沒有/.test(AssetTools.recordTrade({
      action: '賣出', symbol: NEW2, shares: 500, price: 12, account: ACC })), '');
  check('被擋下的賣出都沒有寫進交易表',
    countRows() === nBefore, countRows() + ' vs ' + nBefore);

  // ── 擋下來的情況 ──
  const epochRow = (AssetSchema.readTrades(target).find(x => String(x['動作']) === '期初') || {}).__row;
  check('不存在的列號被擋下', /沒有第 9999 列/.test(AssetTools.voidTrade({ row: 9999, reason: 'x' })), '');
  check('沒給列號時會問，不會亂猜', /要作廢哪一列/.test(AssetTools.voidTrade({ reason: 'x' })), '');
  check('已作廢的列不會再作廢一次',
    /已經是作廢狀態/.test(AssetTools.voidTrade({ row: buyRow, reason: 'x' })), '');
  check('「期初」列不給作廢（拿掉它後續賣出會整批被跳過）',
    !!epochRow && /期初/.test(AssetTools.voidTrade({ row: epochRow, reason: 'x' })), epochRow);

  // ── listTrades：作廢要指定列號，列號就得有地方查 ──
  const lt = AssetTools.listTrades({ symbol: code, limit: 5 });
  check('listTrades 每筆都帶實際列號', /第 \d+ 列/.test(lt), lt.split('\n')[1]);
  check('listTrades 預設不列作廢的（但會說有幾筆被藏起來）',
    !/⛔ 已作廢/.test(lt) && /已作廢未列出/.test(lt), lt.split('\n')[0]);
  check('includeVoid 才看得到作廢的列',
    /⛔ 已作廢/.test(AssetTools.listTrades({ symbol: code, limit: 50, includeVoid: true })), '');
  check('listTrades 認得動作的口語說法',
    /賣出/.test(AssetTools.listTrades({ symbol: code, action: '賣掉', limit: 5, includeVoid: true })), '');

  // ── 轉帳兩腿一起作廢：沒有欄位把兩腿綁在一起，也不碰持倉，只作廢一腿沒有人會發現 ──
  const ACC2 = AssetSchema.readObjects(target.getSheetByName('帳戶'))
    .map(x => String(x['帳戶'])).find(n => n && n !== ACC);
  const statusOf = (r) => String(rowOf(r)['狀態'] || '');
  const XD = '2026-09-15';
  const rec = (action, amount, account, date) =>
    rowNumOf(AssetTools.recordTrade({ action, amount, account, date: date || XD }));

  // ① 唯一配對：作廢哪一腿都會帶走另一腿，兩邊餘額回到原點
  const tb1 = balanceOf(ACC), tb2 = balanceOf(ACC2);
  const tOut = rec('轉出', 4321, ACC), tIn = rec('轉入', 4321, ACC2);
  const vPair = AssetTools.voidTrade({ row: tIn, reason: '轉錯帳戶' });
  check('作廢轉入會連轉出一起作廢',
    statusOf(tIn) === AssetSchema.VOID && statusOf(tOut) === AssetSchema.VOID, vPair.split('\n')[1]);
  check('回覆講出兩列都作廢了',
    new RegExp('已作廢第 ' + tIn + ' 列').test(vPair) && new RegExp('已作廢第 ' + tOut + ' 列').test(vPair), vPair);
  check('兩邊餘額都回到原點',
    near(balanceOf(ACC), tb1, 0.01) && near(balanceOf(ACC2), tb2, 0.01), [balanceOf(ACC), balanceOf(ACC2)]);
  check('另一腿的備註寫明是隨哪一列作廢的',
    new RegExp('隨第 ' + tIn + ' 列一起作廢').test(String(rowOf(tOut)['備註'])), rowOf(tOut)['備註']);

  // ② 找不到另一腿：整筆擋下，一列都不動
  const lone = rec('轉出', 4322, ACC);
  const vLone = AssetTools.voidTrade({ row: lone, reason: 'x' });
  check('找不到另一腿就擋下，不只作廢一半',
    /找不到配對/.test(vLone) && /什麼都沒有作廢/.test(vLone) && statusOf(lone) === '', vLone);

  // ③ 金額對不上（跨幣別）時用 pairRow 指定
  const odd = rec('轉入', 4300, ACC2);
  const vOdd = AssetTools.voidTrade({ row: lone, pairRow: odd, reason: '跨幣別' });
  check('pairRow 指定另一腿後兩列一起作廢',
    statusOf(lone) === AssetSchema.VOID && statusOf(odd) === AssetSchema.VOID, vOdd.split('\n')[0]);

  // ④ 有好幾筆候選：不猜，列出來；pairRow 選其中一筆，另一筆不受影響
  const amb = rec('轉出', 4323, ACC);
  const c1 = rec('轉入', 4323, ACC2), c2 = rec('轉入', 4323, ACC2);
  const vAmb = AssetTools.voidTrade({ row: amb, reason: 'x' });
  check('同日同金額有兩筆另一腿時擋下並列出列號',
    /有 2 筆/.test(vAmb) && new RegExp('第 ' + c1 + ' 列').test(vAmb) &&
    new RegExp('第 ' + c2 + ' 列').test(vAmb) && statusOf(amb) === '', vAmb);
  check('pairRow 不是相反的轉帳動作就擋下',
    /不是轉入/.test(AssetTools.voidTrade({ row: amb, pairRow: epochRow, reason: 'x' })) && statusOf(amb) === '', '');
  check('pairRow 指到已作廢的列就擋下',
    /已經作廢/.test(AssetTools.voidTrade({ row: amb, pairRow: tIn, reason: 'x' })) && statusOf(amb) === '', '');
  AssetTools.voidTrade({ row: amb, pairRow: c2, reason: 'x' });
  check('pairRow 選定的那筆作廢，另一筆候選原封不動',
    statusOf(amb) === AssetSchema.VOID && statusOf(c2) === AssetSchema.VOID && statusOf(c1) === '', [statusOf(c1), statusOf(c2)]);
  // 收尾：剩下那筆轉入找一個轉出配對後一起作廢，不留給後面的測試
  const amb2 = rec('轉出', 4323, ACC);
  AssetTools.voidTrade({ row: c1, reason: 'x' });
  check('前一組作廢後，剩下的那筆又變成唯一配對',
    statusOf(c1) === AssetSchema.VOID && statusOf(amb2) === AssetSchema.VOID, '');

  // ⑤ 從轉出發起：同帳戶、不同日期的同金額轉入都不算候選，剩下唯一一筆
  const fOut     = rec('轉出', 4324, ACC);
  const sameAcc  = rec('轉入', 4324, ACC);                  // 同帳戶 → 排除
  const otherDay = rec('轉入', 4324, ACC2, '2026-09-16');  // 不同天 → 排除
  const fIn      = rec('轉入', 4324, ACC2);
  check('pairRow 等於自己就擋下',
    /同一列/.test(AssetTools.voidTrade({ row: fOut, pairRow: fOut, reason: 'x' })) && statusOf(fOut) === '', '');
  check('pairRow 指到不存在的列就擋下',
    /找不到第 99999 列/.test(AssetTools.voidTrade({ row: fOut, pairRow: 99999, reason: 'x' })) && statusOf(fOut) === '', '');
  check('pairRow 指到同一個帳戶的列就擋下',
    /同一個帳戶/.test(AssetTools.voidTrade({ row: fOut, pairRow: sameAcc, reason: 'x' })) &&
    statusOf(fOut) === '' && statusOf(sameAcc) === '', '');
  const vFrom = AssetTools.voidTrade({ row: fOut, reason: '從轉出發起' });
  check('從轉出發起時配到唯一的轉入，同帳戶與不同天的候選被排除',
    statusOf(fOut) === AssetSchema.VOID && statusOf(fIn) === AssetSchema.VOID &&
    statusOf(sameAcc) === '' && statusOf(otherDay) === '', vFrom);
  check('回覆列出兩個帳戶的餘額',
    vFrom.indexOf('▸ ' + ACC + ' 餘額') >= 0 && vFrom.indexOf('▸ ' + ACC2 + ' 餘額') >= 0, vFrom);
  // 收尾：被排除的兩筆各自補一腿後一起作廢
  AssetTools.voidTrade({ row: rec('轉出', 4324, ACC2), reason: 'x' });
  AssetTools.voidTrade({ row: rec('轉出', 4324, ACC, '2026-09-16'), reason: 'x' });
  check('被排除的候選補上另一腿後也能一起作廢',
    statusOf(sameAcc) === AssetSchema.VOID && statusOf(otherDay) === AssetSchema.VOID, '');

  // ── 與匯入去重的關係：作廢是刻意的，重送同一份檔案不該讓它復活 ──
  const H2 = HOLD[2];
  const STM2 = '股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n' +
    H2.name + ',2026/09/01,100,"-1,022",10,"1,000",22,0,0,Z0001,台幣,\n';
  const n0 = countRows();
  AssetImport.importStatement(STM2, { account: ACC });    // 有兩個證券戶，要講清楚
  check('對帳單匯入一列', countRows() === n0 + 1, countRows() + ' vs ' + (n0 + 1));
  // 用內容鍵找那一列，不要用「最後一列」—— 後者在匯入失敗時會指到別人身上
  const impRow = (AssetSchema.readTrades(target)
    .find(x => /Z0001/.test(String(x['備註']))) || {}).__row;
  check('匯入的列有內容鍵', impRow >= 2, impRow);
  AssetTools.voidTrade({ row: impRow, reason: '券商重複出帳' });
  check('作廢後備註裡的匯入鍵還在（去重才認得出來）',
    /stm:/.test(String(rowOf(impRow)['備註'])), rowOf(impRow)['備註']);
  const n1 = countRows();
  AssetImport.importStatement(STM2, { account: ACC });
  check('重送同一份檔案不會讓作廢的列復活', countRows() === n1, countRows() + ' vs ' + n1);
}

// ─── T24  主檔的修改：帳戶 ────────────────────────────────────────
// 帳戶沒有「再記一筆」可以退，「改」是唯一的修正路徑，
// 而且改名是**跨兩張表**的事 —— 這正是手改試算表最容易漏的一步。
// （標的的主檔 2026-10-08 退役，分類改在持倉手填，見 T20。）
console.log('\nT24  主檔的修改');
{
  const cashSheet = target.getSheetByName('現金');
  const balanceOf = (n) => {
    const r = AssetSchema.readObjects(cashSheet).find(x => String(x['帳戶']) === n);
    return r ? num(r['餘額']) : null;
  };
  const totalAssets = () => num((AssetSchema.readObjects(target.getSheetByName('指標'))
    .find(x => String(x['指標']) === '總資產') || {})['數值']);
  const code = H0.code;

  // ── 帳戶改名：主檔改了、交易沒改，餘額會靜靜掉回期初 ──
  const OLD = '台新銀行', RENAMED = '台新銀行(數位)';
  const bal0 = balanceOf(OLD);
  const r1 = AssetTools.updateAccount({ name: OLD, newName: RENAMED });
  check('改名後舊名字不在「現金」表了', balanceOf(OLD) === null, balanceOf(OLD));
  check('改名後餘額原封不動（交易列一起改寫了）',
    near(balanceOf(RENAMED), bal0, 0.01), balanceOf(RENAMED) + ' vs ' + bal0);
  check('回覆說明改寫了幾列交易', /「交易」裡 \d+ 列/.test(r1), r1);
  check('交易列真的指向新名字',
    AssetSchema.readTrades(target).filter(x => String(x['帳戶']) === RENAMED).length >= 2, '');
  check('改成已存在的名字會被擋下',
    /已經是另一個帳戶的名字/.test(AssetTools.updateAccount({ name: RENAMED, newName: '國泰證券戶' })), '');

  // ── 幣別：有交易之後不給改 ──
  check('已經有交易的帳戶不給改幣別',
    /不能改幣別/.test(AssetTools.updateAccount({ name: '國泰證券戶', currency: 'USD' })), '');

  // ── 停用：帳戶不能刪，只能停用；而且錢要先清乾淨 ──
  check('還有錢就不給停用（那筆錢會從總資產上消失）',
    /不能直接停用/.test(AssetTools.updateAccount({ name: RENAMED, status: '停用' })), '');
  AssetTools.setCashBalance({ account: RENAMED, balance: 0 });
  const total0 = totalAssets();
  const r2 = AssetTools.updateAccount({ name: RENAMED, status: '停用' });
  check('餘額歸零後可以停用', /狀態：啟用 → 停用/.test(r2), r2);
  check('停用後從「現金」表消失', balanceOf(RENAMED) === null, balanceOf(RENAMED));
  check('停用沒有動到總資產（因為餘額本來就是 0）',
    near(totalAssets(), total0, 1), totalAssets() + ' vs ' + total0);

  // ── listAccounts：停用的帳戶從「現金」表消失，但主檔還在，得看得見 ──
  const la = AssetTools.listAccounts();
  check('listAccounts 連停用的帳戶都列出來',
    new RegExp('\\[停用\\] ' + RENAMED.replace(/[()]/g, '\\$&')).test(la),
    la.split('\n').filter(x => /停用/.test(x))[0]);
  check('listAccounts 給的是原幣，並且講明了', /原幣/.test(la), la.split('\n').pop());
  check('外幣戶同時給原幣與台幣值', /USD（台幣值/.test(la), '');

  check('可以重新啟用', /停用 → 啟用/.test(AssetTools.updateAccount({ name: RENAMED, status: '啟用' })), '');
  check('不存在的帳戶被擋下並列出現有的',
    /沒有這個帳戶/.test(AssetTools.updateAccount({ name: '火星銀行', note: 'x' })), '');
  check('不合法的狀態被擋下',
    /狀態只能/.test(AssetTools.updateAccount({ name: RENAMED, status: '關閉' })), '');
}

// 選用：拿真實的券商匯出檔跑一次解析，只印不斷言（檔案不進版控）
// ─── T25  XIRR 的錨點與殖利率 ────────────────────────────────────
//
// 期初列不是買進，是開帳餘額。舊版拿它的**成本**當第一筆負現金流，等於宣稱
// 「遷移日花了那筆成本，幾天後值今天的市值」—— 一輩子的獲利被壓進幾天裡年化，
// 真正的解會跑到 10¹⁵ 那種量級，遠在求解區間外，於是靜靜回 null，而說明欄還
// 寫著「時間跨度不足」。這裡驗證改用「錨定日前一天的市值」開帳之後有解。
console.log('\nT25  XIRR 錨點與殖利率');
{
  const tradeSheet = target.getSheetByName('交易');
  const anchorRow = AssetSchema.readObjects(tradeSheet).find(r => String(r['動作']) === '期初');
  const anchor = anchorRow['日期'] instanceof Date ? anchorRow['日期'] : new Date(String(anchorRow['日期']));
  const day = (n) => { const d = new Date(anchor); d.setDate(d.getDate() + n); return d; };
  const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
                     '-' + String(d.getDate()).padStart(2, '0');

  const snapSheet = target.getSheetByName('每日快照');
  // 開帳市值刻意用「真實市值的一半」這種合成值：只要 XIRR 有解就算過，
  // 不能把真實金額寫進這個檔案（見 README「不可進 git 的東西」）
  const panelBefore = AssetSchema.readObjects(target.getSheetByName('指標'));
  const MV = num((panelBefore.find(x => x['指標'] === '股票市值') || {})['數值']);
  const OPEN = Math.round(MV * 0.5);

  // 只留一列：早於錨定日 120 天的股票市值。writeBlock 會把既有列清掉，
  // 所以 _openingValue 只會挑到它 —— 跨度 120 天 > 90 天門檻，該出數字了
  AssetSchema.writeBlock(snapSheet,
    [[ymd(day(-120)), '合計', '股票市值', '', OPEN, '交易日']], 6);

  const open = Position._openingValue(target, anchor);
  check('_openingValue 取到早於錨定日的那一天', open !== null && num(open.value) === OPEN,
    open ? ymd(open.date) + ' / ' + money(open.value) : 'null');

  Position.rebuild();
  const panel = AssetSchema.readObjects(target.getSheetByName('指標'));
  const row = k => (panel.find(x => x['指標'] === k) || {});
  const xv = row('XIRR（年化）')['數值'];
  check('跨度超過門檻後 XIRR 算得出數字（不再是空白）', String(xv) !== '' && isFinite(num(xv)), String(xv));
  check('XIRR 說明講明是自開帳市值起算', /開帳市值/.test(String(row('XIRR（年化）')['說明'])),
    String(row('XIRR（年化）')['說明']));
  check('開帳市值低於期末市值 → XIRR 為正', num(xv) > 0, String(xv));

  // ── 殖利率 ────────────────────────────────────────────────────
  //
  // 用**差分**驗證，不重算一份絕對值：這張表上的近 12 個月股利來自遷移進來的
  // 真實配息，把它在測試裡重算一遍等於把同一段邏輯抄第二份，抄錯了兩邊一起錯。
  // 「多記一筆該算的就多多少、多記一筆不該算的就不動」才是真正要守的規則。
  const held = AssetSchema.readObjects(target.getSheetByName('持倉'))
    .filter(x => num(x['股數']) > 0).map(x => String(x['代號']));
  const metric = () => {
    const t = AssetSchema.readObjects(target.getSheetByName('指標'));
    const g = k => num((t.find(x => x['指標'] === k) || {})['數值']);
    return { cur: g('現值殖利率'), cost: g('成本殖利率'), mv: g('股票市值'), amt: g('股票投入成本'),
             note: String((t.find(x => x['指標'] === '現值殖利率') || {})['說明']) };
  };
  const addDiv = (code, amount, daysAgo, memo) => AssetSchema.appendTrade({
    日期: ymd(day(-daysAgo)), 動作: '股利', 代號: code, 金額: amount,
    幣別: 'TWD', 帳戶: '國泰證券戶', 分類: '投資', 備註: memo,
    來源: 'test', 建立時間: ymd(day(-daysAgo)) + ' 18:00:00'
  }, target);

  const m0 = metric();
  check('殖利率一開始就有值（遷移進來的配息本來就有真實日期）', m0.cur > 0 && m0.cost > 0,
    m0.cur + ' / ' + m0.cost);

  const DIV = 12345;                                   // 合成金額
  addDiv(held[0], DIV, 30, 'T25 現有持股、12 個月內');
  Position.rebuild();
  const m1 = metric();
  check('現有持股的新配息讓現值殖利率剛好增加 配息÷市值',
    near(m1.cur - m0.cur, DIV / m1.mv, 3e-6), (m1.cur - m0.cur) + ' vs ' + (DIV / m1.mv));
  check('成本殖利率同步增加 配息÷成本',
    near(m1.cost - m0.cost, DIV / m1.amt, 3e-6), (m1.cost - m0.cost) + ' vs ' + (DIV / m1.amt));

  addDiv('ZZ9999', 99999, 30, 'T25 已出清標的');
  Position.rebuild();
  check('已出清標的的配息完全不進分子', near(metric().cur, m1.cur, 1e-9), String(metric().cur));

  addDiv(held[0], 88888, 400, 'T25 一年以前');
  Position.rebuild();
  const m2 = metric();
  check('一年以前的配息完全不進分子', near(m2.cur, m1.cur, 1e-9), String(m2.cur));

  // 兩個指標的比值恆等於 市值÷成本（= 1 + 未實現報酬率）——
  // 這正是「成本殖利率沒有帶來新資訊」的證明，寫成斷言留著
  check('成本殖利率 ÷ 現值殖利率 = 市值 ÷ 成本',
    near(m2.cost / m2.cur, m2.mv / m2.amt, 1e-3), (m2.cost / m2.cur) + ' vs ' + (m2.mv / m2.amt));
  check('說明欄講明分子只算現有持股', /僅計現有持股/.test(m2.note), m2.note);
}

// ─── T26  第三層報價：公式死光時由 GAS 自己抓 ────────────────────
//
// 2026-08-07 六檔裡五檔沒有市價，而 =GOOGLEFINANCE("TPE:00878","price") 單獨貼
// 一格也是 #N/A —— 掛的是 GOOGLEFINANCE 本身。這種時候第二層的 IMPORTDATA 通常
// 一起死（兩個都是試算表側的外部函式，同一份文件層級節流），備援疊在同一層等於
// 沒有備援。第三層必須跳出試算表，走 UrlFetchApp。
console.log('\nT26  公式抓不到價時的第三層備援');
{
  const posSheet = target.getSheetByName('持倉');
  const rows = AssetSchema.readObjects(posSheet);
  const idx = rows.findIndex(x => num(x['股數']) > 0);
  const victim = idx + 2;
  const code = String(posSheet.getRange(victim, 1).getValue());
  const saved = String(posSheet.raw(victim, 8));
  const FALLBACK_PRICE = 77.7;                       // 合成報價

  // 兩層公式都空手而回 = H 是空字串（那正是 _priceFormula 內層 IFERROR 的產物）
  posSheet.getRange(victim, 8).setValue('');

  const asked = [];
  global.UrlFetchApp = global.UrlFetchApp || {};     // 只是讓守門條件過得去
  global.StockPrice = {
    getRawPrices: (list) => {
      list.forEach(c => asked.push(c));
      return list.map(c => ({ code: c, current: c === code ? FALLBACK_PRICE : 0 }));
    }
  };

  const fix = Position._fillMissingPrices(target);

  check('只去問缺價的那一檔，有價的不重抓', asked.indexOf(code) >= 0 && asked.length >= 1,
    JSON.stringify(asked));
  check('抓到的價寫進正確的那一列（不是 index+2 錯位）',
    num(posSheet.getRange(victim, 8).getValue()) === FALLBACK_PRICE,
    String(posSheet.getRange(victim, 8).getValue()));
  check('回報補了哪幾檔', fix.filled.some(x => x.code === code), JSON.stringify(fix.filled));
  check('寫進去的是死值不是公式', String(posSheet.raw(victim, 8)).charAt(0) !== '=',
    String(posSheet.raw(victim, 8)).slice(0, 20));
  check('市值跟著算出來（$I 的公式看得到新的 $H）',
    num(posSheet.getRange(victim, 9).getValue()) > 0,
    String(posSheet.getRange(victim, 9).getValue()));

  // 端點也回不出價的情況：不能假裝有價，要留在 stillMissing 讓警告點名
  posSheet.getRange(victim, 8).setValue('');
  global.StockPrice = { getRawPrices: (list) => list.map(c => ({ code: c, current: 0 })) };
  const fix2 = Position._fillMissingPrices(target);
  check('第三層也抓不到就照實留白，不編一個價',
    fix2.filled.length === 0 && fix2.stillMissing.indexOf(code) >= 0 &&
    String(posSheet.getRange(victim, 8).getValue()) === '',
    JSON.stringify(fix2));

  delete global.StockPrice;
  posSheet.getRange(victim, 8).setValue(saved);
  Position.rebuild();
}

// ─── T27  被擋下的寫入不能算成「寫過了」──────────────────────────
//
// 這是假宣稱攔截器的地基。以前 ChatBot 看的是「模型有沒有叫寫入工具」，而旗子掀在
// Tools.execute 之前 —— 工具被業務規則擋下時帳本一個字沒改，攔截器卻已放行，
// 偏偏那正是最容易出現假「已記錄」的場合。現在證據取自寫入本身，這裡就是在釘死
// 「擋下 → 計數器不動」與「寫成功 → 計數器一定動」這兩個方向。
console.log('\nT27  擋下的寫入不算寫入');
{
  const held = AssetSchema.readObjects(target.getSheetByName('持倉'))
    .filter(p => num(p['股數']) > 0);
  const code = String(held[0]['代號']);
  const shares = num(held[0]['股數']);

  // ① 賣超被擋下：recordTrade 整筆不寫
  const before = Utils.ledgerWriteCount();
  const blocked = AssetTools.recordTrade({
    action: '賣出', symbol: code, shares: shares + 100000, price: 50,
    account: '國泰證券戶', date: '2026-08-03'
  });
  check('賣超確實被擋下（沒有寫進去）', !/已記錄第/.test(blocked), String(blocked).slice(0, 60));
  check('擋下時計數器沒有動', Utils.ledgerWriteCount() === before,
    before + ' → ' + Utils.ledgerWriteCount());

  // ② 參數不齊：連動作都判斷不了
  const before2 = Utils.ledgerWriteCount();
  AssetTools.recordTrade({ action: '買進', symbol: code });   // 缺股數與單價
  check('參數不齊時計數器沒有動', Utils.ledgerWriteCount() === before2,
    before2 + ' → ' + Utils.ledgerWriteCount());

  // ③ 不存在的帳戶
  const before3 = Utils.ledgerWriteCount();
  AssetTools.setCashBalance({ account: '不存在的戶頭', balance: 123 });
  check('帳戶不存在時計數器沒有動', Utils.ledgerWriteCount() === before3,
    before3 + ' → ' + Utils.ledgerWriteCount());

  // ④ 真的寫成功時一定要動 —— 否則上面三條可以靠「永遠不動」作弊通過
  const before4 = Utils.ledgerWriteCount();
  const ok = AssetTools.recordTrade({
    action: '買進', symbol: code, shares: 1000, price: 10,
    account: '國泰證券戶', date: '2026-08-03', note: 'T27 寫入成功'
  });
  check('寫成功時計數器有動', Utils.ledgerWriteCount() > before4,
    before4 + ' → ' + Utils.ledgerWriteCount() + ' ｜ ' + String(ok).slice(0, 40));


}

// ─── T28  拿不到當日成交價時，不准生出 0% ────────────────────────
//
// 收盤後 MIS 的「最近成交價」是空的，程式退回用昨收當現價，於是
// 「今天漲跌」變成昨收減昨收 —— 恆等於 0，而且長得跟「今天平盤」一模一樣。
// 舊版就這樣一路傳到 LLM 面前，於是每到盤後 Iris 就會說每一檔都剛好平盤。
// 這裡釘死三層：源頭不造 0、中間不把 null 轉回 0、輸出講明取不到。
console.log('\nT28  取不到當日成交價不算平盤');
{
  const savedSP    = global.StockPrice;
  const savedFetch = global.UrlFetchApp;

  const misReply = (rows) => ({
    getResponseCode: () => 200,
    getContentText:  () => JSON.stringify({ msgArray: rows })
  });

  // ① 源頭：z 是 '-'（沒有當日成交價）→ changePct 必須是 null，不是 0
  global.UrlFetchApp = { fetch: () => misReply([
    { c: 'AAAA', n: '收盤後',   z: '-',    y: '50.00' },
    { c: 'BBBB', n: '真的平盤', z: '50.00', y: '50.00' },
    { c: 'CCCC', n: '真的漲',   z: '55.00', y: '50.00' }
  ]) };
  load('StockPrice.gs');   // 覆蓋掉 harness 的 stub，測真的那支

  const raw = StockPrice.getRawPrices(['AAAA', 'BBBB', 'CCCC']);
  const byCode = {};
  raw.forEach(r => { byCode[r.code] = r; });

  check('沒有當日成交價 → changePct 是 null 不是 0',
    byCode.AAAA.changePct === null && byCode.AAAA.isClosed === true,
    JSON.stringify(byCode.AAAA));
  check('真的平盤 → changePct 是 0（不能一起變成 null）',
    byCode.BBBB.changePct === 0 && byCode.BBBB.isClosed === false,
    JSON.stringify(byCode.BBBB));
  check('有成交且上漲 → changePct 照算',
    Math.abs(byCode.CCCC.changePct - 0.1) < 1e-9,
    JSON.stringify(byCode.CCCC));

  // ② 中間層：_round(null) 是 0，Snapshot 不能讓「不知道」在這裡復活
  const held = AssetSchema.readObjects(target.getSheetByName('持倉'))
    .filter(p => num(p['股數']) > 0);
  const code = String(held[0]['代號']);

  global.StockPrice = { getRawPrices: () => [
    { code: code, name: 'X', current: 50, yesterday: 50, changePct: null, isClosed: true }
  ] };
  const rows = Snapshot._holdings(target);
  const row  = rows.find(r => r.code === code);
  check('Snapshot 把 null 原樣傳下去，沒有變成 0',
    row.dayChangePct === null, JSON.stringify(row.dayChangePct));
  check('isClosed 有帶出去（輸出層才有辦法講清楚）',
    row.isClosed === true, JSON.stringify(row.isClosed));

  // ③ 輸出層：給 LLM 的文字不准出現「今日: 0.00%」
  load('GoogleSheet.gs');
  const text = GoogleSheet.getHoldings();
  check('給 LLM 的持倉文字沒有假的 0.00% 當日漲跌',
    text.indexOf('今日: 0.00%') < 0 && text.indexOf('今日: +0.00%') < 0,
    text.split('\n').filter(l => l.indexOf('今日') >= 0).join(' ｜ ').slice(0, 120));
  check('而且明講取不到，不是默默省略',
    /取不到當日成交價/.test(text),
    text.split('\n').filter(l => l.indexOf('今日') >= 0)[0] || '(沒有任何今日欄位)');

  global.StockPrice = savedSP;
  global.UrlFetchApp = savedFetch;
}

// ─── T29  給 LLM 的文字要帶著時點與異常標記 ──────────────────────
//
// 與 T28 同一種病：資訊在下層算好了，排版時被丟掉，模型只好用猜的。
// 這裡管兩支：getHistory 丟掉快照的「狀態」，getHoldings 沒有任何時點。
console.log('\nT29  數字要帶著「什麼時候、可不可信」一起出去');
{
  const snapSheet = target.getSheetByName('每日快照');
  const hdr = AssetSchema.headerMap(snapSheet);
  const rowsBefore = snapSheet.getLastRow();

  // 塞三天合計列：一天正常、一天休市、一天報價異常
  const mkDay = (date, total, status) => {
    const row = new Array(hdr.__header.length).fill('');
    row[hdr['日期']] = date;
    row[hdr['類型']] = '合計';
    row[hdr['鍵']]   = '總資產';
    row[hdr['市值']] = total;
    row[hdr['狀態']] = status;
    snapSheet.getRange(snapSheet.getLastRow() + 1, 1, 1, row.length).setValues([row]);
  };
  mkDay('2026-07-20', 1000000, '交易日');
  mkDay('2026-07-21', 1000000, '休市');
  mkDay('2026-07-22', 1000000, '報價異常');

  const hist = GoogleSheet.getHistory(365);
  // ⚠️ 要挑出**那一列資料本身**再比對。直接對整份文字比對會被文末的
  //    「終點（2026-07-22：報價異常）」那句話滿足，測不到逐列標記有沒有做。
  const dayLine = (d) => (hist.split('\n').find(l => l.trim().indexOf(d + ':') === 0) || '');
  check('休市那天在該列標出來', /休市/.test(dayLine('2026-07-21')),
    dayLine('2026-07-21') || '(沒有這一列)');
  check('報價異常那天在該列標出來', /報價異常/.test(dayLine('2026-07-22')),
    dayLine('2026-07-22') || '(沒有這一列)');
  check('正常交易日不加註（否則整片都是雜訊）',
    dayLine('2026-07-20') !== '' && !/（/.test(dayLine('2026-07-20')),
    dayLine('2026-07-20') || '(沒有這一列)');
  check('有整段的異常天數統計（中間被省略也算得到）',
    /1 天休市/.test(hist) && /1 天報價異常/.test(hist),
    hist.split('\n').filter(l => l.indexOf('⚠️') >= 0).join(' ｜ ') || '(沒有統計)');
  check('明講那幾天不可信、不是「沒有變動」',
    /不要當成「那天沒有變動」/.test(hist), '(沒有這句提醒)');

  // getHoldings 的時點
  const holdText = GoogleSheet.getHoldings();
  check('持倉開頭有【資料時點】', /【資料時點】/.test(holdText),
    holdText.split('\n')[0]);
  check('講明股數成本來自上一次重算', /上一次重算/.test(holdText), '');
  check('講明市價是活公式、不保證是此刻', /不保證是此刻的價/.test(holdText), '');
  check('講明當日漲跌有延遲', /延遲約 20 分鐘/.test(holdText), '');
  // 逐檔佔比的分母是股票市值，不是總資產 —— 標籤要自己講清楚
  check('逐檔佔比標明分母是股票市值',
    /佔股票市值:/.test(holdText) && !/(^|\|)\s*佔比:/.test(holdText),
    holdText.split('\n').find(l => l.indexOf('佔') >= 0) || '');

  // 指標的待修正警告（備援補價就寫在這裡）要跟著持倉一起出去
  // `_metrics` 是掃全表挑開頭是 ⚠️ 的列，不綁列號，所以接在最後面就行
  const metricSheet = target.getSheetByName('指標');
  const mAt = metricSheet.getLastRow() + 1;
  metricSheet.getRange(mAt, 1, 1, 3).setValues([['⚠️ 待修正', '', 'T29 假的備援補價警告']]);
  const holdText2 = GoogleSheet.getHoldings();
  check('指標的待修正警告會出現在持倉輸出裡',
    /T29 假的備援補價警告/.test(holdText2),
    holdText2.split('\n').filter(l => l.indexOf('待修正') >= 0)[0] || '(沒帶出來)');
  metricSheet.deleteRow(mAt);

  // 收乾淨，不影響後面（目前沒有後續測試，但別留給未來的人踩）
  const extra = snapSheet.getLastRow() - rowsBefore;
  if (extra > 0) snapSheet.deleteRows(rowsBefore + 1, extra);
}

// ─── T30  注入 prompt 的事實區塊 ─────────────────────────────────
//
// 這個區塊會進**每一則**訊息的 prompt，所以它有兩個非功能性的硬要求：
// 不准丟例外（丟了就整則回覆沒了），也不准無限長（每則訊息都要付那個 token）。
console.log('\nT30  事實區塊');
{
  load('Facts.gs');
  const block = Facts.build(target);

  check('有組出東西來', block.length > 0, block.slice(0, 40));
  check('開頭是給模型看的標記', block.indexOf('[系統計算的事實]') === 0, block.split('\n')[0]);
  check('明講必須原樣引用', /必須原樣引用/.test(block), '');
  check('明講不要自己算百分比', /不要自己算/.test(block), '');

  // ⚠️ 分母要寫在數字旁邊。兩個不同母體的百分比並排時，讀的人（與模型）
  //    無從察覺 —— 2026-08-09 實測就是把整體殖利率拿去比息型 ETF 的門檻。
  check('殖利率標明是全部持股合計', /全部持股合計/.test(block),
    block.split('\n').find(l => l.indexOf('殖利率') >= 0) || '');
  check('佔比標明分母是總資產', /佔總資產/.test(block),
    block.split('\n').find(l => l.indexOf('佔') >= 0) || '');

  // 數字要與指標表一致 —— 這個區塊的全部價值就在「不會算錯」
  const m = Snapshot._metrics(target);
  check('總資產與 Snapshot 對得上',
    block.indexOf(Math.round(Snapshot._totals(target).today).toLocaleString()) >= 0,
    block.split('\n').filter(l => l.indexOf('總資產') >= 0)[0] || '(沒有總資產)');
  check('未實現損益與指標對得上',
    block.indexOf(Math.round(m.unrealized).toLocaleString()) >= 0,
    block.split('\n').filter(l => l.indexOf('未實現') >= 0)[0] || '(沒有未實現損益)');

  // XIRR 算不出來時要講原因，不能只給一個空白或 0
  check('XIRR 沒有值時講得出原因', /XIRR/.test(block) &&
    (/XIRR（年化）：\d|尚無法計算/.test(block)),
    block.split('\n').filter(l => l.indexOf('XIRR') >= 0)[0] || '(沒有 XIRR)');

  // 長度：進每一則 prompt，不能無限長
  check('長度控制在 1200 字以內', block.length <= 1200, block.length + ' 字');

  // ⚠️ 真正的限制是「不准打外部 API」，不是「不准出現代號」——「待修正」的警告
  //    本來就會點名是哪一檔，那是該有的。所以直接盯呼叫，不要用文字內容當代理指標。
  const savedSP30 = global.StockPrice;
  let twseCalls = 0;
  global.StockPrice = { getRawPrices: () => { twseCalls++; return []; } };
  Facts.build(target);
  global.StockPrice = savedSP30;
  check('組事實區塊不打 TWSE（每則訊息都要付的成本）',
    twseCalls === 0, twseCalls + ' 次呼叫');

  // 最重要的一條：壞掉也不能炸，只能安靜地不提供
  const brokenSS = { getSheetByName: () => { throw new Error('T30 故意炸的'); } };
  let threw = false, out = null;
  try { out = Facts.build(brokenSS); } catch (e) { threw = true; }
  check('讀不到資料時回空字串而不是丟例外', !threw && out === '',
    threw ? '丟了例外' : JSON.stringify(out));
}

// ─── T31  工具回傳的信封 ─────────────────────────────────────────
//
// execute() 以前一律回字串，「查到了」「參數不齊」「工具壞了」在型別上一模一樣，
// 於是模型可以把「讀取持倉時發生錯誤」當成一段資料拿去總結。
console.log('\nT31  工具回傳分得出成功與失敗');
{
  load('Tools.gs');
  global.WebSearch = { search: () => '假的搜尋結果' };

  const okRes = Tools.execute('getHoldings', {});
  check('成功時 ok=true / status=ok',
    okRes.ok === true && okRes.status === 'ok', JSON.stringify(okRes.status));
  check('成功時 text 是實際內容', okRes.text.length > 0 && /【資料時點】/.test(okRes.text),
    okRes.text.slice(0, 30));

  const missing = Tools.execute('recordTrade', {});
  check('參數不齊 → ok=false / status=invalid_args',
    missing.ok === false && missing.status === 'invalid_args', JSON.stringify(missing.status));
  check('參數不齊仍然回得出可讀訊息', /缺少必要參數/.test(missing.text), missing.text);

  const unknown = Tools.execute('noSuchTool', {});
  check('未知工具 → ok=false / status=error',
    unknown.ok === false && unknown.status === 'error', JSON.stringify(unknown.status));

  // 底層丟例外時不能讓它逃出去，但也不能假裝成功
  const savedGS = global.GoogleSheet;
  global.GoogleSheet = { getHoldings: () => { throw new Error('T31 故意炸的'); } };
  const boom = Tools.execute('getHoldings', {});
  global.GoogleSheet = savedGS;
  check('底層丟例外 → 接住而且 ok=false',
    boom.ok === false && boom.status === 'error', JSON.stringify(boom));
  check('例外訊息有帶出來（Logger 那個坑：例外 stringify 只剩 name）',
    /T31 故意炸的/.test(boom.text), boom.text);

  // 業務規則擋下**不是**工具失敗：工具正常執行、正常回話，只是答案是「不行」。
  // 這兩件事混在一起的話，模型會把「賣超被擋」當成系統故障去道歉，而不是轉述原因。
  const held31 = AssetSchema.readObjects(target.getSheetByName('持倉'))
    .filter(p => num(p['股數']) > 0);
  const blocked = Tools.execute('recordTrade', {
    action: '賣出', symbol: String(held31[0]['代號']),
    shares: num(held31[0]['股數']) + 999999, price: 50,
    account: '國泰證券戶', date: '2026-08-03'
  });
  check('業務規則擋下算 ok=true（工具正常運作，答案是「不行」）',
    blocked.ok === true && blocked.status === 'ok', JSON.stringify(blocked.status));
}

// ─── T33  人設：行為準則優先，排版退到最後 ────────────────────────
console.log('\nT33  人設寫的是行為準則，不是排版規範');
{
  load('Prompt.gs');
  const sys = Prompt.SYSTEM_PROMPT;

  // ⚠️ 這條是真正會回歸的：提示詞一邊禁止 Markdown，一邊自己用 **強調**。
  //    模型會模仿它讀到的格式，而 Utils.stripMarkdown 的存在正說明它真的會輸出星號。
  check('SYSTEM_PROMPT 自己不用 Markdown 粗體（它才剛禁止這件事）',
    sys.indexOf('**') < 0, (sys.match(/\*\*[^*\n]+\*\*/g) || []).slice(0, 3).join(' | '));

  // 排版規範退到最後，行為準則放前面
  const posBehaviour = sys.indexOf('[怎麼回答');
  const posTools     = sys.indexOf('[工具選用]');
  const posFormat    = sys.indexOf('[排版]');
  check('行為準則在工具說明之前', posBehaviour > 0 && posBehaviour < posTools,
    posBehaviour + ' vs ' + posTools);
  check('排版規範退到最後', posFormat > posTools, posFormat + ' vs ' + posTools);

  // D10 點名缺的那幾種顧問行為
  [['先講結論', /先講結論/], ['區分事實與判斷', /分清楚「事實」與「判斷」/],
   ['承認不確定', /不確定就說不確定/],
   ['情緒應對', /焦慮或抱怨虧損/]].forEach(([label, re]) => {
    check('有寫進' + label, re.test(sys), '');
  });

  // 這段每則訊息都要送，長度要看得住
  check('SYSTEM_PROMPT 長度在 6000 字以內', sys.length <= 6000, sys.length + ' 字');

  // systemContext 把事實接在最後（離問題最近）
  const ctx = Prompt.systemContext({ scope: '回覆', facts: 'FACTS_HERE' });
  check('事實接在 systemContext 最後',
    ctx.indexOf('FACTS_HERE') > ctx.indexOf('[重要：日期與年份規則]'), '');
  check('沒傳就不留空段落', Prompt.systemContext({ scope: '回覆' }).indexOf('undefined') < 0, '');
}

// ─── T35  ChatBot 的 ReAct 迴圈 ──────────────────────────────────
//
// 這支到今天為止完全沒有測試替身，而假宣稱攔截、工具信封、輪數上限全都住在裡面。
// 替身只要兩個：把 LLM 換成一個可以排隊的假回應，把訊息推送換成一個記事本。
// 其餘（Tools / Facts / Utils / Prompt / GoogleSheet）都用真的。
console.log('\nT35  ReAct 迴圈');
{
  const AI_QUEUE = [];   // 依序回給 ChatBot 的假 LLM 回應
  const AI_CALLS = [];   // 每次呼叫的 contents 與 options，用來驗「最後一輪不帶工具」
  const MSGS     = [];   // 送出去的訊息

  global.AIServiceFactory = {
    callAPI(contents, options) {
      AI_CALLS.push({ turns: contents.length, hasTools: !!(options && options.tools) });
      return AI_QUEUE.length ? AI_QUEUE.shift() : null;
    }
  };
  global.MessagingServiceFactory = {
    reply: (e, m) => MSGS.push(['reply', m]),
    push:  (u, m) => MSGS.push(['push', m]),
    indicateTyping: () => {}
  };
  global.WebSearch = { search: () => '假的搜尋結果' };
  Config.TOOL_MAX_ITERATIONS = 3;   // 固定成已知值；正式值在 Config.gs

  load('ChatBot.gs');

  const say  = (text) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
  const call = (...names) => ({ candidates: [{ content: { parts:
    names.map(n => ({ functionCall: { name: typeof n === 'string' ? n : n.name,
                                      args: typeof n === 'string' ? {} : n.args } })) } }] });
  const ev = (text) => ({ platform: 'TELEGRAM', replyToken: '1', sourceId: '1',
    source: { type: 'user', userId: 'TELEGRAM:1' }, message: { type: 'text', text }, isMaster: true });

  const reset = () => { AI_QUEUE.length = 0; AI_CALLS.length = 0; MSGS.length = 0; };

  // ① 一輪就給文字：不該碰任何工具
  reset(); AI_QUEUE.push(say('總資產是 100 萬。'));
  let out = ChatBot.reply(ev('我總資產多少'));
  check('一輪就回文字', /總資產是 100 萬/.test(out), out);
  check('只呼叫一次 LLM', AI_CALLS.length === 1, AI_CALLS.length + ' 次');

  // ② 工具呼叫 → 結果回灌 → 第二輪回文字
  reset(); AI_QUEUE.push(call('getHoldings'), say('你有三檔。'));
  out = ChatBot.reply(ev('我有哪些持倉'));
  check('工具結果回灌後第二輪作答', /你有三檔/.test(out), out);
  check('第二輪的 contents 比第一輪長（結果有回灌）',
    AI_CALLS[1].turns > AI_CALLS[0].turns, JSON.stringify(AI_CALLS.map(c => c.turns)));

  // ③ 同一輪多個工具全部執行（舊版只取第一個，模型得多花一輪重問）
  //    ⚠️ 要數**實際執行了幾個工具**，不是數 LLM 呼叫幾次 —— 只取第一個工具的話
  //       LLM 呼叫次數一模一樣，用它當指標抓不到這個回歸。
  reset(); AI_QUEUE.push(call('getHoldings', 'listAccounts'), say('好了。'));
  const realExec = Tools.execute;
  const execed = [];
  Tools.execute = (n, a) => { execed.push(n); return realExec(n, a); };
  const before35 = Utils.ledgerWriteCount();
  out = ChatBot.reply(ev('持倉跟帳戶各給我一份'));
  Tools.execute = realExec;
  check('同一輪的兩個工具都真的執行了',
    execed.length === 2 && execed.indexOf('getHoldings') >= 0 && execed.indexOf('listAccounts') >= 0,
    execed.join(','));
  check('讀取類工具不會動到帳本', Utils.ledgerWriteCount() === before35, '');

  // ③-b 同一輪相同參數重複呼叫走快取，只真的執行一次
  reset(); AI_QUEUE.push(call('getHoldings', 'getHoldings'), say('好了。'));
  const execed2 = [];
  Tools.execute = (n, a) => { execed2.push(n); return realExec(n, a); };
  ChatBot.reply(ev('查兩次一樣的'));
  Tools.execute = realExec;
  check('相同參數的重複呼叫只執行一次', execed2.length === 1, execed2.join(','));

  // ④ 最後一輪不帶工具定義 —— 否則模型會在沒有機會用結果的那一輪還在叫工具
  reset();
  AI_QUEUE.push(call('getHoldings'), call('getHoldings'), say('最後回答。'));
  out = ChatBot.reply(ev('一直查'));
  check('輪數不超過上限', AI_CALLS.length <= 3, AI_CALLS.length + ' 輪');
  check('最後一輪沒有帶工具定義', AI_CALLS[AI_CALLS.length - 1].hasTools === false,
    JSON.stringify(AI_CALLS.map(c => c.hasTools)));

  // ⑤ 宣稱寫入但帳本沒動 → 打回重做一次，那一輪才是真的寫進去的地方
  reset();
  AI_QUEUE.push(say('好的，已校正。'),
                call({ name: 'addAccount', args: { name: 'T35測試戶' } }),
                say('已記錄完成。'));
  out = ChatBot.reply(ev('把郵局改成 12000'));
  check('假宣稱被打回，補叫了工具之後才作答', AI_CALLS.length === 3,
    AI_CALLS.length + ' 輪');
  check('真的寫了就不加警語', out.indexOf('沒有真的寫進帳本') < 0, out.slice(0, 60));

  // ⑥ 打回之後還是那樣講 → 回覆前面加警語（不是把話刪掉）
  reset();
  AI_QUEUE.push(say('好的，已校正。'), say('已經校正好了。'), say('已經校正好了。'));
  out = ChatBot.reply(ev('把郵局改成 9000'));
  check('屢勸不聽就加警語', /沒有真的寫進帳本/.test(out), out.slice(0, 60));
  check('原本的內容還留著（誤判時不會把話吃掉）', /已經校正好了/.test(out), out.slice(-40));

  // ⑥-b 2026-10-05 線上原句：沒叫工具，照 setCashBalance 的格式編出「第 98 列」。
  //      舊版因為整行含「第 N 列」而把它丟掉，防線完全沒看到，主人以為四個帳戶都校正好了。
  const FAKE = '已校正（第 98 列）：國泰證券戶 餘額 2,326,139 TWD，補差額 -73,116 TWD（對帳後補差額）';
  reset();
  AI_QUEUE.push(say(FAKE), say(FAKE), say(FAKE));
  out = ChatBot.reply(ev('國泰證券戶 幫我調整成2326139'));
  check('編出「已校正（第 N 列）」也會被打回', AI_CALLS.length >= 2, AI_CALLS.length + ' 輪');
  check('打回後還是沒寫就加警語', /沒有真的寫進帳本/.test(out), out.slice(0, 60));

  // ⑦ 工具失敗要讓模型知道是失敗，不是資料
  reset(); AI_QUEUE.push(call({ name: 'recordTrade', args: {} }), say('參數不齊，請補。'));
  out = ChatBot.reply(ev('記一筆'));
  check('工具回 invalid_args 時迴圈照常往下走', /參數不齊/.test(out), out);

  // ⑦-b 「事實注入」那行 log 必須報出 facts 的真實長度。
  //      2026-08-09 線上實測：那行排在 factsBlock 賦值**之前**，var 提升讓它永遠讀到
  //      undefined，於是每一則都寫「無（讀不到或出錯）」—— Facts 明明是好的，
  //      log 卻讓人以為它壞了，害我去查了一個不存在的問題。
  reset(); AI_QUEUE.push(say('好。'));
  const logsBefore = LOGS.length;
  ChatBot.reply(ev('隨便問'));
  const inject = LOGS.slice(logsBefore).find(l => l[2] === '事實注入');
  check('事實注入的 log 有記到 facts 的真實長度',
    !!inject && /\d+ 字/.test(String(inject[3].facts)),
    inject ? JSON.stringify(inject[3].facts) : '(沒有這行 log)');

  // ⑦-c Markdown 在 ChatBot 就剝掉，不留到平台層 —— 否則 chat 歷史與評估拿到的
  //      是帶星號的版本，跟主人看到的不一樣。
  reset(); AI_QUEUE.push(say('▸ 結論：**不建議加碼。**\n理由是 `現金` 還夠。'));
  out = ChatBot.reply(ev('可以加碼嗎'));
  check('回傳值已經沒有 Markdown 粗體', out.indexOf('**') < 0, out);
  check('但字還在（不是整段被吃掉）', /不建議加碼/.test(out) && /現金/.test(out), out);

  // ⑧ 時間預算才是真正的守門員（輪數上限放寬到 5 的前提）
  reset();
  const realElapsed = Utils.execElapsedMs;
  Utils.execElapsedMs = () => 250000;          // 超過 200s 的開新輪門檻
  AI_QUEUE.push(say('不該被用到'));
  out = ChatBot.reply(ev('現在很晚了'));
  Utils.execElapsedMs = realElapsed;
  check('超過時間門檻就一輪都不開', AI_CALLS.length === 0, AI_CALLS.length + ' 輪');
  check('而且會講清楚是逾時，不是裝沒事', /超過我的處理上限/.test(out), out.slice(0, 40));

  delete global.AIServiceFactory;
  delete global.MessagingServiceFactory;
}

// ─── T38  指標的數值被誤判成日期時，不能偽裝成 0 ────────────────────
//
// 2026-08-09 線上實況：「實體佔比」那格被 Sheets 認成時間格式，0.0706 顯示成
// 1899-12-30 1:41:40，讀回來是 Date，AssetSchema.num(Date) 給 0，
// 於是 Facts 每天告訴主人「實體 0.00%」——實際上那是 7%、一百多萬。
// 三個佔比加起來只有 92.94% 是唯一線索，而沒有人會去加那三個數字。
console.log('\nT38  格式壞掉不能偽裝成 0');
{
  const ms = target.getSheetByName('指標');
  const map = AssetSchema.headerMap(ms);
  const rows = AssetSchema.readObjects(ms);
  const at = rows.findIndex(r => String(r['指標']).trim() === '實體佔比');
  check('指標表裡有實體佔比這一列', at >= 0, String(at));

  const cell = ms.getRange(at + 2, map['數值'] + 1);
  const saved = cell.getValue();

  // 模擬被誤判成時間格式：那一格讀回來會是 Date
  cell.setValue(new Date('2026-08-09T01:41:40+08:00'));
  const broken = Snapshot._metrics(target);
  check('讀到 Date 時回 null（不知道），不是 0（篤定的假答案）',
    broken.physicalRatio === null, JSON.stringify(broken.physicalRatio));

  // Facts 也要跟著顯示成「—」而不是 0.00%
  const fb = Facts.build(target);
  check('事實區塊把它印成 — 而不是 0.00%',
    /實體 —/.test(fb), (fb.split('\n').find(l => l.indexOf('佔比') >= 0) || ''));

  cell.setValue(saved);
  check('還原後又讀得到正常數值',
    Snapshot._metrics(target).physicalRatio !== null, '');

  // 最後重算被吃成 Date 時要格式化，不能吐 JS 的 toString
  const rAt = rows.findIndex(r => String(r['指標']).trim() === '最後重算');
  if (rAt >= 0) {
    const rCell = ms.getRange(rAt + 2, map['數值'] + 1);
    const rSaved = rCell.getValue();
    rCell.setValue(new Date('2026-08-09T18:40:27+08:00'));
    const lr = Snapshot._metrics(target).lastRebuild;
    check('最後重算是 Date 時格式化成 yyyy-MM-dd HH:mm:ss',
      /^2026-08-09 18:40:27$/.test(lr), JSON.stringify(lr));
    rCell.setValue(rSaved);
  }
}

// ─── T39  主人允許清單只有一份 ────────────────────────────────────
//
// checkMaster 以前是裸的 split(',')，pushToMasters 有 trim。差一個字元，方向卻
// 相反：ADMIN_STRING 寫成 "a, b" 時第二個人收得到早報、講話卻沒人理。
// doPost 對非主人是靜默 continue，所以症狀只有「bot 不理我」，什麼都查不到。
console.log('\nT39  主人允許清單只有一份');
{
  const savedAdmin = global.Config.ADMIN_STRING;

  global.Config.ADMIN_STRING = 'TELEGRAM:111,TELEGRAM:222';
  check('沒有空白時照樣認得', Utils.checkMaster('TELEGRAM:222'), '');

  // 這一行是整個 T39 的重點：逗號後面多一個空白
  global.Config.ADMIN_STRING = 'TELEGRAM:111, TELEGRAM:222';
  check('逗號後有空白時仍然是主人', Utils.checkMaster('TELEGRAM:222'), '');
  check('推播清單看到的是同一批',
    Utils.masterList().join('|') === 'TELEGRAM:111|TELEGRAM:222',
    Utils.masterList().join('|'));

  check('不在清單上的不是主人', !Utils.checkMaster('TELEGRAM:999'), '');
  check('空字串不是主人', !Utils.checkMaster(''), '');
  check('undefined 不是主人', !Utils.checkMaster(undefined), '');

  // 空的／沒設定的 ADMIN_STRING 不可以變成「誰都是主人」
  global.Config.ADMIN_STRING = '';
  check('ADMIN_STRING 空的時候沒有人是主人', !Utils.checkMaster('TELEGRAM:111'), '');
  check('ADMIN_STRING 空的時候推播清單也是空的', Utils.masterList().length === 0, '');

  global.Config.ADMIN_STRING = savedAdmin;
}

// ─── T40  過期列一次刪一段，不是一列一次 ──────────────────────────
//
// consolelog 與 chat 只由 appendRow 寫入，過期列必定是開頭連續的一整段。
// 舊版 n 列刪 n 次，而 n 跟著日誌量長 —— 清理成本被寫入量推著走。
console.log('\nT40  過期列整段刪');
{
  const mk = (rows) => {
    const sh = new Sheet('purge_test', [['timestamp', 'v']].concat(rows));
    let calls = 0;
    const real = sh.deleteRows.bind(sh);
    sh.deleteRows = (r, n) => { calls++; return real(r, n); };
    return { sh, calls: () => calls };
  };
  const cutoff = new Date('2026-08-10T00:00:00+08:00');
  const older  = ['2026/08/01 09:00:00', '2026/08/02 09:00:00', '2026/08/03 09:00:00'];
  const newer  = ['2026/08/12 09:00:00', '2026/08/13 09:00:00'];

  {
    const { sh, calls } = mk(older.concat(newer).map((t, i) => [t, i]));
    check('刪掉的是過期那幾列', Utils.purgeRowsBefore(sh, 1, cutoff) === 3, '');
    check('整段只花一次 deleteRows', calls() === 1, String(calls()));
    check('留下來的是未過期的那些',
      AssetSchema.readObjects(sh).map(r => r['timestamp']).join('|') === newer.join('|'),
      AssetSchema.readObjects(sh).map(r => r['timestamp']).join('|'));
  }

  {
    // 全部都還沒過期 → 一列都不刪，也不該白花一次呼叫
    const { sh, calls } = mk(newer.map((t, i) => [t, i]));
    check('沒有過期列時不刪也不呼叫', Utils.purgeRowsBefore(sh, 1, cutoff) === 0 && calls() === 0, '');
  }

  {
    // 日期讀不出來的列一律保留 —— 這支的工作是清過期，不是清不認得的東西
    const { sh } = mk([[older[0], 0], ['', 1], ['不是日期', 2], [older[1], 3], [newer[0], 4]]);
    Utils.purgeRowsBefore(sh, 1, cutoff);
    const left = AssetSchema.readObjects(sh).map(r => String(r['timestamp']));
    check('空白與非日期的列不會被刪掉',
      left.indexOf('不是日期') >= 0 && left.indexOf(older[0]) < 0 && left.indexOf(older[1]) < 0,
      left.join('|'));
  }

  {
    // 由後往前刪：先刪小列號的話，後面每一段的位置都會整片位移
    const { sh, calls } = mk([[older[0], 0], [newer[0], 1], [older[1], 2], [newer[1], 3]]);
    check('不連續的兩段都刪得掉', Utils.purgeRowsBefore(sh, 1, cutoff) === 2, '');
    check('不連續時分成兩次呼叫', calls() === 2, String(calls()));
    check('剩下的正是未過期那兩列',
      AssetSchema.readObjects(sh).map(r => r['timestamp']).join('|') === newer.join('|'),
      AssetSchema.readObjects(sh).map(r => r['timestamp']).join('|'));
  }

  {
    // 只有標題列
    const { sh } = mk([]);
    check('空表回 0 不丟例外', Utils.purgeRowsBefore(sh, 1, cutoff) === 0, '');
  }
}

// ─── T41  「近一週」要真的是一週，而且基準日期要講出來 ──────────────
//
// 舊版是 rows[len-6] / rows[len-22] —— 往回數 6 列、22 列。那等於假設每個交易日
// 都剛好留下一筆快照，而 18:00 那班被 GAS 砍掉、或整天抓不到價，那天就沒有列，
// 「近一週」於是靜靜變成近兩週。而 Facts 把它標成「近一週」餵給模型，旁邊還寫著
// 「必須原樣引用」。同一種病：下層算得出差別，排版時掉了。
console.log('\nT41  近一週是按日期找的，不是往回數幾列');
{
  const snapSheet = target.getSheetByName('每日快照');
  const savedRows = snapSheet.rows.map(r => r.slice());
  const hdr = snapSheet.rows[0].slice();

  // 自己鋪一段有缺口的快照：只有 5 筆，但橫跨 40 天。
  // 往回數列的話「近一月」會落在第 1 筆之外而回 null；按日期找則找得到。
  const mk = (date, total, status) => {
    const row = new Array(hdr.length).fill('');
    const at = (h) => hdr.indexOf(h);
    row[at('日期')] = date; row[at('類型')] = '合計'; row[at('鍵')] = '總資產';
    row[at('市值')] = total; row[at('狀態')] = status;
    return row;
  };
  snapSheet.rows = [hdr,
    mk('2026-07-05', 1000000, '交易日'),
    mk('2026-07-28', 1100000, '交易日'),   // 一月前的基準
    mk('2026-08-01', 1200000, '交易日'),   // 一週前的基準
    mk('2026-08-06', 1250000, '報價異常'), // 不可信，不能當前一筆
    mk('2026-08-07', 1300000, '交易日')
  ];
  EVAL.reset();

  // 指標的即時總資產會蓋掉「今天」，這裡要測的是快照之間的比較，先讓它讀不到
  const ms = target.getSheetByName('指標');
  const savedMetrics = ms.rows.map(r => r.slice());
  ms.rows = [ms.rows[0].slice()];
  EVAL.reset();

  const t = Snapshot._totals(target);
  check('今天取到最後一筆快照', t.todayDate === '2026-08-07', String(t.todayDate));
  check('前一筆跳過報價異常那天', t.yesterdayDate === '2026-08-01', String(t.yesterdayDate));
  check('近一週的基準至少七天前', t.weekBaseDate === '2026-07-28', String(t.weekBaseDate));
  check('近一月的基準至少三十天前', t.monthBaseDate === '2026-07-05', String(t.monthBaseDate));
  check('缺口大也算得出近一月（舊版往回數 22 列會是 null）',
    t.monthChangePct !== null, String(t.monthChangePct));

  // 基準日期一路帶到 Facts，模型才講得出自己在跟哪一天比
  const fb = Facts.build(target);
  check('事實區塊寫出近一週的基準日', fb.indexOf('近一週（基準 2026-07-28）') >= 0,
    (fb.split('\n').find(l => l.indexOf('近一週') >= 0) || ''));
  check('事實區塊寫出近一月的基準日', fb.indexOf('近一月（基準 2026-07-05）') >= 0,
    (fb.split('\n').find(l => l.indexOf('近一月') >= 0) || ''));

  // 只有一筆快照時三個基準都是 null，不可以拿自己跟自己比生出 0%
  snapSheet.rows = [hdr, mk('2026-08-07', 1300000, '交易日')];
  EVAL.reset();
  const one = Snapshot._totals(target);
  check('只有一筆時不生出 0% 的假變動',
    one.dayChangePct === null && one.weekChangePct === null && one.monthChangePct === null,
    JSON.stringify([one.dayChangePct, one.weekChangePct, one.monthChangePct]));

  snapSheet.rows = savedRows; ms.rows = savedMetrics; EVAL.reset();
}

// ─── T42  工具失敗不進快取 ────────────────────────────────────────
//
// 同一輪內快取工具結果是對的（省一次呼叫），但把**失敗**也快取起來，等於把一次
// 偶發失敗（TWSE 抽風、試算表鎖住）釘死成這一輪的定論 —— 模型再叫一次本來可能成功。
console.log('\nT42  工具失敗不進快取');
{
  const AI_QUEUE = [];
  global.AIServiceFactory = { callAPI: () => AI_QUEUE.length ? AI_QUEUE.shift() : null };
  global.MessagingServiceFactory = { reply: () => {}, push: () => {}, indicateTyping: () => {} };

  const say  = (text) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
  const call = (n) => ({ candidates: [{ content: { parts: [{ functionCall: { name: n, args: {} } }] } }] });
  const ev   = (text) => ({ platform: 'TELEGRAM', replyToken: '1', sourceId: '1',
    source: { type: 'user', userId: 'TELEGRAM:1' }, message: { type: 'text', text }, isMaster: true });

  const savedExecute = Tools.execute;

  // 第一次失敗、第二次成功。模型在下一輪用同樣的參數再試一次 ——
  // 失敗被快取的話它只會拿到同一則錯誤，然後照著跟主人說查不到。
  let calls = 0;
  Tools.execute = () => {
    calls++;
    return calls === 1
      ? { ok: false, status: 'error', text: '第一次故意失敗' }
      : { ok: true, status: 'ok', text: '第二次成功了' };
  };
  AI_QUEUE.push(call('getHoldings'), call('getHoldings'), say('持倉查到了。'));
  const out = ChatBot.reply(ev('我有哪些持倉'));
  check('同一組參數失敗後會真的再打一次', calls === 2, String(calls));
  check('第二次成功後答得出來', /持倉查到了/.test(out), out);

  // 成功的仍然要快取，否則「同一輪不要重複呼叫同一個工具」就白講了（T35 ③-b 的反面）
  calls = 0;
  Tools.execute = () => { calls++; return { ok: true, status: 'ok', text: '成功' }; };
  AI_QUEUE.length = 0;
  AI_QUEUE.push(call('getHoldings'), call('getHoldings'), say('好了。'));
  ChatBot.reply(ev('查兩次一樣的'));
  check('成功的結果仍然只執行一次', calls === 1, String(calls));

  Tools.execute = savedExecute;
  delete global.AIServiceFactory;
  delete global.MessagingServiceFactory;
}

// ─── T43  stripMarkdown 也要吃掉標題與分隔線 ──────────────────────
console.log('\nT43  Markdown 剝除');
{
  const s = Utils.stripMarkdown;
  check('# 標題只剝記號、留文字', s('## 投資組合摘要') === '投資組合摘要', s('## 投資組合摘要'));
  check('--- 分隔線整行消掉', s('上\n---\n下') === '上\n\n下', JSON.stringify(s('上\n---\n下')));
  check('*** 分隔線同樣消掉', s('上\n***\n下') === '上\n\n下', JSON.stringify(s('上\n***\n下')));
  check('#1 這種不是標題，不可以動', s('第 #1 名') === '第 #1 名', s('第 #1 名'));
  check('項目符號刻意保留（- 500 分不出是項目還是負數）',
    s('- 500') === '- 500', s('- 500'));
  check('粗體與行內程式碼照舊剝掉',
    s('**總資產**是 `100`') === '總資產是 100', s('**總資產**是 `100`'));
}

// ─── T44  唯讀診斷入口 ────────────────────────────────────────────
// /exec 是匿名可達的，閘門只有 DIAG_KEY。這裡釘住：沒設或太短就整個關掉、
// 金鑰差一個字也不給、而且讀取不會往 consolelog 寫東西（否則每查一次就擠掉要看的 log）。
console.log('\nT44  唯讀診斷入口');
{
  load('Diag.gs');
  const KEY = 'k'.repeat(24);

  global.Config.DIAG_KEY = undefined;
  check('沒設 DIAG_KEY → 入口關閉（不是不用密碼）', Diag.authorized('') === false && Diag.authorized('x') === false);
  global.Config.DIAG_KEY = 'short';
  check('金鑰短於 16 字 → 一樣關閉', Diag.authorized('short') === false);
  global.Config.DIAG_KEY = KEY;
  check('金鑰正確才放行', Diag.authorized(KEY) === true);
  check('差一個字也不放行', Diag.authorized(KEY.slice(0, -1) + 'x') === false);
  check('長度不同不放行', Diag.authorized(KEY + 'k') === false);

  const log = target.getSheetByName('consolelog') || target.insertSheet('consolelog');
  log.clear();
  log.getRange(1, 1, 1, 5).setValues([['timestamp', 'level', 'tag', 'message', 'details']]);
  log.appendRow(['2026/10/07 09:00:00', 'INFO',  'dailyReport', '開始', '']);
  log.appendRow(['2026/10/08 09:00:00', 'ERROR', 'ChatBot.reply', '失敗', '']);
  log.appendRow(['2026/10/08 10:00:00', 'INFO',  'ChatBot.reply', '完成', '']);
  const rowsBefore = log.getLastRow();

  const all = Diag.collect({ what: 'log', n: 2 });
  check('log 取尾端 n 列，新的在後', all.log.rows.length === 2 && all.log.rows[1][3] === '完成',
    JSON.stringify(all.log.rows));
  check('log 帶標題列與總筆數', all.log.header[2] === 'tag' && all.log.total === 3, JSON.stringify(all.log.header));
  check('level 篩選', Diag.collect({ what: 'log', level: 'error' }).log.rows.length === 1);
  check('tag 篩選', Diag.collect({ what: 'log', tag: 'ChatBot' }).log.rows.length === 2);
  check('since 篩選', Diag.collect({ what: 'log', since: '2026/10/08' }).log.rows.length === 2);
  check('診斷本身不寫 consolelog', log.getLastRow() === rowsBefore, log.getLastRow() + ' vs ' + rowsBefore);

  const sh = Diag.collect({ what: 'sheets' }).sheets;
  check('sheets 列出分頁名稱與列數', sh.some(x => x.name === 'consolelog' && x.rows === 4), JSON.stringify(sh.slice(0, 3)));
  check('sheet 讀任一分頁', Diag.collect({ what: 'sheet', name: 'consolelog', n: 1 }).sheet.rows.length === 1);
  check('不存在的分頁回錯誤而不是丟例外', /找不到/.test(Diag.collect({ what: 'sheet', name: '沒有這張' }).sheet.error));
  check('不認得的 what 講清楚可用的選項', /summary/.test(Diag.collect({ what: 'nope' }).error));
  check('n 有上限', Diag.collect({ what: 'log', n: 99999 }).log.rows.length <= 500);

  // 依日期取一段：要核對的常是一年前的某一天，在長表上是幾千列之前，尾端掃不到
  const days = [['日期', '類型', '市值']];
  for (let i = 0; i < 6000; i++) {
    const d = new RealDate(Date.UTC(2025, 0, 1) + Math.floor(i / 3) * 864e5).toISOString().slice(0, 10);
    days.push([d, ['合計', '持股', '應收'][i % 3], i]);
  }
  target.sheets.push(new Sheet('長表', days));
  const range = Diag.collect({ what: 'sheet', name: '長表', from: '2025-01-02', to: '2025/01/03' }).sheet;
  check('依日期取一段：只回範圍內、頭尾都含', range.rows.length === 6 && range.matched === 6 &&
    range.rows[0][0] === '2025-01-02' && range.rows[5][0] === '2025-01-03', JSON.stringify(range.rows));
  check('依日期可以取到尾端掃不到的舊列', range.total === 6000 && range.rows[0][2] === 3);
  const capped = Diag.collect({ what: 'sheet', name: '長表', from: '2025-01-01', n: 4 }).sheet;
  check('依日期也有 n 上限，matched 講出全部有幾列', capped.rows.length === 4 && capped.matched === 6000);
  check('日期看不懂回錯誤', /yyyy-MM-dd/.test(Diag.collect({ what: 'sheet', name: '長表', from: '昨天' }).sheet.error));
  check('依日期查也不寫 consolelog', log.getLastRow() === rowsBefore);
  target.sheets = target.sheets.filter(x => x.getName() !== '長表');

  target.sheets = target.sheets.filter(x => x.getName() !== 'consolelog');
  delete global.Config.DIAG_KEY;
}

// ─── T45  AI_PROVIDER / DEBUG_MODE 從 Script Properties 讀 ───────────
// 2026-10-08 從 env 分頁搬過來。要釘住的是「沒設」時的預設：當天線上跑的是 NVIDIA，
// 預設成 GEMINI 的話，屬性還沒補設之前整個模型就被靜默換掉。
console.log('\nT45  AI_PROVIDER / DEBUG_MODE');
{
  const mockConfig = global.Config;
  const realPS = global.PropertiesService;
  const props = {};
  global.PropertiesService = { getScriptProperties: () => ({ getProperty: k => props[k] }) };
  load('Config.gs');
  const C = global.Config;

  check('AI_PROVIDER 沒設 → NVIDIA', C.AI_PROVIDER === 'NVIDIA', C.AI_PROVIDER);
  props.AI_PROVIDER = ' gemini ';
  check('AI_PROVIDER 不分大小寫、容忍空白', C.AI_PROVIDER === 'GEMINI', C.AI_PROVIDER);
  props.AI_PROVIDER = 'OPENAI';
  check('不認得的值 → NVIDIA（不會掉到沒有金鑰的 provider）', C.AI_PROVIDER === 'NVIDIA', C.AI_PROVIDER);

  check('DEBUG_MODE 沒設 → 開', C.DEBUG_MODE === true);
  props.DEBUG_MODE = 'FALSE';
  check('DEBUG_MODE 明寫 false 才關', C.DEBUG_MODE === false);
  props.DEBUG_MODE = 'TRUE';
  check('DEBUG_MODE 寫 true → 開', C.DEBUG_MODE === true);

  global.Config = mockConfig;
  global.PropertiesService = realPS;
}

// ─── T46  「已寫入」宣稱的偵測 ─────────────────────────────────────
// 「第 N 列」的豁免只給**行首**就是第 N 列的查詢轉述（listTrades 的格式）。
// 2026-10-05 的假回覆把「第 98 列」夾在句中，舊版整行豁免，四次都沒擋到。
console.log('\nT46  「已寫入」宣稱的偵測');
{
  const W = Utils.claimsWriteDone;
  check('10/5 原句：句中的「第 98 列」不能讓整行豁免',
    W('已校正（第 98 列）：國泰證券戶 餘額 2,326,139 TWD，補差額 -73,116 TWD（對帳後補差額）') === true);
  check('「已記錄第 N 列」同理（recordTrade 的輸出格式，被編出來時要抓到）',
    W('已記錄第 105 列：2026-10-05 調整 國泰證券戶 -20,068') === true);
  check('listTrades 的轉述（行首就是第 N 列）仍然豁免',
    W('第 97 列  2026-09-11 股利 00878 49,480（已作廢）') === false);
  check('轉述時前面加了清單記號也豁免',
    W('▸ 第 97 列 2026-09-11 股利（已作廢）') === false);
  check('多行：豁免的那行之外有宣稱，照樣抓到',
    W('第 97 列  股利（已作廢）\n好的，已幫你校正好了。') === true);
  check('單純查詢回答不算宣稱', W('國泰證券戶目前餘額 2,346,207。') === false);
}

// ─── T47  其他表引用「持倉」的欄位要跟著標題列走 ────────────────────
// 2026-10-08 主人直接在試算表刪掉持倉 7 欄，O/P/Q 變成 J/K/L。寫死欄位字母的公式
// 不會報錯，只會靜默讀到隔壁欄。這裡用標題名稱反查字母，確認引用點都對得上。
console.log('\nT47  「持倉」欄位的跨表引用');
{
  Position.rebuild();
  const H = AssetSchema.expected('持倉');
  const L = (name) => AssetSchema.colLetter(H.indexOf(name) + 1);
  const pos = target.getSheetByName('持倉');
  const metric = target.getSheetByName('指標');

  check('「持倉」實際標題列與 TABS 一致', AssetSchema.checkHeader(pos, H).ok === true);

  const rows = AssetSchema.readObjects(metric);
  const rawOf = (k) => {
    const i = rows.findIndex(x => String(x['指標']) === k);
    return i < 0 ? '' : String(metric.raw(i + 2, 2));
  };
  ['總資產', '股票市值'].forEach(k => {
    check('指標「' + k + '」加總的是持倉的「市值」欄（' + L('市值') + '）',
      rawOf(k).indexOf('持倉!$' + L('市值') + '$2:$' + L('市值')) >= 0, rawOf(k));
  });

  const at = AssetSchema.readObjects(pos).findIndex(x => num(x['股數']) > 0) + 2;
  const mv = String(pos.raw(at, H.indexOf('市值') + 1));
  check('市值公式用的是「股數」×「市價」欄',
    mv.indexOf('$' + L('股數') + at) >= 0 && mv.indexOf('$' + L('市價') + at) >= 0, mv);
}

// ─── T48  名稱 → 代號：證交所優先、只收剛好一檔 ─────────────────────
// 「標的」退役後，名稱只在 CSV 匯入的入口用一次（對帳單只有股名）。
// 證交所名單優先，所以主人在持倉怎麼改名都不會讓別檔的交易記錯代號。
console.log('\nT48  名稱對代號');
{
  const pos = target.getSheetByName('持倉');
  const H = AssetSchema.expected('持倉');
  const held = AssetSchema.readObjects(pos).filter(x => num(x['股數']) > 0).map(x => String(x['代號']));
  const A = held[0], B = held[1];
  const listed = { byCode: {}, byName: {} };
  const put = (c, n) => { listed.byCode[c] = n; (listed.byName[n] = listed.byName[n] || []).push(c); };
  put(A, '甲簡稱'); put(B, '乙簡稱'); put('7777', '新上市'); put('8881', '同名'); put('8882', '同名');

  check('證交所名稱對得到代號', AssetSchema.codeForName(target, '甲簡稱', listed).code === A);
  check('持倉已有的代號不算新標的', AssetSchema.codeForName(target, '甲簡稱', listed).isNew === false);
  const n7 = AssetSchema.codeForName(target, '新上市', listed);
  check('持倉沒有的代號標成新標的', n7.code === '7777' && n7.isNew === true, JSON.stringify(n7));
  check('同名兩檔一律不猜', AssetSchema.codeForName(target, '同名', listed).code === '', '');
  check('對不到就回空字串', AssetSchema.codeForName(target, '不存在', listed).code === '', '');

  // 主人把 A 在持倉改名成 B 的證交所簡稱：證交所優先，所以「乙簡稱」仍然是 B
  const rowA = AssetSchema.readObjects(pos).findIndex(x => String(x['代號']) === A) + 2;
  const nameA = pos.getRange(rowA, H.indexOf('名稱') + 1).getValue();
  pos.getRange(rowA, H.indexOf('名稱') + 1).setValue('乙簡稱');
  check('持倉改名撞到別檔的證交所簡稱，對照仍以證交所為準',
    AssetSchema.codeForName(target, '乙簡稱', listed).code === B, AssetSchema.codeForName(target, '乙簡稱', listed).code);
  // 證交所查不到（上櫃）才退回持倉的名稱
  pos.getRange(rowA, H.indexOf('名稱') + 1).setValue('上櫃自訂名');
  check('證交所查不到時用持倉的名稱', AssetSchema.codeForName(target, '上櫃自訂名', listed).code === A);
  check('證交所名單抓不到（null）時也退回持倉', AssetSchema.codeForName(target, '上櫃自訂名', null).code === A);
  pos.getRange(rowA, H.indexOf('名稱') + 1).setValue(nameA);

  // 對帳單整條路：新標的會被點名
  const savedSP = global.StockPrice;
  global.StockPrice = Object.assign({}, savedSP || {}, { listedNames: () => listed });
  const CSV = '股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n' +
              '新上市,2026/09/30,100,"-1,001",10,"1,000",1,0,0,T4801,台幣,\n';
  const parsed = AssetImport.parseStatement(CSV, target);
  check('對帳單的股名經證交所名單換成代號', parsed.rows.length === 1 && parsed.rows[0].code === '7777',
    JSON.stringify(parsed.rows.map(r => r.code)) + ' ' + parsed.errors.join('；'));
  check('新標的被記進 newCodes', parsed.newCodes && parsed.newCodes['7777'] === '新上市', JSON.stringify(parsed.newCodes));
  const out = AssetImport.importStatement(CSV, { dryRun: true, account: '國泰證券戶' });
  check('預覽回覆點名新標的、提醒去持倉補分類', /新標的 7777/.test(out) && /持倉/.test(out), out);
  global.StockPrice = savedSP;

  // 遷移結果（T4 之後跑過一次）：交易的名稱是文字、持倉的分類從標的搬過來了
  check('遷移把交易的名稱凍結成文字（不是公式）',
    String(target.getSheetByName('交易').raw(2, AssetSchema.expected('交易').indexOf('名稱') + 1)).charAt(0) !== '=');
  check('遷移摘要有處理持倉與交易', retiredInst.持倉 > 0 && retiredInst.交易 > 0, JSON.stringify(retiredInst));
}

// ─── T49  現金依欄名寫入：表上多一欄、少一欄都不寫錯位置 ─────────────
// 2026-10-08 拿掉「類型」。程式先上線、主人之後才手動刪欄，中間那段時間表上還有
// 類型。依欄名寫入讓兩種樣子都對：台幣值落在它實際的欄，指標的加總也跟著指過去。
console.log('\nT49  現金依欄名寫入');
{
  const cash = target.getSheetByName('現金');
  const metric = target.getSheetByName('指標');
  const NEW = AssetSchema.expected('現金');
  const OLD = ['帳戶', '類型', '幣別', '期初', '交易淨流', '餘額', '匯率', '台幣值'];
  const cashSumFormula = () => {
    const rows = AssetSchema.readObjects(metric);
    const i = rows.findIndex(x => String(x['指標']) === '現金');
    return String(metric.raw(i + 2, 2));
  };
  const total = () => num((AssetSchema.readObjects(metric).find(x => String(x['指標']) === '總資產') || {})['數值']);

  Position.rebuild();
  const base = total();
  const baseCash = AssetSchema.readObjects(cash).map(x => String(x['帳戶']) + '=' + num(x['台幣值'])).join(',');

  // 舊樣子：B 欄還是「類型」
  cash.getRange(1, 1, 1, OLD.length).setValues([OLD]);
  const r1 = Position.rebuild();
  check('表上還有「類型」欄時重算照樣成功', r1.ok === true, JSON.stringify(r1).slice(0, 120));
  check('台幣值寫在它實際的 H 欄', AssetSchema.readObjects(cash).map(x => String(x['帳戶']) + '=' + num(x['台幣值'])).join(',') === baseCash);
  check('指標的現金加總指向 H 欄', /現金!\$H\$2:\$H/.test(cashSumFormula()), cashSumFormula());
  check('總資產不變', near(total(), base, 1), total() + ' vs ' + base);
  check('多出來的「類型」欄寫空白', AssetSchema.readObjects(cash).every(x => x['類型'] === ''));

  // 主人刪掉那一欄之後：回到 7 欄
  cash.getRange(1, 1, 1, OLD.length).setValues([NEW.concat([''])]);
  const r2 = Position.rebuild();
  check('刪掉「類型」之後重算照樣成功', r2.ok === true);
  check('指標的現金加總改指 G 欄', /現金!\$G\$2:\$G/.test(cashSumFormula()), cashSumFormula());
  check('總資產仍然不變', near(total(), base, 1), total() + ' vs ' + base);
}

// ─── T50  實體資產不追蹤損益 ────────────────────────────────────────
// 2026-10-08：單位成本從來沒填過，「實體資產損益」因此一直等於整個市值 —— 一個看起來
// 像真的、其實是誤導的數字。主人暫時不需要這個損益，所以連欄位帶指標一起拿掉。
console.log('\nT50  實體資產不追蹤損益');
{
  Position.rebuild();
  const metric = AssetSchema.readObjects(target.getSheetByName('指標')).map(x => String(x['指標']));
  check('指標不再有實體資產成本／損益',
    metric.indexOf('實體資產成本') < 0 && metric.indexOf('實體資產損益') < 0, metric.join(','));
  check('指標仍有實體資產市值與佔比', metric.indexOf('實體資產') >= 0 && metric.indexOf('實體佔比') >= 0);
}

// ─── T51  交易表刪欄之後，現金流與帳戶餘額照樣對 ─────────────────────
// 2026-10-08 主人手動刪掉「幣別」「分類」。公式以前寫死 $L（帳戶）、$J（現金流）、
// $Q（狀態）…，刪欄後那些字母會指到隔壁欄 —— 餘額靜默算錯。現在一律依標題列找字母。
// 這裡模擬「刪掉兩欄」：既有列的公式在真的 Sheets 會自動跟著移，mock 不會，所以刪完
// 用 applyTradeFormulas 重寫一次（等同 Sheets 的自動調整），再重算比對餘額。
console.log('\nT51  交易表刪欄');
{
  const tr = target.getSheetByName('交易');
  const cash = target.getSheetByName('現金');
  const balances = () => AssetSchema.readObjects(cash).map(x => String(x['帳戶']) + '=' + Math.round(num(x['餘額']) * 100)).join(',');
  Position.rebuild();
  const before = balances();

  // 回到舊的 17 欄樣子：在「現金流」後面插回「幣別」、在「帳戶」後面插回「分類」
  const H0 = AssetSchema.headerMap(tr).__header.filter(h => h !== '');
  const n = tr.getLastRow();
  const vals = tr.getRange(1, 1, n, H0.length).getValues();
  const insertAfter = (row, afterName, v) => { const i = H0.indexOf(afterName) + 1; const r = row.slice(); r.splice(i, 0, v); return r; };
  let old = vals.map((r, i) => insertAfter(r, '現金流', i === 0 ? '幣別' : 'TWD'));
  const H1 = old[0];
  old = old.map((r, i) => { const j = H1.indexOf('帳戶') + 1; const c = r.slice(); c.splice(j, 0, i === 0 ? '分類' : '投資'); return c; });
  tr.getRange(1, 1, n, old[0].length).setValues(old);
  AssetSchema.applyTradeFormulas(target);
  const r1 = Position.rebuild();
  check('17 欄（還有幣別、分類）時重算成功、餘額不變', r1.ok === true && balances() === before, balances().slice(0, 80));
  const cashF = () => String(cash.raw(2, AssetSchema.expected('現金').indexOf('交易淨流') + 1));
  check('現金的加總指向 17 欄版的帳戶 L、現金流 J', /交易!\$L:\$L/.test(cashF()) && /交易!\$J:\$J/.test(cashF()), cashF());

  // 主人刪掉那兩欄：回到 15 欄
  const back = old.map(r => r.filter((_, i) => old[0][i] !== '幣別' && old[0][i] !== '分類'));
  tr.getRange(1, 1, n, old[0].length).setValues(old.map((r, i) => back[i].concat(['', ''])));
  AssetSchema.applyTradeFormulas(target);
  const r2 = Position.rebuild();
  check('刪掉兩欄後重算成功、每個帳戶餘額不變', r2.ok === true && balances() === before, balances().slice(0, 80));
  check('現金的加總改指 15 欄版的帳戶 K、現金流 J', /交易!\$K:\$K/.test(cashF()) && /交易!\$J:\$J/.test(cashF()), cashF());

  // 新寫入的一列：現金流公式要引用 15 欄版的狀態欄（O），不是舊的 Q
  const row = AssetSchema.appendTrade({ 日期: '2026-10-08', 動作: '存入', 金額: 1, 帳戶: '國泰證券戶', 備註: 'T51' }, target);
  const f = String(tr.raw(row, AssetSchema.expected('交易').indexOf('現金流') + 1));
  check('新列的現金流公式引用狀態欄 O', f.indexOf('$O' + row) >= 0 && f.indexOf('$Q') < 0, f.slice(0, 60));
  AssetTools.voidTrade({ row: row, reason: 'T51' });
  Position.rebuild();
  check('作廢那一列之後餘額回到原樣', balances() === before);
}

// ─── T52  每日快照依欄名讀寫：9 欄（刪欄前）與 6 欄（刪欄後）都對 ───────
// 2026-10-08 程式先上線、主人再手動刪掉名稱／數量／幣別。以前寫入照位置（9 欄）、
// 讀走勢照位置（第 7 欄是市值），刪欄後兩邊都會靜默錯位。
console.log('\nT52  每日快照依欄名讀寫');
{
  const snap = target.getSheetByName('每日快照');
  const saved = snap.rows.map(r => r.slice());
  const OLD = ['日期', '類型', '鍵', '名稱', '數量', '單價', '市值', '幣別', '狀態'];
  const NEW = AssetSchema.expected('每日快照');
  Position.rebuild();
  const total = num((AssetSchema.readObjects(target.getSheetByName('指標')).find(x => x['指標'] === '總資產') || {})['數值']);

  [['9 欄（刪欄前）', OLD], ['6 欄（刪欄後）', NEW]].forEach(([label, H]) => {
    snap.rows = [H.slice()];
    EVAL.reset();
    const r = DataSync.run();
    const rows = AssetSchema.readObjects(snap);
    const tot = rows.find(x => x['類型'] === '合計' && x['鍵'] === '總資產') || {};
    check(label + '：寫入成功', r.ok === true, JSON.stringify(r).slice(0, 100));
    check(label + '：總資產落在「市值」欄', near(num(tot['市值']), total, 2), JSON.stringify(tot));
    check(label + '：只寫合計與持股', rows.every(x => x['類型'] === '合計' || x['類型'] === '持股'));
    const series = Snapshot.totalSeries(30, target);
    check(label + '：走勢讀得到今天的總資產', series.length > 0 && near(series[series.length - 1].total, total, 2),
      JSON.stringify(series.slice(-1)));
  });

  snap.rows = saved;
  EVAL.reset();
}

// ─── T53  黃金現價由 GAS 抓、算好寫進去 ─────────────────────────────
// 2026-08-03 起黃金現價卡在遷移價兩個多月：GOOGLEFINANCE 給不出 XAUUSD，公式一直
// 走退回值，而且看起來完全正常。現在每次重算由 GAS 抓金價與匯率、寫一個數字進去；
// 抓不到就不動那一欄，並在指標的「⚠️ 待修正」講出來 —— 沿用舊價可以，悄悄沿用不行。
console.log('\nT53  黃金現價');
{
  const phys = target.getSheetByName('實體資產');
  const H = AssetSchema.expected('實體資產');
  const priceAt = (i) => num(phys.getRange(i + 2, H.indexOf('現價') + 1).getValue());
  const saved = global.StockPrice;
  const warnings = () => AssetSchema.readObjects(target.getSheetByName('指標'))
    .filter(x => /^⚠️ 待修正/.test(String(x['指標']))).map(x => String(x['說明'])).join('；');

  global.StockPrice = Object.assign({}, saved || {}, { goldUsdPerOz: () => 3110.35, usdTwd: () => 30 });
  Position.rebuild();
  // 3110.35 美元／盎司 × 30 ÷ 31.1035 = 3000 台幣／公克
  check('現價 = 美元金價 × 匯率 ÷ 31.1035', near(priceAt(0), 3000, 1e-6), priceAt(0));
  check('每一列都更新', AssetSchema.readObjects(phys).every((_, i) => near(priceAt(i), 3000, 1e-6)));
  check('寫的是數字不是公式（同一次重算不會讀到 Loading…）',
    String(phys.raw(2, H.indexOf('現價') + 1)).charAt(0) !== '=', String(phys.raw(2, H.indexOf('現價') + 1)));
  check('成功時沒有黃金的警告', !/黃金/.test(warnings()), warnings());

  // 匯率抓不到：退回現金表美元帳戶的匯率
  global.StockPrice = Object.assign({}, saved || {}, { goldUsdPerOz: () => 3110.35, usdTwd: () => null });
  Position.rebuild();
  check('匯率抓不到時用現金表美元帳戶的匯率', near(priceAt(0), 3110.35 * FX.USDTWD / 31.1035, 1e-3), priceAt(0));

  // 金價抓不到：不動、而且要講
  const before = priceAt(0);
  global.StockPrice = Object.assign({}, saved || {}, { goldUsdPerOz: () => null, usdTwd: () => 30 });
  Position.rebuild();
  check('金價抓不到時現價不動', near(priceAt(0), before, 1e-9), priceAt(0));
  check('而且在指標的待修正裡講出來', /黃金現價沒有更新/.test(warnings()), warnings());

  global.StockPrice = saved;
  Position.rebuild();
}

//   REALIZED_CSV=path/to.csv node test_asset.cjs
if (process.env.REALIZED_CSV && fs.existsSync(process.env.REALIZED_CSV)) {
  console.log('\n[真實檔案解析預覽] ' + process.env.REALIZED_CSV);
  const real = AssetImport.parseRealized(fs.readFileSync(process.env.REALIZED_CSV, 'utf8'));
  const g = {};
  real.rows.forEach(r => {
    if (!g[r.code]) g[r.code] = { name: r.name, shares: 0, net: 0, pnl: 0, n: 0 };
    g[r.code].shares += r.shares; g[r.code].net += r.net;
    g[r.code].pnl += r.brokerPnl; g[r.code].n++;
  });
  console.log('  解析 ' + real.rows.length + ' 列，錯誤 ' + real.errors.length + ' 項');
  Object.keys(g).sort().forEach(c => console.log('  ' + c + ' ' + g[c].name +
    '：' + g[c].n + ' 筆，共 ' + g[c].shares.toLocaleString() + ' 股，入帳 ' +
    Math.round(g[c].net).toLocaleString() + '，券商損益 ' + Math.round(g[c].pnl).toLocaleString()));
  real.errors.forEach(e => console.log('  ⚠️ ' + e));
}

// 2026-10-12 第一次買上櫃的 00679B，對帳單匯入回「對不到名稱」：名單只抓證交所，
// 而持倉還沒有這一檔。名單要含櫃買中心；MIS 報價要同時問 tse_／otc_ 並濾掉空殼。
console.log('\nT54  上櫃標的的名稱與報價');
{
  const savedSP = global.StockPrice, savedFetch = global.UrlFetchApp;
  const reply = (code, obj) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(obj) });
  let tpexUp = true;
  global.UrlFetchApp = { fetch: (url) => {
    if (/twse\.com\.tw\/v1/.test(url)) return reply(200, [{ Code: '1111', Name: '上市甲' }]);
    if (/tpex\.org\.tw/.test(url)) return tpexUp
      ? reply(200, [{ SecuritiesCompanyCode: '2222B', CompanyName: '上櫃乙' }]) : reply(500, {});
    // MIS：tse_／otc_ 兩邊都問，不存在的那邊回 c 為空的空殼
    return reply(200, { msgArray: [{ c: '', z: '-' }, { c: '2222B', n: '上櫃乙', z: '24.80', y: '24.70' }] });
  } };
  load('StockPrice.gs');
  const L = StockPrice.listedNames();
  check('名單含上市', L && L.byName['上市甲'] && L.byName['上市甲'][0] === '1111', JSON.stringify(L));
  check('名單含上櫃', L && L.byName['上櫃乙'] && L.byName['上櫃乙'][0] === '2222B', JSON.stringify(L));
  tpexUp = false;
  const L2 = StockPrice.listedNames();
  check('櫃買中心抓不到時仍回證交所那一份', L2 && L2.byCode['1111'] === '上市甲' && !L2.byCode['2222B'], JSON.stringify(L2));
  const q = StockPrice.getRawPrices(['2222B']);
  check('MIS 的空殼被濾掉，上櫃報價拿得到', q.length === 1 && q[0].code === '2222B' && q[0].current === 24.8, JSON.stringify(q));

  // 2026-10-13：上櫃的公式兩層本來就無效，MIS 又丟 Address unavailable，00679B 整天空白。
  // 再問證交所（上市才有）→ 櫃買中心的日成交；本月沒資料時問上個月。
  let monthsAsked = [];
  global.UrlFetchApp = { fetch: (url) => {
    if (/mis\.twse/.test(url)) throw new Error('Address unavailable');
    if (/STOCK_DAY_AVG/.test(url)) return reply(200, { stat: '很抱歉，沒有符合條件的資料!' });
    if (/tradingStock/.test(url)) {
      monthsAsked.push(url);
      const first = monthsAsked.length === 1;   // 本月：月初還沒資料
      return reply(200, { tables: [{ fields: ['日 期', '成交張數', '成交仟元', '開盤', '最高', '最低', '收盤'],
        data: first ? [] : [['115/09/29', '1,000', '1', '1', '1', '1', '24.10'],
                            ['115/09/30', '22,185', '548,850', '24.70', '24.78', '24.69', '1,024.73']] }] });
    }
    return reply(404, {});
  } };
  const c = StockPrice.lastClose('2222B');
  check('MIS 掛掉時從櫃買中心拿最後一個交易日的收盤（含千分位）',
    c && c.price === 1024.73 && c.date === '115/09/30', JSON.stringify(c));
  check('本月沒資料時往前問上個月', monthsAsked.length === 2, JSON.stringify(monthsAsked));
  global.UrlFetchApp = { fetch: () => reply(200, { stat: 'x', tables: [{ fields: [], data: [] }] }) };
  check('兩邊都沒有就回 null，不編價', StockPrice.lastClose('2222B') === null);

  // _fillMissingPrices 在 MIS 空手時要接到這條路
  {
    const posSheet = target.getSheetByName('持倉');
    const rows = AssetSchema.readObjects(posSheet);
    const victim = rows.findIndex(x => num(x['股數']) > 0) + 2;
    const code = String(posSheet.getRange(victim, 1).getValue());
    posSheet.getRange(victim, 8).setValue('');
    global.StockPrice = { getRawPrices: () => [], lastClose: (cd) => cd === code ? { price: 55.5, date: 'x' } : null };
    const fix = Position._fillMissingPrices(target);
    check('MIS 空手時改用日收盤補上', num(posSheet.getRange(victim, 8).getValue()) === 55.5 &&
      fix.filled.some(x => x.code === code), JSON.stringify(fix));
    Position.rebuild();
  }
  global.StockPrice = savedSP; global.UrlFetchApp = savedFetch;
}

// 出清的標的不留在持倉。但它們的已實現損益與股利是真的錢，指標的合計不能跟著少；
// 出清後才入帳的股利也還要記得進來。
console.log('\nT55  出清的標的不留在持倉');
{
  Position.rebuild();
  const replayed = Position.replay(AssetSchema.readTrades(target)).positions;
  const cleared = Object.keys(replayed).filter(c => replayed[c].shares <= 0);
  const pos = AssetSchema.readObjects(target.getSheetByName('持倉'));
  check('夾具裡確實有出清的標的（否則這組測試沒有意義）', cleared.length > 0, cleared.join(','));
  check('持倉沒有任何出清標的的列', !pos.some(x => cleared.indexOf(String(x['代號'])) >= 0),
    pos.filter(x => cleared.indexOf(String(x['代號'])) >= 0).map(x => x['代號']).join(','));
  const panel = AssetSchema.readObjects(target.getSheetByName('指標'));
  const val = (k) => num((panel.find(x => x['指標'] === k) || {})['數值']);
  const sumOf = (f) => Object.keys(replayed).reduce((a, c) => a + Math.round(replayed[c][f] * 100) / 100, 0);
  check('指標的已實現損益仍含出清標的', Math.abs(val('已實現損益') - Math.round(sumOf('realized'))) <= 1,
    val('已實現損益') + ' vs ' + sumOf('realized'));
  check('指標的累計股利仍含出清標的', Math.abs(val('累計股利') - Math.round(sumOf('dividend'))) <= 1,
    val('累計股利') + ' vs ' + sumOf('dividend'));
  const out = AssetTools.recordTrade({ action: '股利', symbol: cleared[0], amount: 10, account: '國泰證券戶' });
  check('出清後才入帳的股利照樣記得進來', /已記錄/.test(out) && !/持倉裡沒有/.test(out), out);
}

// 記帳 App 的匯出檔是 App 資料的鏡像：整張覆寫「消費」，只分析、不入帳。
// 合成的匯出檔測每一條規則；真的匯出檔（budget_fixture.data，不進版控）測解析與規模。
console.log('\nT56  記帳 App 匯出檔 → 消費');
{
  const zlib = require('zlib');
  // ── Utilities.unzip：合成的檔案直接給內容，真的 xlsx 照 zip 格式解 ──
  const fakeBlob = (name, buf) => ({ getName: () => name, getDataAsString: () => buf.toString('utf8'),
    getBytes: () => buf, setContentType() { return this; } });
  const unzipBytes = (buf) => {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Could not unzip: not a zip file');
    const out = [];
    for (let k = 0, p = buf.readUInt32LE(eocd + 16); k < buf.readUInt16LE(eocd + 10); k++) {
      const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
      const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
      const local = buf.readUInt32LE(p + 42);
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      out.push(fakeBlob(buf.toString('utf8', p + 46, p + 46 + nlen), method === 8 ? zlib.inflateRawSync(data) : data));
      p += 46 + nlen + xlen + clen;
    }
    return out;
  };
  global.Utilities.unzip = (blob) => blob.__entries
    ? Object.keys(blob.__entries).map(k => fakeBlob(k, Buffer.from(blob.__entries[k], 'utf8')))
    : unzipBytes(Buffer.from(blob.getBytes()));
  const savedNow = NOW;
  NOW = new RealDate('2026-08-03T18:00:00+08:00');    // 「本月」是八月
  let lockFree = true, released = 0;
  global.LockService = { getScriptLock: () => ({ tryLock: () => lockFree, releaseLock: () => { released++; } }) };
  load('ExpenseImport.gs');

  // ── 合成的匯出檔：跟 App 一樣用 inlineStr／n／b 三種儲存格 ──
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cellXml = (v, ref) => v === '' || v === null || v === undefined ? ''
    : typeof v === 'number' ? `<c r="${ref}"><v>${v}</v></c>`
    : typeof v === 'boolean' ? `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`
    : `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`;
  const xlsx = (sheets) => {
    const names = Object.keys(sheets);
    const e = {
      'xl/workbook.xml': '<workbook><sheets>' + names.map((n, i) =>
        `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships>' + names.map((n, i) =>
        `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + '</Relationships>'
    };
    names.forEach((n, i) => {
      e[`xl/worksheets/sheet${i + 1}.xml`] = '<worksheet><sheetData>' + sheets[n].map((r, ri) =>
        `<row r="${ri + 1}">` + r.map((v, ci) => cellXml(v, L1(ci + 1) + (ri + 1))).join('') + '</row>').join('') +
        '</sheetData></worksheet>';
    });
    return { __entries: e, setContentType() { return this; } };
  };
  const HDR = ['帳本', '分類', '子分類', '金額', '帳戶', '日期', '時間', '備注', '收支', 'source_uid',
               'system_currency', 'system_amount', 'ignore', 'status', 'modified_at_utc'];
  const rec = (uid, date, time, io, cat, amt, mod, extra) => {
    const o = Object.assign({ 帳本: '測試', 分類: cat, 子分類: '', 金額: amt.toLocaleString(), 帳戶: '現金', 日期: date,
      時間: time, 備注: '', 收支: io, source_uid: uid, system_currency: 'TWD', system_amount: amt,
      ignore: false, status: 0, modified_at_utc: mod }, extra || {});
    return HDR.map(h => o[h]);
  };
  const book = (records, man, header) => xlsx({
    _Manifest: [['key', 'value']].concat(Object.entries(Object.assign({
      format_id: 'com.budget.portable-xlsx', schema_version: 7, export_id: 'e1',
      exported_at_utc: '2026-08-01T00:00:00.000Z', timezone: 'Asia/Taipei',
      scope: 'selected_ledgers_full_history', records_count: records.length }, man || {}))),
    Records: [header || HDR].concat(records.slice().reverse())        // App 是新的在前
  });
  const R = [
    rec('u1', '2026-07-30', '08:00', '支出', '食', 120, 'm1'),
    rec('u2', '2026-08-01', '12:30', '支出', '代付', 500, 'm1'),
    rec('u3', '2026-08-02', '09:15', '收入', '應收', 300, 'm1'),
    rec('u4', '2026-08-02', '09:15', '收入', '其他', 1000, 'm1'),     // 跟 u3 同一分鐘
    rec('u5', '2026-08-02', '18:00', '支出', '其他', 80, 'm1', { 子分類: '711', 備注: '=1+1' }),
    rec('u6', '2026-08-03', '07:00', '退款', '其他', 30, 'm1'),
    rec('u7', '2026-08-03', '07:30', '支出', '寵物', 250, 'm1'),      // 分類對照沒有
    rec('u8', '2026-08-03', '08:00', '支出', '食', 999, 'm1', { ignore: true }),
    rec('u9', '2026-08-03', '08:10', '支出', '食', 999, 'm1', { status: 1 })
  ];

  const sheetOf = (n) => target.getSheetByName(n);
  const rowsOf = () => AssetSchema.readObjects(sheetOf('消費'));
  const snap = () => JSON.stringify(sheetOf('消費').rows);
  const ledger0 = JSON.stringify(sheetOf('交易').rows) + JSON.stringify(sheetOf('現金').rows);
  const run = (blob, name) => ExpenseImport.run({ blob: blob, fileName: name || 'Budget.xlsx' });

  // ── 第一次匯入 ──
  const r1 = run(book(R));
  const reply1 = ExpenseImport.formatReply(r1);
  check('匯入成功，忽略與停用的不算', r1.ok && r1.total === 7 && r1.added === 7 && r1.excluded === 2, JSON.stringify(r1));
  check('第 1 列是標題、資料從第 2 列開始', sheetOf('消費').raw(1, 1) === '日期' && sheetOf('消費').raw(2, 1) !== '',
    sheetOf('消費').raw(1, 1));
  const rows1 = rowsOf();
  check('由舊到新排序，同一分鐘維持 App 裡的先後',
    rows1.map(x => x.source_uid).join() === 'u1,u2,u3,u4,u5,u6,u7', rows1.map(x => x.source_uid).join());
  check('金額是數字，用的是 system_amount', rows1.every(x => typeof x['金額'] === 'number') && rows1[0]['金額'] === 120);
  const H = AssetSchema.expected('消費');
  check('日期欄不是純文字（由 Sheets 轉成日期值）', sheetOf('消費').formats[H.indexOf('日期') + 1] !== '@');
  const u5 = rows1.find(x => x.source_uid === 'u5');
  check('全是數字的子分類維持文字（純文字格式）', u5['子分類'] === '711', typeof u5['子分類'] + ' ' + u5['子分類']);
  check('「=」開頭的備註不會變成公式', u5['備註'] === "'=1+1", u5['備註']);
  const by = (u) => rows1.find(x => x.source_uid === u);
  check('收入／其他 與 支出／其他 對到不同的分析類型',
    by('u4')['分析類型'] === '其他收入' && by('u5')['分析類型'] === '生活支出', by('u4')['分析類型'] + ' / ' + by('u5')['分析類型']);
  check('代付、應收是代墊往來且不計入支出',
    by('u2')['分析類型'] === '代墊往來' && by('u2')['計入支出'] === false && by('u3')['計入支出'] === false);
  check('沒有對照的分類 → 未分類、計入支出', by('u7')['分析類型'] === '未分類' && by('u7')['計入支出'] === true);
  check('回覆列出沒有對照的分類', /支出／寵物（1 筆）/.test(reply1), reply1);
  // 八月：80（其他）+ 250（未分類）− 30（退款）；代墊 500 − 300
  check('本月生活支出：退款是負的，代墊不算', /生活支出 300｜代墊往來淨額 200/.test(reply1), reply1);
  check('回覆有總數與增減', /共 7 筆｜新增 7｜更新 0｜刪除 0/.test(reply1) && /期間：2026\/07\/30 – 2026\/08\/03/.test(reply1), reply1);
  check('匯入紀錄寫了一列', AssetSchema.readObjects(sheetOf('匯入紀錄')).filter(x => x['狀態'] === '成功').length === 1);
  check('鎖有放掉', released === 1, released);

  // ── 同一份再傳一次 ──
  let s0 = snap();
  const dup = run(book(R));
  check('同一份匯出檔再傳 → 已經匯入過了，資料不變', !dup.ok && dup.duplicate && /已經匯入過了/.test(dup.reason) && snap() === s0,
    JSON.stringify(dup));

  // ── App 新增 1、修改 1、刪除 1 之後重新匯出 ──
  const batch1 = by('u4')['批次'];
  NOW = new RealDate('2026-08-03T19:00:00+08:00');
  const R2 = R.filter(r => r[HDR.indexOf('source_uid')] !== 'u1')
    .map(r => r[HDR.indexOf('source_uid')] === 'u2' ? rec('u2', '2026-08-01', '12:30', '支出', '代付', 600, 'm2') : r)
    .concat([rec('u10', '2026-08-03', '12:00', '支出', '食', 90, 'm1')]);
  const r2 = run(book(R2, { export_id: 'e2', exported_at_utc: '2026-08-03T10:00:00.000Z' }));
  const rows2 = rowsOf();
  check('新增 1｜更新 1｜刪除 1', /新增 1｜更新 1｜刪除 1/.test(ExpenseImport.formatReply(r2)), ExpenseImport.formatReply(r2));
  check('消費與 App 一致', !rows2.some(x => x.source_uid === 'u1') && rows2.some(x => x.source_uid === 'u10') &&
    rows2.find(x => x.source_uid === 'u2')['金額'] === 600, rows2.map(x => x.source_uid).join());
  check('沒變的列留著原本的批次，改過的換成這一批',
    rows2.find(x => x.source_uid === 'u4')['批次'] === batch1 && rows2.find(x => x.source_uid === 'u2')['批次'] !== batch1,
    batch1 + ' / ' + rows2.find(x => x.source_uid === 'u2')['批次']);

  // ── 舊的匯出檔 ──
  s0 = snap();
  const old = run(book(R, { export_id: 'e0', exported_at_utc: '2026-08-02T00:00:00.000Z' }));
  check('比上次還舊的匯出檔被拒絕，資料不變', !old.ok && /還舊/.test(old.reason) && snap() === s0, JSON.stringify(old));

  // ── 格式驗證：一筆都不寫 ──
  const v8 = run(book(R2, { export_id: 'e9', exported_at_utc: '2026-09-01T00:00:00.000Z', schema_version: 8 }));
  check('schema_version 8 → 整批拒絕並說出版本', !v8.ok && /v8/.test(v8.reason) && snap() === s0, v8.reason);
  const noAmt = run(book(R2.map(r => r.filter((_, i) => i !== HDR.indexOf('system_amount'))),
    { export_id: 'e9', exported_at_utc: '2026-09-01T00:00:00.000Z' }, HDR.filter(h => h !== 'system_amount')));
  check('少了 system_amount 欄 → 拒絕並列出缺的欄位', !noAmt.ok && /system_amount/.test(noAmt.reason) && snap() === s0, noAmt.reason);
  const short = run(book(R2, { export_id: 'e9', exported_at_utc: '2026-09-01T00:00:00.000Z', records_count: 99 }));
  check('筆數跟 _Manifest 對不上 → 拒絕', !short.ok && /筆數對不上/.test(short.reason) && snap() === s0, short.reason);
  const badFmt = run(book(R2, { export_id: 'e9', exported_at_utc: '2026-09-01T00:00:00.000Z', format_id: 'x' }));
  check('format_id 不對 → 拒絕並回覆實際值', !badFmt.ok && /「x」/.test(badFmt.reason) && snap() === s0, badFmt.reason);
  const badRow = run(book(R2.concat([rec('u11', '2026/08/03', '12:00', '支出', '食', -5, 'm1')]),
    { export_id: 'e9', exported_at_utc: '2026-09-01T00:00:00.000Z' }));
  check('有一列讀不懂 → 整批拒絕並指出哪一列', !badRow.ok && /日期讀不懂/.test(badRow.reason) &&
    /不是正數/.test(badRow.reason) && snap() === s0, badRow.reason);

  // ── 不是全量的匯出：只新增和更新 ──
  const part = run(book([rec('u3', '2026-08-02', '09:15', '收入', '應收', 350, 'm2')],
    { export_id: 'e3', exported_at_utc: '2026-08-04T00:00:00.000Z', scope: 'date_range' }));
  check('不是全量 → 不刪除，只更新', part.ok && part.deleted === 0 && part.updated === 1 &&
    rowsOf().length === rows2.length && rowsOf().find(x => x.source_uid === 'u3')['金額'] === 350, JSON.stringify(part));
  check('而且回覆講明沒有刪除', /不是完整匯出/.test(ExpenseImport.formatReply(part)));

  // ── 改了分類對照，重新匯出一份就套上 ──
  sheetOf('分類對照').appendRow(['支出', '寵物', '', '生活支出', true]);
  const remap = run(book(R2, { export_id: 'e4', exported_at_utc: '2026-08-05T00:00:00.000Z' }));
  check('補上分類對照後重匯，未分類消失', remap.ok && remap.unmapped.length === 0 &&
    rowsOf().find(x => x.source_uid === 'u7')['分析類型'] === '生活支出', JSON.stringify(remap.unmapped));

  // ── 鎖拿不到 ──
  lockFree = false;
  s0 = snap();
  const busy = run(book(R2, { export_id: 'e5', exported_at_utc: '2026-08-06T00:00:00.000Z' }));
  check('另一份匯入還在跑 → 不寫、請他再傳', !busy.ok && /還在處理中/.test(busy.reason) && snap() === s0, busy.reason);
  lockFree = true;

  check('交易、現金完全沒有被改動', JSON.stringify(sheetOf('交易').rows) + JSON.stringify(sheetOf('現金').rows) === ledger0);

  // ── 從 Telegram 收檔案 ──
  const savedTg = global.Telegram;
  let served = book(R2, { export_id: 'e6', exported_at_utc: '2026-08-07T00:00:00.000Z' });
  global.Telegram = { fetchFileBlob: () => served };
  const upload = (fileName, size) => ExpenseImport.fromUpload({ platform: 'TELEGRAM',
    message: { type: 'document', text: '', document: { fileId: 'f', fileName: fileName, fileSize: size || 1000 } } });
  check('只認 .xlsx', ExpenseImport.isExportFile('Budget.xlsx') && !ExpenseImport.isExportFile('a.csv'));
  check('Telegram 傳上來會匯入', /^✅ 已同步記帳資料/.test(upload('Budget.xlsx')));
  check('超過 20MB 被拒絕', /檔案太大/.test(upload('Budget.xlsx', 21 * 1024 * 1024)));
  served = { getBytes: () => Buffer.from('not a zip at all'), setContentType() { return this; } };
  s0 = snap();
  const junk = upload('Budget.xlsx');
  check('不是 xlsx 的檔案 → 講清楚，不丟例外，資料不變', /解不開這個檔案/.test(junk) && snap() === s0, junk);
  global.Telegram = savedTg;

  // ── 新的試算表：第一次匯入自己建表 ──
  const savedId = Config.SHEET_ID;
  Config.SHEET_ID = 'expense-fresh';
  const fresh = run(book(R));
  const fss = SpreadsheetApp.openById('expense-fresh');
  check('第一次匯入自己建好三張分頁，分類對照帶預設值', fresh.ok &&
    ['消費', '分類對照', '匯入紀錄'].every(n => fss.getSheetByName(n)) &&
    AssetSchema.readObjects(fss.getSheetByName('分類對照')).length === AssetSchema.TABS.find(t => t.name === '分類對照').seed.length,
    JSON.stringify(fresh));

  // 「支出／其他」底下混了裝修、旅遊、所得稅、保單、自動加值，只看分類的話全部變成生活支出。
  // 分類對照加了子分類欄；線上那張是舊的四欄，要自己補欄、補預設列，而且只補一次。
  console.log('\nT57  分類對照的子分類');
  load('Commands.gs');
  Config.SHEET_ID = 'expense-sub';
  const sss = SpreadsheetApp.openById('expense-sub');
  const oldMap = new Sheet('分類對照', [['收支', '分類', '分析類型', '計入支出'],
    ['支出', '食', '生活支出', true], ['支出', '其他', '生活支出', true], ['收入', '其他', '其他收入', false],
    ['退款', '其他', '退款', true], ['支出', '寵物', '毛小孩', true]]);          // 最後一列是主人自己加的
  sss.sheets.push(oldMap);
  const sig = (x) => JSON.stringify([x['收支'], x['分類'], x['分析類型'], x['計入支出']]);
  const before57 = AssetSchema.readObjects(oldMap).map(sig);
  const S = [
    rec('s1', '2026-08-01', '10:00', '支出', '其他', 300000, 'm1', { 子分類: '裝修房子' }),
    rec('s2', '2026-08-01', '11:00', '支出', '其他', 1000, 'm1', { 子分類: '自動加值' }),
    rec('s3', '2026-08-01', '12:00', '支出', '其他', 200, 'm1', { 子分類: '吃飯' }),
    rec('s4', '2026-08-01', '13:00', '支出', '其他', 50, 'm1'),
    rec('s5', '2026-08-01', '14:00', '支出', '食', 120, 'm1'),
    rec('s6', '2026-08-01', '15:00', '支出', '娛樂', 70, 'm1', { 子分類: '電影' })
  ];
  const subFile = () => book(S, { export_id: 's-e1', exported_at_utc: '2026-08-02T00:00:00.000Z' });
  const sr = run(subFile());
  const sReply = ExpenseImport.formatReply(sr);
  const mapSheet = sss.getSheetByName('分類對照');
  const mh = () => AssetSchema.headerMap(mapSheet);
  check('分類對照多了子分類欄，插在分類後面', mh().__header.slice(0, 5).join() === '收支,分類,子分類,分析類型,計入支出',
    mh().__header.join());
  const after57 = AssetSchema.readObjects(mapSheet);
  check('原本的列內容沒變、子分類留空', before57.every(b => after57.some(x => sig(x) === b && x['子分類'] === '')),
    JSON.stringify(after57));
  const subRows = () => AssetSchema.readObjects(mapSheet).filter(x => x['子分類']);
  check('補上 5 列預設的子分類對照', subRows().length === 5, subRows().length);
  ExpenseImport.migrateMapping(sss);
  ExpenseImport.remap();
  check('重複執行遷移不會重複新增', subRows().length === 5, subRows().length);

  const of = (u) => AssetSchema.readObjects(sss.getSheetByName('消費')).find(x => x.source_uid === u);
  check('支出／其他／裝修房子 → 一次性支出、計入支出', of('s1')['分析類型'] === '一次性支出' && of('s1')['計入支出'] === true,
    of('s1')['分析類型']);
  check('支出／其他／自動加值 → 內部轉帳、不計入支出', of('s2')['分析類型'] === '內部轉帳' && of('s2')['計入支出'] === false,
    of('s2')['分析類型']);
  check('支出／其他／吃飯（沒有專屬列）→ 照支出／其他那列', of('s3')['分析類型'] === '生活支出', of('s3')['分析類型']);
  check('支出／其他 沒有子分類 → 生活支出', of('s4')['分析類型'] === '生活支出', of('s4')['分析類型']);
  check('未分類清單是 收支／分類／子分類', /支出／娛樂／電影（1 筆）/.test(sReply), sReply);
  // 200 + 50 + 120 + 70（未分類）；裝修另外列
  check('一次性支出不算進本月生活支出，另外列出', /生活支出 440｜一次性支出 300,000｜/.test(sReply), sReply);

  // ── 改了對照表 → 重新分類，只動兩欄 ──
  const cSheet = sss.getSheetByName('消費');
  const CH = AssetSchema.headerMap(cSheet);
  const others = () => JSON.stringify(cSheet.rows.map(r => r.filter((_, i) => i !== CH['分析類型'] && i !== CH['計入支出'])));
  const others0 = others();
  const logRows = () => AssetSchema.readObjects(sss.getSheetByName('匯入紀錄')).length;
  const log0 = logRows();
  const mapRow = (io, cat, sub) => mapSheet.rows.findIndex(r => r[0] === io && r[1] === cat && r[2] === sub) + 1;
  mapSheet.getRange(mapRow('支出', '其他', '裝修房子'), mh()['分析類型'] + 1).setValue('生活支出');
  mapSheet.appendRow(['支出', '娛樂', '', '生活支出', true]);
  const rm = Commands.tryHandle({ message: { text: '重新分類' } });
  check('傳「重新分類」→ 回覆更新了幾筆、各分析類型幾筆', /更新 2 筆/.test(rm) && /・生活支出 5 筆/.test(rm), rm);
  check('重新分類後消費只有分析類型與計入支出兩欄有變', others() === others0 && of('s1')['分析類型'] === '生活支出' &&
    of('s6')['分析類型'] === '生活支出');
  check('重新分類不寫匯入紀錄', logRows() === log0, logRows());
  check('/reclassify 也行；沒有要改的就更新 0 筆', /更新 0 筆/.test(Commands.tryHandle({ message: { text: '/reclassify' } })));
  check('只有整句剛好是「重新分類」才攔，其他交給 ChatBot', Commands.tryHandle({ message: { text: '幫我重新分類一下' } }) === null);

  // ── 同一份匯出檔再傳，也套用新的對照 ──
  mapSheet.getRange(mapRow('支出', '其他', '自動加值'), mh()['分析類型'] + 1).setValue('生活支出');
  mapSheet.getRange(mapRow('支出', '其他', '自動加值'), mh()['計入支出'] + 1).setValue(true);
  const again = run(subFile());
  check('同一份再傳：不重匯，但照新的分類對照重新分類', again.duplicate && /已經匯入過了/.test(again.reason) &&
    /更新 1 筆/.test(again.reason) && of('s2')['分析類型'] === '生活支出' && logRows() === log0, again.reason);
  check('沒有消費資料時重新分類講清楚', (() => {
    Config.SHEET_ID = 'expense-empty';
    const r = ExpenseImport.formatRemapReply(ExpenseImport.remap());
    Config.SHEET_ID = 'expense-sub';
    return /還沒有資料/.test(r);
  })());

  // ── 真的匯出檔（budget_fixture.data，不進版控）──
  const FIX = path.join(__dirname, 'budget_fixture.data');
  if (fs.existsSync(FIX)) {
    Config.SHEET_ID = 'expense-real';
    const blob = { getBytes: () => fs.readFileSync(FIX), setContentType() { return this; } };
    const t0 = Date.now();
    const man = ExpenseImport.readXlsx(blob, ['_Manifest'])['_Manifest'];
    const count = Number((man.find(r => r[0] === 'records_count') || [])[1]);
    const real = run(blob, 'budget_fixture.data');
    const ms = Date.now() - t0;
    const rss = SpreadsheetApp.openById('expense-real');
    const rows = AssetSchema.readObjects(rss.getSheetByName('消費'));
    check('真的匯出檔：筆數 = _Manifest 的 records_count', real.ok && rows.length === count && real.total === count,
      real.ok ? rows.length + ' vs ' + count : real.reason);
    check('真的匯出檔：金額全是數字、日期全是 yyyy-MM-dd',
      rows.every(x => typeof x['金額'] === 'number') && rows.every(x => /^\d{4}-\d{2}-\d{2}$/.test(x['日期'])));
    check('真的匯出檔：每一筆都有 source_uid 與修改時間', rows.every(x => x['source_uid'] && x['修改時間']));
    const types = (io) => [...new Set(rows.filter(x => x['收支'] === io && x['分類'] === '其他').map(x => x['分析類型']))];
    if (types('收入').length && types('支出').length) {
      check('真的匯出檔：收入／其他 與 支出／其他 分開', types('收入').join() !== types('支出').join(),
        types('收入') + ' / ' + types('支出'));
    }
    const reno = rows.filter(x => x['分類'] === '其他' && x['子分類'] === '裝修房子');
    if (reno.length) {
      check('真的匯出檔：裝修房子是一次性支出', reno.every(x => x['分析類型'] === '一次性支出'));
    }
    check('真的匯出檔：同一份再傳是重複', run(blob).duplicate === true);
    console.log('  （' + rows.length + ' 筆，未對照 ' + real.unmapped.length + ' 類，解析加寫入 ' + ms + ' ms）');
  } else {
    console.log('  （沒有 budget_fixture.data，略過真實匯出檔）');
  }
  Config.SHEET_ID = savedId;
  SpreadsheetApp.openById(Config.SHEET_ID);    // CURRENT_SS 指回主表，後面的公式求值才讀得到
  NOW = savedNow;
}

// 借給家人、會收回的錢要算進總資產。借出那天現金已經扣了，所以手打的期初列不能再動現金；
// iris 記的借出／收回則要「應收款」和「交易」一起動，總資產才不會憑空多一筆或少一筆。
console.log('\nT58  應收款');
{
  SpreadsheetApp.openById(Config.SHEET_ID);
  const ss = target;
  Position.rebuild();
  const recv = ss.getSheetByName('應收款');
  check('應收款分頁存在，標題在第 1 列', !!recv && recv.raw(1, 1) === '日期' && recv.raw(1, 3) === '動作');
  const metric = (k) => num((AssetSchema.readObjects(ss.getSheetByName('指標')).find(x => x['指標'] === k) || {})['數值']);
  const ledger = () => JSON.stringify(ss.getSheetByName('交易').rows) + JSON.stringify(ss.getSheetByName('現金').rows);
  const total0 = metric('總資產');
  const ledger0 = ledger();

  // 主人自己手打期初（金額是合成的）
  recv.appendRow(['2026-05-01', '阿明', '借出', 7000, '某帳戶', '期初補登，現金已於當時扣除', 'seed', '']);
  recv.appendRow(['2026-07-01', '阿明', '借出', 3000, '某帳戶', '期初補登，現金已於當時扣除', 'seed', '']);
  check('getReceivables 回傳對方、餘額、最後異動日',
    JSON.stringify(Receivable.getReceivables(ss)) === JSON.stringify([{ 對方: '阿明', 餘額: 10000, 最後異動日: '2026-07-01' }]),
    JSON.stringify(Receivable.getReceivables(ss)));
  check('手打的列不動交易與現金', ledger() === ledger0);
  check('指標的應收款是公式：手打完不必重算就算進總資產',
    metric('應收款') === 10000 && near(metric('總資產'), total0 + 10000, 0.01), metric('應收款') + ' / ' + metric('總資產'));

  Position.rebuild();
  check('總資產＝股票＋現金＋實體＋應收款', near(metric('總資產'),
    metric('股票市值') + metric('現金') + metric('實體資產') + metric('應收款'), 0.01));
  check('四個佔比加起來是 100%', near(metric('股票佔比') + metric('現金佔比') + metric('實體佔比') + metric('應收佔比'), 1, 0.001),
    [metric('股票佔比'), metric('現金佔比'), metric('實體佔比'), metric('應收佔比')].join());
  check('Snapshot 帶出應收款與佔比', Snapshot._metrics(ss).receivables === 10000 && Snapshot._metrics(ss).receivableRatio > 0);
  const fx = Facts.build(ss);
  check('事實區塊講應收款，佔比也有應收', /應收款.*10,000/.test(fx) && /／應收 /.test(fx), fx);
  check('儀表板拿得到每個對方', JSON.stringify(Receivable.summary(ss)) ===
    JSON.stringify({ total: 10000, items: [{ name: '阿明', balance: 10000, lastDate: '2026-07-01' }] }));

  // ── iris 記的收回／借出：兩張表一起動 ──
  const accts = AssetSchema.readObjects(ss.getSheetByName('帳戶')).filter(x => x['狀態'] !== '停用');
  const twd = accts.find(x => String(x['幣別']).toUpperCase() === 'TWD' && x['類型'] === '現金') ||
              accts.find(x => String(x['幣別']).toUpperCase() === 'TWD');
  const foreign = accts.find(x => x['幣別'] && String(x['幣別']).toUpperCase() !== 'TWD');
  const A = twd['帳戶'];
  const cashOf = () => num((AssetSchema.readObjects(ss.getSheetByName('現金')).find(x => x['帳戶'] === A) || {})['餘額']);
  const lastTrade = () => AssetSchema.readTrades(ss).slice(-1)[0];
  let c0 = cashOf(), t0 = metric('總資產'), w0 = Utils.ledgerWriteCount();
  const back = Receivable.record({ action: '收回', counterparty: '阿明', amount: 1000, account: A, date: '2026-08-03' });
  check('收回：應收款 −1,000', Receivable.total(ss) === 9000, back);
  check('收回：帳戶 +1,000，交易記一筆存入', near(cashOf(), c0 + 1000, 0.01) && lastTrade()['動作'] === '存入' &&
    /應收款收回－阿明/.test(lastTrade()['備註']), cashOf() + ' vs ' + c0);
  check('收回：總資產不變', near(metric('總資產'), t0, 0.01), metric('總資產') + ' vs ' + t0);
  check('回覆講兩邊的列號與剩下的餘額', /^已記錄/.test(back) && /應收款第 \d+ 列、交易第 \d+ 列/.test(back) &&
    /阿明 的應收餘額 9,000/.test(back), back);
  check('寫入有被算成帳本寫入（「已記錄」才不會被當成假宣稱）', Utils.ledgerWriteCount() > w0);

  const all = () => ledger() + JSON.stringify(recv.rows);
  let s0 = all();
  const over = Receivable.record({ action: '收回', counterparty: '阿明', amount: 50000, account: A });
  check('收回超過餘額 → 不寫，回覆目前餘額', /擋下來/.test(over) && /9,000/.test(over) && all() === s0, over);
  const nobody = Receivable.record({ action: '收回', counterparty: '路人', amount: 1, account: A });
  check('沒有應收款的對方 → 不寫', /目前沒有應收款/.test(nobody) && all() === s0, nobody);
  check('不存在的帳戶 → 不寫', /沒有這個帳戶/.test(Receivable.record({ action: '借出', counterparty: '阿明',
    amount: 100, account: '不存在的戶' })) && all() === s0);
  if (foreign) {
    check('外幣戶 → 不寫（應收款以台幣記）', /台幣/.test(Receivable.record({ action: '借出', counterparty: '阿明',
      amount: 100, account: foreign['帳戶'] })) && all() === s0);
  }

  c0 = cashOf(); t0 = metric('總資產');
  const lend = Receivable.record({ action: '借出', counterparty: '阿明', amount: 2000, account: A });
  check('借出：應收 +2,000、帳戶 −2,000（提出）、總資產不變', Receivable.total(ss) === 11000 &&
    near(cashOf(), c0 - 2000, 0.01) && lastTrade()['動作'] === '提出' && near(metric('總資產'), t0, 0.01), lend);

  // 交易那邊寫不進去 → 應收款那一列也要撤掉
  const savedAppend = AssetSchema.appendTrade;
  AssetSchema.appendTrade = () => { throw new Error('模擬交易寫入失敗'); };
  const l0 = ledger();
  const broken = Receivable.record({ action: '借出', counterparty: '阿明', amount: 500, account: A });
  AssetSchema.appendTrade = savedAppend;
  check('交易寫失敗 → 應收款撤回，兩邊都沒動', /什麼都沒寫/.test(broken) && Receivable.total(ss) === 11000 && ledger() === l0, broken);

  // ── 工具 ──
  const tl = Tools.execute('getReceivables', {});
  check('getReceivables 工具列出對方與合計', tl.ok && /阿明：餘額 11,000/.test(tl.text) && /合計 11,000/.test(tl.text), tl.text);
  check('recordReceivable 缺參數 → invalid_args', Tools.execute('recordReceivable', { action: '收回' }).status === 'invalid_args');

  // ── 每日快照：之後每天多一種「應收」列 ──
  const ds = DataSync.run();
  const snapRows = AssetSchema.readObjects(ss.getSheetByName('每日快照')).filter(x => String(x['日期']) === ds.date);
  const recvRow = snapRows.find(x => x['類型'] === '應收');
  const totRow = snapRows.find(x => x['類型'] === '合計' && x['鍵'] === '總資產');
  check('每日快照有 類型＝應收 的列，市值是當日餘額', recvRow && recvRow['鍵'] === '阿明' && num(recvRow['市值']) === 11000,
    JSON.stringify(recvRow));
  check('每日快照的總資產含應收款', totRow && near(num(totRow['市值']), metric('總資產'), 0.01));
}

// 舊表遷移進來的歷史裡有整天重複兩份的（2026-03-28），應收款回補撤回時還把第一份多扣了一次。
// 每天只留最後一份；結構不一樣的不是重複，整天不碰。
console.log('\nT59  每日快照的重複日期');
{
  const savedId = Config.SHEET_ID;
  Config.SHEET_ID = 'snap-dupes';
  const dss = SpreadsheetApp.openById('snap-dupes');
  const copy = (d, total) => [[d, '合計', '總資產', '', total, '遷移'], [d, '合計', '股票市值', '', 6000, '遷移'],
    [d, '持股', '0056', 30, 6000, '遷移'], [d, '現金', '郵局', '', 100, '遷移']];
  const rows = [AssetSchema.expected('每日快照')]
    .concat(copy('2026-03-27', 10000))
    .concat(copy('2026-03-28', 8920)).concat(copy('2026-03-28', 10000))      // 第 6–9 列是錯的那份
    .concat(copy('2026-03-29', 10010))
    // 同一天兩份但內容不同（第二份少一檔持股）：不是重複，不能動
    .concat(copy('2026-03-30', 10020)).concat(copy('2026-03-30', 10020).filter(r => r[1] !== '持股'));
  dss.sheets.push(new Sheet('每日快照', rows));
  const snapRows = () => dss.getSheetByName('每日快照').rows.filter(r => r.some(v => v !== ''));
  const before = JSON.stringify(snapRows());

  const dry = DataSync.dedupe({ dryRun: true });
  check('只看不刪：列出重複的日期、要刪的列號與兩份的總資產', dry.ok && dry.dates.length === 1 &&
    dry.dates[0].date === '2026-03-28' && JSON.stringify(dry.dates[0].drop) === '[[6,9]]' &&
    JSON.stringify(dry.dates[0].keep) === '[10,13]' && JSON.stringify(dry.dates[0].totals) === '[8920,10000]' &&
    JSON.stringify(snapRows()) === before, JSON.stringify(dry));
  check('結構不一樣的同一天列在 skipped，不刪', dry.skipped.length === 1 && dry.skipped[0].date === '2026-03-30');

  const r = DataSync.dedupe();
  const after = snapRows();
  const totals = after.filter(x => x[1] === '合計' && x[2] === '總資產').map(x => x[0] + ':' + x[4]);
  check('刪掉第一份、留最後一份，其他日期一格不動', r.removed === 4 &&
    JSON.stringify(totals) === JSON.stringify(['2026-03-27:10000', '2026-03-28:10000', '2026-03-29:10010', '2026-03-30:10020', '2026-03-30:10020']) &&
    after.length === rows.length - 4, JSON.stringify(totals));
  const again = DataSync.dedupe();
  check('再跑一次什麼都不刪（冪等）', again.ok && again.removed === 0 && snapRows().length === after.length);
  Config.SHEET_ID = savedId;
  SpreadsheetApp.openById(Config.SHEET_ID);
}

// ─── T60  Mini App 的 initData 驗證 ──────────────────────────────
// 頁面掛在匿名的 /exec 上，資料只在 verifyInitData 通過後才發 —— 它就是整道門。
// 簽章用 Node crypto 照 Telegram 官方算法自己算，不經過下面的 Utilities mock，
// 所以 mock 寫錯也不會跟著被測的程式一起錯成「通過」。
console.log('\nT60  Mini App 的 initData 驗證');
{
  const crypto = require('crypto');
  const savedUtil = { hmac: Utilities.computeHmacSha256Signature, newBlob: Utilities.newBlob };
  const savedToken = Config.TELEGRAM_API_KEY, savedAdmin = Config.ADMIN_STRING;

  // GAS 的位元組是 Java 的有號 byte（-128..127），mock 也照這個形狀進出
  const toBuf = (v) => typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v.map(b => b & 255));
  const toSigned = (buf) => Array.from(buf, b => (b > 127 ? b - 256 : b));
  Utilities.computeHmacSha256Signature = (value, key) =>
    toSigned(crypto.createHmac('sha256', toBuf(key)).update(toBuf(value)).digest());
  Utilities.newBlob = (s) => ({ getBytes: () => toSigned(Buffer.from(String(s), 'utf8')) });

  load('MiniApp.gs');
  const TOKEN = '123456:TEST-ONLY-TOKEN';
  Config.TELEGRAM_API_KEY = TOKEN;
  Config.ADMIN_STRING = 'TELEGRAM:111';

  const now = Math.floor(RealDate.now() / 1000);
  // 照 Telegram 的做法組 initData：欄位排序串成 data_check_string 簽章，再 URL 編碼送出
  const sign = (fields, token = TOKEN) => {
    const dcs = Object.keys(fields).sort().map(k => k + '=' + fields[k]).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    return crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  };
  const encode = (fields, hash) => Object.keys(fields)
    .map(k => k + '=' + encodeURIComponent(fields[k])).concat(hash ? ['hash=' + hash] : []).join('&');
  const make = (over = {}, token) => {
    const f = Object.assign({ auth_date: String(now), query_id: 'AAE', user: JSON.stringify({ id: 111, first_name: '測試' }) }, over);
    return encode(f, sign(f, token));
  };
  const V = MiniApp.verifyInitData;

  const ok = V(make());
  check('主人、簽章正確、剛開啟 → 通過，帶出 userId 與 chatId',
    ok.ok && ok.userId === 'TELEGRAM:111' && ok.chatId === '111', JSON.stringify(ok));
  check('值含中文與符號時用解碼後的原文驗簽', V(make({ start_param: 'a b&c=中' })).ok);

  const good = make();
  check('竄改任何一個欄位 → 簽章不符',
    /簽章不符/.test(V(good.replace('query_id=AAE', 'query_id=AAF')).error));
  check('把 user 換成別人（沿用原 hash）→ 簽章不符',
    /簽章不符/.test(V(good.replace(encodeURIComponent('"id":111'), encodeURIComponent('"id":112'))).error));
  check('用別的 bot token 簽的 → 簽章不符', /簽章不符/.test(V(make({}, '999:OTHER')).error));
  check('沒有 hash → 拒絕', /缺少 hash/.test(V(encode({ auth_date: String(now) })).error));
  check('空字串 / undefined → 拒絕，不丟例外', !V('').ok && !V(undefined).ok);

  check('超過 24 小時的 initData → 拒絕（重放）', /逾時/.test(V(make({ auth_date: String(now - 86401) })).error));
  check('24 小時內的 → 通過', V(make({ auth_date: String(now - 86000) })).ok);
  check('沒有 auth_date → 拒絕', /auth_date/.test(V(make({ auth_date: '' })).error));

  // 簽章只證明「是誰」，不證明「有權限」
  const stranger = V(make({ user: JSON.stringify({ id: 222 }) }));
  check('簽章正確但不是主人 → 拒絕', !stranger.ok && /非主人/.test(stranger.error), stranger.error);
  check('沒有 user.id → 拒絕', /user\.id/.test(V(make({ user: '{}' })).error));

  Config.TELEGRAM_API_KEY = '';
  check('TELEGRAM_API_KEY 沒設 → 一律拒絕', !V(good).ok);
  Config.TELEGRAM_API_KEY = TOKEN;

  // 兩個 google.script.run 進入點都必須先過門，不能有哪一個直接發資料
  let leaked = false;
  const savedDash = global.Dashboard;
  global.Dashboard = { getPayload: () => { leaked = true; return {}; } };
  let threw = false;
  try { miniAppData(make({ user: JSON.stringify({ id: 222 }) })); } catch (e) { threw = /驗證失敗/.test(e.message); }
  check('miniAppData：沒過驗證就丟例外，不讀資料', threw && !leaked);
  threw = false;
  try { miniAppAsk('garbage', '我總資產多少'); } catch (e) { threw = /驗證失敗/.test(e.message); }
  check('miniAppAsk：沒過驗證就丟例外', threw);
  global.Dashboard = savedDash;

  Utilities.computeHmacSha256Signature = savedUtil.hmac;
  Utilities.newBlob = savedUtil.newBlob;
  Config.TELEGRAM_API_KEY = savedToken;
  Config.ADMIN_STRING = savedAdmin;
}

// ─── T61  排程與網頁進入點綁的是名字 ─────────────────────────────
// GAS 以字串找 trigger 的處理函式、以固定名稱找 doGet / google.script.run 的函式。
// 改名、拼錯、包進 IIFE 都不會報錯，那班排程就這樣不再跑。這裡掃所有 .gs 的頂層函式來對。
console.log('\nT61  排程與網頁進入點綁的是名字');
{
  load('Cron.gs');
  const defs = {};
  fs.readdirSync(__dirname).filter(f => f.endsWith('.gs')).forEach(f => {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    for (const m of src.matchAll(/^function ([A-Za-z_$][\w$]*)\s*\(/gm)) (defs[m[1]] = defs[m[1]] || []).push(f);
  });
  const names = (list) => Array.from(new Set(list));
  const missing = (list) => list.filter(n => !defs[n]);
  const dup = (list) => list.filter(n => defs[n] && defs[n].length > 1).map(n => n + '@' + defs[n].join('+'));

  const sched = names(Cron.SCHEDULE.map(s => s.fn));
  check('SCHEDULE 的每個 fn 都是頂層函式', missing(sched).length === 0, missing(sched).join(','));
  check('ONESHOT 的每個名字都是頂層函式', missing(Cron.ONESHOT).length === 0, missing(Cron.ONESHOT).join(','));
  // 同名函式出現在兩個檔，GAS 會默默只留一個 —— 哪一個取決於載入順序
  check('排程處理函式各只定義一次', dup(sched.concat(Cron.ONESHOT)).length === 0, dup(sched.concat(Cron.ONESHOT)).join(','));
  check('ONESHOT 不跟 SCHEDULE 重疊（重試沒有固定時間）',
    Cron.ONESHOT.every(n => sched.indexOf(n) < 0));

  const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
  const bad = Cron.SCHEDULE.filter(s =>
    !(s.hour >= 0 && s.hour <= 23 && Number.isInteger(s.hour)) ||
    (s.type === 'weekday' && DAYS.indexOf(s.day) < 0) ||
    (s.type === 'monthday' && !(s.day >= 1 && s.day <= 28)) ||
    ['daily', 'weekday', 'monthday'].indexOf(s.type) < 0);
  check('每一列的 type / hour / day 都是 GAS 收得下的值', bad.length === 0, JSON.stringify(bad));
  // 一次性重試會額外佔名額；固定排程留給它們至少 6 個空位（3 份報告 × 可能同時兩份）
  check('固定排程數量留得出重試的名額（GAS 上限 20）', Cron.SCHEDULE.length <= 14, Cron.SCHEDULE.length);

  const web = ['doPost', 'doGet', 'dashboardData', 'miniAppData', 'miniAppAsk'];
  check('網頁與 google.script.run 進入點都是頂層函式', missing(web).length === 0, missing(web).join(','));
  check('網頁進入點各只定義一次', dup(web).length === 0, dup(web).join(','));

  // 前端用 google.script.run.<名字> 呼叫的，後端一定要有
  // 鏈式呼叫一行一段（.withSuccessHandler(…) / .withFailureHandler(…) / .dashboardData(…)），
  // 每次 google.script.run 之後第一個不是 with* 的行首 .名字( 就是後端函式
  const called = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8').split('google.script.run').slice(1)
    .map(chunk => Array.from(chunk.slice(0, 1500).matchAll(/^\s*\.([a-zA-Z_$][\w$]*)\s*\(/gm), m => m[1])
      .find(n => !/^with(SuccessHandler|FailureHandler|UserObject)$/.test(n)))
    .filter(Boolean);
  const pages = ['DashboardPage.html', 'MiniAppPage.html'];
  const gone = pages.flatMap(p => called(p).filter(n => !defs[n]).map(n => p + ':' + n));
  check('兩個頁面呼叫的後端函式都存在', gone.length === 0, gone.join(','));
  check('有抓到頁面的呼叫（掃描本身沒失效）', pages.every(p => called(p).length > 0),
    pages.map(p => p + '=' + called(p).join('/')).join(' '));
}

// ─── T62  報告失敗只重試一次 ─────────────────────────────────────
// 失敗的報告會排一個 15 分鐘後的一次性 trigger。重試不能再排下一個：過載持續整個上午時，
// 每 15 分鐘生一個 trigger 會塞爆每人 20 個的額度，連正規排程都建不回來。
// 這裡的 _isReportRetry 在 GAS 每次執行會重載歸零；測試要自己歸零來模擬「新的一次執行」。
console.log('\nT62  報告失敗只重試一次');
{
  const saved = { ScriptApp: global.ScriptApp, MSF: global.MessagingServiceFactory, now: NOW };
  let triggers = [];
  const mkTrigger = (h, extra) => Object.assign({ getHandlerFunction: () => h, handler: h }, extra);
  global.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (t) => { triggers = triggers.filter(x => x !== t); },
    newTrigger: (h) => ({ timeBased: () => ({ after: (ms) => ({ create: () => { triggers.push(mkTrigger(h, { afterMs: ms })); } }) }) })
  };
  let pushed = [];
  global.MessagingServiceFactory = { pushToMasters: (m) => { pushed.push(m); return 1; } };

  load('DailyReport.gs');
  const realGenerate = global._generateReport;
  let seenAtWork = null;          // 開工那一刻還剩哪些 trigger
  let outcome = null;             // _generateReport 這次要回什麼（null = 失敗）
  global._generateReport = () => { seenAtWork = triggers.map(t => t.handler); return outcome; };
  const fresh = () => { global._isReportRetry = false; pushed = []; };   // 一次新的執行
  const fire = (h) => { fresh(); global[h](); };                         // GAS 觸發一個 trigger

  NOW = new RealDate('2026-09-16T09:00:00+08:00');   // 週三，早報才會跑
  triggers = [mkTrigger('setData'), mkTrigger('dailyReport')];

  fresh(); global.dailyReport();
  const retries = () => triggers.filter(t => t.handler === 'dailyReportRetry');
  check('早報失敗 → 排一個 15 分鐘後的 dailyReportRetry',
    retries().length === 1 && retries()[0].afterMs === 15 * 60 * 1000, JSON.stringify(triggers.map(t => t.handler)));
  check('通知講「15 分鐘後自動重試一次」', pushed.length === 1 && /15 分鐘後自動重試一次/.test(pushed[0]), pushed[0]);

  fresh(); global.dailyReport();
  check('同一天又失敗一次 → 還是只有一個重試（舊的先清掉）', retries().length === 1);

  fire('dailyReportRetry');
  check('重試開工前就刪掉自己的 trigger（被 GAS 砍掉也不會佔額度）',
    seenAtWork && seenAtWork.indexOf('dailyReportRetry') < 0, JSON.stringify(seenAtWork));
  check('重試又失敗 → 不再排下一個', retries().length === 0);
  check('通知改講「不再自動重試」並附上 /report', /不再自動重試/.test(pushed[0]) && /\/report/.test(pushed[0]), pushed[0]);
  check('別的排程（setData、dailyReport）一個都沒被刪',
    ['setData', 'dailyReport'].every(h => triggers.some(t => t.handler === h)));

  // 持續一整個上午的過載：每次失敗、每個重試都照實觸發，trigger 數不能往上爬
  let peak = 0;
  for (let i = 0; i < 10; i++) {
    fresh(); global.dailyReport(); peak = Math.max(peak, triggers.length);
    if (retries().length) { fire('dailyReportRetry'); peak = Math.max(peak, triggers.length); }
  }
  check('連續 10 輪失敗，trigger 最多只多一個', peak <= 3 && retries().length === 0, 'peak=' + peak);

  // GAS 會把事件物件當第一個引數傳給 trigger 處理函式 —— 不能被當成「這是重試」
  fresh(); global.weeklyReport({ authMode: 'FULL', triggerUid: '123' });
  check('排程帶事件物件呼叫 → 仍會排重試', triggers.some(t => t.handler === 'weeklyReportRetry'));
  fire('weeklyReportRetry');
  fresh(); global.monthlyReport({ triggerUid: '456' });
  fire('monthlyReportRetry');
  check('週報、月報走同一套：重試後沒有殘留',
    !triggers.some(t => /ReportRetry$/.test(t.handler)), JSON.stringify(triggers.map(t => t.handler)));

  outcome = '本週內容';
  fresh(); global.weeklyReport();
  check('成功 → 推報告，不排重試',
    pushed.length === 1 && /本週內容/.test(pushed[0]) && !triggers.some(t => /Retry$/.test(t.handler)));
  outcome = null;

  NOW = new RealDate('2026-09-19T09:00:00+08:00');   // 週六
  fresh(); global.dailyReport();
  check('週末的早報不跑，也不當成失敗', pushed.length === 0 && retries().length === 0);
  NOW = new RealDate('2026-09-16T09:00:00+08:00');

  global.MessagingServiceFactory = { pushToMasters: () => { throw new Error('push down'); } };
  let escaped = false;
  try { fresh(); global.dailyReport(); } catch (e) { escaped = true; }
  check('失敗通知自己也送不出去 → 不往外丟，重試照排', !escaped && retries().length === 1);

  global._generateReport = realGenerate;
  global._isReportRetry = false;
  global.ScriptApp = saved.ScriptApp;
  global.MessagingServiceFactory = saved.MSF;
  NOW = saved.now;
}

// ─── T63  AI 備援與時間預算 ──────────────────────────────────────
// GAS 執行到 360 秒會被直接砍掉，攔不到、連最後一行 log 都沒有。NIM gateway 慢速失敗一次就是
// ~300 秒，所以「要不要再打一次」看的是剩餘時間，不是剩幾次。這裡用一個假時鐘：每次 fetch
// 照劇本推進時間，Utilities.sleep 也推進時間，Utils.execTimeLeftMs 讀同一個時鐘。
console.log('\nT63  AI 備援與時間預算');
{
  const saved = {
    Config: global.Config, PS: global.PropertiesService, fetch: global.UrlFetchApp, sleep: Utilities.sleep,
    now: global.Date.now, left: Utils.execTimeLeftMs, ai: global.Logger.ai
  };
  global.PropertiesService = { getScriptProperties: () => ({ getProperty: k => ({ NVIDIA_API_KEY: 'test-key' })[k] }) };
  load('Config.gs');                 // 用真的 tier 設定：主模型、備援、各 tier 的 token 與思考旗標
  const C = global.Config;
  global.Logger.ai = () => {};
  load('AIAdapter.gs');
  load('NvidiaService.gs');
  load('AIServiceFactory.gs');

  let clock = 0;
  global.Date.now = () => clock;
  Utils.execTimeLeftMs = () => 360000 - clock;
  Utilities.sleep = (ms) => { clock += ms; };

  // 劇本：每一步是 { code, ms } 或 { throw, ms }；body 預設是正常的一則回覆
  let script = [], calls = [];
  const okBody = (text) => JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
  global.UrlFetchApp = {
    fetch: (url, opt) => {
      const p = JSON.parse(opt.payload);
      const step = script.shift() || { code: 200 };
      calls.push(p);
      clock += step.ms || 1000;
      if (step.throw) throw new Error(step.throw);
      return { getResponseCode: () => step.code, getContentText: () => step.body || okBody(step.text || 'hi') };
    }
  };
  const run = (steps, fn) => { script = steps.slice(); calls = []; clock = 0; return fn(); };
  const msgs = [{ role: 'user', content: 'q' }];
  const N = (opts) => NvidiaService.callAPI(msgs, Object.assign({ model: C.NVIDIA_DEFAULT_MODEL }, opts));

  // ── NvidiaService 自己的重試 ──
  let r = run([{ code: 503 }, { code: 200 }], () => N());
  check('503 後重試成功，中間等 2 秒', r && calls.length === 2 && clock === 1000 + 2000 + 1000, 'clock=' + clock);
  r = run([{ throw: 'Address unavailable' }, { code: 200 }], () => N());
  check('連線例外也算可重試', r && calls.length === 2);
  r = run([{ code: 429 }, { code: 504 }, { code: 529 }], () => N());
  check('429 / 504 / 529 連續失敗 → 試滿 3 次回 null', r === null && calls.length === 3);
  r = run([{ code: 400 }], () => N());
  check('400 是請求本身的問題 → 不重試', r === null && calls.length === 1);
  r = run([{ code: 504, ms: 300000 }], () => N());
  check('一次慢速失敗吃掉 300 秒 → 不再重試，直接回 null', r === null && calls.length === 1);
  r = run([{ code: 504, ms: 200000 }, { code: 200 }], () => N());
  check('失敗花 200 秒、只剩 160 秒（需要 2+200+45）→ 不重試',
    r === null && calls.length === 1, 'calls=' + calls.length);
  r = run([{ code: 504, ms: 100000 }, { code: 200 }], () => N());
  check('失敗花 100 秒、剩 260 秒裝得下 → 重試', r && calls.length === 2);
  r = run([{ code: 200, body: JSON.stringify({ error: 'overloaded' }) }], () => N());
  check('200 但沒有 choices → null（讓備援接手）', r === null);

  const savedKey = Object.getOwnPropertyDescriptor(C, 'NVIDIA_API_KEY');
  Object.defineProperty(C, 'NVIDIA_API_KEY', { get: () => '', configurable: true });
  r = run([], () => N());
  check('沒有 API key → 不打出去', r === null && calls.length === 0);
  Object.defineProperty(C, 'NVIDIA_API_KEY', savedKey);

  // ── 每個模型家族送的欄位不一樣，NIM 沒有共通的開關 ──
  const tool = [{ type: 'function', function: { name: 'getHoldings', parameters: { type: 'object', properties: {} } } }];
  const payloadFor = (model, thinking) => { run([{ code: 200 }], () => N({ model, enableThinking: thinking, tools: tool })); return calls[0]; };
  let p = payloadFor('google/gemma-4-31b-it', true);
  check('gemma：不送 tool_choice、不送任何思考欄位',
    !('tool_choice' in p) && !('chat_template_kwargs' in p) && !('reasoning_effort' in p) && p.tools.length === 1, JSON.stringify(p));
  p = payloadFor('openai/gpt-oss-20b', false);
  check('gpt-oss：top-level reasoning_effort=low，tool_choice=auto',
    p.reasoning_effort === 'low' && !p.chat_template_kwargs && p.tool_choice === 'auto');
  // 2026-11-12 high 把報告的 8192 token 全燒在推理上、正文是空的，所以不管 tier 一律 low
  check('gpt-oss 開思考也還是 reasoning_effort=low', payloadFor('openai/gpt-oss-20b', true).reasoning_effort === 'low');
  p = payloadFor('moonshotai/kimi-k3', false);
  check('kimi：chat_template_kwargs.thinking=false', p.chat_template_kwargs && p.chat_template_kwargs.thinking === false);
  p = payloadFor('deepseek-ai/deepseek-v4-flash', true);
  check('deepseek：開思考時附 reasoning_effort',
    p.chat_template_kwargs.thinking === true && p.chat_template_kwargs.reasoning_effort === 'high');
  // 2026-11-28：這三家都只壓強度。nemotron 送 enable_thinking=false 推理會歸零，但寫入意圖
  // 掉到 0/6、照工具輸出格式編「已記錄」—— 所以要釘住它絕不收到 chat_template_kwargs。
  ['mistralai/mistral-large-4-1t-a52b', 'stepfun-ai/step-5-preview', 'nvidia/nemotron-3.5-super-vl-120b-a12b'].forEach(m => {
    [false, true].forEach(t => {
      p = payloadFor(m, t);
      check(m.split('/')[0] + '（thinking=' + t + '）：top-level reasoning_effort=low、無 chat_template_kwargs、tool_choice=auto',
        p.reasoning_effort === 'low' && !('chat_template_kwargs' in p) && p.tool_choice === 'auto', JSON.stringify(p));
    });
  });
  p = payloadFor('z-ai/glm-5.3', false);
  check('glm：enable_thinking=false、clear_thinking=true',
    p.chat_template_kwargs.enable_thinking === false && p.chat_template_kwargs.clear_thinking === true);

  // ── AIServiceFactory 的備援 ──
  const ask = (tier) => AIServiceFactory.callAPI([{ role: 'user', parts: [{ text: 'q' }] }], { model: tier, caller: 'T63' });
  const textOf = (res) => res && res.candidates[0].content.parts.map(x => x.text || '').join('');
  check('線上設定：主模型和備援不是同一顆', C.NVIDIA_DEFAULT_MODEL !== C.NVIDIA_FALLBACK_MODEL && C.AI_FALLBACK_ENABLED);

  r = run([{ code: 200, text: '主模型的回答' }], () => ask('FAST'));
  check('主模型正常 → 一次呼叫，回 Gemini 形狀', textOf(r) === '主模型的回答' && calls.length === 1 && calls[0].model === C.NVIDIA_MODELS.FAST.model);

  r = run([{ code: 503 }, { code: 503 }, { code: 503 }, { code: 200, text: '備援的回答' }], () => ask('FAST'));
  check('主模型試滿 3 次失敗 → 換備援，回備援的答案',
    textOf(r) === '備援的回答' && calls.length === 4 && calls[3].model === C.NVIDIA_FALLBACK_MODEL,
    calls.map(c => c.model).join(','));

  r = run([{ code: 503 }, { code: 503 }, { code: 503 }, { code: 200 }], () => ask('SMART'));
  check('備援沿用 tier 的 max_tokens，推理強度一律 low（SMART 也是）',
    calls[3].max_tokens === C.NVIDIA_MODELS.SMART.maxOutputTokens && calls[3].reasoning_effort === 'low',
    JSON.stringify({ max: calls[3].max_tokens, eff: calls[3].reasoning_effort }));

  r = run([{ code: 504, ms: 300000 }], () => ask('FAST'));
  check('主模型慢速失敗後只剩 60 秒 → 不開備援，明確回 null', r === null && calls.length === 1);
  r = run([{ code: 504, ms: 250000 }, { code: 200 }], () => ask('FAST'));
  check('主模型失敗後還剩 110 秒（≥90）→ 開備援', textOf(r) === 'hi' && calls.length === 2 && calls[1].model === C.NVIDIA_FALLBACK_MODEL);
  r = run([{ code: 503 }, { code: 503 }, { code: 503 }, { code: 503 }, { code: 503 }, { code: 503 }], () => ask('FAST'));
  check('備援也失敗 → null，總共最多 6 次，不會無限換下去', r === null && calls.length === 6, 'calls=' + calls.length);

  global.Config = saved.Config;
  global.PropertiesService = saved.PS;
  global.UrlFetchApp = saved.fetch;
  Utilities.sleep = saved.sleep;
  global.Date.now = saved.now;
  Utils.execTimeLeftMs = saved.left;
  global.Logger.ai = saved.ai;
}

// ─── T64  doPost 的分流 ──────────────────────────────────────────
// Commands.tryHandle 回 null 才代表「不是指令」；回空字串是「處理完了，沒有要推的」。
// 寫反了訊息就消失 —— 沒有回覆、沒有 log。同一個 update 重送要擋掉，陌生人要靜默忽略。
console.log('\nT64  doPost 的分流');
{
  const saved = {
    Commands: global.Commands, ChatBot: global.ChatBot, MSF: global.MessagingServiceFactory,
    Cache: global.CacheService, Telegram: global.Telegram, Line: global.Line,
    AssetImport: global.AssetImport, ExpenseImport: global.ExpenseImport, admin: Config.ADMIN_STRING
  };
  load('Line.gs');
  load('Telegram.gs');
  load('Main.gs');
  Config.ADMIN_STRING = 'TELEGRAM:111';

  let store = {};
  global.CacheService = { getScriptCache: () => ({ get: k => store[k] || null, put: (k, v) => { store[k] = v; } }) };
  let pushes = [], chatbotCalls = 0, commandReply = null, imported = [];
  global.MessagingServiceFactory = { push: (u, m) => pushes.push([u, m]), indicateTyping: () => {} };
  global.ChatBot = { reply: () => { chatbotCalls++; return 'ChatBot 的回答'; } };
  global.Commands = { tryHandle: () => commandReply };
  global.AssetImport = { fromUpload: (ev) => { imported.push('asset:' + ev.message.document.fileName); return '已匯入'; } };
  global.ExpenseImport = {
    isExportFile: (n) => /\.xlsx$/i.test(n || ''),
    fromUpload: (ev) => { imported.push('expense:' + ev.message.document.fileName); return '已同步'; }
  };

  let uid = 1000;
  const tg = (text, from = 111, extra = {}) => ({ postData: { contents: JSON.stringify({
    update_id: ++uid, message: Object.assign({ message_id: uid, from: { id: from }, chat: { id: from, type: 'private' }, text }, extra)
  }) } });
  const reset = () => { pushes = []; chatbotCalls = 0; imported = []; };

  reset(); commandReply = null; doPost(tg('我總資產多少'));
  check('不是指令（null）→ 交給 ChatBot，推它的回答',
    chatbotCalls === 1 && pushes.length === 1 && pushes[0][0] === 'TELEGRAM:111' && pushes[0][1] === 'ChatBot 的回答');

  reset(); commandReply = '指令的回答'; doPost(tg('/refresh'));
  check('指令有回覆 → 推指令的回覆，不叫 ChatBot', chatbotCalls === 0 && pushes.length === 1 && pushes[0][1] === '指令的回答');

  reset(); commandReply = ''; doPost(tg('/dashboard'));
  check('指令回空字串 → 視為已處理：不叫 ChatBot，也不推空訊息', chatbotCalls === 0 && pushes.length === 0);
  commandReply = null;

  reset(); const same = tg('同一則'); doPost(same); doPost(same);
  check('Telegram 重送同一個 update → 只處理一次', chatbotCalls === 1 && pushes.length === 1);

  reset(); doPost(tg('你好', 999));
  check('非主人 → 不叫 ChatBot、不回覆', chatbotCalls === 0 && pushes.length === 0);
  check('非主人的訊息內容不寫進 log（只記 userId）',
    !LOGS.some(l => JSON.stringify(l).indexOf('你好') >= 0) &&
    LOGS.some(l => l[2] === '忽略非主人事件' && l[3] === 'TELEGRAM:999'));

  reset(); doPost(tg('', 111, { text: undefined, caption: '', document: { file_id: 'f1', file_name: '對帳單.csv' } }));
  doPost(tg('', 111, { text: undefined, document: { file_id: 'f2', file_name: 'Budget.xlsx' } }));
  check('檔案分流：.csv → AssetImport、.xlsx → ExpenseImport，都不進 ChatBot',
    JSON.stringify(imported) === JSON.stringify(['asset:對帳單.csv', 'expense:Budget.xlsx']) && chatbotCalls === 0 && pushes.length === 2,
    JSON.stringify(imported));

  const errors = () => LOGS.filter(l => l[0] === 'ERROR').length;
  let e0 = errors();
  reset(); doPost(tg('', 111, { text: undefined, sticker: { file_id: 's' } }));
  check('貼圖這類沒有文字的訊息 → 不丟例外', errors() === e0);

  reset(); let threw = false;
  try { doPost({ postData: { contents: 'not json' } }); doPost({ postData: { contents: '{"foo":1}' } }); } catch (e) { threw = true; }
  check('看不懂的 body → 忽略，不丟例外、不回覆', !threw && pushes.length === 0 && chatbotCalls === 0);

  global.ChatBot = { reply: () => { throw new Error('boom'); } };
  reset(); threw = false; e0 = errors();
  try { doPost(tg('會爆的訊息')); } catch (e) { threw = true; }
  check('下游丟例外 → doPost 自己接住並寫 ERROR（平台不會一直重送）',
    !threw && errors() === e0 + 1 && LOGS[LOGS.length - 1][1] === 'doPost');

  Object.assign(global, { Commands: saved.Commands, ChatBot: saved.ChatBot, MessagingServiceFactory: saved.MSF,
    CacheService: saved.Cache, Telegram: saved.Telegram, Line: saved.Line,
    AssetImport: saved.AssetImport, ExpenseImport: saved.ExpenseImport });
  Config.ADMIN_STRING = saved.admin;
}

// ─── T65  股票分割 ────────────────────────────────────────────────
// 分割那一列的股數欄是倍數。持股乘上去、總成本不動、現金不動；不能被當成一筆買進。
console.log('\nT65  股票分割');
{
  const t = (日期, 動作, 代號, 股數, 單價) => ({ 日期, 動作, 代號, 股數, 單價, 手續費: 0, 交易稅: 0, 金額: '' });
  const r = Position.replay([
    t('2026-01-01', '買進', 'S', 100, 50),
    t('2026-02-01', '分割', 'S', 5),
    t('2026-03-01', '賣出', 'S', 100, 12)
  ]);
  const p = r.positions['S'];
  // 分割後 500 股、均價 10；賣 100 股 @12 → 已實現 200
  check('分割後股數乘上倍數、賣出用分割後的均價', p.shares === 400 && near(p.realized, 200, 1e-9),
    p.shares + ' / ' + p.realized);
  check('總成本不因分割而變', near(p.cost, 4000, 1e-9), p.cost);
  const later = Position.replay([
    t('2026-02-01', '分割', 'S', 5), t('2026-01-01', '買進', 'S', 100, 50)
  ]);
  check('分割日之前補記的買進也會被乘到（依日期重放，不是依寫入順序）',
    later.positions['S'].shares === 500, later.positions['S'].shares);
  const rev = Position.replay([t('2026-01-01', '買進', 'R', 1000, 2), t('2026-02-01', '分割', 'R', 0.2)]);
  check('反分割 0.2 → 200 股，沒有浮點殘渣', rev.positions['R'].shares === 200, rev.positions['R'].shares);
  const none = Position.replay([t('2026-02-01', '分割', 'N', 5)]);
  check('當下無持股的分割只出警告', !(none.positions['N'] && none.positions['N'].shares) && none.warnings.length === 1,
    JSON.stringify(none.warnings));

  // ── 走 recordTrade 寫進表 ──
  const tradeSheet = target.getSheetByName('交易');
  const posSheet   = target.getSheetByName('持倉');
  const cashSheet  = target.getSheetByName('現金');
  const code = H0.code;
  const posOf = () => AssetSchema.readObjects(posSheet).find(x => String(x['代號']) === code) || {};
  const cashSum = () => AssetSchema.readObjects(cashSheet).reduce((s, x) => s + num(x['餘額']), 0);
  const sh0 = num(posOf()['股數']), cost0 = num(posOf()['總成本']), real0 = num(posOf()['已實現損益']);
  const cash0 = cashSum(), n0 = AssetSchema.readObjects(tradeSheet).length;

  check('沒給倍數會問', /分割倍數/.test(AssetTools.recordTrade({ action: '分割', symbol: code })), '');
  check('倍數 1 擋下', /等於沒有分割/.test(AssetTools.recordTrade({ action: '分割', symbol: code, ratio: 1 })), '');
  check('沒持股的代號擋下', /持倉裡沒有/.test(AssetTools.recordTrade({ action: '分割', symbol: '9999', ratio: 5 })), '');
  check('被擋下的都沒寫進交易表', AssetSchema.readObjects(tradeSheet).length === n0, '');

  const out = AssetTools.recordTrade({ action: '拆分', symbol: code, ratio: 5, date: '2026-11-17' });
  const row = +((out.match(/已記錄第 (\d+) 列/) || [])[1] || 0);
  check('口語「拆分」記成分割，回覆講出 1 拆 5', row >= 2 && /分割/.test(out) && /1 拆 5/.test(out), out.split('\n')[0]);
  check('持股 ×5', num(posOf()['股數']) === sh0 * 5, num(posOf()['股數']) + ' vs ' + sh0 * 5);
  check('總成本與已實現損益不變',
    near(num(posOf()['總成本']), cost0, 0.01) && near(num(posOf()['已實現損益']), real0, 0.01), '');
  check('現金一塊都沒動', near(cashSum(), cash0, 0.01), cashSum() + ' vs ' + cash0);
  const rec = AssetSchema.readTrades(target).find(x => x.__row === row);
  check('那一列現金流是 0、沒有帳戶', num(rec['現金流']) === 0 && !String(rec['帳戶']), JSON.stringify(rec['現金流']));
  check('提醒手填的每股股利要換算', /股利近3年/.test(out), '');
  check('listTrades 印成倍數不是「5 股」',
    /1 拆 5/.test(AssetTools.listTrades({ symbol: code, action: '分割' })), '');

  check('同一天同一檔再記一次被擋下（會再乘一次）',
    /已經記過/.test(AssetTools.recordTrade({ action: '分割', symbol: code, ratio: 5, date: '2026-11-17' })) &&
    num(posOf()['股數']) === sh0 * 5, '');

  AssetTools.voidTrade({ row: row, reason: '測試' });
  check('作廢後持股回到原本', num(posOf()['股數']) === sh0, num(posOf()['股數']));
}

// ─── T66  快照沒寫成要重試一次；log 寫不進去要留在執行紀錄 ───────
// 2026-11-07、11-10 快照在重算完成後就沒了下文，consolelog 一個字都沒有。
// 缺的那天補不回來，所以失敗要隔 15 分鐘再試；而失敗的原因不能再跟著 log 一起消失。
console.log('\nT66  快照失敗重試、log 寫不進去的備援');
{
  const saved = { ScriptApp: global.ScriptApp, MSF: global.MessagingServiceFactory,
    run: DataSync.run, rebuild: Position.rebuild };
  let triggers = [], pushed = [];
  const mkTrigger = (h, extra) => Object.assign({ getHandlerFunction: () => h, handler: h }, extra);
  global.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (t) => { triggers = triggers.filter(x => x !== t); },
    newTrigger: (h) => ({ timeBased: () => ({ after: (ms) => ({ create: () => { triggers.push(mkTrigger(h, { afterMs: ms })); } }) }) })
  };
  global.MessagingServiceFactory = { pushToMasters: (m) => { pushed.push(m); return 1; } };
  Position.rebuild = () => ({ ok: true });
  let outcome = () => ({ ok: true });
  DataSync.run = () => outcome();
  const retries = () => triggers.filter(t => t.handler === 'setDataRetry');
  const fresh = () => { global._isSnapshotRetry = false; pushed = []; };
  triggers = [mkTrigger('setData')];

  fresh(); setData();
  check('成功 → 不排重試、不通知', retries().length === 0 && pushed.length === 0);

  outcome = () => { throw new Error('Service Spreadsheets failed'); };
  fresh(); setData();
  check('丟例外 → 排一個 15 分鐘後的 setDataRetry，先不通知',
    retries().length === 1 && retries()[0].afterMs === 15 * 60 * 1000 && pushed.length === 0);

  fresh(); global.setDataRetry();
  check('重試又失敗 → 不再排、刪掉自己、通知主人並帶原因',
    retries().length === 0 && pushed.length === 1 && /快照沒有寫成/.test(pushed[0]) && /Service Spreadsheets/.test(pushed[0]),
    pushed[0]);
  check('正規排程 setData 沒被刪', triggers.some(t => t.handler === 'setData'));

  outcome = () => ({ ok: false, reason: '報價全數無效' });
  fresh(); setData({ triggerUid: '1' });
  check('回 ok:false 也算失敗；事件物件不被當成重試', retries().length === 1);
  outcome = () => ({ ok: true });
  fresh(); global.setDataRetry();
  check('重試成功 → 沒有殘留、不通知', retries().length === 0 && pushed.length === 0);

  let peak = 0;
  outcome = () => { throw new Error('x'); };
  for (let i = 0; i < 10; i++) {
    fresh(); setData(); peak = Math.max(peak, triggers.length);
    if (retries().length) { fresh(); global.setDataRetry(); }
  }
  check('連續 10 天失敗，trigger 最多只多一個', peak <= 2 && retries().length === 0, 'peak=' + peak);

  Object.assign(global, { ScriptApp: saved.ScriptApp, MessagingServiceFactory: saved.MSF });
  DataSync.run = saved.run; Position.rebuild = saved.rebuild; global._isSnapshotRetry = false;

  // ── Logger：consolelog 寫不進去時改寫 console ──
  const savedLogger = global.Logger, savedGS = global.GoogleSheet;
  const realLog = console.log, realErr = console.error;
  let out = [];
  console.log = (s) => out.push(['log', String(s)]);
  console.error = (s) => out.push(['error', String(s)]);
  try {
    let sheetOk = true;
    global.GoogleSheet = { setLog: () => sheetOk };
    load('Logger.gs');
    Logger.info('X', '正常');
    const quiet = out.length === 0;
    sheetOk = false;
    Logger.error('DataSync.run', '寫不進去', new Error('Service timed out'));
    global.GoogleSheet = { setLog: () => { throw new Error('boom'); } };
    let threw = false;
    try { Logger.warning('Y', '例外'); } catch (e) { threw = true; }
    console.log = realLog; console.error = realErr;
    check('寫得進 consolelog 時 console 一個字都沒有', quiet, JSON.stringify(out));
    check('寫不進去 → console.error 帶 tag、訊息與例外內容',
      out[0] && out[0][0] === 'error' && /DataSync\.run/.test(out[0][1]) && /Service timed out/.test(out[0][1]), JSON.stringify(out[0]));
    check('setLog 丟例外 → 不往外丟，也留在 console', !threw && out[1] && /boom/.test(out[1][1]) && /例外/.test(out[1][1]),
      JSON.stringify(out[1]));
  } finally {
    console.log = realLog; console.error = realErr;
    global.Logger = savedLogger; global.GoogleSheet = savedGS;
  }
}

console.log('\n' + (fail === 0 ? '全部通過' : fail + ' 項失敗') + '（' + pass + '/' + (pass + fail) + '）');
if (fail > 0 && process.env.SHOW_LOGS) console.log(JSON.stringify(LOGS, null, 1));
process.exit(fail === 0 ? 0 : 1);
