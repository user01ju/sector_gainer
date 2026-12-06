// Fetch 股票期貨標的清單 (TAIFEX 股票期貨、選擇權商品標的) -> data/stock_futures.json
// 只收「是股票期貨標的」且為上市/上櫃普通股者(ETF 期貨不收;掃描池本來就沒有 ETF)。
// 掃描頁「只看有股期」開關用。標的每季調整,每天抓成本很低,順便跟著 daily 跑。
// 抓失敗或解析數量異常時保留舊檔、exit 0 —— 這是次要資料,不該擋每日報表。
// Usage: node scripts/fetch_futures.mjs
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'stock_futures.json');
const URL = 'https://www.taifex.com.tw/cht/2/stockLists';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0', 'Accept': 'text/html' };
const MIN_COUNT = 150;   // 2026-12 約 250 檔;少於這個數字視為頁面改版/抓壞,不覆蓋
const taipeiToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const strip = s => s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();

async function fetchText(url, retries = 2) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { headers: HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      if (i >= retries) throw e;
      await sleep(2000 * (i + 1));
    }
  }
}

// 欄位:商品代碼 / 標的證券 / 證券代號 / 簡稱 / 是否股期 / 是否股選 / 是否股選週 / 上市普通股 / 上櫃普通股 / 上市ETF / 上櫃ETF / ...
// 「是」的格子帶 <span class="sr-only">是股票期貨標的</span> 之類的文字,空格子是空 <td>。
function parse(html) {
  const stocks = {};
  for (const tr of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []) {
    const td = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => m[1]);
    if (td.length < 11) continue;
    const id = strip(td[2]);
    if (!/^\d{4,6}[A-Z]?$/.test(id)) continue;
    if (!td[4].includes('是股票期貨標的')) continue;
    if (!/普通股/.test(td[7] + td[8])) continue;
    stocks[id] = strip(td[3]);
  }
  return stocks;
}

let stocks;
try {
  stocks = parse(await fetchText(URL));
} catch (e) {
  console.error(`::warning::股期標的抓取失敗(${e.message}),沿用舊的 data/stock_futures.json`);
  process.exit(0);
}
const n = Object.keys(stocks).length;
if (n < MIN_COUNT) {
  console.error(`::warning::股期標的只解析到 ${n} 檔(< ${MIN_COUNT}),疑似頁面改版,沿用舊檔`);
  process.exit(0);
}
const old = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : null;
const same = old && JSON.stringify(old.stocks) === JSON.stringify(stocks);
if (same) {
  console.error(`stock futures: ${n} 檔,與既有清單相同,不改檔`);
} else {
  writeFileSync(OUT, JSON.stringify({ updated: taipeiToday(), source: URL, stocks }, null, 1) + '\n', 'utf8');
  if (old) {
    const add = Object.keys(stocks).filter(k => !(k in old.stocks)), del = Object.keys(old.stocks).filter(k => !(k in stocks));
    console.error(`stock futures: ${n} 檔 -> data/stock_futures.json(新增 ${add.join(',') || '無'};移除 ${del.join(',') || '無'})`);
  } else console.error(`stock futures: ${n} 檔 -> data/stock_futures.json`);
}
