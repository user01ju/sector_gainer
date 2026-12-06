// 大盤融資維持率(民間算法)-> data/margin_ratio.csv
//   維持率 = 融資餘額市值 / 融資金額 = Σ(逐檔融資餘額張數 × 1000 × 收盤價) / 融資金額(仟元 × 1000)
//   上市:TWSE MI_MARGN(selectType=ALL,逐檔 + 彙總「融資金額」);上櫃:TPEX margin/balance(逐檔 + summary「融資金」)。
//   收盤價取本 repo data/daily/<日期>.csv(只有 4 碼代號)→ 分子不含 5~6 碼 ETF、分母是含 ETF 的官方融資金額(= 民間標準算法)。
// ⚠️ 這不是證交所對外講的「整戶擔保維持率」(整戶口徑融券多空互抵,數字會高很多);這是單純融資多方的估算,
//    只看相對高低與變化。
// ⚠️ TWSE 註明「請以『前日餘額』為準,『今日餘額』僅輔助」(各機構次日仍調帳)。所以處理日 D 的回應時:
//    寫 D 的「前日餘額」→ 前一交易日(final=1,覆蓋);D 自己的「今日餘額」→ 暫列(final=0,已有 final 不被覆蓋)。
// 檔案:date,twse_mv,twse_loan,tpex_mv,tpex_loan,final  (單位:元)
// 次要資料:任何錯誤保留舊檔、exit 0;單日失敗略過。每次一律重抓最近 RECENT 個交易日(讓暫列值被 final 取代)。
// Usage: node scripts/fetch_margin.mjs [--since YYYY-MM-DD]   (預設補 data/daily 最近 SINCE_DAYS 個交易日內缺的日子)
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'margin_ratio.csv');
const DAILY = join(ROOT, 'data', 'daily');
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0', 'Accept': 'application/json' };
const SINCE_DAYS = 270;   // 報表主軸 250 日 + 緩衝
const RECENT = 4;         // 最近幾個交易日一律重抓
const GAP_MS = 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = s => +String(s).replaceAll(',', '');
const slash = iso => iso.replaceAll('-', '/');

async function getJson(url, retries = 2) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { headers: HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i >= retries) throw e;
      await sleep(2000 * (i + 1));
    }
  }
}

const dailyDates = readdirSync(DAILY).filter(f => /^\d{4}-\d{2}-\d{2}\.csv$/.test(f)).map(f => f.slice(0, 10)).sort();
const LOOKBACK = 5;      // 當日 daily 沒有該檔(暫停交易/無成交)時,往前找最近 N 個交易日的收盤
const closeCache = new Map();
function closesOf(d) {
  if (!closeCache.has(d)) {
    const m = new Map();
    for (const l of readFileSync(join(DAILY, d + '.csv'), 'utf8').split('\n').slice(1)) {
      const c = l.split(','); if (c[0] && +c[3] > 0) m.set(c[0], +c[3]);
    }
    closeCache.set(d, m);
  }
  return closeCache.get(d);
}

function priceOf(id, d) {
  const i = dailyDates.indexOf(d);
  for (let k = i; k >= 0 && k > i - LOOKBACK; k--) { const c = closesOf(dailyDates[k]).get(id); if (c) return c; }
  return null;
}

// 回傳 { rows:[{id,prev,cur}], total:{prevLoan,curLoan,prevUnits,curUnits} };未公布回 null
async function fetchTwse(d) {
  const j = await getJson(`https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date=${d.replaceAll('-', '')}&selectType=ALL&response=json`);
  if (j.stat !== 'OK' || !j.tables?.length) return null;
  const sum = j.tables[0].data, det = j.tables.find(t => t.title?.includes('融資融券彙總'))?.data;
  const units = sum.find(r => r[0].startsWith('融資(交易單位)')), loan = sum.find(r => r[0].startsWith('融資金額'));
  if (!det?.length || !units || !loan) throw new Error('TWSE 回應格式不符');
  return {
    rows: det.map(r => ({ id: r[0], prev: num(r[5]), cur: num(r[6]) })),
    total: { prevLoan: num(loan[4]) * 1000, curLoan: num(loan[5]) * 1000, prevUnits: num(units[4]), curUnits: num(units[5]) },
  };
}
async function fetchTpex(d) {
  const j = await getJson(`https://www.tpex.org.tw/www/zh-tw/margin/balance?date=${encodeURIComponent(slash(d))}&id=&response=json`);
  const t = j.tables?.[0];
  if (!t?.data?.length) return null;
  const loan = t.summary?.find(r => r[1]?.startsWith('融資金')), units = t.summary?.find(r => r[1]?.startsWith('合計'));
  if (!loan || !units) throw new Error('TPEX 回應格式不符');
  return {
    rows: t.data.map(r => ({ id: r[0], prev: num(r[2]), cur: num(r[6]) })),
    total: { prevLoan: num(loan[2]) * 1000, curLoan: num(loan[6]) * 1000, prevUnits: num(units[2]), curUnits: num(units[6]) },
  };
}

// 某一側(prev/cur)的市值。逐檔加總張數必須等於官方合計,否則該日不採用。
// 分子只計 4 碼代號(個股 + 0050 這類 4 碼 ETF):data/daily 本來就只收 4 碼,5~6 碼 ETF(正2/反1/主動式/債券)沒價;
// 分母是官方含 ETF 的融資金額 —— 這就是民間「不含 ETF 融資股票市值 / 大盤融資餘額」的標準算法。
// 護欄:4 碼證券有餘額卻找不到收盤價的張數 > 2% 就不採用(代表 daily 缺檔或代號對不上)。
function side(resp, which, closeDate, label, date) {
  const closeFor = id => priceOf(id, closeDate);
  const units = resp.rows.reduce((a, r) => a + r[which], 0);
  const officialUnits = which === 'prev' ? resp.total.prevUnits : resp.total.curUnits;
  if (Math.abs(units - officialUnits) > Math.max(5, officialUnits * 0.0005))
    throw new Error(`${label} ${date} ${which} 逐檔加總 ${units} 張 ≠ 官方合計 ${officialUnits} 張`);
  let mv = 0, miss = 0, four = 0;
  for (const r of resp.rows) {
    if (!r[which] || !/^\d{4}$/.test(r.id)) continue;
    four += r[which];
    const c = closeFor(r.id);
    if (c) mv += r[which] * 1000 * c; else miss += r[which];
  }
  if (miss > four * 0.02) throw new Error(`${label} ${date} ${which} 4 碼證券有 ${miss}/${four} 張找不到收盤價(>2%)`);
  const loan = which === 'prev' ? resp.total.prevLoan : resp.total.curLoan;
  // NaN/0 會讓上面的比較全部為 false 而放行;不合理的維持率也別寫進檔(verify 會 FAIL 卡住整條 pipeline)
  if (!(Number.isFinite(mv) && mv > 0 && loan > 0 && four > officialUnits * 0.3)) throw new Error(`${label} ${date} ${which} 數值異常 mv=${mv} loan=${loan} four=${four}/${officialUnits}`);
  if (mv / loan < 0.9 || mv / loan > 3) throw new Error(`${label} ${date} ${which} 維持率 ${(mv / loan * 100).toFixed(1)}% 不合理`);
  return { mv: Math.round(mv), loan };
}

function readOld() {
  const m = new Map();
  if (!existsSync(OUT)) return m;
  for (const l of readFileSync(OUT, 'utf8').split('\n').slice(1)) {
    const c = l.trim().split(',');
    if (c[0] && c.length >= 6) m.set(c[0], { v: c.slice(1, 5).map(Number), final: c[5] === '1' });
  }
  return m;
}

try {
  const rows = readOld();
  const argSince = process.argv.includes('--since') ? process.argv[process.argv.indexOf('--since') + 1] : null;
  const win = argSince ? dailyDates.filter(d => d >= argSince) : dailyDates.slice(-SINCE_DAYS);
  const recent = new Set(win.slice(-RECENT));
  // 要處理的日期 D:缺列、暫列(final=0)、或最近 RECENT 日。D 的回應還會順手把前一交易日定稿。
  const prevOf = d => dailyDates[dailyDates.indexOf(d) - 1];
  const todo = win.filter(d => !rows.has(d) || !rows.get(d).final || recent.has(d) || (prevOf(d) && !rows.get(prevOf(d))?.final));
  let ok = 0, skipped = 0, failed = 0;
  console.error(`融資維持率:${todo.length} 個日期待處理(${win[0]}~${win[win.length - 1]})`);
  for (const d of todo) {
    const prevDay = dailyDates[dailyDates.indexOf(d) - 1];
    try {
      const tw = await fetchTwse(d); await sleep(GAP_MS);
      const tp = await fetchTpex(d); await sleep(GAP_MS);
      if (!tw || !tp) { skipped++; continue; }       // 尚未公布 / 休市
      const cur = [side(tw, 'cur', d, '上市', d), side(tp, 'cur', d, '上櫃', d)];
      if (!rows.get(d)?.final) rows.set(d, { v: [cur[0].mv, cur[0].loan, cur[1].mv, cur[1].loan], final: false });
      if (prevDay) {
        const pv = [side(tw, 'prev', prevDay, '上市', prevDay), side(tp, 'prev', prevDay, '上櫃', prevDay)];
        rows.set(prevDay, { v: [pv[0].mv, pv[0].loan, pv[1].mv, pv[1].loan], final: true });
      }
      ok++;
    } catch (e) {
      failed++;
      console.error(`::warning::融資維持率 ${d} 略過:${e.message}`);
    }
    if ((ok + skipped + failed) % 25 === 0) console.error(`  ... ${ok + skipped + failed}/${todo.length}`);
  }
  if (!rows.size) throw new Error('沒有任何資料列');
  const dates = [...rows.keys()].sort();
  writeFileSync(OUT, ['date,twse_mv,twse_loan,tpex_mv,tpex_loan,final', ...dates.map(d => `${d},${rows.get(d).v.join(',')},${rows.get(d).final ? 1 : 0}`)].join('\n') + '\n', 'utf8');
  const L = rows.get(dates[dates.length - 1]).v;
  console.error(`融資維持率:${dates.length} 日(${dates[0]}~${dates[dates.length - 1]});本次成功 ${ok}、未公布/休市 ${skipped}、失敗 ${failed};最新全市場 ${((L[0] + L[2]) / (L[1] + L[3]) * 100).toFixed(1)}%`);
} catch (e) {
  console.error(`::warning::融資維持率:${e.message},沿用舊的 data/margin_ratio.csv`);
}
