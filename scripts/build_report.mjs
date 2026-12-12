// Build sector-weighted gain report from data/daily/*.csv + data/exrights.csv + data/categories.json
// -> docs/data.js + docs/report.json + README.md(docs/index.html 為靜態互動頁,讀 data.js)
//
// 漲幅計算:每日還原報酬鏈 ret[t] = close[t]/ref[t] - 1,
//   ref[t] = 除權息參考價(除權息日)或 close[t] - 漲跌價差(一般日)。
//   各時間尺度漲幅 = 鏈上累積指數比值,等同 XQ 的還原權息漲幅。
// 時間尺度(對齊 XQ):1w = -7 日曆天,1m/3m/6m/12m = 日曆月回推,取目標日(含)以前最近交易日。
// 類股加權:成份股當日成交金額占比(該尺度無資料者剔除後重新正規化)。
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DAILY = join(ROOT, 'data', 'daily');

// ---------- load ----------
const exrights = new Map();
if (existsSync(join(ROOT, 'data', 'exrights.csv'))) {
  for (const ln of readFileSync(join(ROOT, 'data', 'exrights.csv'), 'utf8').split('\n').slice(1)) {
    const [date, id, ref] = ln.split(',');
    if (date && id) exrights.set(`${date}|${id}`, +ref);
  }
}

const files = readdirSync(DAILY).filter(f => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f)).sort();
if (!files.length) { console.error('no daily data'); process.exit(1); }
const dates = files.map(f => f.slice(0, 10));

// 除權息日碰到臨時休市(颱風假)會順延:交易所在次一交易日才拿參考價當基準算漲跌,
// 但 exrights.csv 記的是原定日期。不順延的話 lookup 必 miss,整段配息缺口被當成真實下跌。
// 實例:2026-07-10 颱風休市,17 檔的參考價實際在 2026-07-13 生效(3217 前收 173.5→ref 163.5,
// 交易所 7/13 算的漲跌 -2.14% = 160/163.5-1;不順延則鏈上得到 -7.78%)。
// 只順延「原定日在資料範圍內、且次一交易日在 MAX_ROLL 天內、目標鍵未被占用」的情形,
// 避免把「單日漏抓」或未來預告的除權息誤搬。
{
  const MAX_ROLL = 5;                       // 日曆天;台股連續休市極少超過這個長度
  const tradingDays = new Set(dates);
  const rolled = [];
  for (const [key, ref] of [...exrights]) {
    const [d, id] = key.split('|');
    if (tradingDays.has(d) || d < dates[0] || d > dates[dates.length - 1]) continue;
    const next = dates.find(x => x > d);
    if (!next) continue;
    if ((new Date(next) - new Date(d)) / 86400e3 > MAX_ROLL) continue;
    const dst = `${next}|${id}`;
    if (exrights.has(dst)) continue;        // 該股次一日本來就除權息 → 別覆蓋
    exrights.delete(key);
    exrights.set(dst, ref);
    rolled.push(`${d}->${next} ${id}`);
  }
  if (rolled.length) process.stderr.write(`除權息日順延(休市) ${rolled.length} 筆: ${rolled.slice(0, 5).join(', ')}${rolled.length > 5 ? ' ...' : ''}\n`);
}

const marketOf = new Map(); // id -> TWSE/TPEX(以最新出現日為準,轉板取新)
function loadDay(f) {
  const map = new Map();
  for (const ln of readFileSync(join(DAILY, f), 'utf8').split('\n').slice(1)) {
    const [id, , market, close, change, turnover, high, low] = ln.split(',');
    if (id) {
      map.set(id, {
        close: +close, change: change === '' ? null : +change, turnover: +turnover,
        high: high ? +high : null, low: low ? +low : null,
      });
      if (market) marketOf.set(id, market);
    }
  }
  return map;
}
const rawDays = files.map(loadDay);

// 毒日偵測:台股有 ±10% 漲跌幅限制,單日超過 5% 個股漲跌逾 ±12% = 交易所資料異常,整天剔除
const WILD = 1.12;
const dropped = new Array(files.length).fill(false);
{
  const lastClose = new Map();
  rawDays.forEach((day, i) => {
    let wild = 0, tot = 0;
    for (const [id, { close }] of day) {
      const pc = lastClose.get(id);
      if (pc) { tot++; const r = close / pc; if (r > WILD || r < 1 / WILD) wild++; }
    }
    if (tot >= 500 && wild / tot > 0.05) {
      dropped[i] = true;
      process.stderr.write(`WARNING: dropped anomalous day ${dates[i]} (${wild}/${tot} moves beyond limit)\n`);
      return;
    }
    for (const [id, { close }] of day) lastClose.set(id, close);
  });
}

// 個股在除權息日當天零成交(或該日被剔除):參考價順延到該股下一個保留日,否則配息缺口被當成下跌。
// 實例:2947 2026-03-26 除權息當日無成交,次日 close/前收 把 80→78.9 的缺口算成 -1.37%。
{
  const idx = new Map(dates.map((d, i) => [d, i]));
  const rolled = [];
  for (const [key, ref] of [...exrights]) {
    const [d, id] = key.split('|');
    const i = idx.get(d);
    if (i == null || (!dropped[i] && rawDays[i].has(id))) continue;
    let j = i + 1;
    while (j < dates.length && j - i <= 10 && (dropped[j] || !rawDays[j].has(id))) j++;
    if (j >= dates.length || j - i > 10) continue;
    const dst = `${dates[j]}|${id}`;
    if (exrights.has(dst)) continue;
    exrights.delete(key);
    exrights.set(dst, ref);
    rolled.push(`${d}->${dates[j]} ${id}`);
  }
  if (rolled.length) process.stderr.write(`除權息日順延(個股無成交) ${rolled.length} 筆: ${rolled.slice(0, 5).join(', ')}${rolled.length > 5 ? ' ...' : ''}\n`);
}
let T = files.length - 1;
while (T >= 0 && dropped[T]) T--;
const latestDate = dates[T];

// 還原報酬鏈:ret[t] = close[t] / (除權息參考價 ?? 前一保留日收盤)。
// 連續收盤相除對單日錯價自動首尾相消;孤立的限制外跳動(股票分割/減資)視為價值中性。
const series = new Map(); // id -> { pos:[dayIdx], cum:[還原指數], last:{...} }
rawDays.forEach((day, i) => {
  if (dropped[i]) return;
  for (const [id, { close, change, turnover, high, low }] of day) {
    let s = series.get(id);
    if (!s) { s = { pos: [], cum: [], h: [], l: [], c: [], to: [], pc: null, lastIdx: null }; series.set(id, s); }
    s.h.push(high); s.l.push(low); s.c.push(close);
    s.to.push(turnover);
    const exref = exrights.get(`${dates[i]}|${id}`);
    const base = exref ?? s.pc;
    let ret = base != null && base > 0 ? close / base : 1;
    // 跨越剔除日/缺資料日最多允許 ±12% 複利兩次;再超出 = 未知資本事件(分割/減資),視為價值中性
    const gap = s.lastIdx == null ? 1 : Math.min(i - s.lastIdx, 2);
    const band = Math.pow(WILD, gap);
    // 兩種情況不套:(1) 有參考價的日子是已知事件。純現增除權日「減除股利參考價」= 前收,但交易所的跌停
    // 照含權參考價算,close/ref 可以 < 1/1.12(3149 正達 2026-07-17:93.5 → 79.6 = -14.9%,套了就整天歸零)。
    // (2) 掛牌前 5 個交易日無漲跌幅限制(資料起始日就在的股票不算新掛牌)。
    const ipo = s.pos.length < 5 && s.pos[0] > 0;
    if (exref == null && !ipo && (ret > band || ret < 1 / band)) ret = 1;
    s.cum.push((s.cum.length ? s.cum[s.cum.length - 1] : 1) * ret);
    s.pos.push(i);
    s.pc = close;
    s.lastIdx = i;
    if (i === T) s.last = { close, change, turnover, exref };
  }
});

// ---------- horizon base dates ----------
function minusMonths(iso, m) {
  let [y, mo, d] = iso.split('-').map(Number);
  mo -= m;
  while (mo < 1) { mo += 12; y--; }
  d = Math.min(d, new Date(Date.UTC(y, mo, 0)).getUTCDate());
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
const minusDays = (iso, n) => new Date(new Date(iso + 'T00:00:00Z').getTime() - n * 86400e3).toISOString().slice(0, 10);

const TARGETS = {
  w1: minusDays(latestDate, 7),
  m1: minusMonths(latestDate, 1),
  m3: minusMonths(latestDate, 3),
  m6: minusMonths(latestDate, 6),
  m12: minusMonths(latestDate, 12),
};
// 第 t 天往回找目標日(含)以前最近的交易日 index(找不到 = -1)
const baseOf = (t, target) => { let i = t; while (i >= 0 && dates[i] > target) i--; return i; };
// 個股序列中 pos ≤ idx 的最近一筆位置(沒有 = -1)
function seqAt(s, idx) {
  let lo = 0, hi = s.pos.length - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (s.pos[mid] <= idx) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  return found;
}
// 全市場層級的基準交易日(顯示用)
const baseDates = Object.fromEntries(Object.entries(TARGETS).map(([k, target]) => {
  const i = baseOf(T, target);
  return [k, i >= 0 ? dates[i] : null];
}));
const baseIdx = Object.fromEntries(Object.entries(baseDates).map(([k, d]) => [k, d ? dates.indexOf(d) : -1]));

const METRICS = ['d', 'w1', 'm1', 'm3', 'm6', 'm12'];

function stockMetrics(id) {
  const s = series.get(id);
  if (!s || !s.last) return null;
  const { close, change, turnover, exref } = s.last;
  const m = { close, turnover };
  const ref = exref ?? (change != null ? close - change : close);
  m.d = ref > 0 ? (close / ref - 1) * 100 : null;
  const cumT = s.cum[s.cum.length - 1];
  for (const k of Object.keys(TARGETS)) {
    const bi = baseIdx[k];
    if (bi < 0) { m[k] = null; continue; }
    const found = seqAt(s, bi);
    m[k] = found >= 0 ? (cumT / s.cum[found] - 1) * 100 : null;
  }
  return m;
}

// ---------- aggregate ----------
const categories = JSON.parse(readFileSync(join(ROOT, 'data', 'categories.json'), 'utf8'));

// 排除創新板(-創 / -KY創):漲跌幅與流動性制度不同、投機性高,單檔妖股會用爆量搶到高
// 成交金額權重、再乘以天文數字漲幅,污染整個類股(如 7610 聯友金屬-創曾把鋼鐵 6m 帶到 +604%)。
const INNOVATION = /(-創|KY創)$/;
for (const c of categories) c.stocks = c.stocks.filter(s => !INNOVATION.test(s.name));

// 個股還原指數在 idx(含)以前最近一筆
function cumAt(id, idx) {
  const s = series.get(id);
  if (!s) return null;
  const found = seqAt(s, idx);
  return found >= 0 ? s.cum[found] : null;
}

// sparkline 取樣點:12 個月窗口內的保留日,均勻取最多 60 點
const sparkSamples = (() => {
  const start = baseIdx.m12 >= 0 ? baseIdx.m12 : 0;
  const kept = [];
  for (let i = start; i <= T; i++) if (!dropped[i]) kept.push(i);
  if (kept.length <= 60) return kept;
  return Array.from({ length: 60 }, (_, j) => kept[Math.round(j * (kept.length - 1) / 59)]);
})();

// 類股加權還原指數序列(% 相對窗口起點),加權方式與報表一致
function sparkOf(stocks) {
  const members = stocks
    .map(x => ({ w: x.weight, id: x.id, base: cumAt(x.id, sparkSamples[0]) }))
    .filter(x => x.base != null && x.w > 0);
  if (!members.length) return [];
  return sparkSamples.map(idx => {
    let num = 0, den = 0;
    for (const x of members) {
      const c = cumAt(x.id, idx);
      if (c == null) continue;
      num += x.w * (c / x.base);
      den += x.w;
    }
    return den > 0 ? +((num / den - 1) * 100).toFixed(1) : null;
  });
}

const sectors = categories.map(cat => {
  const stocks = cat.stocks
    .map(st => {
      const m = stockMetrics(st.id);
      return m ? { id: st.id, name: st.name, ...m } : null;
    })
    .filter(Boolean);

  const totalTurnover = stocks.reduce((s, x) => s + x.turnover, 0);
  for (const x of stocks) x.weight = totalTurnover ? x.turnover / totalTurnover : 0;
  stocks.sort((a, b) => b.weight - a.weight);

  const agg = {};
  for (const k of METRICS) {
    let wSum = 0, vSum = 0;
    for (const x of stocks) {
      if (x[k] == null) continue;
      wSum += x.weight;
      vSum += x.weight * x[k];
    }
    agg[k] = wSum > 0 ? vSum / wSum : null;
  }

  return {
    parent: cat.parent,
    name: cat.name,
    code: cat.code,
    count: stocks.length,
    turnover: totalTurnover,
    spark: sparkOf(stocks),
    ...agg,
    stocks: stocks.map(x => ({
      id: x.id, name: x.name, market: marketOf.get(x.id) ?? null, close: x.close,
      weight: +(x.weight * 100).toFixed(2),
      turnover: x.turnover,
      ...Object.fromEntries(METRICS.map(k => [k, x[k] == null ? null : +x[k].toFixed(2)])),
    })),
  };
}).filter(s => s.count > 0);

for (const s of sectors) for (const k of METRICS) if (s[k] != null) s[k] = +s[k].toFixed(2);
sectors.sort((a, b) => (b.d ?? -999) - (a.d ?? -999));

// ---------- 市場廣度:收盤 > 20MA 比例、52w 淨新高(還原序列,上市滿半年才計新高低) ----------
const keptOrd = new Array(files.length).fill(-1);
{ let o = 0; for (let i = 0; i < files.length; i++) if (!dropped[i]) keptOrd[i] = o++; }
const keptDates = dates.filter((_, i) => !dropped[i]);
const nK = keptDates.length;
const bAbove = new Array(nK).fill(0), bDenom = new Array(nK).fill(0);
const bNh = new Array(nK).fill(0), bNl = new Array(nK).fill(0);
const memberIds = new Set();
for (const c of categories) for (const st of c.stocks) memberIds.add(st.id);
// 等權指數:每日把成分股還原報酬簡單平均(日調整)。掛牌前 5 日無漲跌幅限制的新股不計,避免單日 +300% 拉歪平均
const ewSum = new Array(nK).fill(0), ewCnt = new Array(nK).fill(0);
for (const [id, s] of series) {
  if (!memberIds.has(id)) continue;
  const cum = s.cum, pos = s.pos;
  let sum20 = 0;
  for (let j = 0; j < cum.length; j++) {
    const ord = keptOrd[pos[j]];
    if (j >= 1 && !(s.pos[0] > 0 && j < 5)) { ewSum[ord] += cum[j] / cum[j - 1] - 1; ewCnt[ord]++; }
    sum20 += cum[j];
    if (j >= 20) sum20 -= cum[j - 20];
    if (j >= 19) { bDenom[ord]++; if (cum[j] > sum20 / 20) bAbove[ord]++; }
    if (j >= 126) {
      let mx = -Infinity, mn = Infinity;
      for (let k = Math.max(0, j - 251); k <= j; k++) { const v = cum[k]; if (v > mx) mx = v; if (v < mn) mn = v; }
      if (cum[j] >= mx) bNh[ord]++; else if (cum[j] <= mn) bNl[ord]++;
    }
  }
}
const ewChain = []; { let v = 100; for (let i = 0; i < nK; i++) { if (ewCnt[i] > 0) v *= 1 + ewSum[i] / ewCnt[i]; ewChain.push(+v.toFixed(2)); } }
// Absorption ratio(Kritzman 2010):類股日報酬相關矩陣前 k=N/5 個特徵值占總變異比例。
// 越高 = 漲跌越被少數共同因子綁住,衝擊傳得快(脆弱);不是方向訊號。類股報酬 = 成分股還原日報酬等權平均。
const AR_WIN = 120, AR_MIN_MEMBERS = 10;
function eigSym(A) { // Jacobi;A 會被改寫,回傳特徵值
  const n = A.length;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p][q] * A[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      const apq = A[p][q]; if (Math.abs(apq) < 1e-14) continue;
      const th = (A[q][q] - A[p][p]) / (2 * apq);
      const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) { const a = A[k][p], b = A[k][q]; A[k][p] = c * a - s * b; A[k][q] = s * a + c * b; }
      for (let k = 0; k < n; k++) { const a = A[p][k], b = A[q][k]; A[p][k] = c * a - s * b; A[q][k] = s * a + c * b; }
    }
  }
  return A.map((r, i) => r[i]);
}
const arSec = categories.filter(c => c.stocks.length >= AR_MIN_MEMBERS).map(c => {
  const sum = new Float64Array(nK), cnt = new Uint16Array(nK);
  for (const st of c.stocks) {
    const s = series.get(st.id); if (!s) continue;
    for (let j = 1; j < s.cum.length; j++) {
      if (s.pos[0] > 0 && j < 5) continue;
      const o = keptOrd[s.pos[j]]; sum[o] += s.cum[j] / s.cum[j - 1] - 1; cnt[o]++;
    }
  }
  return Array.from(sum, (v, i) => (cnt[i] ? v / cnt[i] : 0));
});
const arK = Math.max(1, Math.round(arSec.length / 5));
const arVal = new Array(nK).fill(null);
for (let t = Math.max(AR_WIN, nK - 250); t < nK; t++) { // 第 0 日沒有報酬;只算報表要顯示的 250 日
  const z = arSec.map(r => {
    const w = r.slice(t - AR_WIN + 1, t + 1), m = w.reduce((a, b) => a + b, 0) / AR_WIN;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / (AR_WIN - 1));
    return sd > 0 ? w.map(x => (x - m) / sd) : null;
  }).filter(Boolean);
  const n = z.length, C = z.map(() => new Float64Array(n));
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) {
    let acc = 0; for (let k = 0; k < AR_WIN; k++) acc += z[i][k] * z[j][k];
    C[i][j] = C[j][i] = acc / (AR_WIN - 1);
  }
  const ev = eigSym(C).sort((a, b) => b - a);
  arVal[t] = +(ev.slice(0, arK).reduce((a, b) => a + b, 0) / ev.reduce((a, b) => a + b, 0) * 100).toFixed(2);
}
// 加權報酬指數(含息)對齊主軸,與還原權息的等權指數同口徑;缺值 null
const trByDate = new Map();
{
  const trFile = join(ROOT, 'data', 'taiex_tr.csv');
  if (existsSync(trFile)) for (const l of readFileSync(trFile, 'utf8').split('\n').slice(1)) {
    const [d, v] = l.split(','); if (d && +v > 0) trByDate.set(d, +v);
  }
}
// 外資及陸資臺股期貨(TXF)多空未平倉淨額(口),data/foreign_tx_oi.csv;沒檔或缺日 → null,前端整段不顯示
const oiByDate = new Map();
{
  const oiFile = join(ROOT, 'data', 'foreign_tx_oi.csv');
  if (existsSync(oiFile)) for (const l of readFileSync(oiFile, 'utf8').split('\n').slice(1)) {
    const [d, , , net] = l.trim().split(','); if (d && net !== undefined && net !== '') oiByDate.set(d, +net);
  }
}
// 大盤融資維持率(民間算法:融資股票市值 / 融資金額,上市+上櫃),data/margin_ratio.csv;沒檔 → null,前端整段不顯示
const mrByDate = new Map();
{
  const f = join(ROOT, 'data', 'margin_ratio.csv');
  if (existsSync(f)) for (const l of readFileSync(f, 'utf8').split('\n').slice(1)) {
    const c = l.trim().split(','); if (c.length < 6) continue;
    const [d, tm, tl, om, ol] = [c[0], +c[1], +c[2], +c[3], +c[4]];
    if (tl > 0 && ol > 0) mrByDate.set(d, { all: +((tm + om) / (tl + ol) * 100).toFixed(1), twse: +(tm / tl * 100).toFixed(1), tpex: +(om / ol * 100).toFixed(1), final: c[5] === '1', loan: +((tl + ol) / 1e8).toFixed(1) });
  }
}
// 臺指選擇權波動率指數 VIXTWN(data/vix.csv;期交所只留 4 個月,歷史靠每日累積,有缺口)+ 加權 20 日實現波動率(年化 %)對照
const vixByDate = new Map(), rvByDate = new Map();
{
  const f = join(ROOT, 'data', 'vix.csv');
  if (existsSync(f)) for (const l of readFileSync(f, 'utf8').split('\n').slice(1)) {
    const [d, v] = l.trim().split(','); if (d && +v > 0) vixByDate.set(d, +v);
  }
  const mf = join(ROOT, 'data', 'market_index.csv');
  if (vixByDate.size && existsSync(mf)) {
    const px = readFileSync(mf, 'utf8').split('\n').slice(1).map(l => l.split(',')).filter(r => r[0] && +r[1] > 0);
    const lr = px.map((r, i) => (i ? Math.log(r[1] / px[i - 1][1]) : null));
    for (let i = 20; i < px.length; i++) {
      const w = lr.slice(i - 19, i + 1), m = w.reduce((a, b) => a + b, 0) / 20;
      rvByDate.set(px[i][0], +(Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / 19 * 252) * 100).toFixed(2));
    }
  }
}
// 月營收 YoY 廣度(data/revenue_monthly.csv):單月 YoY>0 比例、近 3 月合計 YoY>0 比例(平滑春節錯月)、3M YoY 中位數。
// 申報期限次月 10 日 → 某月的值從次月 11 日起才出現在日線軸上(階梯)
let revMonths = null;
{
  const f = join(ROOT, 'data', 'revenue_monthly.csv');
  if (existsSync(f)) {
    const byYm = new Map();
    for (const l of readFileSync(f, 'utf8').split('\n').slice(1)) {
      const [ym, id, r, ly] = l.trim().split(','); if (!ym || !id) continue;
      if (!byYm.has(ym)) byYm.set(ym, new Map());
      byYm.get(ym).set(id, [+r, ly === '' ? null : +ly]);
    }
    const yms = [...byYm.keys()].sort(), med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
    revMonths = yms.map((ym, i) => {
      const cur = byYm.get(ym), y1 = [], y3 = [];
      for (const [id, [r, ly]] of cur) {
        if (ly > 0) y1.push(r / ly - 1);
        if (i < 2) continue;
        let rs = 0, ls = 0, ok = true;
        for (const k of [0, 1, 2]) { const v = byYm.get(yms[i - k]).get(id); if (!v || !(v[1] > 0)) { ok = false; break; } rs += v[0]; ls += v[1]; }
        if (ok) y3.push(rs / ls - 1);
      }
      const pct = a => (a.length >= 500 ? +(a.filter(v => v > 0).length / a.length * 100).toFixed(1) : null);
      const [y, m] = ym.split('-').map(Number), nx = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
      return { ym, avail: `${nx}-11`, n1: y1.length, pos1: pct(y1), n3: y3.length, pos3: pct(y3), med3: y3.length >= 500 ? +(med(y3) * 100).toFixed(1) : null };
    });
  }
}
const revOn = (d, k) => { let v = null; for (const m of revMonths) if (m.avail <= d) v = m[k]; return v; };
const bCut = Math.max(0, nK - 250);
const lastK = nK - 1;
// 動能池健康度(pool_up):逐日重建動能池 = 三組 C/MinL(126/67/22 根)百分位任一 > 90%,且當日成交額 > 0.3 億
// 或 20 日均額 ≥ 1 億(同 capital_stock_api screener 的候選池);池內「收盤 ≥ MA20 且 MA20 > 5 日前」的比例。
// 回測(2025-07~2026-12):前一日 < 50% 時池內突破期望值 ≈ 0、去掉右尾為負;≥ 50% 正常。
const poolUp = new Array(nK).fill(null), poolN = new Array(nK).fill(0);
{
  const WIN = [126, 67, 22], day = Array.from({ length: nK }, () => []);
  for (const [id, s] of series) {
    if (!memberIds.has(id)) continue;
    const { cum, c, l, to, pos } = s, n = cum.length;
    let sum20 = 0, to20 = 0;
    const ma = new Array(n).fill(null);
    for (let j = 0; j < n; j++) {
      sum20 += cum[j]; to20 += to[j] || 0;
      if (j >= 20) { sum20 -= cum[j - 20]; to20 -= to[j - 20] || 0; }
      if (j >= 19) ma[j] = sum20 / 20;
      const ord = keptOrd[pos[j]];
      if (ord < bCut) continue;
      const r = WIN.map(w => {
        let mn = Infinity;
        for (let k = Math.max(0, j - w + 1); k <= j; k++) if (l[k] > 0 && c[k] > 0) mn = Math.min(mn, l[k] * cum[k] / c[k]);
        return mn < Infinity ? cum[j] / mn : null;
      });
      const ok = (to[j] || 0) > 3e7 || (j >= 19 && to20 / 20 >= 1e8);
      const up = j >= 24 && cum[j] >= ma[j] && ma[j] > ma[j - 5];
      day[ord].push({ r, ok, up });
    }
  }
  for (let o = bCut; o < nK; o++) {
    const xs = day[o], inPool = new Array(xs.length).fill(false);
    for (let w = 0; w < WIN.length; w++) {   // 百分位同 pandas rank(pct=True):並列取平均名次
      const v = xs.map((x, i) => [x.r[w], i]).filter(p => p[0] != null).sort((a, b) => a[0] - b[0]);
      for (let i = 0; i < v.length;) {
        let j = i; while (j + 1 < v.length && v[j + 1][0] === v[i][0]) j++;
        if ((i + j + 2) / 2 / v.length > 0.9) for (let q = i; q <= j; q++) inPool[v[q][1]] = true;
        i = j + 1;
      }
    }
    let nP = 0, nU = 0;
    xs.forEach((x, i) => { if (inPool[i] && x.ok) { nP++; if (x.up) nU++; } });
    poolN[o] = nP; poolUp[o] = nP ? +(nU / nP * 100).toFixed(1) : null;
  }
}
const breadth = {
  dates: keptDates.slice(bCut),
  ew: ewChain.slice(bCut),
  tr: keptDates.slice(bCut).map(d => trByDate.get(d) ?? null),
  mr: mrByDate.size ? keptDates.slice(bCut).map(d => mrByDate.get(d)?.all ?? null) : null,
  // 融資餘額(億,上市+上櫃融資金額):20 日變化是回測過的順勢指標(2008~2026,Q5−Q1 f60 +5.4%,p 0.01)
  loan: mrByDate.size ? keptDates.slice(bCut).map(d => mrByDate.get(d)?.loan ?? null) : null,
  mrLast: mrByDate.size ? (() => { const d = keptDates.slice(bCut).filter(x => mrByDate.has(x)).pop(); return d ? { date: d, ...mrByDate.get(d) } : null; })() : null,
  rev: revMonths ? { months: revMonths.slice(-25), pos3: keptDates.slice(bCut).map(d => revOn(d, 'pos3')), pos1: keptDates.slice(bCut).map(d => revOn(d, 'pos1')) } : null,
  vix: vixByDate.size ? keptDates.slice(bCut).map(d => vixByDate.get(d) ?? null) : null,
  rv20: vixByDate.size ? keptDates.slice(bCut).map(d => rvByDate.get(d) ?? null) : null,
  ar: arVal.slice(bCut), arMeta: { n: arSec.length, k: arK, win: AR_WIN },
  fnet: oiByDate.size ? keptDates.slice(bCut).map(d => oiByDate.get(d) ?? null) : null,
  above20: bAbove.slice(bCut).map((v, i) => bDenom[bCut + i] ? +(v / bDenom[bCut + i] * 100).toFixed(1) : null),
  net: bNh.slice(bCut).map((v, i) => v - bNl[bCut + i]),
  poolUp: poolUp.slice(bCut), poolN: poolN.slice(bCut),
  lastAbove: bAbove[lastK], lastDenom: bDenom[lastK], lastNh: bNh[lastK], lastNl: bNl[lastK],
};

// ---------- 大盤指數與紅綠燈(對齊 breadth.dates 主軸,讓四張趨勢圖共用 x 軸) ----------
let market = null;
const idxFile = join(ROOT, 'data', 'market_index.csv');
if (existsSync(idxFile)) {
  const irows = readFileSync(idxFile, 'utf8').split('\n').slice(1)
    .map(l => l.split(','))
    .filter(r => r[0] && r[0] <= latestDate)
    .map(r => ({ date: r[0], taiex: r[1] ? +r[1] : null, otc: r[2] ? +r[2] : null }));
  const axis = breadth.dates;
  const idxSeries = key => {
    const pts = irows.filter(r => r[key] != null);
    if (pts.length < 21) return null;
    const vals = pts.map(p => p[key]);
    const maN = n => vals.map((_, i) => i + 1 >= n ? +(vals.slice(i + 1 - n, i + 1).reduce((a, b) => a + b, 0) / n).toFixed(2) : null);
    const ma3 = maN(3), ma9 = maN(9);
    const m3 = ma3[ma3.length - 1], m9 = ma9[ma9.length - 1];
    const light = m3 > m9 ? 'green' : 'red';
    // 以日期 map 對齊主軸,缺值補 null(誠實呈現斷點,不連直線)
    const vm = new Map(pts.map((p, i) => [p.date, [vals[i], ma3[i], ma9[i]]]));
    const close = [], ma3a = [], ma9a = [];
    for (const d of axis) { const v = vm.get(d); close.push(v ? v[0] : null); ma3a.push(v ? v[1] : null); ma9a.push(v ? v[2] : null); }
    return { dates: axis, close, ma3: ma3a, ma9: ma9a, light };
  };
  const taiex = idxSeries('taiex'), otc = idxSeries('otc');
  if (taiex || otc) market = { taiex, otc };
}

const droppedDays = dates.filter((_, i) => dropped[i]); // verify.mjs report-no-dropped-days 會擋非空
const report = { date: latestDate, baseDates, market, breadth, sectors, droppedDays };
writeFileSync(join(ROOT, 'docs', 'report.json'), JSON.stringify(report), 'utf8');

// ---------- README.md ----------
const fmt = v => v == null ? '--' : v.toFixed(2);
const mdRows = sectors.map(s =>
  `| ${s.parent} | [${s.name}](https://www.cmoney.tw/forum/category/${s.code}) | ${s.count} | ${(s.turnover / 1e8).toFixed(1)} | ${fmt(s.d)} | ${fmt(s.w1)} | ${fmt(s.m1)} | ${fmt(s.m3)} | ${fmt(s.m6)} | ${fmt(s.m12)} |`
).join('\n');

writeFileSync(join(ROOT, 'README.md'), `# 台股類股漲幅報表

更新日期:**${latestDate}**(每個交易日自動更新)

👉 **互動報表**:執行 \`update_report.bat\`(會自動開啟),或直接用瀏覽器開 \`docs/index.html\`

- 子類股漲幅 = 成份股漲幅以**當日成交金額占比**加權
- 還原權息;1w = 7 日曆天前,1m/3m/6m/12m = 日曆月回推,取最近交易日
- 基準日:1w ${baseDates.w1} / 1m ${baseDates.m1} / 3m ${baseDates.m3} / 6m ${baseDates.m6} / 12m ${baseDates.m12}

| 大類 | 子類股 | 檔數 | 成交金額(億) | 當日% | 1w% | 1m% | 3m% | 6m% | 12m% |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
${mdRows}

> 資料來源:TWSE / TPEX 每日收盤行情與除權息參考價;類股分類:CMoney;題材分類:MoneyDJ 細產業
`, 'utf8');

// ---------- docs/data.js(靜態頁 docs/index.html 以 <script src=data.js> 載入,file:// 也可用) ----------
writeFileSync(join(ROOT, 'docs', 'data.js'), 'window.REPORT=' + JSON.stringify(report) + ';', 'utf8');

// ---------- docs/scanner.js(Qullamaggie 原版動能掃描) ----------
// 三組 C/MinL(126/67/22 根)全市場百分位排名,任一組 ≥ 95% 且 ADR20 > 4% 就輸出;
// 量不設門檻。前端預設再濾 Rank ≥ 97 / ADR ≥ 5 / 量 ≥ 1 億。旗形與收縮看圖判斷。
const MINL = { '6m': 126, '3m': 67, '1m': 22 };
const RANK_MIN = 0.95, ADR_MIN = 4;
const stockNames = new Map(), stockSectors = new Map();
for (const cat of categories) for (const st of cat.stocks) {
  stockNames.set(st.id, st.name);
  if (!stockSectors.has(st.id)) stockSectors.set(st.id, []);
  stockSectors.get(st.id).push(cat.name);
}
const universe = [];
for (const [id, s] of series) {
  if (!s.last || !stockSectors.has(id) || s.c.length < MINL['1m'] + 1) continue;
  const cumT = s.cum[s.cum.length - 1];
  const minL = {};
  for (const [k, n] of Object.entries(MINL)) {
    let mn = Infinity;
    for (let j = Math.max(0, s.c.length - n); j < s.c.length; j++)
      if (s.l[j] > 0 && s.c[j] > 0) mn = Math.min(mn, s.l[j] * s.cum[j] / s.c[j]);
    minL[k] = mn < Infinity ? cumT / mn : null;
  }
  universe.push({ id, s, minL, rank: {} });
}
// 百分位排名同 pandas rank(pct=True):並列取平均名次 / 有效檔數
for (const k of Object.keys(MINL)) {
  const xs = universe.filter(u => u.minL[k] != null).sort((a, b) => a.minL[k] - b.minL[k]);
  for (let i = 0; i < xs.length;) {
    let j = i;
    while (j + 1 < xs.length && xs[j + 1].minL[k] === xs[i].minL[k]) j++;
    for (let q = i; q <= j; q++) xs[q].rank[k] = (i + j + 2) / 2 / xs.length;
    i = j + 1;
  }
}
// 股期標的(scripts/fetch_futures.mjs 抓 TAIFEX):前端「只看有股期」開關用;檔案缺就全部當沒有,開關會停用
const FUT_FILE = join(ROOT, 'data', 'stock_futures.json');
const futures = existsSync(FUT_FILE) ? JSON.parse(readFileSync(FUT_FILE, 'utf8')) : null;
const futSet = new Set(Object.keys(futures?.stocks || {}));
const scanStocks = [];
for (const { id, s, rank } of universe) {
  if (!Object.values(rank).some(x => x >= RANK_MIN)) continue;
  // ADR20:近 20 日平均 (最高/最低 - 1),Qullamaggie 定義
  const hl = s.h.slice(-20).map((x, j) => x / s.l[s.l.length - Math.min(20, s.l.length) + j] - 1).filter(x => x >= 0 && x < Infinity);   // 缺 high/low 的日子剔除
  const adr = hl.length >= 10 ? hl.reduce((a, b) => a + b, 0) / hl.length * 100 : null;
  if (!(adr > ADR_MIN)) continue;
  const m = stockMetrics(id);
  let base = null;
  const spark = sparkSamples.map(idx => {
    const c = cumAt(id, idx);
    if (c == null) return null;
    if (base == null) base = c;
    return +((c / base - 1) * 100).toFixed(1);
  });
  scanStocks.push({
    id, name: stockNames.get(id), sec: stockSectors.get(id).slice(0, 2).join('・'), close: m.close,
    rank: Object.fromEntries(Object.keys(MINL).map(k => [k, rank[k] == null ? null : +(rank[k] * 100).toFixed(1)])),
    adr: +adr.toFixed(2),
    to20: +(s.to.slice(-20).reduce((a, x) => a + x, 0) / Math.min(20, s.to.length) / 1e8).toFixed(2),   // 量縮日當日額偏低,用 20 日均
    ...Object.fromEntries(METRICS.map(k => [k, m[k] == null ? null : +m[k].toFixed(2)])),
    spark,
    ...(futSet.has(id) ? { fut: 1 } : {}),
  });
}
writeFileSync(join(ROOT, 'docs', 'scanner.js'),
  'window.SCANNER=' + JSON.stringify({ date: latestDate, universe: universe.length, futUpdated: futures?.updated ?? null, futCount: futSet.size, stocks: scanStocks }) + ';', 'utf8');

// ---------- docs/trails.js(動能散點軌跡:近 130 個保留日) ----------
// m3/w1:每一點 = 那天跑報表會得到的值(成分股當天有成交才計、權重 = 當天成交金額占比、基準日同
// TARGETS 規則),所以原軸軌跡最後一點就是今天的散點。這組不用連鎖指數:它跟報表口徑差很大(2026-10-22
// PCB-材料設備 3m 連鎖 23% vs 報表 43%,報表拿今天的量加權會偏向近期爆量的贏家),頭對不上散點會讓人看不懂。
// rx/ry(RRG)反過來必須用連鎖指數:滾動 3m 報酬的 5 日差分 ≈ 最近 5 日報酬 − 三個月前剛滾出窗口的 5 日報酬,
// 轉強/轉弱會被三個月前的行情帶著走。所以照正統 RRG 在固定基期上建相對強度線
// RS = 類股連鎖指數 / 加權報酬指數(類股是還原權息,基準也要含息,否則除息季高殖利率類股平白多出超額),
// X = RS 相對自己 63 日均線的 %(再取 5 日均),Y = X 的 5 日變化 —— 均線每天只換掉 1/63,Y 幾乎只反映最近
// 5 日的相對表現。不取 5 日均的話每個類股 130 天內換象限 32 次(2026-10-22 實測),取了 17 次。
// 連鎖指數日報酬 = 兩天都有成交的成分股還原報酬,按「前一日」成交金額加權(當天的量會偏向當天的贏家)。
{
  const TRAIL_N = 130, RS_N = 63, SM_N = 5, MOM_N = 5;
  const kept = [];
  for (let i = 0; i <= T; i++) if (!dropped[i]) kept.push(i);
  const tDays = kept.slice(-TRAIL_N);
  const cDays = kept.slice(-(TRAIL_N + RS_N - 1 + SM_N - 1 + MOM_N));   // 連鎖指數多抓 warm-up,rx/ry 第一天就有值
  const off = cDays.length - tDays.length;
  const HZ = { m3: d => minusMonths(d, 3), w1: d => minusDays(d, 7) };
  const bases = tDays.map(t => Object.fromEntries(Object.entries(HZ).map(([k, f]) => [k, baseOf(t, f(dates[t]))])));
  const tr = new Map();
  const trFile = join(ROOT, 'data', 'taiex_tr.csv');
  if (existsSync(trFile)) for (const l of readFileSync(trFile, 'utf8').split('\n').slice(1)) {
    const [d, v] = l.split(',');
    if (d && +v > 0) tr.set(d, +v);
  }
  // 報酬指數晚到(MFI94U 跟 daily 不同步)就沿用最近一筆,頁面標註,別讓預設 RRG 整張空白
  const bench = cDays.map(i => { while (i >= 0 && !tr.has(dates[i])) i--; return i >= 0 ? tr.get(dates[i]) : null; });
  const benchDate = [...tr.keys()].filter(d => d <= latestDate).sort().pop() ?? null;
  if (benchDate !== latestDate) process.stderr.write(`WARNING: taiex_tr.csv 最新 ${benchDate},報表 ${latestDate} —— RRG 基準沿用舊值\n`);
  const trailSecs = {};
  for (const cat of categories) {
    const ids = cat.stocks.map(x => x.id).filter(id => series.has(id));
    const out = { m3: [], w1: [], rx: [], ry: [] };
    tDays.forEach((t, n) => {
      const acc = { m3: [0, 0], w1: [0, 0] };
      for (const id of ids) {
        const s = series.get(id), j = seqAt(s, t);
        if (j < 0 || s.pos[j] !== t) continue;
        for (const k in acc) {
          const cb = cumAt(id, bases[n][k]);
          if (cb != null) { acc[k][0] += s.to[j] * (s.cum[j] / cb - 1); acc[k][1] += s.to[j]; }
        }
      }
      for (const k in acc) out[k].push(acc[k][1] > 0 ? +(acc[k][0] / acc[k][1] * 100).toFixed(1) : null);
    });
    let lvl = 1;
    const rs = cDays.map((t, n) => {
      if (n) {
        let num = 0, den = 0;
        for (const id of ids) {
          const s = series.get(id), j = seqAt(s, t);
          if (j < 1 || s.pos[j] !== t || s.pos[j - 1] !== cDays[n - 1]) continue;
          num += s.to[j - 1] * s.cum[j] / s.cum[j - 1]; den += s.to[j - 1];
        }
        if (den > 0) lvl *= num / den;
      }
      return bench[n] ? lvl / bench[n] : null;
    });
    const rx = rs.map((v, n) => {
      if (v == null || n < RS_N - 1) return null;
      let sum = 0;
      for (let q = n - RS_N + 1; q <= n; q++) { if (rs[q] == null) return null; sum += rs[q]; }
      return (v / (sum / RS_N) - 1) * 100;
    });
    const xs = rx.map((v, n) => {
      if (n < SM_N - 1) return null;
      let sum = 0;
      for (let q = n - SM_N + 1; q <= n; q++) { if (rx[q] == null) return null; sum += rx[q]; }
      return sum / SM_N;
    });
    for (let n = off; n < cDays.length; n++) {
      const x = xs[n], xp = xs[n - MOM_N];
      out.rx.push(x == null ? null : +x.toFixed(1));
      out.ry.push(x == null || xp == null ? null : +(x - xp).toFixed(1));
    }
    trailSecs[cat.code] = out;
  }
  writeFileSync(join(ROOT, 'docs', 'trails.js'),
    'window.TRAILS=' + JSON.stringify({ date: latestDate, dates: tDays.map(t => dates[t]), benchDate, sectors: trailSecs }) + ';', 'utf8');
}

// ---------- docs/themes.js(MoneyDJ 細產業:題材標籤 + 題材熱度榜) ----------
// MoneyDJ 一檔平均屬 3.5 個細產業(鴻海 32 個),多重歸屬不能用成交金額加權 —— 同一檔會同時
// 帶動它所屬的每一類,看起來像一排題材同時發動。改用成分股漲幅「中位數」:單檔綁架不了整個
// 題材,且多重歸屬反而變成特性(一檔本來就可以同時是 AI 伺服器和機器人概念)。
// 細產業中位數只有 4 檔,太薄的類噪音大,由前端用「檔數 ≥ N」自行過濾(這裡全部輸出)。
if (existsSync(join(ROOT, 'data', 'moneydj.json'))) {
  const mdj = JSON.parse(readFileSync(join(ROOT, 'data', 'moneydj.json'), 'utf8'));
  const median = vals => {
    const a = vals.filter(v => v != null).sort((x, y) => x - y);
    if (!a.length) return null;
    const h = a.length >> 1;
    return +(a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2).toFixed(2);
  };
  const mcache = new Map();
  const met = id => {
    if (!mcache.has(id)) mcache.set(id, stockMetrics(id));
    return mcache.get(id);
  };
  const agg = (name, g, ids) => {
    const mem = [...new Set(ids)].filter(id => met(id));
    if (!mem.length) return null;
    const row = { name, g: g.replace(/類$/, ''), n: mem.length, turnover: mem.reduce((a, id) => a + (met(id).turnover || 0), 0), ids: mem };
    for (const k of METRICS) row[k] = median(mem.map(id => met(id)[k]));
    return row;
  };
  const byTurnover = (a, b) => b.turnover - a.turnover;   // 標籤依成交金額排,個股的第一個標籤就是它最主流的題材
  const themes = mdj.subs.map(s => agg(s.name, s.gname, s.stocks)).filter(Boolean).sort(byTurnover);
  // 產業層(121 類,每個只屬一個大類):成分 = 底下細產業聯集,同樣取中位數
  const indMap = new Map();
  for (const s of mdj.subs) if (s.ind) {
    if (!indMap.has(s.ind)) indMap.set(s.ind, { g: s.gname, ids: [] });
    indMap.get(s.ind).ids.push(...s.stocks);
  }
  const inds = [...indMap].map(([name, v]) => agg(name, v.g, v.ids)).filter(Boolean).sort(byTurnover);
  writeFileSync(join(ROOT, 'docs', 'themes.js'),
    'window.THEMES=' + JSON.stringify({ date: latestDate, updated: mdj.updated, list: themes, inds }) + ';', 'utf8');
  console.error(`themes: ${themes.length} 個 MoneyDJ 細產業 / ${inds.length} 個產業有成分股(來源 ${mdj.subs.length} 個,分類更新於 ${mdj.updated})`);
}

console.error(`Report built for ${latestDate}: ${sectors.length} sectors, ${scanStocks.length} scan stocks -> docs/data.js, docs/scanner.js, docs/report.json, README.md`);
