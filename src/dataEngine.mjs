import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readCloudMemory,
  writeCloudMemory,
  readCloudNewsCache
} from './cloudStore.mjs';
import {
  roundToTaiwanTick,
  computeYuantaOrderPrices,
  calculateSuggestedPosition,
  computeStructureLevels,
  computeDynamicDefense,
  estimateNetPnl,
  computeStockGrade
} from '../public/sharedMath.mjs';
import {
  resolveStockSector,
  normalizeOfficialIndustry
} from '../public/sectorMap.mjs';

export {
  roundToTaiwanTick,
  computeYuantaOrderPrices,
  calculateSuggestedPosition,
  computeStructureLevels,
  computeDynamicDefense,
  estimateNetPnl,
  computeStockGrade
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT_DIR, 'data', 'cache');
const WATCHLIST_FILE = path.join(ROOT_DIR, 'data', 'watchlist.json');
const POSITIONS_FILE = path.join(ROOT_DIR, 'data', 'positions.json');
const CLOSED_TRADES_FILE = path.join(ROOT_DIR, 'data', 'closed_trades.json');

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function ensureDirs() {
  await fs.mkdir(CACHE_DIR, { recursive: true });
}

export function parseNum(val) {
  if (val === null || val === undefined) return null;
  const cleaned = String(val).replace(/,/g, '').trim();
  if (!cleaned || cleaned === '-' || cleaned === '--' || cleaned === 'N/A') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function formatYMD(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return { compact: `${y}${m}${d}`, slash: `${y}/${m}/${d}`, iso: `${y}-${m}-${d}` };
}

/**
 * 取得台北時間（Asia/Taipei, UTC+8）之日期與時分秒資訊
 */
export function getTaipeiNow(now = new Date()) {
  const tw = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = tw.getUTCFullYear();
  const m = String(tw.getUTCMonth() + 1).padStart(2, '0');
  const d = String(tw.getUTCDate()).padStart(2, '0');
  const hh = String(tw.getUTCHours()).padStart(2, '0');
  const mm = String(tw.getUTCMinutes()).padStart(2, '0');
  const ss = String(tw.getUTCSeconds()).padStart(2, '0');
  const dayOfWeek = tw.getUTCDay(); // 0=Sun .. 6=Sat
  const hmNum = tw.getUTCHours() * 100 + tw.getUTCMinutes();
  return {
    date: `${y}-${m}-${d}`,
    ym: `${y}-${m}`,
    compact: `${y}${m}${d}`,
    time: `${hh}:${mm}:${ss}`,
    hm: `${hh}:${mm}`,
    hmNum,
    dayOfWeek,
    isWeekday: dayOfWeek >= 1 && dayOfWeek <= 5
  };
}

/**
 * 解析民國／西元日期字串為標準 YYYY-MM-DD（支援 1151214、115/12/16、115年12月14日、20261214、2026-12-14）
 */
export function parseRocOrIsoDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = s.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  m = s.match(/^(\d{2,3})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (m) {
    const y = Number(m[1]) + 1911;
    return `${y}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  m = s.match(/^(\d{8})$/);
  if (m) {
    const yr = Number(s.slice(0, 4));
    if (yr >= 1990 && yr <= 2100) {
      return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    }
  }
  m = s.match(/^(\d{6,7})$/);
  if (m) {
    const dPart = s.slice(-2);
    const mPart = s.slice(-4, -2);
    const yPart = Number(s.slice(0, -4)) + 1911;
    if (yPart >= 1990 && yPart <= 2100 && Number(mPart) >= 1 && Number(mPart) <= 12) {
      return `${yPart}-${mPart}-${dPart}`;
    }
  }
  return null;
}

/**
 * 模糊欄位鍵名查找（防官方 OpenAPI 微調欄位名稱或尾部空白，如 "主旨 "）
 */
export function pickFuzzyField(row, candidates = []) {
  if (!row || typeof row !== 'object') return undefined;
  for (const key of candidates) {
    if (row[key] !== undefined && row[key] !== null && String(row[key]).trim() !== '') {
      return row[key];
    }
  }
  const entries = Object.entries(row);
  for (const cand of candidates) {
    const lowerCand = cand.toLowerCase();
    for (const [k, v] of entries) {
      const cleanK = k.trim().toLowerCase();
      if ((cleanK === lowerCand || cleanK.includes(lowerCand)) && v !== undefined && v !== null && String(v).trim() !== '') {
        return v;
      }
    }
  }
  return undefined;
}

export async function readJsonCache(key, maxAgeMs = Infinity) {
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

export async function writeJsonCache(key, data) {
  await ensureDirs();
  const file = path.join(CACHE_DIR, `${key}.json`);
  await fs.writeFile(file, JSON.stringify(data), 'utf8');
}

export async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json, text/plain, */*' },
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (!text || text.trim().startsWith('<')) {
      throw new Error('Non-JSON response received');
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Yahoo Finance 防擋爬蟲與限流切換請求（帶標準 User-Agent，遇 429 / 5xx / 逾時自動切換 query1/query2 並指數退避重試 1 次）
 */
let yahooPreferredHostIdx = 0;
const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];

export async function fetchYahooJson(pathAndQuery, timeoutMs = 9000) {
  const primaryHost = YAHOO_HOSTS[yahooPreferredHostIdx % 2];
  const backupHost = YAHOO_HOSTS[(yahooPreferredHostIdx + 1) % 2];
  const hosts = [primaryHost, backupHost];

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const host = hosts[attempt];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${host}${pathAndQuery}`, {
        headers: {
          'User-Agent': UA,
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7'
        },
        signal: ctrl.signal
      });
      if (res.status === 429 || res.status >= 500) {
        yahooPreferredHostIdx = (yahooPreferredHostIdx + 1) % 2;
        throw new Error(`Yahoo HTTP ${res.status}`);
      }
      if (!res.ok) {
        throw new Error(`Yahoo HTTP ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        const backoffMs = 600 + Math.floor(Math.random() * 300);
        await sleep(backoffMs);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('Yahoo Finance request failed');
}

/**
 * Yahoo Finance 批次限流控制器（併發上限 4 筆、每批間隔 350ms）
 */
export async function mapYahooBatched(items, fn, opts = {}) {
  const concurrency = Math.min(4, Math.max(1, Number(opts.concurrency) || 4));
  const batchDelayMs = opts.batchDelayMs !== undefined ? Number(opts.batchDelayMs) : 350;
  const results = new Array(items.length);

  for (let start = 0; start < items.length; start += concurrency) {
    const slice = items.slice(start, start + concurrency);
    await Promise.all(
      slice.map(async (item, offset) => {
        const idx = start + offset;
        results[idx] = await fn(item, idx);
      })
    );
    if (start + concurrency < items.length && batchDelayMs > 0) {
      await sleep(batchDelayMs);
    }
  }
  return results;
}

// 全域上市／上櫃代碼尾碼路由快取（TWSE -> .TW, TPEX -> .TWO）
const runtimeMarketMap = new Map(); // code -> { market: 'TWSE'|'TPEX', suffix: '.TW'|'.TWO', name: '', fullName: '' }

export function registerMarketCode(code, market, name = '', fullName = '') {
  if (!code) return;
  const c = String(code).trim().toUpperCase();
  if (!c) return;
  const m = market === 'TPEX' || market === 'TWO' ? 'TPEX' : 'TWSE';
  const existing = runtimeMarketMap.get(c);
  runtimeMarketMap.set(c, {
    code: c,
    market: m,
    suffix: m === 'TPEX' ? '.TWO' : '.TW',
    name: name ? String(name).trim() : (existing?.name || c),
    fullName: fullName ? String(fullName).trim() : (existing?.fullName || '')
  });
}

export async function ensureMarketMap(forceRefresh = false) {
  if (!forceRefresh && runtimeMarketMap.size >= 1500) {
    return runtimeMarketMap;
  }
  const cacheKey = `market_map_v1_${formatYMD(new Date()).compact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 24 * 3600 * 1000);
    if (cached && typeof cached === 'object') {
      for (const [c, info] of Object.entries(cached)) {
        runtimeMarketMap.set(c, info);
      }
      if (runtimeMarketMap.size >= 1000) return runtimeMarketMap;
    }
  }

  const [twseBasic, tpexBasic] = await Promise.allSettled([
    fetchJson('https://openapi.twse.com.tw/v1/opendata/t187ap03_L', 9000),
    fetchJson('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O', 9000)
  ]);

  if (twseBasic.status === 'fulfilled' && Array.isArray(twseBasic.value)) {
    for (const r of twseBasic.value) {
      const code = pickFuzzyField(r, ['公司代號', 'Code']);
      const shortName = pickFuzzyField(r, ['公司簡稱', 'Name']);
      const fullName = pickFuzzyField(r, ['公司名稱', 'CompanyName']);
      if (code) registerMarketCode(code, 'TWSE', shortName || fullName, fullName);
    }
  }

  if (tpexBasic.status === 'fulfilled' && Array.isArray(tpexBasic.value)) {
    for (const r of tpexBasic.value) {
      const code = pickFuzzyField(r, ['SecuritiesCompanyCode', '公司代號', 'Code']);
      const shortName = pickFuzzyField(r, ['CompanyAbbreviation', '公司簡稱']);
      const fullName = pickFuzzyField(r, ['CompanyName', '公司名稱']);
      if (code) registerMarketCode(code, 'TPEX', shortName || fullName, fullName);
    }
  }

  if (runtimeMarketMap.size > 0) {
    await writeJsonCache(cacheKey, Object.fromEntries(runtimeMarketMap));
  }
  return runtimeMarketMap;
}

export function getMarketRouting(code, fallbackMarket = '') {
  const c = String(code || '').trim().toUpperCase();
  const hit = runtimeMarketMap.get(c);
  if (hit) {
    return {
      market: hit.market,
      primarySuffix: hit.suffix,
      suffixes: hit.market === 'TPEX' ? ['.TWO', '.TW'] : ['.TW', '.TWO'],
      name: hit.name,
      fullName: hit.fullName
    };
  }
  const isTpex = fallbackMarket === 'TPEX' || fallbackMarket === 'TWO';
  return {
    market: isTpex ? 'TPEX' : 'TWSE',
    primarySuffix: isTpex ? '.TWO' : '.TW',
    suffixes: isTpex ? ['.TWO', '.TW'] : ['.TW', '.TWO'],
    name: c,
    fullName: ''
  };
}

export function getRuntimeMarketMap() {
  return runtimeMarketMap;
}

// Fetch TWSE + TPEx institutional net buy/sell for a specific date (YYYYMMDD / YYYY/MM/DD)
async function fetchDailyInstitutional(dateObj) {
  const { compact, slash, iso } = formatYMD(dateObj);
  const dayOfWeek = dateObj.getDay();
  if (dayOfWeek === 0 || dayOfWeek === 6) return null;

  const cacheKey = `inst_${compact}`;
  const isToday = compact === formatYMD(new Date()).compact;
  const cached = await readJsonCache(cacheKey, isToday ? 2 * 3600 * 1000 : 30 * 24 * 3600 * 1000);
  if (cached) {
    if (!cached.empty && cached.records) {
      for (const rec of Object.values(cached.records)) {
        registerMarketCode(rec.code, rec.market, rec.name);
      }
    }
    return cached.empty ? null : cached;
  }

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
        const name = String(row[1] || '').trim();
        const foreignShares = (parseNum(row[4]) || 0) + (parseNum(row[7]) || 0);
        const trustShares = parseNum(row[10]) || 0;
        const dealerShares = parseNum(row[11]) || 0;
        registerMarketCode(code, 'TWSE', name);
        records[code] = {
          code,
          name,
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
      const name = String(row[1] || '').trim();
      const foreignShares = parseNum(row[10]) || 0;
      const trustShares = parseNum(row[13]) || 0;
      const dealerShares = parseNum(row[22]) || 0;
      registerMarketCode(code, 'TPEX', name);
      records[code] = {
        code,
        name,
        market: 'TPEX',
        foreignLots: Math.round(foreignShares / 1000),
        trustLots: Math.round(trustShares / 1000),
        dealerLots: Math.round(dealerShares / 1000)
      };
    }
  }

  if (!hasTwse && !hasTpex) {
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

async function getRecentInstitutionalHistory(targetDays = 6) {
  const days = [];
  const cursor = new Date();
  let attempts = 0;
  while (days.length < targetDays && attempts < 18) {
    const d = new Date(cursor);
    d.setDate(cursor.getDate() - attempts);
    attempts++;
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    const daily = await fetchDailyInstitutional(d);
    if (daily && daily.count > 100) {
      days.push(daily);
    }
  }
  return days;
}

// Fetch all TWSE + TPEx fundamentals (Monthly Revenue YoY, Quarterly EPS, PE, Yield) + populate marketMap
async function getAllFundamentals(forceRefresh = false) {
  await ensureMarketMap(forceRefresh);
  const cacheKey = `fundamentals_v3_${formatYMD(new Date()).compact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 6 * 3600 * 1000);
    if (cached) {
      for (const item of Object.values(cached)) {
        registerMarketCode(item.code, item.market, item.name);
      }
      return cached;
    }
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
    const mm = runtimeMarketMap.get(c);
    const shortName = mm?.name && mm.name !== c ? mm.name : (name ? String(name).trim() : c);
    registerMarketCode(c, market, shortName);
    if (!map[c]) {
      map[c] = {
        code: c,
        name: shortName,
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
      map[c].name = shortName;
    }
    return map[c];
  };

  if (twsePE.status === 'fulfilled' && Array.isArray(twsePE.value)) {
    for (const r of twsePE.value) {
      const item = ensure(r.Code, r.Name, 'TWSE');
      if (!item) continue;
      if (r.Name) {
        item.name = String(r.Name).trim();
        registerMarketCode(item.code, 'TWSE', item.name);
      }
      item.pe = parseNum(r.PEratio);
      item.dividendYield = parseNum(r.DividendYield);
      item.pb = parseNum(r.PBratio);
    }
  }

  if (twseRev.status === 'fulfilled' && Array.isArray(twseRev.value)) {
    for (const r of twseRev.value) {
      const item = ensure(r['公司代號'], r['公司名稱'], 'TWSE');
      if (!item) continue;
      item.industry = normalizeOfficialIndustry(r['產業別'] || item.industry, item.code);
      item.revYoY = parseNum(r['營業收入-去年同月增減(%)']);
      item.revMoM = parseNum(r['營業收入-上月比較增減(%)']);
      item.revMonth = r['資料年月'] || '';
    }
  }

  if (twseEps.status === 'fulfilled' && Array.isArray(twseEps.value)) {
    for (const r of twseEps.value) {
      const item = ensure(r['公司代號'], null, 'TWSE');
      if (!item) continue;
      item.industry = normalizeOfficialIndustry(item.industry || r['產業別'] || '', item.code);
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
      if (r.CompanyName) {
        item.name = String(r.CompanyName).trim();
        registerMarketCode(item.code, 'TPEX', item.name);
      }
      item.pe = parseNum(r.PriceEarningRatio);
      item.dividendYield = parseNum(r.YieldRatio);
      item.pb = parseNum(r.PriceBookRatio);
    }
  }

  if (tpexRev.status === 'fulfilled' && Array.isArray(tpexRev.value)) {
    for (const r of tpexRev.value) {
      const item = ensure(r['公司代號'], r['公司名稱'], 'TPEX');
      if (!item) continue;
      item.industry = normalizeOfficialIndustry(r['產業別'] || item.industry, item.code);
      item.revYoY = parseNum(r['營業收入-去年同月增減(%)']);
      item.revMoM = parseNum(r['營業收入-上月比較增減(%)']);
      item.revMonth = r['資料年月'] || '';
    }
  }

  if (tpexEps.status === 'fulfilled' && Array.isArray(tpexEps.value)) {
    for (const r of tpexEps.value) {
      const item = ensure(r.SecuritiesCompanyCode || r['公司代號'], null, 'TPEX');
      if (!item) continue;
      item.industry = normalizeOfficialIndustry(item.industry || r['產業別'] || '', item.code);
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

/**
 * 【規格 10】處置股與全額交割股防護（8 秒 Timeout ＋ try/catch 容錯 ＋ 模糊鍵名匹配）
 */
export async function fetchRestrictedStocksMap(forceRefresh = false, customFetcher = fetchJson) {
  const todayIso = getTaipeiNow().date;
  const cacheKey = `restricted_v1_${todayIso.replace(/-/g, '')}`;
  if (!forceRefresh && customFetcher === fetchJson) {
    const cached = await readJsonCache(cacheKey, 2 * 3600 * 1000);
    if (cached) return cached;
  }

  const urls = [
    { type: 'disposal', label: 'TWSE處置股', url: 'https://openapi.twse.com.tw/v1/announcement/punish' },
    { type: 'altered', label: 'TWSE變更交易', url: 'https://openapi.twse.com.tw/v1/exchangeReport/TWT85U' },
    { type: 'disposal', label: 'TPEx處置股', url: 'https://www.tpex.org.tw/openapi/v1/tpex_disposal_information' },
    { type: 'altered', label: 'TPEx變更交易', url: 'https://www.tpex.org.tw/openapi/v1/tpex_cmode' }
  ];

  const settled = await Promise.allSettled(
    urls.map(u => customFetcher(u.url, 8000))
  );

  let anySuccess = false;
  const map = {}; // code -> { code, isDisposal, isAltered, period, reason }

  const isPeriodStillActive = (periodStr) => {
    if (!periodStr) return true;
    const parts = String(periodStr).split(/[～~\-至到]/).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const endIso = parseRocOrIsoDate(parts[parts.length - 1]);
      if (endIso && endIso < todayIso) return false;
    }
    return true;
  };

  settled.forEach((res, idx) => {
    const meta = urls[idx];
    if (res.status !== 'fulfilled' || !Array.isArray(res.value)) return;
    anySuccess = true;

    for (const row of res.value) {
      const rawCode = pickFuzzyField(row, ['Code', 'SecuritiesCompanyCode', '公司代號', '證券代號', '代號']);
      if (!rawCode) continue;
      const code = String(rawCode).trim().toUpperCase();
      if (!/^[0-9A-Z]{4,6}$/.test(code)) continue;

      const period = pickFuzzyField(row, ['DispositionPeriod', '處置起迄時間', '處置期間']) || '';
      if (meta.type === 'disposal' && !isPeriodStillActive(period)) {
        continue;
      }

      const measure = pickFuzzyField(row, ['DispositionMeasures', 'ReasonsOfDisposition', 'DispositionReasons', '處置措施', '交易方式', '變更交易']) || meta.label;
      if (!map[code]) {
        map[code] = {
          code,
          isDisposal: false,
          isAltered: false,
          period: String(period).trim(),
          reason: String(measure).trim()
        };
      }
      if (meta.type === 'disposal') map[code].isDisposal = true;
      if (meta.type === 'altered') map[code].isAltered = true;
    }
  });

  const payload = {
    verified: anySuccess,
    verifyNote: anySuccess ? '已同步證交所／櫃買中心最新處置與變更交易名單' : '處置股狀態暫無法驗證',
    updatedAt: new Date().toISOString(),
    map
  };

  if (anySuccess && customFetcher === fetchJson) {
    await writeJsonCache(cacheKey, payload);
  }
  return payload;
}

/**
 * 【規格 11】除權息預告警示（未來 5 個交易日／7 個日曆日內除權息）
 */
export async function fetchExDividendMap(forceRefresh = false, customFetcher = fetchJson) {
  const twNow = getTaipeiNow();
  const todayIso = twNow.date;
  const cacheKey = `exdiv_v1_${twNow.compact}`;
  if (!forceRefresh && customFetcher === fetchJson) {
    const cached = await readJsonCache(cacheKey, 4 * 3600 * 1000);
    if (cached) return cached;
  }

  const plus7 = new Date(Date.now() + 8 * 3600 * 1000 + 7 * 24 * 3600 * 1000);
  const maxIso = `${plus7.getUTCFullYear()}-${String(plus7.getUTCMonth() + 1).padStart(2, '0')}-${String(plus7.getUTCDate()).padStart(2, '0')}`;

  const endpoints = [
    'https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL',
    'https://openapi.twse.com.tw/v1/exchangeReport/TWT48U',
    'https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost',
    'https://www.tpex.org.tw/openapi/v1/tpex_mainboard_exright_preannounce',
    'https://www.tpex.org.tw/www/zh-tw/bulletin/prePost?response=json'
  ];

  const settled = await Promise.allSettled(endpoints.map(u => customFetcher(u, 8000)));
  let anySuccess = false;
  const map = {}; // code -> { code, date, type, cashDividend }

  const recordExDiv = (rawCode, rawDate, rawType, rawCash) => {
    if (!rawCode || !rawDate) return;
    const code = String(rawCode).trim().toUpperCase();
    const iso = parseRocOrIsoDate(rawDate);
    if (!iso) return;
    if (iso >= todayIso && iso <= maxIso) {
      if (!map[code] || iso < map[code].date) {
        map[code] = {
          code,
          date: iso,
          type: String(rawType || '除權息').trim(),
          cashDividend: parseNum(rawCash)
        };
      }
    }
  };

  for (const res of settled) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const val = res.value;
    if (Array.isArray(val)) {
      anySuccess = true;
      for (const row of val) {
        const code = pickFuzzyField(row, ['Code', 'SecuritiesCompanyCode', '股票代號', '公司代號', '代號']);
        const dt = pickFuzzyField(row, ['Date', 'ExDate', '除權息日期', '除權除息日期']);
        const tp = pickFuzzyField(row, ['Exdividend', 'Type', '除權息', '權息']);
        const cash = pickFuzzyField(row, ['CashDividend', '現金股利']);
        recordExDiv(code, dt, tp, cash);
      }
    } else if (Array.isArray(val?.tables?.[0]?.data)) {
      anySuccess = true;
      for (const row of val.tables[0].data) {
        recordExDiv(row[1], row[0], row[3], row[7]);
      }
    } else if (Array.isArray(val?.data)) {
      anySuccess = true;
      for (const row of val.data) {
        recordExDiv(row[1], row[0], row[3], row[7]);
      }
    }
  }

  const payload = {
    verified: anySuccess,
    todayIso,
    maxIso,
    map
  };
  if (anySuccess && customFetcher === fetchJson) {
    await writeJsonCache(cacheKey, payload);
  }
  return payload;
}

/**
 * 【規格 9】抓取美股隔夜三大風向指標：費城半導體 (^SOX)、那斯達克 (^IXIC)、台積電 ADR (TSM)
 */
export async function fetchUsOvernightSnapshot(forceRefresh = false) {
  const twNow = getTaipeiNow();
  const cacheKey = `us_overnight_v1_${twNow.compact}_${Math.floor(twNow.hmNum / 30)}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 20 * 60 * 1000);
    if (cached) return cached;
  }

  const targets = [
    { key: 'sox', symbol: '%5ESOX', displaySymbol: '^SOX', name: '費城半導體', crashThreshold: -2.0 },
    { key: 'ixic', symbol: '%5EIXIC', displaySymbol: '^IXIC', name: '那斯達克', crashThreshold: -2.0 },
    { key: 'tsm', symbol: 'TSM', displaySymbol: 'TSM', name: '台積電ADR', crashThreshold: -2.5 }
  ];

  const results = {};
  await Promise.all(targets.map(async (t) => {
    try {
      const json = await fetchYahooJson(`/v8/finance/chart/${t.symbol}?range=10d&interval=1d`, 8500);
      const r = json?.chart?.result?.[0];
      const ts = r?.timestamp || [];
      const closes = r?.indicators?.quote?.[0]?.close || [];
      const valid = [];
      for (let i = 0; i < ts.length; i++) {
        const c = closes[i];
        if (c !== null && c !== undefined && Number.isFinite(Number(c)) && Number(c) > 0) {
          valid.push({
            date: new Date(ts[i] * 1000).toISOString().slice(0, 10),
            close: +Number(c).toFixed(2)
          });
        }
      }
      if (valid.length >= 2) {
        const last = valid[valid.length - 1];
        const prev = valid[valid.length - 2];
        const change = +(last.close - prev.close).toFixed(2);
        const changePct = prev.close > 0 ? +(((last.close - prev.close) / prev.close) * 100).toFixed(2) : 0;
        results[t.key] = {
          symbol: t.displaySymbol,
          name: t.name,
          date: last.date,
          close: last.close,
          prevClose: prev.close,
          change,
          changePct,
          crashTriggered: changePct <= t.crashThreshold,
          threshold: t.crashThreshold
        };
      }
    } catch (err) {
      results[t.key] = {
        symbol: t.displaySymbol,
        name: t.name,
        date: '',
        close: null,
        change: 0,
        changePct: 0,
        crashTriggered: false,
        threshold: t.crashThreshold,
        error: err.message
      };
    }
  }));

  const sox = results.sox || {};
  const ixic = results.ixic || {};
  const tsm = results.tsm || {};
  const crashAlert = Boolean(sox.crashTriggered || ixic.crashTriggered || tsm.crashTriggered);
  const fmtPct = (v) => (v === null || v === undefined || Number.isNaN(v)) ? '--%' : `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}%`;

  const alertMessage = crashAlert
    ? `🚨 美股隔夜重挫（費半 ${fmtPct(sox.changePct)}、那指 ${fmtPct(ixic.changePct)}、台積ADR ${fmtPct(tsm.changePct)}）！台股 09:00 恐跳空開低，請於 08:50 前確認並撤銷「投資先生」盤中零股買進預約單！`
    : '';

  const payload = {
    updatedAt: new Date().toISOString(),
    sox,
    ixic,
    tsm,
    crashAlert,
    alertMessage
  };
  await writeJsonCache(cacheKey, payload);
  return payload;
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
      ret20Pct: null,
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

  const ref5 = bars[n - 6];
  const ma60Slope = (last.ma60 !== null && ref5?.ma60 !== null && ref5?.ma60 !== undefined)
    ? +(last.ma60 - ref5.ma60).toFixed(2)
    : 0;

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
    streakText = `防誤判觀察中（站上雙均線第 ${aboveBothDays}/3 日）`;
  } else if (belowBothDays > 0 && belowBothDays < 3) {
    streakText = `防誤判觀察中（跌破雙均線第 ${belowBothDays}/3 日）`;
  } else if (aboveBothDays >= 3 && ma60Slope <= 0) {
    streakText = `連 ${aboveBothDays} 日站上雙均線，惟 60MA 斜率尚未翻正`;
  } else if (belowBothDays >= 3 && ma60Slope >= 0) {
    streakText = `連 ${belowBothDays} 日破線，惟 60MA 斜率仍上揚支撐`;
  }

  const ref20 = bars[n - 21];
  const ret20Pct = (ref20 && ref20.close > 0)
    ? +(((last.close - ref20.close) / ref20.close) * 100).toFixed(2)
    : null;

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
    ret20Pct,
    aboveBothDays,
    belowBothDays,
    streakText
  };
}

// Fetch TPEx Official OTC Index (櫃買指數) daily K across last 6 months (~120 trading days)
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
          const iso = parseRocOrIsoDate(r[0]) || String(r[0] || '').trim().replace(/\//g, '-');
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

  try {
    const latestOpen = await fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_index', 7000);
    if (Array.isArray(latestOpen)) {
      for (const r of latestOpen) {
        const iso = parseRocOrIsoDate(r.Date);
        const cVal = parseNum(r.Close);
        if (iso && cVal !== null) {
          byDate.set(iso, { date: iso, close: +cVal.toFixed(2) });
        }
      }
    }
  } catch {}

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// Fetch Dual Market Traffic Lights: 台灣加權指數 (^TWII) + 櫃買指數 (OTC) + 拉積盤警戒 + 隔夜美股三大指標
export async function fetchMarketWeather(forceRefresh = false) {
  const todayCompact = formatYMD(new Date()).compact;
  const cacheKey = `market_weather_v4_${todayCompact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 30 * 60 * 1000);
    if (cached) return cached;
  }

  const [taiexBars, otcBars, usOvernight] = await Promise.all([
    (async () => {
      const symbols = ['%5ETWII', '0050.TW'];
      for (const sym of symbols) {
        try {
          const json = await fetchYahooJson(`/v8/finance/chart/${sym}?range=9mo&interval=1d`, 9000);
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
    fetchOtcIndexBars(forceRefresh),
    fetchUsOvernightSnapshot(forceRefresh)
  ]);

  const taiex = evaluateIndexTrafficLight('台灣加權指數', taiexBars);
  const otc = evaluateIndexTrafficLight('櫃買指數 (OTC)', otcBars);

  const tsmcPullAlert = taiex.light === 'green' && (otc.light === 'yellow' || otc.light === 'red');
  const tsmcPullText = tsmcPullAlert
    ? '⚠️ 拉積盤警戒：中小型股建議縮減部位'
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
    headline = `⚠️ 拉積盤警戒：中小型股建議縮減部位（加權 🟢綠燈 但 櫃買 ${otc.lightLabel}）`;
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
    usOvernight,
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

/**
 * 計算共用 K 線技術指標（均線、台灣三竹 1/3 遞迴 KD、MACD、前低停損、R1/R2/S1/S2 結構支撐壓力與費波那契）
 */
export function computeIndicatorsOnBars(bars, code, isTaiwan = true, opts = {}) {
  const volBreakoutMult = Number(opts.volBreakoutMult) > 0 ? Number(opts.volBreakoutMult) : 1.2;
  const volClimaxMult = Number(opts.volClimaxMult) > 0 ? Number(opts.volClimaxMult) : 3.0;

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

    if (i >= 4) {
      let vs = 0;
      for (let j = i - 4; j <= i; j++) vs += bars[j].volumeLots;
      bars[i].mv5 = Math.round(vs / 5);
    } else {
      let vs = 0;
      for (let j = 0; j <= i; j++) vs += bars[j].volumeLots;
      bars[i].mv5 = Math.round(vs / (i + 1));
    }

    // 台灣三竹標準 1/3 遞迴 9 日 KD 公式（初始值 K=50, D=50）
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

  const macdOscShrinkingNeg = last.osc < 0 && last.osc > prev.osc && prev.osc > prev2.osc;
  const macdBullMomentum = (last.dif > last.macd) || (last.osc > 0) || macdOscShrinkingNeg;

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

  const ma20Ref5 = bars[bars.length - 6]?.ma20 ?? null;
  const ma20SlopeDiff = (ma20 !== null && ma20Ref5 !== null) ? +(ma20 - ma20Ref5).toFixed(2) : 0;
  const ma20Slope = (ma20 && ma20Ref5) ? +(((ma20 - ma20Ref5) / ma20Ref5) * 100).toFixed(2) : 0;
  const ma20Rising = ma20SlopeDiff > 0;

  // 【規格 5：零股流動性分級警示（維持 MV5 > 500 張門檻；500 <= MV5 < 2000 亮偏低警示）】
  const liquidityPass = mv5 > 500;
  const oddLotLowLiquidity = mv5 >= 500 && mv5 < 2000;
  const oddLotLiquidityWarning = oddLotLowLiquidity
    ? `⚠️ 零股流動性偏低（5日均量 ${mv5} 張），盤中零股慎防價差與滑價`
    : '';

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

  // 前波 20 日低點停損（並產出投資先生合法 Tick 價格）
  const recent20Bars = bars.slice(-20);
  let swingLow20 = last.low;
  let swingLow20Date = last.date;
  for (const b of recent20Bars) {
    if (b.low <= swingLow20) {
      swingLow20 = b.low;
      swingLow20Date = b.date;
    }
  }
  const rawSwingStop = +(swingLow20 * 0.985).toFixed(2);
  const swingStopLoss = isTaiwan ? roundToTaiwanTick(rawSwingStop, 'floor') : rawSwingStop;
  const yuantaOrder = isTaiwan ? computeYuantaOrderPrices(last.close, rawSwingStop) : null;
  const stopRiskPct = last.close > 0 ? +(((last.close - swingStopLoss) / last.close) * 100).toFixed(2) : 0;
  const stopRiskHigh = stopRiskPct > 8;

  // 【規格 2：結構壓力區 R1/R2、支撐區 S1/S2、防撞天花板警示 (<3%) 與費波那契參考價】
  const structure = computeStructureLevels(bars, last.close, isTaiwan);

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
      signalLabel = '🟡 均線下彎（防假反彈）';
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
    const rawMidStop = ma60 * 0.975;
    const chosenMidStop = last.close > ma60
      ? Math.min(swingStopLoss, Math.max(rawMidStop, last.close * 0.90))
      : swingStopLoss;
    midStopLoss = isTaiwan ? roundToTaiwanTick(chosenMidStop, 'floor') : +chosenMidStop.toFixed(2);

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

  // v4.1（10年回測實戰增強：純加分／診斷欄位，不更動既有 signalType 與 all3GatesPass 過濾條件）
  const trendAligned60 = Boolean(ma20 !== null && ma60 !== null && last.close > ma20 && ma20 > ma60);
  const prior20 = bars.slice(-21, -1);
  let maxPrev20Close = -Infinity;
  for (const pb of prior20) {
    if (pb.close > maxPrev20Close) maxPrev20Close = pb.close;
  }
  const breakout20High = prior20.length >= 10 && last.close > maxPrev20Close;
  const breakMa20Consecutive2 = Boolean(bars.length >= 2 && last.ma20 !== null && prev.ma20 !== null && last.close < last.ma20 && prev.close < prev.ma20);
  const breakMa20Deep3 = Boolean(last.ma20 !== null && last.close < last.ma20 * 0.97);

  // v4.2：近 20 日漲跌幅（用於計算相對大盤強弱 RS）與 VCP 波動收縮（排除當日突破 K 棒）
  const ret20Pct = (bars.length >= 21 && bars[bars.length - 21].close > 0)
    ? +(((last.close - bars[bars.length - 21].close) / bars[bars.length - 21].close) * 100).toFixed(2)
    : null;

  const trPcts = [];
  const trStart = Math.max(1, bars.length - 21);
  const trEnd = bars.length - 2; // 不含當日突破棒
  for (let i = trStart; i <= trEnd; i++) {
    const b = bars[i];
    const prevB = bars[i - 1];
    if (!b || !prevB || !(b.close > 0)) continue;
    const tr = Math.max(
      b.high - b.low,
      Math.abs(b.high - prevB.close),
      Math.abs(b.low - prevB.close)
    );
    trPcts.push((tr / b.close) * 100);
  }
  const atr5Slice = trPcts.slice(-5);
  const atr20Slice = trPcts.slice(-20);
  const atr5Pct = atr5Slice.length >= 5
    ? +(atr5Slice.reduce((sum, v) => sum + v, 0) / atr5Slice.length).toFixed(2)
    : null;
  const atr20Pct = atr20Slice.length >= 10
    ? +(atr20Slice.reduce((sum, v) => sum + v, 0) / atr20Slice.length).toFixed(2)
    : null;
  const vcpRatio = (atr20Pct !== null && atr20Pct > 0 && atr5Pct !== null)
    ? +(atr5Pct / atr20Pct).toFixed(2)
    : null;
  const bars60 = bars.slice(-60);
  let high60 = -Infinity;
  for (const b60 of bars60) {
    if (b60.high > high60) high60 = b60.high;
  }
  const nearHigh60 = high60 > 0 && last.close >= high60 * 0.85;
  const vcpTight = Boolean(
    vcpRatio !== null &&
    vcpRatio <= 0.78 &&
    atr5Pct !== null &&
    atr5Pct <= 4.2 &&
    nearHigh60 &&
    ma20 !== null &&
    last.close >= ma20 &&
    ma20Rising
  );

  return {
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
    oddLotLowLiquidity,
    oddLotLiquidityWarning,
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
    prevKdK: prev.k,
    prevKdD: prev.d,
    macdDif: last.dif,
    macdDea: last.macd,
    macdOsc: last.osc,
    prevMacdOsc: prev.osc,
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
    trendAligned60,
    breakout20High,
    breakMa20Consecutive2,
    breakMa20Deep3,
    ret20Pct,
    atr5Pct,
    vcpRatio,
    vcpTight,
    signalType,
    signalLabel,
    signalAdvice,
    suggestedStopLoss,
    swingLow20,
    swingLow20Date,
    swingStopLoss,
    rawSwingStop,
    yuantaOrder,
    stopRiskPct,
    stopRiskHigh,
    structure,
    midSignalType,
    midSignalLabel,
    midSignalAdvice,
    midStopLoss,
    bars: bars.slice(-90)
  };
}

// Fetch 1-year (~240 trading days) daily K-line using Dividend/Split-Adjusted Prices (還原權息價 adjclose) & dynamic .TW / .TWO routing
export async function fetchStockKlineAndSignal(code, market = '', forceRefresh = false, opts = {}) {
  const volBreakoutMult = Number(opts.volBreakoutMult) > 0 ? Number(opts.volBreakoutMult) : 1.2;
  const volClimaxMult = Number(opts.volClimaxMult) > 0 ? Number(opts.volClimaxMult) : 3.0;
  const todayCompact = formatYMD(new Date()).compact;
  const cacheKey = `kline_v7_adj1y_${code}_${todayCompact}`;
  if (!forceRefresh && volBreakoutMult === 1.2 && volClimaxMult === 3.0) {
    const cached = await readJsonCache(cacheKey, 45 * 60 * 1000);
    if (cached) return cached;
  }

  await ensureMarketMap(false);
  const routing = getMarketRouting(code, market);
  let result = null;
  let usedYahooSymbol = '';

  for (const sfx of routing.suffixes) {
    try {
      const sym = `${code}${sfx}`;
      const json = await fetchYahooJson(`/v8/finance/chart/${encodeURIComponent(sym)}?range=1y&interval=1d`, 9000);
      const r = json?.chart?.result?.[0];
      if (r && Array.isArray(r.timestamp) && r.timestamp.length >= 5) {
        result = r;
        usedYahooSymbol = sym;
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

    // Yahoo Finance 盤後 adjclose 空值防呆：若為 null / undefined / <= 0 / NaN，自動將還原係數退回 1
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
      volumeLots: Math.round((v || 0) / 1000) // 台股統一除以 1,000 為「張」
    });
  }

  if (bars.length < 5) return null;

  const computed = computeIndicatorsOnBars(bars, code, true, { volBreakoutMult, volClimaxMult });
  const payload = {
    ...computed,
    yahooSymbol: usedYahooSymbol,
    isAdjusted: true,
    adjustedApplied
  };

  if (volBreakoutMult === 1.2 && volClimaxMult === 3.0) {
    await writeJsonCache(cacheKey, payload);
  }
  return payload;
}

/**
 * 抓取美股日 K 線與支撐壓力／技術指標（供時事新聞趨勢專區使用）
 */
export async function fetchUsStockKline(symbol, forceRefresh = false) {
  const sym = String(symbol || '').trim().toUpperCase();
  const todayCompact = formatYMD(new Date()).compact;
  const cacheKey = `us_kline_v1_${sym}_${todayCompact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 2 * 3600 * 1000);
    if (cached) return cached;
  }

  try {
    const json = await fetchYahooJson(`/v8/finance/chart/${encodeURIComponent(sym)}?range=1y&interval=1d`, 9000);
    const r = json?.chart?.result?.[0];
    if (!r || !Array.isArray(r.timestamp) || r.timestamp.length < 5) return null;

    const ts = r.timestamp;
    const q = r.indicators?.quote?.[0] || {};
    const adjArr = r.indicators?.adjclose?.[0]?.adjclose || [];
    const bars = [];

    for (let i = 0; i < ts.length; i++) {
      const rawO = q.open?.[i], rawH = q.high?.[i], rawL = q.low?.[i], rawC = q.close?.[i], v = q.volume?.[i];
      if (rawO == null || rawH == null || rawL == null || rawC == null || !Number.isFinite(rawC) || rawC <= 0) continue;
      const rawAdj = adjArr[i];
      let adjFactor = 1;
      if (rawAdj !== null && rawAdj !== undefined && Number.isFinite(Number(rawAdj)) && Number(rawAdj) > 0) {
        adjFactor = Number(rawAdj) / rawC;
      }
      if (!Number.isFinite(adjFactor) || adjFactor <= 0) adjFactor = 1;

      bars.push({
        date: new Date(ts[i] * 1000).toISOString().slice(0, 10),
        open: +(rawO * adjFactor).toFixed(2),
        high: +(rawH * adjFactor).toFixed(2),
        low: +(rawL * adjFactor).toFixed(2),
        close: +(rawC * adjFactor).toFixed(2),
        rawClose: +rawC.toFixed(2),
        volumeLots: Math.round((v || 0) / 1000)
      });
    }
    if (bars.length < 5) return null;

    const computed = computeIndicatorsOnBars(bars, sym, false);
    const payload = {
      ...computed,
      yahooSymbol: sym,
      isAdjusted: true
    };
    await writeJsonCache(cacheKey, payload);
    return payload;
  } catch {
    return null;
  }
}

/**
 * 【規格 6】僅針對雲端資料庫已登記持股抓取輕量即時報價（依 marketMap 自動路由 .TW / .TWO，休市日防誤報）
 */
export async function fetchIntradayQuotesForHoldings(positions = []) {
  await ensureMarketMap(false);
  const uniqueCodes = [...new Set(positions.map(p => String(p.code || '').trim().toUpperCase()).filter(Boolean))];
  const quotesMap = new Map();
  const todayTaipei = getTaipeiNow().date;

  await mapYahooBatched(uniqueCodes, async (code) => {
    const routing = getMarketRouting(code);
    for (const sfx of routing.suffixes) {
      const sym = `${code}${sfx}`;
      try {
        const json = await fetchYahooJson(`/v8/finance/chart/${encodeURIComponent(sym)}?range=2d&interval=5m`, 8500);
        const r = json?.chart?.result?.[0];
        const meta = r?.meta;
        if (!meta || !meta.regularMarketPrice) continue;

        const price = +Number(meta.regularMarketPrice).toFixed(2);
        const mktTimeUnix = Number(meta.regularMarketTime) || 0;
        const mktTw = mktTimeUnix > 0 ? getTaipeiNow(new Date(mktTimeUnix * 1000)) : getTaipeiNow();

        // 計算當日累計成交量（股）驗證是否為真實開市交易日
        let todayVolShares = Number(meta.regularMarketVolume) || 0;
        if (!todayVolShares && Array.isArray(r.timestamp)) {
          const vols = r.indicators?.quote?.[0]?.volume || [];
          for (let i = 0; i < r.timestamp.length; i++) {
            const barTw = getTaipeiNow(new Date(r.timestamp[i] * 1000));
            if (barTw.date === mktTw.date) {
              todayVolShares += Number(vols[i]) || 0;
            }
          }
        }

        // 抓取當日盤中最高價以同步更新波段最高價 highestPrice
        let dayHigh = Number(meta.regularMarketDayHigh) || price;
        if (Array.isArray(r.timestamp)) {
          const highs = r.indicators?.quote?.[0]?.high || [];
          for (let i = 0; i < r.timestamp.length; i++) {
            const barTw = getTaipeiNow(new Date(r.timestamp[i] * 1000));
            if (barTw.date === mktTw.date && Number(highs[i]) > dayHigh) {
              dayHigh = +Number(highs[i]).toFixed(2);
            }
          }
        }

        quotesMap.set(code, {
          code,
          yahooSymbol: sym,
          market: routing.market,
          price,
          dayHigh,
          volumeShares: todayVolShares,
          volumeLots: Math.round(todayVolShares / 1000),
          quoteDateTaipei: mktTw.date,
          quoteTimeTaipei: `${mktTw.date} ${mktTw.time}`,
          isTradingToday: mktTw.date === todayTaipei && todayVolShares > 0
        });
        break;
      } catch {}
    }
  }, { concurrency: 4, batchDelayMs: 350 });

  return quotesMap;
}

// Memory state for fast API responses
let universeCache = null;
let lastBuildTime = 0;

export async function getWatchlist(forceFresh = false) {
  const cloud = await readCloudMemory(forceFresh);
  if (cloud && Array.isArray(cloud.watchlist)) {
    return cloud.watchlist;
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
  const unique = [...new Set(list.map(x => String(x).trim().toUpperCase()).filter(Boolean))];
  await fs.writeFile(WATCHLIST_FILE, JSON.stringify(unique, null, 2), 'utf8');
  await writeCloudMemory({ watchlist: unique });
  return unique;
}

export async function getPositions(forceFresh = false) {
  const cloud = await readCloudMemory(forceFresh);
  if (cloud && Array.isArray(cloud.positions) && cloud.positions.length > 0) {
    return cloud.positions;
  }
  if (cloud && Array.isArray(cloud.positions)) {
    // Cloud state initialized (may legitimately be empty after closing positions)
    try {
      const raw = await fs.readFile(POSITIONS_FILE, 'utf8');
      const localArr = JSON.parse(raw);
      if (cloud.positions.length === 0 && Array.isArray(localArr) && localArr.length > 0 && !cloud.updatedAt) {
        return localArr;
      }
    } catch {}
    return cloud.positions;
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
  const clean = Array.isArray(list) ? list.map(p => {
    const sec = p.sector || resolveStockSector(p.code).primary;
    const hi = Math.max(Number(p.buyPrice) || 0, Number(p.highestPrice) || 0, Number(p.peakPrice) || 0);
    return {
      ...p,
      code: String(p.code || '').trim().toUpperCase(),
      sector: sec,
      highestPrice: hi,
      peakPrice: hi,
      lastAlertRecord: {
        stopLoss: p.lastAlertRecord?.stopLoss || '',
        takeProfit: p.lastAlertRecord?.takeProfit || '',
        trailingStop: p.lastAlertRecord?.trailingStop || '',
        breakMA20: p.lastAlertRecord?.breakMA20 || ''
      }
    };
  }) : [];
  await fs.writeFile(POSITIONS_FILE, JSON.stringify(clean, null, 2), 'utf8');
  const savedCloud = await writeCloudMemory({ positions: clean });
  return savedCloud?.positions || clean;
}

/**
 * 【規格 8】平倉交易紀錄（區分實戰／模擬）與連虧熔斷統計
 */
export async function getClosedTrades(forceFresh = false) {
  const cloud = await readCloudMemory(forceFresh);
  if (cloud && Array.isArray(cloud.closedTrades)) {
    return cloud.closedTrades;
  }
  try {
    const raw = await fs.readFile(CLOSED_TRADES_FILE, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export async function saveClosedTrades(list) {
  await ensureDirs();
  const clean = Array.isArray(list) ? list.slice(0, 300) : [];
  await fs.writeFile(CLOSED_TRADES_FILE, JSON.stringify(clean, null, 2), 'utf8');
  const savedCloud = await writeCloudMemory({ closedTrades: clean });
  return savedCloud?.closedTrades || clean;
}

export function evaluateCircuitBreaker(closedTrades = [], singleBudget = 20000, monthlyLossRatio = 0.2) {
  const twYm = getTaipeiNow().ym;
  const realTrades = (Array.isArray(closedTrades) ? closedTrades : []).filter(t => t && t.isSim === false);

  // 最近連續虧損筆數（僅計入 [實戰持股]）
  let realLossStreak = 0;
  for (const t of realTrades) {
    if (Number(t.netPnl) < 0) realLossStreak++;
    else break;
  }

  // 當月實戰累計損益
  let monthRealPnl = 0;
  let monthRealCount = 0;
  let monthSimPnl = 0;
  for (const t of (Array.isArray(closedTrades) ? closedTrades : [])) {
    const closeYm = String(t?.closeDate || '').slice(0, 7);
    if (closeYm === twYm) {
      if (t.isSim === false) {
        monthRealPnl += Number(t.netPnl) || 0;
        monthRealCount++;
      } else {
        monthSimPnl += Number(t.netPnl) || 0;
      }
    }
  }

  const effBudget = Number(singleBudget) > 0 ? Number(singleBudget) : 20000;
  const ratio = Number(monthlyLossRatio) > 0 ? Number(monthlyLossRatio) : 0.2;
  const monthlyLossLimit = Math.round(effBudget * ratio);

  const streakTriggered = realLossStreak >= 3;
  const monthLimitTriggered = monthRealPnl <= -monthlyLossLimit && monthlyLossLimit > 0;
  const triggered = streakTriggered || monthLimitTriggered;

  return {
    triggered,
    streakTriggered,
    monthLimitTriggered,
    realLossStreak,
    monthRealPnl: Math.round(monthRealPnl),
    monthRealCount,
    monthSimPnl: Math.round(monthSimPnl),
    monthlyLossLimit,
    currentYm: twYm,
    bannerText: triggered
      ? `🚨 觸發連虧熔斷保護（實戰已連虧 ${realLossStreak} 筆／本月累計損益 ${monthRealPnl >= 0 ? '+' : ''}${Math.round(monthRealPnl).toLocaleString('zh-TW')} 元）：強烈建議強制冷靜停手 3–5 個交易日或將預算砍半，禁止報復性加碼！`
      : ''
  };
}

// Enrich a stock with Sector tags, Whale Lock Ratio, Undercut Reversal, Disposal/Ex-Dividend Guards & Power Green flags
function enrichStockStrategyMetrics(s, restrictedMap = {}, exDivMap = {}, taiexRet20Pct = null, twNewsQuickMap = {}, marketBear = false) {
  const sectorInfo = resolveStockSector(s.code, s.industry, s.market);
  s.sector = sectorInfo.primary;
  s.secondarySectors = sectorInfo.secondary;
  s.allSectors = sectorInfo.allSectors;
  s.isCustomSector = sectorInfo.isCustom;

  const rest = restrictedMap?.[s.code] || null;
  s.isRestricted = Boolean(rest);
  s.restrictedInfo = rest;
  s.restrictedWarning = rest
    ? '🚫 處置股／全額交割（需預收款券圈存、流動性差，預約單易退單）'
    : '';

  const exDiv = exDivMap?.[s.code] || null;
  s.upcomingExDividend = exDiv;
  s.exDividendWarning = exDiv
    ? `⚠️ 即將除權息（${exDiv.date}），留意除息跳空並手動調整條件單停損價`
    : '';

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

  // v4.2：近 5 日三大法人（投信+外資）買超佔成交量比
  const inst5dNetLots = (s.trust5dLots || 0) + (s.foreign5dLots || 0);
  s.inst5dVolSharePct = sum5dVol > 0 ? +((inst5dNetLots / sum5dVol) * 100).toFixed(1) : 0;
  s.instAccumStrong = Boolean(s.inst5dVolSharePct >= 8.0 && inst5dNetLots > 0);

  // v4.2：相對於台灣加權指數 20 日超額強弱 (RS)
  s.rs20ExcessPct = (k.ret20Pct !== null && Number.isFinite(Number(taiexRet20Pct)))
    ? +(k.ret20Pct - Number(taiexRet20Pct)).toFixed(1)
    : null;
  s.rsStrong = Boolean(s.rs20ExcessPct !== null && s.rs20ExcessPct >= 2.0);

  // v4.2：跨頁連動近 14 日官方重訊／新聞地雷
  const qn = twNewsQuickMap?.[s.code] || null;
  s.hasMineNews = Boolean(qn?.hasMine);
  s.mineNewsTitle = qn?.mineTitle || '';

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
  if (!isETF && s.pe !== null && s.pe > 0 && k.close > 0) {
    s.trailing4QEps = +(k.close / s.pe).toFixed(2);
  } else {
    s.trailing4QEps = null;
  }

  // 破底翻＋法人轉買（放寬至 >= 20MA * 0.97）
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

  const undercutNear20MA = Boolean(
    s.undercutReversal &&
    k.ma20 !== null &&
    k.close >= +(k.ma20 * 0.97).toFixed(2) &&
    (k.bias20 === null || k.bias20 <= 10) &&
    !k.climaxExcluded &&
    !s.isRestricted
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
  const gate3Buy = !s.isRestricted && (sig === 'buy_a' || sig === 'buy_b' || sig === 'undercut_buy' || undercutNear20MA) && k.liquidityPass && !k.climaxExcluded;
  s.all3GatesPass = gate1Pass && gate2Pass && gate3Buy;
  s.powerGreen = s.all3GatesPass && (k.kdMacdResonance || k.engineStatus === 'ignited' || undercutNear20MA) && !k.stopRiskHigh;

  const midSig = k.midSignalType;
  const undercutNear60MA = Boolean(s.undercutReversal && k.ma60 !== null && k.close >= +(k.ma60 * 0.97).toFixed(2) && !k.climaxExcluded && !s.isRestricted);
  const midBuy = !s.isRestricted && ((midSig === 'buy_a' || midSig === 'buy_b') || undercutNear60MA) && k.liquidityPass && !k.climaxExcluded;
  const strongGrowth = isETF
    || (s.revYoY !== null && s.revYoY >= 12)
    || (s.pe !== null && s.pe > 0 && s.pe <= 25 && (s.revYoY || 0) > 0)
    || (s.dividendYield !== null && s.dividendYield >= 3.8 && (s.revYoY || 0) > 0);
  const midMacdBull = Boolean(k.macdBullMomentum);

  s.midFundStrong = gate2Pass && strongGrowth;
  s.midTrendBull = midMacdBull && (Boolean(k.ma60Rising) || undercutNear60MA);
  s.midGreen = gate2Pass && midBuy && (gate1Pass || s.midFundStrong);
  s.midPowerGreen = s.midGreen && s.midFundStrong && s.midTrendBull;

  // v4.2：A / B / C 綜合量化評級（不更動既有 all3GatesPass / powerGreen 布林值）
  s.gradeInfo = computeStockGrade(s, { hasMine: s.hasMineNews, mineTitle: s.mineNewsTitle, marketBear });
  return s;
}

// 證交法第 36 條法定申報期限容錯（避免 45 天財報空窗期誤殺好股）
export function getStatutoryMinReportPeriods(now = new Date()) {
  const twNow = new Date(now.getTime() + 8 * 3600 * 1000);
  const westYear = twNow.getUTCFullYear();
  const rocYear = westYear - 1911;
  const month = twNow.getUTCMonth() + 1;
  const day = twNow.getUTCDate();
  const md = month * 100 + day;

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

  const curMonthSerial = rocYear * 12 + month;
  const minRevMonthSerial = day <= 15 ? (curMonthSerial - 2) : (curMonthSerial - 1);

  return {
    minQuarterSerial: minEpsYear * 4 + minEpsQuarter,
    minRevMonthSerial
  };
}

/**
 * 持股管家「動態保本與移動鎖利評估」（整合規格 7：+5% 保本 ceil(買價*1.008)、+8% 移動鎖利 floor(最高價*0.96)）
 */
export function evaluatePositionTrailing(p, stock, liveQuote = null) {
  const isMid = p.horizon === 'mid';
  const cur = liveQuote?.price ?? stock?.kline?.close ?? p.buyPrice;
  const ma20 = stock?.kline?.ma20 ?? null;
  const ma60 = stock?.kline?.ma60 ?? null;
  const guideMa = isMid ? (ma60 ?? ma20) : ma20;
  const bars = stock?.kline?.bars || [];

  const probePos = {
    ...p,
    highestPrice: Math.max(
      Number(p.buyPrice) || 0,
      Number(p.highestPrice) || 0,
      Number(p.peakPrice) || 0,
      Number(liveQuote?.dayHigh) || 0,
      cur
    )
  };
  const dyn = computeDynamicDefense(probePos, cur, bars);

  const peakPrice = dyn.highestPrice;
  const buyPrice = dyn.buyPrice;
  const baseStop = dyn.baseStop;
  const targetPrice = dyn.targetPrice;
  const peakGainPct = dyn.maxGainPct;
  const pnlPct = dyn.currentPnlPct;

  let trailingMode = dyn.stage === 'trailing' ? 'trailing' : dyn.stage === 'breakeven' ? 'breakeven' : 'none';
  let effectiveStop = dyn.suggestedDefensePrice;
  const trailingNote = dyn.stageAdvice;

  let alertType = 'safe_hold';
  if (baseStop > 0 && cur <= baseStop) {
    alertType = 'stop_loss';
  } else if (dyn.stage === 'trailing' && cur <= effectiveStop) {
    alertType = 'trailing_take_profit';
  } else if (dyn.stage === 'breakeven' && cur <= effectiveStop) {
    alertType = 'breakeven_exit';
  } else if (targetPrice > 0 && cur >= targetPrice) {
    alertType = 'target_hit';
  } else if (guideMa !== null && cur < guideMa && trailingMode === 'none') {
    alertType = 'below_ma';
  } else if (trailingMode === 'trailing') {
    alertType = 'trailing_riding';
  }

  return {
    isMid,
    cur,
    ma20,
    ma60,
    guideMa,
    peakPrice,
    highestPrice: peakPrice,
    peakGainPct,
    pnlPct,
    baseStop,
    effectiveStop,
    suggestedOrderLimit: dyn.suggestedOrderLimit,
    stageBadge: dyn.stageBadge,
    targetPrice,
    trailingMode,
    trailingNote,
    alertType
  };
}

// Build complete stock screener universe
export async function buildScreenerData(forceRefresh = false) {
  if (!forceRefresh && universeCache && Date.now() - lastBuildTime < 15 * 60 * 1000) {
    return universeCache;
  }

  const [instDays, fundamentals, watchlist, marketWeather, restrictedPayload, exDivPayload] = await Promise.all([
    getRecentInstitutionalHistory(6),
    getAllFundamentals(forceRefresh),
    getWatchlist(),
    fetchMarketWeather(forceRefresh),
    fetchRestrictedStocksMap(forceRefresh),
    fetchExDividendMap(forceRefresh)
  ]);

  const restrictedMap = restrictedPayload?.map || {};
  const exDivMap = exDivPayload?.map || {};
  const latestInstDate = instDays[0]?.date || '未知';
  const allStocksMap = new Map();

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
    stock.instDaily = dailyArr.reverse();
  }

  const candidates = [];
  const searchIndex = [];
  const { minQuarterSerial, minRevMonthSerial } = getStatutoryMinReportPeriods(new Date());

  for (const stock of allStocksMap.values()) {
    const isCommonStock = /^[1-9]\d{3}$/.test(stock.code);
    const isETF = /^00\d+[A-Z]?$/.test(stock.code);
    if (!isCommonStock && !isETF) continue;

    const sectorInfo = resolveStockSector(stock.code, stock.industry, stock.market);
    stock.sector = sectorInfo.primary;
    stock.secondarySectors = sectorInfo.secondary;
    stock.allSectors = sectorInfo.allSectors;

    searchIndex.push({
      code: stock.code,
      name: stock.name,
      market: stock.market,
      industry: stock.industry || (isETF ? 'ETF' : '一般股票'),
      sector: stock.sector,
      isRestricted: Boolean(restrictedMap[stock.code])
    });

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
    const opMarginOk = stock.opMargin === null ? /金融|銀行|保險|金控|壽險/.test(stock.industry || '') : stock.opMargin > 0;
    const revOk = stock.revYoY !== null && stock.revYoY > 0;
    const peReasonable = stock.pe === null || (stock.pe > 0 && stock.pe <= 45);

    stock.fundamentalPass = isETF ? true : (stock.isFreshReport && revOk && epsOk && opMarginOk);
    stock.peWarning = stock.pe !== null && stock.pe > 50;

    const instScore =
      (stock.trustStreak >= 2 ? stock.trustStreak * 28 : 0) +
      (stock.foreignStreak >= 2 ? stock.foreignStreak * 18 : 0) +
      (stock.trust5dLots > 100 ? Math.min(stock.trust5dLots / 80, 40) : 0) +
      (stock.foreign5dLots > 500 ? Math.min(stock.foreign5dLots / 400, 35) : 0) +
      (stock.fundamentalPass ? 25 : 0) +
      (peReasonable ? 5 : 0);

    stock.instScore = +instScore.toFixed(1);

    // 處置股與全額交割股自動排除於主選股候選池（僅自選股保留供查詢警示）
    const isRestricted = Boolean(restrictedMap[stock.code]);
    if (isCommonStock && !isRestricted && (stock.trustStreak >= 2 || stock.foreignStreak >= 3 || stock.trustTodayLots >= 80 || stock.foreignTodayLots >= 600 || watchlist.includes(stock.code))) {
      candidates.push(stock);
    } else if (watchlist.includes(stock.code)) {
      candidates.push(stock);
    }
  }

  candidates.sort((a, b) => {
    const aw = watchlist.includes(a.code) ? 1 : 0;
    const bw = watchlist.includes(b.code) ? 1 : 0;
    if (aw !== bw) return bw - aw;
    return b.instScore - a.instScore;
  });

  const topPool = candidates.slice(0, 100);

  // 嚴格遵守 Yahoo Finance 限流保護：併發上限 4 筆、若需聯網每批間隔 350ms（快取命中時免等待）
  const uncachedPool = [];
  const todayCompact = formatYMD(new Date()).compact;
  for (const stock of topPool) {
    if (!forceRefresh) {
      const cached = await readJsonCache(`kline_v7_adj1y_${stock.code}_${todayCompact}`, 45 * 60 * 1000);
      if (cached) {
        stock.kline = cached;
        continue;
      }
    }
    uncachedPool.push(stock);
  }

  if (uncachedPool.length > 0) {
    await mapYahooBatched(uncachedPool, async (stock) => {
      const kline = await fetchStockKlineAndSignal(stock.code, stock.market, forceRefresh);
      if (kline) {
        stock.kline = kline;
      }
    }, { concurrency: 4, batchDelayMs: 350 });
  }

  // 基本流動性門檻 MV5 > 500 張，剔除爆量出貨嫌疑與處置／全額交割股（自選股保留供查詢）
  const enrichedStocks = topPool
    .filter(s => s.kline && s.kline.liquidityPass && !s.kline.climaxExcluded && !restrictedMap[s.code])
    .concat(topPool.filter(s => s.kline && (!s.kline.liquidityPass || s.kline.climaxExcluded || restrictedMap[s.code]) && watchlist.includes(s.code)));

  // v4.2：非阻塞讀取快取新聞重訊 map 供跨頁地雷降級與 A/B/C 評級
  const cachedNews = await readCloudNewsCache(false).catch(() => null);
  const twNewsQuickMap = cachedNews?.twQuickMap || {};
  const taiexRet20Pct = marketWeather?.taiex?.ret20Pct ?? null;
  const marketBear = Boolean(marketWeather?.taiex?.light === 'red' && marketWeather?.otc?.light === 'red');

  const seen = new Set();
  const finalStocks = [];
  for (const s of enrichedStocks) {
    if (seen.has(s.code)) continue;
    seen.add(s.code);

    enrichStockStrategyMetrics(s, restrictedMap, exDivMap, taiexRet20Pct, twNewsQuickMap, marketBear);
    const sig = s.kline.signalType;
    const eng = s.kline.engineStatus;
    const gate2Pass = /^00/.test(s.code) || s.fundamentalPass;

    const signalBoost = sig === 'buy_a' ? 100 : sig === 'undercut_buy' ? 92 : sig === 'buy_b' ? 85 : sig === 'hold' ? 40 : sig === 'overheated' ? 10 : -35;
    const resonanceBoost = s.kline.kdMacdResonance ? 48 : (eng === 'ignited' ? 30 : eng === 'cruising' ? 8 : -18);
    const whaleBoost = s.whaleLock === 'heavy' ? 42 : s.whaleLock === 'mild' ? 22 : 0;
    const undercutBoost = s.undercutReversal ? 32 : 0;
    const riskPenalty = s.kline.stopRiskHigh ? -18 : 8;
    const gradeBoost = s.gradeInfo?.grade === 'A' ? 45 : s.gradeInfo?.grade === 'B' ? 10 : -80;

    s.totalRankScore = +(s.instScore + signalBoost + resonanceBoost + whaleBoost + undercutBoost + riskPenalty + gradeBoost + (gate2Pass ? 30 : -25)).toFixed(1);
    finalStocks.push(s);
  }

  finalStocks.sort((a, b) => b.totalRankScore - a.totalRankScore);
  searchIndex.sort((a, b) => a.code.localeCompare(b.code));

  // 【規格 3】計算當日綠燈清單強勢共振族群（同細分題材 >= 3 檔）
  const sectorCounter = new Map();
  for (const s of finalStocks) {
    if (!s.all3GatesPass) continue;
    for (const sec of (s.allSectors || [s.sector])) {
      if (!sec || sec === '一般股票' || sec === 'ETF') continue;
      const list = sectorCounter.get(sec) || [];
      list.push(`${s.code} ${s.name}`);
      sectorCounter.set(sec, list);
    }
  }
  const hotSectors = [...sectorCounter.entries()]
    .filter(([, arr]) => arr.length >= 3)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([sector, stocks]) => ({ sector, count: stocks.length, stocks }));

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
    restrictionStatus: {
      verified: restrictedPayload.verified,
      note: restrictedPayload.verifyNote
    },
    restrictedMap,
    exDivMap,
    hotSectors,
    stocks: finalStocks,
    allStocksMap,
    searchIndex
  };
  lastBuildTime = Date.now();
  return universeCache;
}

// Fetch complete single-stock detail (works for ANY of the ~1,980 TWSE/TPEx stocks, including restricted/disposal stocks!)
export async function getSingleStockDetail(code) {
  const universe = await buildScreenerData(false);
  const c = String(code).trim().toUpperCase();
  let base = universe.allStocksMap.get(c);
  if (!base) {
    const mm = runtimeMarketMap.get(c);
    if (!mm) return null;
    base = {
      code: c,
      name: mm.name || c,
      market: mm.market,
      industry: '',
      pe: null,
      dividendYield: null,
      pb: null,
      revYoY: null,
      revMoM: null,
      revMonth: '',
      eps: null,
      epsPeriod: '',
      opMargin: null,
      fundamentalPass: false,
      trustStreak: 0,
      foreignStreak: 0,
      trustTodayLots: 0,
      foreignTodayLots: 0,
      trust5dLots: 0,
      foreign5dLots: 0,
      instDaily: []
    };
  }

  if (!base.kline) {
    base.kline = await fetchStockKlineAndSignal(base.code, base.market, false);
  }
  if (!base.kline) return null;

  const cachedNews = await readCloudNewsCache(false).catch(() => null);
  const twNewsQuickMap = cachedNews?.twQuickMap || {};
  const taiexRet20Pct = universe?.marketWeather?.taiex?.ret20Pct ?? null;
  const marketBear = Boolean(universe?.marketWeather?.taiex?.light === 'red' && universe?.marketWeather?.otc?.light === 'red');
  enrichStockStrategyMetrics(base, universe.restrictedMap, universe.exDivMap, taiexRet20Pct, twNewsQuickMap, marketBear);
  return base;
}
