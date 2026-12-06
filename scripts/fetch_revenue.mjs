// 上市櫃月營收 -> data/revenue_monthly.csv (ym,id,rev,rev_ly;單位千元),給市場趨勢頁「月營收 YoY 廣度」用
//   來源:TWSE openapi t187ap05_L + TPEX mopsfin_t187ap05_O。只給最新一個完整月份(出表約次月中),
//   但每列有官方「去年當月營收」→ 直接拿來算 YoY,不用自己回推。歷史靠每月累積。
//   一次性回補:--backfill <financial_report/data/monthly_revenue 目錄> [--since YYYY-MM]
//   (每檔一個 JSON {"YYYY-MM":{"營業收入-當月營收":元}};rev_ly 取同檔 12 個月前,單位換成千元)。
// 次要資料:任何錯誤保留舊檔、exit 0。
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'revenue_monthly.csv');
const SRC = ['https://openapi.twse.com.tw/v1/opendata/t187ap05_L', 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O'];
const ID = /^\d{4}$/;   // 只收 4 碼代號(與 data/daily 一致)

const rows = new Map();   // `${ym}|${id}` -> [rev, rev_ly]
if (existsSync(OUT)) for (const l of readFileSync(OUT, 'utf8').split('\n').slice(1)) {
  const [ym, id, r, ly] = l.trim().split(','); if (ym && id) rows.set(`${ym}|${id}`, [+r, ly === '' ? null : +ly]);
}
const ymShift = (ym, k) => { const [y, m] = ym.split('-').map(Number), t = y * 12 + m - 1 + k; return `${Math.floor(t / 12)}-${String(t % 12 + 1).padStart(2, '0')}`; };
const save = () => {
  const keys = [...rows.keys()].sort();
  writeFileSync(OUT, ['ym,id,rev,rev_ly', ...keys.map(k => `${k.replace('|', ',')},${rows.get(k)[0]},${rows.get(k)[1] ?? ''}`)].join('\n') + '\n', 'utf8');
  const yms = [...new Set(keys.map(k => k.slice(0, 7)))];
  console.error(`月營收:${keys.length} 列,${yms.length} 個月(${yms[0]}~${yms[yms.length - 1]})`);
};

try {
  const bi = process.argv.indexOf('--backfill');
  if (bi > 0) {
    const dir = process.argv[bi + 1];
    const since = process.argv.includes('--since') ? process.argv[process.argv.indexOf('--since') + 1] : '2024-07';
    let n = 0;
    for (const f of readdirSync(dir).filter(f => /^\d{4}\.json$/.test(f))) {
      const id = f.slice(0, 4), j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      // ⚠️ 單位混用:_src=finmind 的列是「元」,OpenAPI 抓的列(無 _src)是「千元」且帶官方去年當月營收
      const rev = ym => { const x = j[ym], v = x?.['營業收入-當月營收']; return v > 0 ? (x._src === 'finmind' ? Math.round(v / 1000) : +v) : null; };
      for (const ym of Object.keys(j)) {
        if (!/^\d{4}-\d{2}$/.test(ym) || ym < since || rows.has(`${ym}|${id}`)) continue;   // 已有(官方)不覆蓋
        const r = rev(ym); if (r == null) continue;
        const offLy = j[ym]._src !== 'finmind' ? +j[ym]['營業收入-去年當月營收'] : null;
        rows.set(`${ym}|${id}`, [r, offLy > 0 ? offLy : rev(ymShift(ym, -12))]); n++;
      }
    }
    console.error(`月營收回補:${n} 列`);
  } else {
    let got = 0, ymSeen = new Set();
    for (const u of SRC) {
      const res = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
      if (!res.ok) throw new Error(`${u} HTTP ${res.status}`);
      const j = await res.json();
      if (!Array.isArray(j) || j.length < 300) throw new Error(`${u} 筆數異常 ${j?.length}`);
      for (const r of j) {
        const id = String(r['公司代號']).trim(), roc = String(r['資料年月']);
        if (!ID.test(id) || !/^\d{5}$/.test(roc)) continue;
        const ym = `${+roc.slice(0, 3) + 1911}-${roc.slice(3)}`;
        const rev = +r['營業收入-當月營收'], ly = +r['營業收入-去年當月營收'];
        if (!(rev >= 0)) continue;
        rows.set(`${ym}|${id}`, [rev, ly > 0 ? ly : null]); got++; ymSeen.add(ym);
      }
    }
    console.error(`月營收 OpenAPI:${got} 筆,資料年月 ${[...ymSeen].join('/')}`);
  }
  save();
} catch (e) {
  console.error(`::warning::月營收:${e.message},沿用舊的 data/revenue_monthly.csv`);
}
