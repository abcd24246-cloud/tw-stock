import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isCloudMemoryConfigured,
  readCloudMemory,
  writeCloudMemory
} from './cloudStore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT_DIR, 'data', 'cache');
const WATCHLIST_FILE = path.join(ROOT_DIR, 'data', 'watchlist.json');
const POSITIONS_FILE = path.join(ROOT_DIR, 'data', 'positions.json');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function ensureDirs() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
}

function parseNum(val) {
  if (val === null || val === undefined) return null;
  const cleaned = String(val).replace(/,/g, '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '--' || cleaned === 'N/A') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function formatYMD(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return { compact: `${y}${m}${d}`, slash: `${y}/${m}/${d}`, iso: `${y}-${m}-${d}` };
}

async function readJsonCache(key, maxAgeMs = Infinity) {
  try {
    const file = path.join(CACHE_DIR, `${key}.json`);
    const stat = await fs.stat(file);
    if (Date.now() - stat.mtimeMs > maxAgeMs) return null;
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeJsonCache(key, data) {
  await ensureDirs();
  const file = path.join(CACHE_DIR, `${key}.json`);
  await fs.writeFile(file, JSON.stringify(data), 'utf8');
}

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json, text/plain, */*' },
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Fetch TWSE + TPEx institutional net buy/sell for a specific date (YYYYMMDD / YYYY/MM/DD)
async function fetchDailyInstitutional(dateObj) {
  const { compact, slash, iso } = formatYMD(dateObj);
  const dayOfWeek = dateObj.getDay();
  if (dayOfWeek === 0 || dayOfWeek === 6) return null; // Skip weekends

  const cacheKey = `inst_${compact}`;
  // Past dates (> 20 hours ago) never change; today's data refreshes every 2 hours
  const isToday = compact === formatYMD(new Date()).compact;
  const cached = await readJsonCache(cacheKey, isToday ? 2 * 3600 * 1000 : 30 * 24 * 3600 * 1000);
  if (cached) return cached.empty ? null : cached;

  const [twseRes, tpexRes] = await Promise.allSettled([
    fetchJson(`https://www.twse.com.tw/rwd/zh/fund/T86?date=${compact}&selectType=ALLBUT0999&response=json`),
    fetchJson(`https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=${slash}&id=&response=json`)
  ]);

  const records = {};
  let hasTwse = false;
  let hasTpex = false;

  if (twseRes.status === 'fulfilled' && twseRes.value?.stat === 'OK' && Array.isArray(twseRes.value.data) && twseRes.value.data.length > 0) {
    if (twseRes.value.date === compact) {
      hasTwse = true;
      for (const row of twseRes.value.data) {
        const code = String(row[0] || '').trim();
        if (!code) continue;
        const foreignShares = (parseNum(row[4]) || 0) + (parseNum(row[7]) || 0);
        const trustShares = parseNum(row[10]) || 0;
        const dealerShares = parseNum(row[11]) || 0;
        records[code] = {
          code,
          name: String(row[1] || '').trim(),
          market: 'TWSE',
          foreignLots: Math.round(foreignShares / 1000),
          trustLots: Math.round(trustShares / 1000),
          dealerLots: Math.round(dealerShares / 1000)
        };
      }
    }
  }

  const tpexTable = tpexRes.status === 'fulfilled' ? tpexRes.value?.tables?.[0] : null;
  if (tpexTable && Array.isArray(tpexTable.data) && tpexTable.data.length > 0 && tpexRes.value?.date === compact) {
    hasTpex = true;
    for (const row of tpexTable.data) {
      const code = String(row[0] || '').trim();
      if (!code || records[code]) continue;
      const foreignShares = parseNum(row[10]) || 0;
      const trustShares = parseNum(row[13]) || 0;
      const dealerShares = parseNum(row[22]) || 0;
      records[code] = {
        code,
        name: String(row[1] || '').trim(),
        market: 'TPEX',
        foreignLots: Math.round(foreignShares / 1000),
        trustLots: Math.round(trustShares / 1000),
        dealerLots: Math.round(dealerShares / 1000)
      };
    }
  }

  if (!hasTwse && !hasTpex) {
    // Only permanently cache empty holiday if date is in the past (before today)
    if (!isToday) {
      await writeJsonCache(cacheKey, { empty: true, date: iso });
    }
    return null;
  }

  const payload = { date: iso, compact, count: Object.keys(records).length, records };
  if (hasTwse && hasTpex) {
    await writeJsonCache(cacheKey, payload);
  }
  return payload;
}

// Fetch last N valid trading days of institutional data
async function getRecentInstitutionalHistory(targetDays = 6) {
  const days = [];
  const cursor = new Date();
  // If before 15:30 Taiwan time, today's institutional report might not be out yet; probe anyway!
  let attempts = 0;
  while (days.length < targetDays && attempts < 18) {
    const d = new Date(cursor);
    d.setDate(cursor.getDate() - attempts);
    attempts++;
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    const daily = await fetchDailyInstitutional(d);
    if (daily && daily.count > 100) {
      days.push(daily); // Ordered newest -> oldest!
    }
  }
  return days;
}

// Fetch all TWSE + TPEx fundamentals (Monthly Revenue YoY, Quarterly EPS, PE, Yield)
async function getAllFundamentals(forceRefresh = false) {
  const cacheKey = `fundamentals_v2_${formatYMD(new Date()).compact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 6 * 3600 * 1000);
    if (cached) return cached;
  }

  const [twsePE, twseRev, twseEps, tpexPE, tpexRev, tpexEps] = await Promise.allSettled([
    fetchJson('https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL'),
    fetchJson('https://openapi.twse.com.tw/v1/opendata/t187ap05_L'),
    fetchJson('https://openapi.twse.com.tw/v1/opendata/t187ap14_L'),
    fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis'),
    fetchJson('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O'),
    fetchJson('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap14_O')
  ]);

  const map = {};
  const ensure = (code, name, market) => {
    if (!code) return null;
    const c = String(code).trim();
    if (!map[c]) {
      map[c] = {
        code: c,
        name: name ? String(name).trim() : c,
        market,
        industry: '',
        pe: null,
        dividendYield: null,
        pb: null,
        revYoY: null,
        revMoM: null,
        revMonth: '',
        eps: null,
        epsYear: null,
        epsQuarter: null,
        epsPeriod: '',
        opMargin: null
      };
    } else if (name && map[c].name === c) {
      map[c].name = String(name).trim();
    }
    return map[c];
  };

  if (twsePE.status === 'fulfilled' && Array.isArray(twsePE.value)) {
    for (const r of twsePE.value) {
      const item = ensure(r.Code, r.Name, 'TWSE');
      if (!item) continue;
      item.pe = parseNum(r.PEratio);
      item.dividendYield = parseNum(r.DividendYield);
      item.pb = parseNum(r.PBratio);
    }
  }

  if (twseRev.status === 'fulfilled' && Array.isArray(twseRev.value)) {
    for (const r of twseRev.value) {
      const item = ensure(r['公司代號'], r['公司名稱'], 'TWSE');
      if (!item) continue;
      item.industry = r['產業別'] || item.industry;
      item.revYoY = parseNum(r['營業收入-去年同月增減(%)']);
      item.revMoM = parseNum(r['營業收入-上月比較增減(%)']);
      item.revMonth = r['資料年月'] || '';
    }
  }

  if (twseEps.status === 'fulfilled' && Array.isArray(twseEps.value)) {
    for (const r of twseEps.value) {
      const item = ensure(r['公司代號'], null, 'TWSE');
      if (!item) continue;
      item.industry = item.industry || r['產業別'] || '';
      item.eps = parseNum(r['基本每股盈餘(元)']);
      const yr = parseNum(r['年度']);
      const q = parseNum(r['季別']);
      if (yr) item.epsYear = yr;
      if (q) item.epsQuarter = q;
      if (r['年度'] && r['季別']) item.epsPeriod = `${r['年度']}Q${r['季別']}累計`;
      const rev = parseNum(r['營業收入']);
      const opInc = parseNum(r['營業利益']);
      if (rev !== null && rev > 0 && opInc !== null) {
        item.opMargin = +((opInc / rev) * 100).toFixed(2);
      }
    }
  }

  if (tpexPE.status === 'fulfilled' && Array.isArray(tpexPE.value)) {
    for (const r of tpexPE.value) {
      const item = ensure(r.SecuritiesCompanyCode, r.CompanyName, 'TPEX');
      if (!item) continue;
      item.pe = parseNum(r.PriceEarningRatio);
      item.dividendYield = parseNum(r.YieldRatio);
      item.pb = parseNum(r.PriceBookRatio);
    }
  }

  if (tpexRev.status === 'fulfilled' && Array.isArray(tpexRev.value)) {
    for (const r of tpexRev.value) {
      const item = ensure(r['公司代號'], r['公司名稱'], 'TPEX');
      if (!item) continue;
      item.industry = r['產業別'] || item.industry;
      item.revYoY = parseNum(r['營業收入-去年同月增減(%)']);
      item.revMoM = parseNum(r['營業收入-上月比較增減(%)']);
      item.revMonth = r['資料年月'] || '';
    }
  }

  if (tpexEps.status === 'fulfilled' && Array.isArray(tpexEps.value)) {
    for (const r of tpexEps.value) {
      const item = ensure(r.SecuritiesCompanyCode || r['公司代號'], null, 'TPEX');
      if (!item) continue;
      item.industry = item.industry || r['產業別'] || '';
      item.eps = parseNum(r['基本每股盈餘'] ?? r['基本每股盈餘(元)']);
      const yrRaw = r.Year || r['年度'];
      const qRaw = r['季別'];
      const yr = parseNum(yrRaw);
      const q = parseNum(qRaw);
      if (yr) item.epsYear = yr;
      if (q) item.epsQuarter = q;
      if (yrRaw && qRaw) item.epsPeriod = `${yrRaw}Q${qRaw}累計`;
      const rev = parseNum(r['營業收入']);
      const opInc = parseNum(r['營業利益']);
      if (rev !== null && rev > 0 && opInc !== null) {
        item.opMargin = +((opInc / rev) * 100).toFixed(2);
      }
    }
  }

  await writeJsonCache(cacheKey, map);
  return map;
}

// Evaluate single market index (TAIEX or OTC) with 3-consecutive-day anti-whipsaw rule & 60MA 5-day slope
function evaluateIndexTrafficLight(name, bars) {
  if (!Array.isArray(bars) || bars.length < 25) {
    return {
      name,
      light: 'yellow',
      lightLabel: '🟡 黃燈（盤整）',
      close: bars?.[bars.length - 1]?.close ?? null,
      change: 0,
      changePct: 0,
      lastDate: bars?.[bars.length - 1]?.date || '',
      ma20: null,
      ma60: null,
      ma60Slope: null,
      streakText: '資料載入中'
    };
  }

  for (let i = 0; i < bars.length; i++) {
    const avg = (n) => {
      if (i < n - 1) return null;
      let s = 0;
      for (let j = i - n + 1; j <= i; j++) s += bars[j].close;
      return +(s / n).toFixed(2);
    };
    bars[i].ma20 = avg(20);
    bars[i].ma60 = avg(60);
  }

  const n = bars.length;
  const last = bars[n - 1];
  const prev = bars[n - 2] || last;
  const change = +(last.close - prev.close).toFixed(2);
  const changePct = prev.close > 0 ? +((change / prev.close) * 100).toFixed(2) : 0;

  // 60MA slope = Today's 60MA - 5-trading-days-ago 60MA
  const ref5 = bars[n - 6];
  const ma60Slope = (last.ma60 !== null && ref5?.ma60 !== null && ref5?.ma60 !== undefined)
    ? +(last.ma60 - ref5.ma60).toFixed(2)
    : 0;

  // Count consecutive trading days above both (20MA & 60MA) or below both (20MA & 60MA)
  let aboveBothDays = 0;
  let belowBothDays = 0;
  for (let i = n - 1; i >= 0; i--) {
    const b = bars[i];
    if (b.ma20 === null || b.ma60 === null) break;
    if (b.close > b.ma20 && b.close > b.ma60) {
      if (belowBothDays > 0) break;
      aboveBothDays++;
    } else if (b.close < b.ma20 && b.close < b.ma60) {
      if (aboveBothDays > 0) break;
      belowBothDays++;
    } else {
      break;
    }
  }

  let light = 'yellow';
  let lightLabel = '🟡 黃燈（盤整）';
  let streakText = '雙均線間整理中';

  if (aboveBothDays >= 3 && ma60Slope > 0) {
    light = 'green';
    lightLabel = '🟢 綠燈（多頭）';
    streakText = `連 ${aboveBothDays} 日站穩 20/60MA 之上`;
  } else if (belowBothDays >= 3 && ma60Slope < 0) {
    light = 'red';
    lightLabel = '🔴 紅燈（空頭）';
    streakText = `連 ${belowBothDays} 日跌破 20/60MA 之下`;
  } else if (aboveBothDays > 0 && aboveBothDays < 3) {
    streakText = `站上雙均線第 ${aboveBothDays}/3 日（防誤判觀察中）`;
  } else if (belowBothDays > 0 && belowBothDays < 3) {
    streakText = `跌破雙均線第 ${belowBothDays}/3 日（防誤判觀察中）`;
  } else if (aboveBothDays >= 3 && ma60Slope <= 0) {
    streakText = `連 ${aboveBothDays} 日站上雙均線，惟 60MA 斜率尚未翻正`;
  } else if (belowBothDays >= 3 && ma60Slope >= 0) {
    streakText = `連 ${belowBothDays} 日破線，惟 60MA 斜率仍上揚支撐`;
  }

  return {
    name,
    light,
    lightLabel,
    lastDate: last.date,
    close: last.close,
    change,
    changePct,
    ma20: last.ma20,
    ma60: last.ma60,
    ma60Slope,
    aboveBothDays,
    belowBothDays,
    streakText
  };
}

// Fetch TPEx Official OTC Index (櫃買指數) daily K across last 5 months (~100 trading days)
async function fetchOtcIndexBars(forceRefresh = false) {
  const now = new Date();
  const curYM = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
  const months = [];
  for (let mOffset = 5; mOffset >= 0; mOffset--) {
    const d = new Date(now.getFullYear(), now.getMonth() - mOffset, 1);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    months.push({ ym: `${y}${m}`, queryDate: `${y}/${m}/01`, isCurrent: `${y}${m}` === curYM });
  }

  const monthResults = await Promise.all(months.map(async (m) => {
    const cKey = m.isCurrent ? `otc_inx_cur_${formatYMD(now).compact}` : `otc_inx_hist_${m.ym}`;
    const maxAge = m.isCurrent ? 45 * 60 * 1000 : 30 * 24 * 3600 * 1000;
    if (!forceRefresh) {
      const cached = await readJsonCache(cKey, maxAge);
      if (cached && Array.isArray(cached)) return cached;
    }
    try {
      const json = await fetchJson(`https://www.tpex.org.tw/www/zh-tw/indexInfo/inx?date=${m.queryDate}&response=json`, 9000);
      const rows = json?.tables?.[0]?.data;
      if (Array.isArray(rows) && rows.length > 0) {
        const parsed = rows.map(r => {
          const iso = String(r[0] || '').trim().replace(/\//g, '-');
          const close = parseNum(r[4]);
          return (iso && close !== null) ? { date: iso, close: +close.toFixed(2) } : null;
        }).filter(Boolean);
        if (parsed.length > 0) await writeJsonCache(cKey, parsed);
        return parsed;
      }
    } catch {}
    return [];
  }));

  const byDate = new Map();
  for (const arr of monthResults) {
    for (const item of arr) byDate.set(item.date, item);
  }

  // Also check TPEx OpenAPI current-month index to guarantee latest day is included
  try {
    const latestOpen = await fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_index', 7000);
    if (Array.isArray(latestOpen)) {
      for (const r of latestOpen) {
        const dStr = String(r.Date || '').trim();
        const cVal = parseNum(r.Close);
        if (dStr.length === 8 && cVal !== null) {
          const iso = `${dStr.slice(0, 4)}-${dStr.slice(4, 6)}-${dStr.slice(6, 8)}`;
          byDate.set(iso, { date: iso, close: +cVal.toFixed(2) });
        }
      }
    }
  } catch {}

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// Fetch Dual Market Traffic Lights: 台灣加權指數 (^TWII) + 櫃買指數 (OTC) + 拉積盤警戒
export async function fetchMarketWeather(forceRefresh = false) {
  const todayCompact = formatYMD(new Date()).compact;
  const cacheKey = `market_weather_v2_${todayCompact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 45 * 60 * 1000);
    if (cached) return cached;
  }

  const [taiexBars, otcBars] = await Promise.all([
    (async () => {
      const symbols = ['%5ETWII', '0050.TW'];
      for (const sym of symbols) {
        try {
          const json = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=9mo&interval=1d`, 9000);
          const r = json?.chart?.result?.[0];
          if (r && Array.isArray(r.timestamp) && r.timestamp.length >= 25) {
            const ts = r.timestamp;
            const q = r.indicators?.quote?.[0] || {};
            const adj = r.indicators?.adjclose?.[0]?.adjclose || [];
            const arr = [];
            for (let i = 0; i < ts.length; i++) {
              const rawC = q.close?.[i];
              const rawAdj = adj[i];
              const c = (rawAdj !== null && rawAdj !== undefined && Number.isFinite(Number(rawAdj)) && Number(rawAdj) > 0)
                ? Number(rawAdj)
                : rawC;
              if (c == null || !Number.isFinite(Number(c)) || Number(c) <= 0) continue;
              arr.push({
                date: formatYMD(new Date(ts[i] * 1000)).iso,
                close: +Number(c).toFixed(2)
              });
            }
            return arr;
          }
        } catch {}
      }
      return [];
    })(),
    fetchOtcIndexBars(forceRefresh)
  ]);

  const taiex = evaluateIndexTrafficLight('台灣加權指數', taiexBars);
  const otc = evaluateIndexTrafficLight('櫃買指數 (OTC)', otcBars);

  // 防拉積盤提示：加權為綠燈 但 櫃買為黃燈或紅燈
  const tsmcPullAlert = taiex.light === 'green' && (otc.light === 'yellow' || otc.light === 'red');
  const tsmcPullText = tsmcPullAlert
    ? '⚠️ 拉積盤警戒：中小型股建議縮減部位（加權綠燈但櫃買偏弱，資金僅集中大型權值股）'
    : '';

  let status = 'cloudy';
  let icon = '🟡';
  let headline = `加權 ${taiex.lightLabel} ｜ 櫃買OTC ${otc.lightLabel}`;
  let summary = `大盤 60MA斜率 ${taiex.ma60Slope > 0 ? '+' : ''}${taiex.ma60Slope ?? '--'}（${taiex.streakText}）｜ 櫃買 60MA斜率 ${otc.ma60Slope > 0 ? '+' : ''}${otc.ma60Slope ?? '--'}（${otc.streakText}）`;

  if (taiex.light === 'green' && otc.light === 'green') {
    status = 'sunny';
    icon = '🟢';
    headline = '🟢 大盤＋櫃買「雙綠燈多頭」！（大型股與中小型股同步順風）';
  } else if (taiex.light === 'red' && otc.light === 'red') {
    status = 'storm';
    icon = '🔴';
    headline = '🔴 大盤＋櫃買「雙紅燈空頭」！（連3日破雙均線且季線下彎，建議保留現金少買多看）';
  } else if (taiex.light === 'red' || otc.light === 'red') {
    status = 'storm';
    icon = '🔴';
    headline = `⚠️ 指數偏空警戒：加權 ${taiex.lightLabel} ／ 櫃買OTC ${otc.lightLabel}`;
  } else if (tsmcPullAlert) {
    status = 'cloudy';
    icon = '⚠️';
    headline = `⚠️ 拉積盤警戒：加權 🟢綠燈 但 櫃買 ${otc.lightLabel}（中小型股建議縮減部位）`;
  }

  const weather = {
    status,
    icon,
    headline,
    summary,
    tsmcPullAlert,
    tsmcPullText,
    taiex,
    otc,
    // Backward-compatible top-level aliases for TAIEX
    lastDate: taiex.lastDate || otc.lastDate,
    close: taiex.close,
    change: taiex.change,
    changePct: taiex.changePct,
    ma20: taiex.ma20,
    ma60: taiex.ma60
  };
  await writeJsonCache(cacheKey, weather);
  return weather;
}

// Fetch 1-year (~240 trading days, exceeding 150~200d warmup) daily K-line using Dividend/Split-Adjusted Prices (還原權息價 adjclose)
export async function fetchStockKlineAndSignal(code, market = 'TWSE', forceRefresh = false, opts = {}) {
  const volBreakoutMult = Number(opts.volBreakoutMult) > 0 ? Number(opts.volBreakoutMult) : 1.2;
  const volClimaxMult = Number(opts.volClimaxMult) > 0 ? Number(opts.volClimaxMult) : 3.0;
  const todayCompact = formatYMD(new Date()).compact;
  const cacheKey = `kline_v5_adj1y_${code}_${todayCompact}`;
  if (!forceRefresh && volBreakoutMult === 1.2 && volClimaxMult === 3.0) {
    const cached = await readJsonCache(cacheKey, 45 * 60 * 1000);
    if (cached) return cached;
  }

  const suffixes = market === 'TPEX' ? ['.TWO', '.TW'] : ['.TW', '.TWO'];
  let result = null;
  for (const sfx of suffixes) {
    try {
      const json = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code + sfx)}?range=1y&interval=1d`, 9000);
      const r = json?.chart?.result?.[0];
      if (r && Array.isArray(r.timestamp) && r.timestamp.length >= 5) {
        result = r;
        break;
      }
    } catch {}
  }

  if (!result) return null;

  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const adjArr = result.indicators?.adjclose?.[0]?.adjclose || [];
  const bars = [];
  let adjustedApplied = false;

  for (let i = 0; i < ts.length; i++) {
    const rawO = q.open?.[i], rawH = q.high?.[i], rawL = q.low?.[i], rawC = q.close?.[i], v = q.volume?.[i];
    if (rawO == null || rawH == null || rawL == null || rawC == null || !Number.isFinite(rawC) || rawC <= 0) continue;

    // Yahoo Finance 盤後 adjclose 空值防呆：若最新 K 棒（或任一 K 棒）adjclose 為 null / undefined / <= 0 / NaN，自動將還原係數設為 1
    const rawAdj = adjArr[i];
    let adjFactor = 1;
    if (rawAdj !== null && rawAdj !== undefined && Number.isFinite(Number(rawAdj)) && Number(rawAdj) > 0) {
      adjFactor = Number(rawAdj) / rawC;
    }
    if (!Number.isFinite(adjFactor) || adjFactor <= 0) {
      adjFactor = 1;
    }
    if (Math.abs(adjFactor - 1) > 0.0005) adjustedApplied = true;

    const dt = new Date(ts[i] * 1000);
    bars.push({
      date: formatYMD(dt).iso,
      open: +(rawO * adjFactor).toFixed(2),
      high: +(rawH * adjFactor).toFixed(2),
      low: +(rawL * adjFactor).toFixed(2),
      close: +(rawC * adjFactor).toFixed(2),
      rawClose: +rawC.toFixed(2),
      volumeLots: Math.round((v || 0) / 1000) // Convert shares to 台股「張」
    });
  }

  if (bars.length < 5) return null;

  // Compute MA5, MA10, MA20, MA60, MV5 (5日均量), Taiwan 1/3 Recursive KD(9,3,3), and MACD(12,26,9)
  let prevK = 50;
  let prevD = 50;
  let ema12 = bars[0].close;
  let ema26 = bars[0].close;
  let dea = 0;

  for (let i = 0; i < bars.length; i++) {
    const avgClose = (n) => {
      if (i < n - 1) return null;
      let s = 0;
      for (let j = i - n + 1; j <= i; j++) s += bars[j].close;
      return +(s / n).toFixed(2);
    };
    bars[i].ma5 = avgClose(5);
    bars[i].ma10 = avgClose(10);
    bars[i].ma20 = avgClose(20);
    bars[i].ma60 = avgClose(60);

    // 5日均量 MV5（單位：張 = 股 / 1000）
    if (i >= 4) {
      let vs = 0;
      for (let j = i - 4; j <= i; j++) vs += bars[j].volumeLots;
      bars[i].mv5 = Math.round(vs / 5);
    } else {
      let vs = 0;
      for (let j = 0; j <= i; j++) vs += bars[j].volumeLots;
      bars[i].mv5 = Math.round(vs / (i + 1));
    }

    // 台股券商（三竹系統）標準 1/3 遞迴 9 日 KD 公式（初始值 K=50, D=50）
    const lookStart = Math.max(0, i - 8);
    let high9 = -Infinity;
    let low9 = Infinity;
    for (let j = lookStart; j <= i; j++) {
      if (bars[j].high > high9) high9 = bars[j].high;
      if (bars[j].low < low9) low9 = bars[j].low;
    }
    const rsv = high9 > low9 ? ((bars[i].close - low9) / (high9 - low9)) * 100 : 50;
    const curK = (2 / 3) * prevK + (1 / 3) * rsv;
    const curD = (2 / 3) * prevD + (1 / 3) * curK;
    bars[i].rsv = +rsv.toFixed(1);
    bars[i].k = +curK.toFixed(1);
    bars[i].d = +curD.toFixed(1);
    prevK = curK;
    prevD = curD;

    // MACD (12, 26, 9)
    if (i === 0) {
      ema12 = bars[0].close;
      ema26 = bars[0].close;
      dea = 0;
    } else {
      ema12 = ema12 * (11 / 13) + bars[i].close * (2 / 13);
      ema26 = ema26 * (25 / 27) + bars[i].close * (2 / 27);
    }
    const dif = ema12 - ema26;
    dea = i === 0 ? dif : dea * (8 / 10) + dif * (2 / 10);
    const osc = dif - dea;
    bars[i].dif = +dif.toFixed(3);
    bars[i].macd = +dea.toFixed(3);
    bars[i].osc = +osc.toFixed(3);
  }

  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2] || last;
  const prev2 = bars[bars.length - 3] || prev;

  let sum5dVolLots = 0;
  for (let i = Math.max(0, bars.length - 5); i < bars.length; i++) {
    sum5dVolLots += bars[i].volumeLots;
  }

  // 【模組 2-4：KD ＋ MACD 動能共振邏輯】
  // MACD 多頭動能：DIF > MACD (即 OSC > 0)，或 OSC 負值連續縮腳 (osc < 0 && osc > prev.osc && prev.osc > prev2.osc)
  const macdOscShrinkingNeg = last.osc < 0 && last.osc > prev.osc && prev.osc > prev2.osc;
  const macdBullMomentum = (last.dif > last.macd) || (last.osc > 0) || macdOscShrinkingNeg;

  // KD 低檔（K < 50 或前日 K < 50 剛越過 50）黃金交叉或向上發散
  const kdGoldenCross = last.k >= last.d && prev.k < prev.d;
  const kdDivergingUp = last.k > last.d && last.k > prev.k && (last.k - last.d) >= (prev.k - prev.d) - 0.1;
  const kdInLowZone = last.k < 50 || prev.k < 50;
  const kdLowTurnUp = kdInLowZone && (kdGoldenCross || kdDivergingUp);
  const kdMacdResonance = macdBullMomentum && kdLowTurnUp;

  const kdUp = last.k >= last.d;
  const kdHighDeadCross = last.k < last.d && prev.k >= prev.d && prev.k >= 78;

  let engineStatus = 'cruising';
  let engineLabel = '⚡ 單引擎推進中';
  let engineDetail = kdUp
    ? `KD(K=${last.k} > D=${last.d})向上，MACD(${last.osc > 0 ? '紅柱' : '綠柱'})溫和`
    : `MACD(${last.osc > 0 ? '紅柱有撐' : '整理中'})，KD(K=${last.k})稍微休息`;

  if (kdMacdResonance) {
    engineStatus = 'ignited';
    engineLabel = kdGoldenCross ? '🔥 KD低檔金叉＋MACD共振' : '🔥 KD低檔發散＋MACD共振';
    engineDetail = `KD 在低檔區(K=${last.k}/D=${last.d})${kdGoldenCross ? '黃金交叉' : '向上發散'} ＋ MACD(${last.osc > 0 ? 'DIF>MACD紅柱多頭' : '綠柱連續縮腳轉強'})動能共振！`;
  } else if (kdHighDeadCross) {
    engineStatus = 'overheated_turn';
    engineLabel = '⚠️ 高檔死亡交叉降溫';
    engineDetail = `KD(K=${last.k})在 80 附近高檔轉弱，短線易震盪拉回，勿追高`;
  } else if (macdBullMomentum && kdUp && last.k < 82) {
    engineStatus = 'ignited';
    engineLabel = '🔥 多頭動能續強（KD+MACD偏多）';
    engineDetail = `MACD 多頭動能延續 ＋ KD(K=${last.k} > D=${last.d})向上推進中`;
  } else if (!kdUp && !macdBullMomentum) {
    engineStatus = 'cooling';
    engineLabel = '🧊 動能休息降溫中';
    engineDetail = `KD(K=${last.k} < D=${last.d})與 MACD 皆在修正休息，等低檔共振再切入更穩`;
  }

  const change = +(last.close - prev.close).toFixed(2);
  const changePct = prev.close > 0 ? +((change / prev.close) * 100).toFixed(2) : 0;
  const ma20 = last.ma20;
  const bias20 = ma20 ? +(((last.close - ma20) / ma20) * 100).toFixed(2) : null;
  const mv5 = last.mv5 || last.volumeLots || 0;
  const volRatio = mv5 > 0 ? +(last.volumeLots / mv5).toFixed(2) : 1;

  // 【模組 2-3：起漲線斜率方向（強制今日均線 > 5 個交易日前均線）】
  const ma20Ref5 = bars[bars.length - 6]?.ma20 ?? null;
  const ma20SlopeDiff = (ma20 !== null && ma20Ref5 !== null) ? +(ma20 - ma20Ref5).toFixed(2) : 0;
  const ma20Slope = (ma20 && ma20Ref5) ? +(((ma20 - ma20Ref5) / ma20Ref5) * 100).toFixed(2) : 0;
  const ma20Rising = ma20SlopeDiff > 0;

  // 【模組 2-6：成交量與流動性濾網（MV5 > 500張、1.2x 起漲量、3.0x 爆量出貨排除與低檔爆量警示）】
  const liquidityPass = mv5 > 500;
  const isRedOrUp = (last.close >= last.open) || (last.close > prev.close);
  const volBreakoutPass = last.volumeLots > mv5 * volBreakoutMult && isRedOrUp;
  const isVolumeClimax = mv5 > 0 && last.volumeLots > mv5 * volClimaxMult;

  const hasRange = last.high > last.low;
  const longUpperShadow = hasRange && ((last.high - last.close) / (last.high - last.low) > 0.5);
  const blackCandle = last.close < last.open;
  const excessiveBias20 = bias20 !== null && bias20 > 10;

  let climaxExcluded = false;
  let climaxExcludeReason = '';
  let climaxWarning = false;

  if (isVolumeClimax) {
    if (longUpperShadow || blackCandle || excessiveBias20) {
      climaxExcluded = true;
      const reasons = [];
      if (longUpperShadow) reasons.push('留長上影線(>振幅50%)');
      if (blackCandle) reasons.push('爆量收黑K');
      if (excessiveBias20) reasons.push(`正乖離過大(+${bias20}%)`);
      climaxExcludeReason = `爆量 ${volRatio} 倍(${last.volumeLots}張)且${reasons.join('、')}，疑似主力出貨或短線力竭`;
    } else {
      climaxWarning = true;
    }
  }

  // 【功能 B：前波低點自動停損計算（過去 20 個交易日最低價 * 0.985）】
  const recent20Bars = bars.slice(-20);
  let swingLow20 = last.low;
  let swingLow20Date = last.date;
  for (const b of recent20Bars) {
    if (b.low <= swingLow20) {
      swingLow20 = b.low;
      swingLow20Date = b.date;
    }
  }
  const swingStopLoss = +(swingLow20 * 0.985).toFixed(2);
  const stopRiskPct = last.close > 0 ? +(((last.close - swingStopLoss) / last.close) * 100).toFixed(2) : 0;
  const stopRiskHigh = stopRiskPct > 8;

  // Classify 20MA Swing Signal (一條月線波段買賣點，停損採用前波20日低點 * 0.985)
  let signalType = 'unknown';
  let signalLabel = '資料不足';
  let signalAdvice = '上市時間較短，尚無完整 20 日均線。';
  let suggestedStopLoss = swingStopLoss;

  if (ma20 !== null) {
    const crossedRecently = (prev.ma20 && prev.close <= prev.ma20 * 1.006) || (prev2.ma20 && prev2.close < prev2.ma20);

    if (climaxExcluded) {
      signalType = 'climax_out';
      signalLabel = '🚫 爆量出貨嫌疑（已剔除）';
      signalAdvice = `${climaxExcludeReason}。依風控規則自動剔除，嚴防追高套牢！`;
    } else if (last.close <= ma20) {
      signalType = 'below';
      signalLabel = '❄️ 線下觀望（未站上月線）';
      signalAdvice = `股價(${last.close})未站上月線(${ma20}，乖離 ${bias20}%)，上方有套牢賣壓。新手鐵則「線下不接刀」，若已持有且跌破前低停損(${swingStopLoss})務必出場。`;
    } else if (!ma20Rising) {
      signalType = 'flat_ma';
      signalLabel = '🟡 月線下彎反彈（防假突破）';
      signalAdvice = `雖然收盤(${last.close})在月線(${ma20})之上，但月線斜率尚未翻正（較5日前 ${ma20SlopeDiff}），屬於空頭反彈撞均線，須等月線翻揚再進場！`;
    } else if (bias20 > 10) {
      signalType = 'overheated';
      signalLabel = '⚠️ 漲太遠勿追（乖離 >10%）';
      signalAdvice = `股價高出上揚月線(${ma20})達 +${bias20}%（距前低停損風險 ${stopRiskPct}%）！離起漲點太遠追高容易套牢，建議等拉回再觀察。`;
    } else if ((crossedRecently || bias20 <= 6.8) && volBreakoutPass) {
      signalType = 'buy_a';
      signalLabel = climaxWarning ? '🔥 買點 A：低檔爆量強勢突破' : '🔥 買點 A：帶量起漲突破';
      signalAdvice = `站穩上揚月線(${ma20}，5日斜率 +${ma20SlopeDiff})且今日成交量(${last.volumeLots}張)達 5日均量(${mv5}張)的 ${volRatio} 倍收紅！前波20日低點 ${swingLow20} 元，建議停損 ${swingStopLoss} 元（風險距離 ${stopRiskPct}%）。${climaxWarning ? '⚠️ 今日爆量逾3倍，切勿於隔日開盤直接市價追高！' : ''}`;
    } else if (bias20 <= 4.5 && ma20Rising && isRedOrUp) {
      signalType = 'buy_b';
      signalLabel = '🎯 買點 B：靠近上揚月線有撐';
      signalAdvice = `月線斜率向上(+${ma20SlopeDiff})，股價離月線(${ma20})僅 +${bias20}% 且站穩收紅！前波20日低點 ${swingLow20} 元，建議停損 ${swingStopLoss} 元（風險距離 ${stopRiskPct}%）。`;
    } else {
      signalType = 'hold';
      signalLabel = '✅ 線上續抱（多頭順風）';
      signalAdvice = `穩穩站在上揚月線(${ma20})上方 +${bias20}%，屬於多頭順風行進中；前波低點防守價 ${swingStopLoss} 元（距離 ${stopRiskPct}%）。`;
    }
  }

  // Classify 60MA Mid-Term Signal (強制要求 60MA 斜率向上 > 0 且收盤站穩 60MA 之上)
  const ma60 = last.ma60;
  const bias60 = ma60 ? +(((last.close - ma60) / ma60) * 100).toFixed(2) : null;
  const ma60Ref5 = bars[bars.length - 6]?.ma60 ?? null;
  const ma60SlopeDiff = (ma60 !== null && ma60Ref5 !== null) ? +(ma60 - ma60Ref5).toFixed(2) : 0;
  const ma60Slope = (ma60 && ma60Ref5) ? +(((ma60 - ma60Ref5) / ma60Ref5) * 100).toFixed(2) : 0;
  const ma60Rising = ma60SlopeDiff > 0;

  let midSignalType = 'unknown';
  let midSignalLabel = '季線資料不足';
  let midSignalAdvice = '上市未滿一季，尚無 60 日生命線資料。';
  let midStopLoss = swingStopLoss;

  if (ma60 !== null) {
    const rawMidStop = +(ma60 * 0.975).toFixed(2);
    midStopLoss = last.close > ma60
      ? Math.min(swingStopLoss, Math.max(rawMidStop, +(last.close * 0.90).toFixed(2)))
      : swingStopLoss;

    const crossed60Recently = (prev.ma60 && prev.close <= prev.ma60 * 1.008) || (prev2.ma60 && prev2.close < prev2.ma60);
    const pullbackTo20InMidBull = ma60Rising && bias60 <= 13 && ma20 !== null && last.close > ma20 && ma20Rising && bias20 !== null && bias20 <= 4.0;

    if (climaxExcluded) {
      midSignalType = 'climax_out';
      midSignalLabel = '🚫 爆量出貨嫌疑（已剔除）';
      midSignalAdvice = climaxExcludeReason;
    } else if (last.close <= ma60) {
      midSignalType = 'below';
      midSignalLabel = '❄️ 跌破生命線（中線不買）';
      midSignalAdvice = `股價(${last.close})未站上紫色季線/生命線(${ma60})，代表過去一季平均成本套牢中，中線波段務必避開！`;
    } else if (!ma60Rising) {
      midSignalType = 'flat_ma';
      midSignalLabel = '🟡 季線尚未翻揚（防假反彈）';
      midSignalAdvice = `股價雖在季線(${ma60})上方，但季線斜率尚未向上（較5日前 ${ma60SlopeDiff}），中線須等季線正式翻揚再布局。`;
    } else if (bias60 > 18) {
      midSignalType = 'overheated';
      midSignalLabel = '⚠️ 離季線較遠（等拉回布局）';
      midSignalAdvice = `股價高出上揚季線(${ma60})達 +${bias60}%！中線已漲一大段，空手建議等拉回靠近月線或季線再上車；有貨者沒破生命線可續抱。`;
    } else if (crossed60Recently && bias60 <= 9 && isRedOrUp) {
      midSignalType = 'buy_a';
      midSignalLabel = '🐢 中線買點 A：站上上揚生命線';
      midSignalAdvice = `股價突破且季線斜率向上(+${ma60SlopeDiff})！中期趨勢轉強，建議停損 ${midStopLoss} 元。`;
    } else if ((bias60 <= 7.5 && isRedOrUp) || pullbackTo20InMidBull) {
      midSignalType = 'buy_b';
      midSignalLabel = pullbackTo20InMidBull ? '🎯 中線買點 B：季線向上回測有撐' : '🎯 中線買點 B：靠近上揚生命線';
      midSignalAdvice = `紫色生命線(${ma60}，斜率 +${ma60SlopeDiff})向上支撐中（高出季線 +${bias60}%），離防守價(${midStopLoss} 元)近，適合抱波段！`;
    } else {
      midSignalType = 'hold';
      midSignalLabel = '✅ 生命線上續抱（中線順風）';
      midSignalAdvice = `穩穩站在上揚紫色生命線(${ma60})上方 +${bias60}%，中線多頭趨勢健康！`;
    }
  }

  const payload = {
    code,
    lastDate: last.date,
    close: last.close,
    prevClose: prev.close,
    open: last.open,
    high: last.high,
    low: last.low,
    change,
    changePct,
    volumeLots: last.volumeLots,
    mv5,
    liquidityPass,
    volBreakoutPass,
    isVolumeClimax,
    climaxExcluded,
    climaxExcludeReason,
    climaxWarning,
    sum5dVolLots,
    volRatio,
    ma5: last.ma5,
    ma10: last.ma10,
    ma20,
    ma60: last.ma60,
    kdK: last.k,
    kdD: last.d,
    macdDif: last.dif,
    macdDea: last.macd,
    macdOsc: last.osc,
    macdBullMomentum,
    kdLowTurnUp,
    kdMacdResonance,
    engineStatus,
    engineLabel,
    engineDetail,
    bias20,
    ma20Slope,
    ma20SlopeDiff,
    ma20Rising,
    bias60,
    ma60Slope,
    ma60SlopeDiff,
    ma60Rising,
    signalType,
    signalLabel,
    signalAdvice,
    suggestedStopLoss,
    swingLow20,
    swingLow20Date,
    swingStopLoss,
    stopRiskPct,
    stopRiskHigh,
    isAdjusted: true,
    adjustedApplied,
    midSignalType,
    midSignalLabel,
    midSignalAdvice,
    midStopLoss,
    bars: bars.slice(-90) // Last 90 trading days (~4.5 months, dividend/split-adjusted)
  };

  if (!forceRefresh && volBreakoutMult === 1.2 && volClimaxMult === 3.0) {
    await writeJsonCache(cacheKey, payload);
  } else if (forceRefresh && volBreakoutMult === 1.2 && volClimaxMult === 3.0) {
    await writeJsonCache(cacheKey, payload);
  }
  return payload;
}

// Concurrency helper
async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  });
  await Promise.all(workers);
  return results;
}

// Memory state for fast API responses
let universeCache = null;
let lastBuildTime = 0;

export async function getWatchlist(forceFresh = false) {
  if (isCloudMemoryConfigured()) {
    const cloud = await readCloudMemory(forceFresh);
    if (cloud && Array.isArray(cloud.watchlist)) {
      return cloud.watchlist;
    }
  }
  try {
    const raw = await fs.readFile(WATCHLIST_FILE, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : ['2330', '2317', '2454'];
  } catch {
    return ['2330', '2317', '2454'];
  }
}

export async function saveWatchlist(list) {
  await ensureDirs();
  const unique = [...new Set(list.map(x => String(x).trim()).filter(Boolean))];
  await fs.writeFile(WATCHLIST_FILE, JSON.stringify(unique, null, 2), 'utf8');
  if (isCloudMemoryConfigured()) {
    await writeCloudMemory({ watchlist: unique });
  }
  return unique;
}

export async function getPositions(forceFresh = false) {
  if (isCloudMemoryConfigured()) {
    const cloud = await readCloudMemory(forceFresh);
    if (cloud && Array.isArray(cloud.positions)) {
      return cloud.positions;
    }
  }
  try {
    const raw = await fs.readFile(POSITIONS_FILE, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export async function savePositions(list) {
  await ensureDirs();
  const clean = Array.isArray(list) ? list : [];
  await fs.writeFile(POSITIONS_FILE, JSON.stringify(clean, null, 2), 'utf8');
  if (isCloudMemoryConfigured()) {
    await writeCloudMemory({ positions: clean });
  }
  return clean;
}

// Enrich a stock with Whale Lock Ratio (投信包場比例 %) and Dual-Engine Power Green flag
function enrichStockStrategyMetrics(s) {
  const k = s.kline;
  if (!k) return s;

  const todayVol = k.volumeLots || 0;
  const sum5dVol = k.sum5dVolLots || (todayVol * 5);
  s.trustTodaySharePct = todayVol > 0 && s.trustTodayLots > 0
    ? +((s.trustTodayLots / todayVol) * 100).toFixed(1)
    : 0;
  s.trust5dSharePct = sum5dVol > 0 && s.trust5dLots > 0
    ? +((s.trust5dLots / sum5dVol) * 100).toFixed(1)
    : 0;

  if (s.trustStreak >= 2 && (s.trustTodaySharePct >= 3.0 || s.trust5dSharePct >= 2.5)) {
    s.whaleLock = 'heavy';
    const pct = Math.max(s.trustTodaySharePct, s.trust5dSharePct);
    s.whaleLabel = `🐋 投信重金包場 ${pct}%`;
  } else if (s.trustStreak >= 2 && (s.trustTodaySharePct >= 1.2 || s.trust5dSharePct >= 1.2)) {
    s.whaleLock = 'mild';
    const pct = Math.max(s.trustTodaySharePct, s.trust5dSharePct);
    s.whaleLabel = `🏦 投信認養 ${pct}%`;
  } else {
    s.whaleLock = 'none';
    s.whaleLabel = '';
  }

  const isETF = /^00/.test(s.code);
  // Derive official Trailing 4-Quarter EPS from official TWSE/TPEx PE (close / PE)
  if (!isETF && s.pe !== null && s.pe > 0 && k.close > 0) {
    s.trailing4QEps = +(k.close / s.pe).toFixed(2);
  } else {
    s.trailing4QEps = null;
  }

  // 【功能 C：破底翻＋法人轉買（先判定，以便放寬均線位階至 >= 20MA * 0.97）】
  // 近 3 個交易日內任一天：盤中最低價 < 過去 20 日最低價（該日前 20 日），且當日收盤價 > 該前低，且當日外資或投信買超
  s.undercutReversal = false;
  s.undercutInfo = null;
  const bars = k.bars || [];
  const instMap = new Map((s.instDaily || []).map(d => [d.date, d]));
  if (bars.length >= 6) {
    const checkStart = Math.max(5, bars.length - 3);
    for (let idx = bars.length - 1; idx >= checkStart; idx--) {
      const b = bars[idx];
      const priorWindow = bars.slice(Math.max(0, idx - 20), idx);
      if (priorWindow.length < 5) continue;
      let prior20Low = Infinity;
      for (const pb of priorWindow) {
        if (pb.low < prior20Low) prior20Low = pb.low;
      }
      if (b.low < prior20Low && b.close > prior20Low) {
        const inst = instMap.get(b.date);
        if (inst && (inst.foreignLots > 0 || inst.trustLots > 0)) {
          s.undercutReversal = true;
          s.undercutInfo = {
            date: b.date,
            low: b.low,
            close: b.close,
            prior20Low,
            foreignLots: inst.foreignLots,
            trustLots: inst.trustLots
          };
          break;
        }
      }
    }
  }

  // 放寬「⚡ 破底翻+法人買」均線位階限制：只要收盤價 >= 20MA * 0.97（且未乖離過熱 >10%、無爆量出貨），即允許通過篩選！
  const undercutNear20MA = Boolean(
    s.undercutReversal &&
    k.ma20 !== null &&
    k.close >= +(k.ma20 * 0.97).toFixed(2) &&
    (k.bias20 === null || k.bias20 <= 10) &&
    !k.climaxExcluded
  );
  s.undercutEntryPass = undercutNear20MA;

  if (undercutNear20MA && (k.signalType === 'below' || k.signalType === 'flat_ma' || k.signalType === 'hold')) {
    k.signalType = 'undercut_buy';
    k.signalLabel = '⚡ 破底翻買點：洗盤收復前低（月線-3%內）';
    k.signalAdvice = `近3日(${s.undercutInfo.date})跌破前20日低點(${s.undercutInfo.prior20Low})後強勢收復至 ${s.undercutInfo.close} 元，且當日法人轉買！目前收盤(${k.close})位於月線(${k.ma20}) ${k.bias20 > 0 ? '+' : ''}${k.bias20}%（符合 >= 20MA×0.97 破底翻轉折區），建議停損守 ${k.swingStopLoss} 元（風險距離 ${k.stopRiskPct}%）。`;
  }

  const sig = k.signalType;
  const gate1Pass = (s.trustStreak >= 2 || s.foreignStreak >= 2)
    || (undercutNear20MA && (s.trustTodayLots > 0 || s.foreignTodayLots > 0 || s.trustStreak >= 1 || s.foreignStreak >= 1));
  const gate2Pass = isETF || s.fundamentalPass;
  const gate3Buy = (sig === 'buy_a' || sig === 'buy_b' || sig === 'undercut_buy' || undercutNear20MA) && k.liquidityPass && !k.climaxExcluded;
  s.all3GatesPass = gate1Pass && gate2Pass && gate3Buy;
  s.powerGreen = s.all3GatesPass && (k.kdMacdResonance || k.engineStatus === 'ignited' || undercutNear20MA) && !k.stopRiskHigh;

  // Mid-Term (2~6 months, 60MA Rising + Fundamental Growth + MACD Medium Trend) metrics
  const midSig = k.midSignalType;
  const undercutNear60MA = Boolean(s.undercutReversal && k.ma60 !== null && k.close >= +(k.ma60 * 0.97).toFixed(2) && !k.climaxExcluded);
  const midBuy = ((midSig === 'buy_a' || midSig === 'buy_b') || undercutNear60MA) && k.liquidityPass && !k.climaxExcluded;
  const strongGrowth = isETF
    || (s.revYoY !== null && s.revYoY >= 12)
    || (s.pe !== null && s.pe > 0 && s.pe <= 25 && (s.revYoY || 0) > 0)
    || (s.dividendYield !== null && s.dividendYield >= 3.8 && (s.revYoY || 0) > 0);
  const midMacdBull = Boolean(k.macdBullMomentum);

  s.midFundStrong = gate2Pass && strongGrowth;
  s.midTrendBull = midMacdBull && (Boolean(k.ma60Rising) || undercutNear60MA);
  s.midGreen = gate2Pass && midBuy && (gate1Pass || s.midFundStrong);
  s.midPowerGreen = s.midGreen && s.midFundStrong && s.midTrendBull;
  return s;
}

// 依據「當前台灣日期對應的法定最晚申報季別與月營收期限」計算合法最低期別（避免 45 天財報空窗期誤殺尚未公布最新季報的好股）
function getStatutoryMinReportPeriods(now = new Date()) {
  // Convert to Taiwan local date (UTC+8)
  const twNow = new Date(now.getTime() + 8 * 3600 * 1000);
  const westYear = twNow.getUTCFullYear();
  const rocYear = westYear - 1911;
  const month = twNow.getUTCMonth() + 1; // 1..12
  const day = twNow.getUTCDate();        // 1..31
  const md = month * 100 + day;

  // 台股季報法定申報截止日（含金控/OpenAPI 同步寬限緩衝）：
  // - 03/31 截止申報去年 Q4 年報（04/05 前容許去年 Q3 財報通過）
  // - 05/15 截止申報當年 Q1 季報（05/20 前容許去年 Q4 財報通過）
  // - 08/14 (金控 08/31) 截止申報當年 Q2 季報（09/02 前容許當年 Q1 財報通過）
  // - 11/14 (金控 11/29) 截止申報當年 Q3 季報（12/02 前容許當年 Q2 財報通過）
  let minEpsYear = rocYear;
  let minEpsQuarter = 3;
  if (md <= 405) {
    minEpsYear = rocYear - 1;
    minEpsQuarter = 3;
  } else if (md <= 520) {
    minEpsYear = rocYear - 1;
    minEpsQuarter = 4;
  } else if (md <= 902) {
    minEpsYear = rocYear;
    minEpsQuarter = 1;
  } else if (md <= 1202) {
    minEpsYear = rocYear;
    minEpsQuarter = 2;
  } else {
    minEpsYear = rocYear;
    minEpsQuarter = 3;
  }

  // 月營收法定每月 10 日前申報上月營收（含假日與 OpenAPI 緩衝至 15 日：15 日前容許 M-2 月，16 日起要求 M-1 月）
  const curMonthSerial = rocYear * 12 + month;
  const minRevMonthSerial = day <= 15 ? (curMonthSerial - 2) : (curMonthSerial - 1);

  return {
    minQuarterSerial: minEpsYear * 4 + minEpsQuarter,
    minRevMonthSerial
  };
}

// Shared Position Sizing helper
// 支援兩種模式（不強迫死板預設本金）：
// - mode: 'single'（預設，模式 A：直接指定單筆預算 amount，不再乘以 25%；搭配停損距離與單筆最大虧損 1.5% 折算本筆風控）
// - mode: 'account'（模式 B：依總帳戶資金 amount 分配，套用 maxPosPct=25% 單檔上限與 riskPct=1.5% 單筆風險）
export function calculateSuggestedPosition(close, stopPrice, opts = {}) {
  const mode = opts.mode === 'account' ? 'account' : 'single';
  const rawAmt = opts.amount !== undefined ? Number(opts.amount) : Number(opts.capital);
  const amount = Number.isFinite(rawAmt) && rawAmt > 0 ? rawAmt : 0;
  const riskPct = Number(opts.riskPct) > 0 ? Number(opts.riskPct) : 1.5;
  const maxPosPct = Number(opts.maxPosPct) > 0 ? Number(opts.maxPosPct) : 25;

  if (amount <= 0) {
    return {
      valid: false,
      emptyBudget: true,
      mode,
      lotsText: '請輸入預計投入金額',
      shares: 0,
      lots: 0,
      odd: 0,
      investAmt: 0,
      estLossAmt: 0,
      perShareRisk: 0,
      minFeeApplied: false,
      amount: 0,
      riskPct,
      maxPosPct
    };
  }

  const priceDiff = close - stopPrice;
  if (!close || close <= 0 || !stopPrice || stopPrice <= 0 || priceDiff <= 0) {
    return {
      valid: false,
      emptyBudget: false,
      mode,
      lotsText: '無效停損',
      shares: 0,
      lots: 0,
      odd: 0,
      investAmt: 0,
      estLossAmt: 0,
      perShareRisk: 0,
      minFeeApplied: false,
      amount,
      riskPct,
      maxPosPct
    };
  }

  // 模式 A（直接指定單筆預算）：本筆投入上限即為 amount（不乘 25%）；風控以等效 4 檔配置折算本筆最大可承受虧損 (amount * 4 * riskPct%)
  // 模式 B（依總帳戶資金分配）：單檔投入上限 = amount * maxPosPct%，單筆最大可承受虧損 = amount * riskPct%
  const maxPosBudget = mode === 'single' ? amount : (amount * (maxPosPct / 100));
  const maxLossBudget = mode === 'single' ? (amount * 4 * (riskPct / 100)) : (amount * (riskPct / 100));

  // 同時滿足 (A) 0.6% 比例稅費上限 與 (B) 最低 40 元來回手續費緩衝上限：
  // totalLoss(S) = S * priceDiff + max(close * S * 0.006, 40) <= maxLossBudget
  const sharesByPctFee = Math.floor(maxLossBudget / (priceDiff + close * 0.006));
  const sharesByMinFee = maxLossBudget > 40 ? Math.floor((maxLossBudget - 40) / priceDiff) : 0;
  const sharesByRisk = Math.max(0, Math.min(sharesByPctFee, sharesByMinFee));
  const sharesByCap = Math.floor(maxPosBudget / close);

  const shares = Math.max(0, Math.min(sharesByRisk, sharesByCap));
  const lots = Math.floor(shares / 1000);
  const odd = shares % 1000;

  const rawPctFee = close * shares * 0.006;
  const totalFee = shares > 0 ? Math.max(rawPctFee, 40) : 0;
  const minFeeApplied = shares > 0 && rawPctFee < 40;
  const feePerShare = shares > 0 ? (totalFee / shares) : Math.max(close * 0.006, 40);
  const perShareRisk = priceDiff + feePerShare;

  const investAmt = Math.round(shares * close);
  const estLossAmt = shares > 0 ? Math.round(shares * perShareRisk) : 0;

  let lotsText = '0 股 (預算不足)';
  if (shares > 0) {
    if (lots === 0) {
      lotsText = `${odd} 股`;
    } else if (odd === 0) {
      lotsText = `${lots} 張`;
    } else {
      lotsText = `${lots} 張 ${odd} 股`;
    }
  }

  return {
    valid: true,
    emptyBudget: false,
    mode,
    shares,
    lots,
    odd,
    lotsText,
    investAmt,
    estLossAmt,
    perShareRisk,
    minFeeApplied,
    cappedByPos: sharesByCap < sharesByRisk,
    amount,
    maxPosBudget,
    maxLossBudget,
    riskPct,
    maxPosPct
  };
}

// Shared Trailing-Stop (移動停利：支援 🏃短波段 與 🐢中線大波段 兩種寬度) evaluator
export function evaluatePositionTrailing(p, stock) {
  const isMid = p.horizon === 'mid';
  const cur = stock?.kline?.close ?? p.buyPrice;
  const ma20 = stock?.kline?.ma20 ?? null;
  const ma60 = stock?.kline?.ma60 ?? null;
  const guideMa = isMid ? (ma60 ?? ma20) : ma20;
  const bars = stock?.kline?.bars || [];
  const buyDate = p.buyDate || '2000-01-01';

  let peakPrice = Math.max(Number(p.buyPrice) || 0, Number(p.peakPrice) || 0, cur);
  for (const b of bars) {
    if (b.date >= buyDate && b.high > peakPrice) {
      peakPrice = b.high;
    }
  }

  const buyPrice = Number(p.buyPrice) || cur;
  const baseStop = Number(p.stopPrice) || +(buyPrice * (isMid ? 0.92 : 0.95)).toFixed(2);
  const targetPrice = Number(p.targetPrice) || +(buyPrice * (isMid ? 1.2 : 1.1)).toFixed(2);
  const peakGainPct = buyPrice > 0 ? ((peakPrice - buyPrice) / buyPrice) * 100 : 0;
  const pnlPct = buyPrice > 0 ? ((cur - buyPrice) / buyPrice) * 100 : 0;

  let trailingMode = 'none'; // 'none' | 'breakeven' | 'trailing'
  let effectiveStop = baseStop;
  let trailingNote = '';

  const trailTriggerPct = isMid ? 22 : 15;
  const breakEvenTriggerPct = isMid ? 12 : 8;
  const pullRatio = isMid ? 0.89 : 0.93; // Mid-term allows 11% wave breathing room; short-term 7%
  const lockRatio = isMid ? 0.50 : 0.55;

  if (peakGainPct >= trailTriggerPct) {
    const pullStop = +(peakPrice * pullRatio).toFixed(2);
    const lockStop = +(buyPrice + (peakPrice - buyPrice) * lockRatio).toFixed(2);
    const maFloor = (isMid && ma60) ? +(ma60 * 0.98).toFixed(2) : 0;
    const raised = Math.max(baseStop, pullStop, lockStop, maFloor <= cur ? maFloor : 0);
    if (raised > baseStop) {
      trailingMode = 'trailing';
      effectiveStop = raised;
      const lockedPct = (((effectiveStop - buyPrice) / buyPrice) * 100).toFixed(1);
      trailingNote = `🎢 ${isMid ? '中線' : ''}移動停利已啟動！最高漲到 ${peakPrice} 元，保底線自動墊高到 ${effectiveStop} 元（鎖住 +${lockedPct}% 獲利）`;
    }
  } else if (peakGainPct >= breakEvenTriggerPct) {
    const breakevenPlus = +(buyPrice * (isMid ? 1.018 : 1.012)).toFixed(2);
    if (breakevenPlus > baseStop) {
      trailingMode = 'breakeven';
      effectiveStop = breakevenPlus;
      trailingNote = `🛡️ 保本鎖利已啟動！曾漲到 ${peakPrice} 元，防守線已墊高到成本之上（${effectiveStop} 元）`;
    }
  }

  let alertType = 'safe_hold';
  if (effectiveStop > 0 && cur <= effectiveStop) {
    alertType = trailingMode !== 'none' && effectiveStop > buyPrice ? 'trailing_take_profit' : 'stop_loss';
  } else if (guideMa !== null && cur < guideMa && trailingMode === 'none') {
    alertType = 'below_ma';
  } else if (trailingMode === 'trailing') {
    alertType = 'trailing_riding';
  } else if (targetPrice > 0 && cur >= targetPrice) {
    alertType = 'target_hit';
  }

  return {
    isMid,
    cur,
    ma20,
    ma60,
    guideMa,
    peakPrice,
    peakGainPct,
    pnlPct,
    baseStop,
    effectiveStop,
    targetPrice,
    trailingMode,
    trailingNote,
    alertType
  };
}

// Build complete 3-gate + 4-strategy stock screener universe
export async function buildScreenerData(forceRefresh = false) {
  if (!forceRefresh && universeCache && Date.now() - lastBuildTime < 15 * 60 * 1000) {
    return universeCache;
  }

  const [instDays, fundamentals, watchlist, marketWeather] = await Promise.all([
    getRecentInstitutionalHistory(6),
    getAllFundamentals(forceRefresh),
    getWatchlist(),
    fetchMarketWeather(forceRefresh)
  ]);

  const latestInstDate = instDays[0]?.date || '未知';
  const allStocksMap = new Map();

  // Seed with fundamentals
  for (const [code, f] of Object.entries(fundamentals)) {
    allStocksMap.set(code, {
      ...f,
      trustStreak: 0,
      foreignStreak: 0,
      trustTodayLots: 0,
      foreignTodayLots: 0,
      trust5dLots: 0,
      foreign5dLots: 0,
      instDaily: []
    });
  }

  // Merge institutional history (newest -> oldest)
  // Collect all stock codes appearing in institutional reports (includes ETFs like 0050!)
  const codesInInst = new Set();
  for (const day of instDays) {
    for (const [code, rec] of Object.entries(day.records)) {
      codesInInst.add(code);
      if (!allStocksMap.has(code)) {
        allStocksMap.set(code, {
          code,
          name: rec.name,
          market: rec.market,
          industry: /^00/.test(code) ? 'ETF' : '',
          pe: null,
          dividendYield: null,
          pb: null,
          revYoY: null,
          revMoM: null,
          revMonth: '',
          eps: null,
          epsPeriod: '',
          trustStreak: 0,
          foreignStreak: 0,
          trustTodayLots: 0,
          foreignTodayLots: 0,
          trust5dLots: 0,
          foreign5dLots: 0,
          instDaily: []
        });
      }
    }
  }

  for (const code of codesInInst) {
    const stock = allStocksMap.get(code);
    let tStreak = 0, tCounting = true;
    let fStreak = 0, fCounting = true;
    let t5d = 0, f5d = 0;
    const dailyArr = [];

    instDays.forEach((day, idx) => {
      const rec = day.records[code];
      const tLots = rec ? rec.trustLots : 0;
      const fLots = rec ? rec.foreignLots : 0;
      if (idx === 0) {
        stock.trustTodayLots = tLots;
        stock.foreignTodayLots = fLots;
        if (rec?.name) stock.name = rec.name;
      }
      if (idx < 5) {
        t5d += tLots;
        f5d += fLots;
      }
      if (tCounting) {
        if (tLots > 0) tStreak++;
        else tCounting = false;
      }
      if (fCounting) {
        if (fLots > 0) fStreak++;
        else fCounting = false;
      }
      dailyArr.push({ date: day.date, trustLots: tLots, foreignLots: fLots });
    });

    stock.trustStreak = tStreak;
    stock.foreignStreak = fStreak;
    stock.trust5dLots = t5d;
    stock.foreign5dLots = f5d;
    stock.instDaily = dailyArr.reverse(); // oldest -> newest
  }

  // Evaluate Gate 1 (籌碼面) & Gate 2 (基本面排雷) on all 4-digit common stocks
  const candidates = [];
  const searchIndex = [];

  // 依據「當前日期對應的法定最晚申報季別與月營收期限」檢查財報時效，避免 45 天公布期內因少數公司搶先公布而誤殺合法上一季好股
  const { minQuarterSerial, minRevMonthSerial } = getStatutoryMinReportPeriods(new Date());

  for (const stock of allStocksMap.values()) {
    const isCommonStock = /^[1-9]\d{3}$/.test(stock.code);
    const isETF = /^00\d+[A-Z]?$/.test(stock.code);
    if (!isCommonStock && !isETF) continue;

    searchIndex.push({
      code: stock.code,
      name: stock.name,
      market: stock.market,
      industry: stock.industry || (isETF ? 'ETF' : '一般股票')
    });

    // 【模組 2-5：基本面獲利確認（法定申報期容錯）】
    const qSerial = (stock.epsYear && stock.epsQuarter) ? (stock.epsYear * 4 + stock.epsQuarter) : 0;
    const revStr = String(stock.revMonth || '').trim();
    let revSerial = 0;
    if (/^\d{5}$/.test(revStr)) {
      revSerial = Number(revStr.slice(0, 3)) * 12 + Number(revStr.slice(3, 5));
    } else if (/^\d{4}$/.test(revStr)) {
      revSerial = Number(revStr.slice(0, 2)) * 12 + Number(revStr.slice(2, 4));
    }

    const epsFresh = qSerial > 0 && qSerial >= minQuarterSerial;
    const revFresh = revSerial > 0 && revSerial >= minRevMonthSerial;
    stock.isFreshReport = epsFresh && revFresh;

    const trailing4QPositive = stock.pe !== null && stock.pe > 0;
    const epsOk = stock.eps !== null && stock.eps > 0 && trailing4QPositive;
    const opMarginOk = stock.opMargin === null ? /金融|銀行|保險|金控/.test(stock.industry || '') : stock.opMargin > 0;
    const revOk = stock.revYoY !== null && stock.revYoY > 0;
    const peReasonable = stock.pe === null || (stock.pe > 0 && stock.pe <= 45);

    stock.fundamentalPass = isETF ? true : (stock.isFreshReport && revOk && epsOk && opMarginOk);
    stock.peWarning = stock.pe !== null && stock.pe > 50;

    // Gate 1 score: prioritize 投信連買 (swing trader favorite!) & 外資連買
    const instScore =
      (stock.trustStreak >= 2 ? stock.trustStreak * 28 : 0) +
      (stock.foreignStreak >= 2 ? stock.foreignStreak * 18 : 0) +
      (stock.trust5dLots > 100 ? Math.min(stock.trust5dLots / 80, 40) : 0) +
      (stock.foreign5dLots > 500 ? Math.min(stock.foreign5dLots / 400, 35) : 0) +
      (stock.fundamentalPass ? 25 : 0) +
      (peReasonable ? 5 : 0);

    stock.instScore = +instScore.toFixed(1);

    if (isCommonStock && (stock.trustStreak >= 2 || stock.foreignStreak >= 3 || stock.trustTodayLots >= 80 || stock.foreignTodayLots >= 600 || watchlist.includes(stock.code))) {
      candidates.push(stock);
    } else if (watchlist.includes(stock.code)) {
      candidates.push(stock);
    }
  }

  // Pick top 110 candidates (plus ALL watchlist items) to enrich with 9-month adjusted K-line & signals!
  candidates.sort((a, b) => {
    const aw = watchlist.includes(a.code) ? 1 : 0;
    const bw = watchlist.includes(b.code) ? 1 : 0;
    if (aw !== bw) return bw - aw;
    return b.instScore - a.instScore;
  });

  const topPool = candidates.slice(0, 110);

  await mapConcurrent(topPool, 12, async (stock) => {
    const kline = await fetchStockKlineAndSignal(stock.code, stock.market, forceRefresh);
    if (kline) {
      stock.kline = kline;
    }
  });

  // 【模組 2-6：基本流動性門檻 MV5 > 500 張，並直接剔除爆量出貨嫌疑標的（自選股則保留供查詢）】
  const enrichedStocks = topPool
    .filter(s => s.kline && s.kline.liquidityPass && !s.kline.climaxExcluded)
    .concat(topPool.filter(s => s.kline && (!s.kline.liquidityPass || s.kline.climaxExcluded) && watchlist.includes(s.code)));

  // Deduplicate & compute overall 4-Strategy SOP match rank
  const seen = new Set();
  const finalStocks = [];
  for (const s of enrichedStocks) {
    if (seen.has(s.code)) continue;
    seen.add(s.code);

    enrichStockStrategyMetrics(s);
    const sig = s.kline.signalType;
    const eng = s.kline.engineStatus;
    const gate2Pass = /^00/.test(s.code) || s.fundamentalPass;

    const signalBoost = sig === 'buy_a' ? 100 : sig === 'undercut_buy' ? 92 : sig === 'buy_b' ? 85 : sig === 'hold' ? 40 : sig === 'overheated' ? 10 : -35;
    const resonanceBoost = s.kline.kdMacdResonance ? 48 : (eng === 'ignited' ? 30 : eng === 'cruising' ? 8 : -18);
    const whaleBoost = s.whaleLock === 'heavy' ? 42 : s.whaleLock === 'mild' ? 22 : 0;
    const undercutBoost = s.undercutReversal ? 32 : 0;
    const riskPenalty = s.kline.stopRiskHigh ? -18 : 8;

    s.totalRankScore = +(s.instScore + signalBoost + resonanceBoost + whaleBoost + undercutBoost + riskPenalty + (gate2Pass ? 30 : -25)).toFixed(1);
    finalStocks.push(s);
  }

  finalStocks.sort((a, b) => b.totalRankScore - a.totalRankScore);
  searchIndex.sort((a, b) => a.code.localeCompare(b.code));

  // Derive latestPriceDate from enriched stocks & TAIEX index for 【功能 D：資料日期防呆】
  let latestPriceDate = marketWeather?.taiex?.lastDate || marketWeather?.otc?.lastDate || '';
  for (const s of finalStocks) {
    if (s.kline?.lastDate && s.kline.lastDate > latestPriceDate) {
      latestPriceDate = s.kline.lastDate;
    }
  }

  universeCache = {
    updatedAt: new Date().toISOString(),
    latestPriceDate: latestPriceDate || '未知',
    latestInstDate,
    instDates: instDays.map(d => d.date),
    totalScanned: searchIndex.length,
    marketWeather,
    stocks: finalStocks,
    allStocksMap,
    searchIndex
  };
  lastBuildTime = Date.now();
  return universeCache;
}

// Fetch complete single-stock detail (works for ANY of the ~1,900 TWSE/TPEx stocks or ETFs!)
export async function getSingleStockDetail(code) {
  const universe = await buildScreenerData(false);
  const c = String(code).trim().toUpperCase();
  const base = universe.allStocksMap.get(c);
  if (!base) return null;

  if (!base.kline) {
    base.kline = await fetchStockKlineAndSignal(base.code, base.market, false);
  }
  if (!base.kline) return null;

  enrichStockStrategyMetrics(base);
  return base;
}
