// 臺指選擇權波動率指數(VIXTWN)日收盤 -> data/vix.csv (date,close)
//   來源:期交所月檔 https://www.taifex.com.tw/file/taifex/Dailydownload/vix/log2data/YYYYMMnew.txt
//   (欄位:日期 / 時間 13450000 / 指數 / 收盤前 1 分鐘平均;取第 3 欄 13:45 指數)。
// ⚠️ 伺服器只留最近 4 個月(更早的回 302 導去 HTML),所以每天抓當月 + 前 3 個月合併進 CSV 自己累積歷史。
//    更早的月份只能從 Wayback 存檔補:把存檔 URL 當參數傳入(格式相同,英文版 log2data_eng 也可)。
// 次要資料:任何錯誤保留舊檔、exit 0。
// Usage: node scripts/fetch_vix.mjs [extra-url ...]
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'vix.csv');
const TODAY = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);   // 台北日期
const BASE = 'https://www.taifex.com.tw/file/taifex/Dailydownload/vix/log2data/';

async function fetchMonth(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'manual' });
  if (res.status !== 200) return null;                       // 不存在的月份回 302
  const out = [];
  for (const l of (await res.text()).split(/\r?\n/)) {
    const m = l.match(/^(\d{4})(\d{2})(\d{2})\s+13450000\s+([\d.]+)\s+[\d.]+\s*$/);   // 只認 13:45 收盤列
    if (!m) continue;
    const v = +m[4], d = `${m[1]}-${m[2]}-${m[3]}`;
    if (!(v > 1 && v < 200) || isNaN(Date.parse(d)) || d > TODAY) throw new Error(`${url} ${l.trim()} 數值或日期不合理`);
    out.push([d, v]);
  }
  return out;
}

try {
  const rows = new Map();
  if (existsSync(OUT)) for (const l of readFileSync(OUT, 'utf8').split('\n').slice(1)) {
    const [d, v] = l.trim().split(','); if (d && +v > 0) rows.set(d, +v);
  }
  const now = new Date(Date.now() + 8 * 3600e3);              // 台北時間
  const urls = [];
  for (let k = 0; k < 4; k++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1));
    urls.push(`${BASE}${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}new.txt`);
  }
  urls.push(...process.argv.slice(2));
  let got = 0;
  for (const u of urls) {
    const m = await fetchMonth(u);
    if (!m) { console.error(`VIX:${u} 不存在,略過`); continue; }
    for (const [d, v] of m) rows.set(d, v);
    got += m.length;
  }
  if (!got) throw new Error('沒有抓到任何資料');
  const dates = [...rows.keys()].sort();
  writeFileSync(OUT, ['date,close', ...dates.map(d => `${d},${rows.get(d)}`)].join('\n') + '\n', 'utf8');
  console.error(`VIX:${dates.length} 日(${dates[0]}~${dates[dates.length - 1]}),本次讀到 ${got} 筆;最新 ${rows.get(dates[dates.length - 1])}`);
} catch (e) {
  console.error(`::warning::VIX:${e.message},沿用舊的 data/vix.csv`);
}
