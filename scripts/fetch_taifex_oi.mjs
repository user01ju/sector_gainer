// 外資及陸資「臺股期貨(TXF,大台)」多空未平倉口數 -> data/foreign_tx_oi.csv (date,long,short,net)
// 來源:期交所「三大法人-區分各期貨契約」歷史下載(Big5 CSV,免登入,單次可抓全 3 年)。
// 市場趨勢頁的「外資台指期淨未平倉」圖用。次要資料:抓失敗 / 解析異常就保留舊檔、exit 0,不擋每日報表。
// 雷:下載端點的「迄」日不可超過 view 頁的 lastDate(今天盤後未公布就是前一營業日),否則回 200 + 一段
//     alert("日期時間錯誤") 的 HTML,不是 HTTP 錯誤;所以要先讀 view 頁的 firstDate/lastDate 夾住範圍。
// Usage: node scripts/fetch_taifex_oi.mjs [--from YYYY-MM-DD]   (預設:有檔就從最後一筆往前 10 天補,沒檔從 2025-05-01)
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'foreign_tx_oi.csv');
const BASE = 'https://www.taifex.com.tw/cht/3/';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0', 'Referer': BASE + 'futContractsDateView' };
const DEFAULT_START = '2025-05-01';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const slash = iso => iso.replaceAll('-', '/');
const addDays = (iso, n) => new Date(new Date(iso + 'T00:00:00Z').getTime() + n * 86400e3).toISOString().slice(0, 10);

async function req(url, init, retries = 2) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { ...init, headers: { ...HEADERS, ...(init?.headers || {}) } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (i >= retries) throw e;
      await sleep(2000 * (i + 1));
    }
  }
}

function warnExit(msg) {
  console.error(`::warning::外資台指期未平倉:${msg},沿用舊的 data/foreign_tx_oi.csv`);
  process.exit(0);
}

function readOld() {
  const m = new Map();
  if (!existsSync(OUT)) return m;
  for (const l of readFileSync(OUT, 'utf8').split('\n').slice(1)) {
    const [d, lo, sh, net] = l.trim().split(',');
    if (d && net !== undefined) m.set(d, [+lo, +sh, +net]);
  }
  return m;
}

// CSV 欄位(2026-12 核對):0 日期 / 1 商品名稱 / 2 身份別 / ... / 9 多方未平倉口數 / 11 空方未平倉口數 / 13 多空未平倉口數淨額
function parse(buf) {
  const text = new TextDecoder('big5').decode(buf);
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',');
  if (head.length < 15 || !head[9]?.includes('未平倉') || !head[11]?.includes('未平倉') || !head[13]?.includes('未平倉'))
    throw new Error(`欄位格式不符:${lines[0].slice(0, 80)}`);
  const rows = new Map();
  for (const l of lines.slice(1)) {
    const c = l.split(',');
    if (!/^\d{4}\/\d{2}\/\d{2}$/.test(c[0]) || !c[2].includes('外資')) continue;
    const [lo, sh, net] = [+c[9], +c[11], +c[13]];
    if (![lo, sh, net].every(Number.isFinite)) throw new Error(`${c[0]} 非數字`);
    if (lo - sh !== net) throw new Error(`${c[0]} 淨額 ${net} != 多 ${lo} - 空 ${sh}`);
    rows.set(c[0].replaceAll('/', '-'), [lo, sh, net]);
  }
  return rows;
}

try {
  const view = (await req(BASE + 'futContractsDateView')).toString('utf8');
  const first = view.match(/id="firstDate"[^>]*value="(\d{4}-\d{2}-\d{2})/)?.[1];
  const last = view.match(/id="lastDate"[^>]*value="(\d{4}-\d{2}-\d{2})/)?.[1];
  if (!first || !last) throw new Error('view 頁抓不到 firstDate/lastDate');

  const old = readOld();
  const argFrom = process.argv.includes('--from') ? process.argv[process.argv.indexOf('--from') + 1] : null;
  const oldLast = [...old.keys()].sort().pop();
  let start = argFrom ?? (oldLast ? addDays(oldLast, -10) : DEFAULT_START);
  if (start < first) start = first;
  if (start > last) { console.error(`外資台指期未平倉:已是最新(${oldLast ?? '-'} / 期交所 ${last})`); process.exit(0); }

  const body = new URLSearchParams({ queryStartDate: slash(start), queryEndDate: slash(last), commodityId: 'TXF' });
  const buf = await req(BASE + 'futContractsDateDown', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  const fresh = parse(buf);
  if (!fresh.size) throw new Error(`${start}~${last} 解析不到任何外資列`);

  for (const [d, v] of fresh) old.set(d, v);
  const dates = [...old.keys()].sort();
  const csv = ['date,long,short,net', ...dates.map(d => `${d},${old.get(d).join(',')}`)].join('\n') + '\n';
  writeFileSync(OUT, csv, 'utf8');
  const d = dates[dates.length - 1];
  console.error(`外資台指期未平倉:${dates.length} 日(${dates[0]}~${d}),最新淨 ${old.get(d)[2]} 口`);
} catch (e) {
  warnExit(e.message);
}
