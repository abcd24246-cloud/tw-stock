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
  const cacheKey = `fundamentals_${formatYMD(new Date()).compact}`;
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
        epsPeriod: ''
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
      if (r['年度'] && r['季別']) item.epsPeriod = `${r['年度']}Q${r['季別']}累計`;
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
      const yr = r.Year || r['年度'];
      const q = r['季別'];
      if (yr && q) item.epsPeriod = `${yr}Q${q}累計`;
    }
  }

  await writeJsonCache(cacheKey, map);
  return map;
}

// Fetch Taiwan Weighted Index (^TWII) to determine overall Market Weather (大盤濾網)
export async function fetchMarketWeather(forceRefresh = false) {
  const todayCompact = formatYMD(new Date()).compact;
  const cacheKey = `market_weather_${todayCompact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 45 * 60 * 1000);
    if (cached) return cached;
  }

  const symbols = ['%5ETWII', '0050.TW'];
  let result = null;
  let usedSymbol = '^TWII';
  for (const sym of symbols) {
    try {
      const json = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=6mo&interval=1d`, 9000);
      const r = json?.chart?.result?.[0];
      if (r && Array.isArray(r.timestamp) && r.timestamp.length >= 20) {
        result = r;
        usedSymbol = sym === '%5ETWII' ? '^TWII' : '0050';
        break;
      }
    } catch {}
  }

  if (!result) {
    return {
      status: 'cloudy',
      icon: '⛅',
      headline: '⛅ 今日台股大盤天氣：資料載入中（請先看個股紅綠燈）',
      summary: '暫時無法取得大盤指數，挑選股票時請嚴格遵守保命停損價。',
      close: null,
      change: 0,
      changePct: 0,
      ma20: null,
      ma60: null
    };
  }

  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const closes = [];
  let lastDate = '';
  for (let i = 0; i < ts.length; i++) {
    const c = q.close?.[i];
    if (c == null) continue;
    closes.push(+c.toFixed(2));
    lastDate = formatYMD(new Date(ts[i] * 1000)).iso;
  }

  const avgTail = (n) => {
    if (closes.length < n) return null;
    let s = 0;
    for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
    return +(s / n).toFixed(2);
  };

  const close = closes[closes.length - 1];
  const prevClose = closes[closes.length - 2] || close;
  const change = +(close - prevClose).toFixed(2);
  const changePct = prevClose > 0 ? +(((change) / prevClose) * 100).toFixed(2) : 0;
  const ma20 = avgTail(20);
  const ma60 = avgTail(60);
  const unit = usedSymbol === '^TWII' ? '點' : '元';
  const nameLabel = usedSymbol === '^TWII' ? '台股大盤指數' : '台灣50指數(0050)';

  let status = 'sunny';
  let icon = '☀️';
  let headline = '☀️ 今日台股天氣：大晴天（市場順風，綠燈好股可安心挑選）';
  let summary = `${nameLabel}目前 ${close.toLocaleString('zh-TW')} ${unit}，穩站在月線（${ma20?.toLocaleString('zh-TW') ?? '--'}）與季線（${ma60?.toLocaleString('zh-TW') ?? '--'}）之上！大環境健康，挑到「⭐強力綠燈」可照計畫布局。`;

  if (ma20 !== null && ma60 !== null) {
    if (close < ma20 && close < ma60) {
      status = 'storm';
      icon = '⛈️';
      headline = '⛈️ 今日台股天氣：颱風警報！（整個股市走弱，建議少買多看）';
      summary = `${nameLabel}（${close.toLocaleString('zh-TW')} ${unit}）已跌破月線（${ma20.toLocaleString('zh-TW')}）與季線（${ma60.toLocaleString('zh-TW')}）！大盤正在颳颱風時，好股票也容易被拖下水，建議先忍住別亂買、或只用平時一半資金小試！`;
    } else if (close < ma20 || close < ma60) {
      status = 'cloudy';
      icon = '⛅';
      headline = '⛅ 今日台股天氣：多雲震盪（只挑「⭐雙重確認綠燈」小量買）';
      summary = `${nameLabel}（${close.toLocaleString('zh-TW')} ${unit}）正在月線（${ma20.toLocaleString('zh-TW')}）與季線（${ma60.toLocaleString('zh-TW')}）之間拔河整理，建議只挑有「🔥雙引擎點火」的強力綠燈股，不追高！`;
    }
  }

  const weather = {
    status,
    icon,
    headline,
    summary,
    lastDate,
    close,
    change,
    changePct,
    ma20,
    ma60
  };
  await writeJsonCache(cacheKey, weather);
  return weather;
}

// Fetch 9-month daily K-line from Yahoo Finance and compute 5/10/20/60MA + KD(9,3,3) + MACD(12,26,9) + Short/Mid Signals
export async function fetchStockKlineAndSignal(code, market = 'TWSE', forceRefresh = false) {
  const todayCompact = formatYMD(new Date()).compact;
  const cacheKey = `kline_v3_${code}_${todayCompact}`;
  if (!forceRefresh) {
    const cached = await readJsonCache(cacheKey, 45 * 60 * 1000);
    if (cached) return cached;
  }

  const suffixes = market === 'TPEX' ? ['.TWO', '.TW'] : ['.TW', '.TWO'];
  let result = null;
  for (const sfx of suffixes) {
    try {
      const json = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code + sfx)}?range=9mo&interval=1d`, 9000);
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
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i];
    if (o == null || h == null || l == null || c == null) continue;
    const dt = new Date(ts[i] * 1000);
    bars.push({
      date: formatYMD(dt).iso,
      open: +o.toFixed(2),
      high: +h.toFixed(2),
      low: +l.toFixed(2),
      close: +c.toFixed(2),
      volumeLots: Math.round((v || 0) / 1000) // Convert shares to 台股「張」
    });
  }

  if (bars.length < 5) return null;

  // Compute MA5, MA10, MA20, MA60, VolMA5, KD(9,3,3), and MACD(12,26,9)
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

    if (i >= 5) {
      let vs = 0;
      for (let j = i - 5; j < i; j++) vs += bars[j].volumeLots;
      bars[i].prevVolAvg5 = Math.round(vs / 5);
    } else {
      bars[i].prevVolAvg5 = bars[i].volumeLots;
    }

    // KD (9, 3, 3)
    const lookStart = Math.max(0, i - 8);
    let high9 = -Infinity;
    let low9 = Infinity;
    for (let j = lookStart; j <= i; j++) {
      if (bars[j].high > high9) high9 = bars[j].high;
      if (bars[j].low < low9) low9 = bars[j].low;
    }
    const rsv = high9 > low9 ? ((bars[i].close - low9) / (high9 - low9)) * 100 : 50;
    const curK = i === 0 ? 50 : (2 / 3) * prevK + (1 / 3) * rsv;
    const curD = i === 0 ? 50 : (2 / 3) * prevD + (1 / 3) * curK;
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

  // Evaluate KD + MACD Dual-Engine Momentum (引擎點火確認器)
  const kdUp = last.k >= last.d;
  const kdGoldenCross = last.k >= last.d && prev.k < prev.d;
  const kdHighDeadCross = last.k < last.d && prev.k >= prev.d && prev.k >= 78;
  const macdTurningUp = last.osc > 0 || last.osc > prev.osc;
  const macdRedGrowing = last.osc > 0 && last.osc >= prev.osc;

  let engineStatus = 'cruising';
  let engineLabel = '⚡ 單引擎推進中';
  let engineDetail = kdUp
    ? `短線溫度計(K=${last.k} > D=${last.d})向上，中線推力溫和`
    : `中線推力(MACD)尚穩，短線溫度計(K=${last.k})稍微休息`;

  if (kdHighDeadCross) {
    engineStatus = 'overheated_turn';
    engineLabel = '⚠️ 衝太快降溫中';
    engineDetail = `短線溫度計(KD=${last.k})在 80 附近剛轉弱，短線容易休息拉回，先別急著追高`;
  } else if (kdUp && macdTurningUp && (last.k < 84 || macdRedGrowing)) {
    engineStatus = 'ignited';
    engineLabel = kdGoldenCross ? '🔥 雙引擎剛點火！' : '🔥 雙引擎全力點火';
    engineDetail = `短線溫度計(K=${last.k} > D=${last.d})向上 ＋ 中線引擎(MACD${last.osc > 0 ? '紅柱推升' : '綠柱收斂轉強'})同步點火！`;
  } else if (!kdUp && last.osc <= prev.osc) {
    engineStatus = 'cooling';
    engineLabel = '🧊 引擎休息降溫中';
    engineDetail = `短線溫度計(K=${last.k} < D=${last.d})與中線推力都在降溫休息，等點火再買更穩`;
  }

  const change = +(last.close - prev.close).toFixed(2);
  const changePct = prev.close > 0 ? +((change / prev.close) * 100).toFixed(2) : 0;
  const ma20 = last.ma20;
  const bias20 = ma20 ? +(((last.close - ma20) / ma20) * 100).toFixed(2) : null;
  const volRatio = last.prevVolAvg5 > 0 ? +(last.volumeLots / last.prevVolAvg5).toFixed(2) : 1;
  const ma20Ref3 = bars[bars.length - 4]?.ma20 ?? prev.ma20 ?? ma20;
  const ma20Slope = (ma20 && ma20Ref3) ? +(((ma20 - ma20Ref3) / ma20Ref3) * 100).toFixed(2) : 0;

  // Classify 20MA Swing Signal (一條月線波段買賣點)
  let signalType = 'unknown';
  let signalLabel = '資料不足';
  let signalAdvice = '上市時間較短，尚無完整 20 日均線。';
  let suggestedStopLoss = +(last.close * 0.95).toFixed(2);

  if (ma20 !== null) {
    // Suggested stop loss: 1.5% below 20MA (prevent minor intraday fake breakdown), capped at max 7% below entry
    const rawStop = +(ma20 * 0.985).toFixed(2);
    suggestedStopLoss = last.close > ma20
      ? Math.max(rawStop, +(last.close * 0.93).toFixed(2))
      : +(last.close * 0.95).toFixed(2);

    const crossedRecently = (prev.ma20 && prev.close <= prev.ma20 * 1.006) || (prev2.ma20 && prev2.close < prev2.ma20);

    if (last.close < ma20) {
      signalType = 'below';
      signalLabel = '❄️ 線下觀望（破線不買）';
      signalAdvice = `股價(${last.close})壓在月線(${ma20})下方 ${bias20}%，上方有套牢賣壓。新手鐵則「線下不接刀」，若已持有則是破線出場訊號。`;
    } else if (bias20 > 10) {
      signalType = 'overheated';
      signalLabel = '⚠️ 漲太遠勿追（乖離過大）';
      signalAdvice = `股價高出月線(${ma20})達 +${bias20}%！雖然很強，但離月線太遠追高容易被洗盤套牢，建議先放自選股等拉回月線附近。`;
    } else if (crossedRecently && bias20 <= 6.8 && (last.close >= last.open || change > 0) && volRatio >= 1.15) {
      signalType = 'buy_a';
      signalLabel = '🔥 買點 A：帶量突破月線';
      signalAdvice = `剛帶量站上月線(${ma20})！成交量是前5日均量的 ${volRatio} 倍，屬於大戶點火轉強訊號。跌破月線(${suggestedStopLoss} 附近)則停損。`;
    } else if (bias20 <= 4.0 && ma20Slope >= -0.45) {
      signalType = 'buy_b';
      signalLabel = '🎯 買點 B：靠近月線有撐';
      signalAdvice = `股價離月線(${ma20})僅 +${bias20}% 且守穩線上！離支撐很近、萬一看錯停損很小（約 ${suggestedStopLoss} 元），屬於不追高好位置。`;
    } else {
      signalType = 'hold';
      signalLabel = '✅ 線上續抱（多頭順風）';
      signalAdvice = `穩穩站在月線(${ma20})上方 +${bias20}%，屬於多頭順風行進中；已持有者破線前可續抱，空手者可等小跌靠近月線再切入。`;
    }
  }

  // Classify 60MA Mid-Term Signal (一條季線/生命線中長波段買賣點：抱 2～6 個月)
  const ma60 = last.ma60;
  const bias60 = ma60 ? +(((last.close - ma60) / ma60) * 100).toFixed(2) : null;
  const ma60Ref5 = bars[bars.length - 6]?.ma60 ?? prev.ma60 ?? ma60;
  const ma60Slope = (ma60 && ma60Ref5) ? +(((ma60 - ma60Ref5) / ma60Ref5) * 100).toFixed(2) : 0;

  let midSignalType = 'unknown';
  let midSignalLabel = '季線資料不足';
  let midSignalAdvice = '上市未滿一季，尚無 60 日生命線資料。';
  let midStopLoss = +(last.close * 0.92).toFixed(2);

  if (ma60 !== null) {
    const rawMidStop = +(ma60 * 0.975).toFixed(2);
    midStopLoss = last.close > ma60
      ? Math.max(rawMidStop, +(last.close * 0.90).toFixed(2))
      : +(last.close * 0.93).toFixed(2);

    const crossed60Recently = (prev.ma60 && prev.close <= prev.ma60 * 1.008) || (prev2.ma60 && prev2.close < prev2.ma60);
    const pullbackTo20InMidBull = ma60Slope > 0 && bias60 <= 13 && ma20 !== null && last.close >= ma20 && bias20 !== null && bias20 <= 3.8;

    if (last.close < ma60) {
      midSignalType = 'below';
      midSignalLabel = '❄️ 跌破生命線（中線不買）';
      midSignalAdvice = `股價(${last.close})跌在紫色季線/生命線(${ma60})下方 ${bias60}%，代表過去一季買進的人平均套牢中，中線波段務必避開！`;
    } else if (bias60 > 18) {
      midSignalType = 'overheated';
      midSignalLabel = '⚠️ 離季線較遠（等拉回布局）';
      midSignalAdvice = `股價高出紫色生命線(${ma60})達 +${bias60}%！中線已漲一大段，空手建議等拉回靠近月線或季線再上車；有貨者沒破生命線可續抱。`;
    } else if (crossed60Recently && bias60 <= 9 && (last.close >= last.open || change > 0) && ma60Slope >= -0.8) {
      midSignalType = 'buy_a';
      midSignalLabel = '🐢 中線買點 A：剛站上生命線';
      midSignalAdvice = `股價剛突破紫色60日生命線(${ma60})！中期大趨勢由弱轉強，防守線設在 ${midStopLoss} 元，適合不想天天看盤的中線布局。`;
    } else if ((bias60 <= 7.5 && ma60Slope >= -0.35) || pullbackTo20InMidBull) {
      midSignalType = 'buy_b';
      midSignalLabel = pullbackTo20InMidBull ? '🎯 中線買點 B：季線向上回測有撐' : '🎯 中線買點 B：靠近紫色生命線';
      midSignalAdvice = `紫色生命線(${ma60})穩健支撐中（目前高出季線 +${bias60}%），離中線防守價(${midStopLoss} 元)很近，屬於低風險、適合抱幾個月的好位置！`;
    } else {
      midSignalType = 'hold';
      midSignalLabel = '✅ 生命線上續抱（中線順風）';
      midSignalAdvice = `穩穩站在紫色生命線(${ma60})上方 +${bias60}%，中線多頭趨勢健康！已持有者不必被幾天小跌嚇跑，沒跌破季線前可安心抱大波段。`;
    }
  }

  const payload = {
    code,
    lastDate: last.date,
    close: last.close,
    open: last.open,
    high: last.high,
    low: last.low,
    change,
    changePct,
    volumeLots: last.volumeLots,
    sum5dVolLots,
    volRatio,
    ma5: last.ma5,
    ma10: last.ma10,
    ma20,
    ma60: last.ma60,
    kdK: last.k,
    kdD: last.d,
    macdDif: last.dif,
    macdOsc: last.osc,
    engineStatus,
    engineLabel,
    engineDetail,
    bias20,
    ma20Slope,
    bias60,
    ma60Slope,
    signalType,
    signalLabel,
    signalAdvice,
    suggestedStopLoss,
    midSignalType,
    midSignalLabel,
    midSignalAdvice,
    midStopLoss,
    bars: bars.slice(-90) // Last 90 trading days (~4.5 months) for both short 20-30d & mid-term 90d charts
  };

  await writeJsonCache(cacheKey, payload);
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

  const sig = k.signalType;
  const isETF = /^00/.test(s.code);
  const gate1Pass = s.trustStreak >= 2 || s.foreignStreak >= 2;
  const gate2Pass = isETF || s.fundamentalPass;
  const gate3Buy = sig === 'buy_a' || sig === 'buy_b';
  s.all3GatesPass = gate1Pass && gate2Pass && gate3Buy;
  s.powerGreen = s.all3GatesPass && k.engineStatus === 'ignited';

  // Mid-Term (2~6 months, 60MA + Fundamental Growth + MACD Medium Trend) metrics
  const midSig = k.midSignalType;
  const midBuy = midSig === 'buy_a' || midSig === 'buy_b';
  const strongGrowth = isETF
    || (s.revYoY !== null && s.revYoY >= 12)
    || (s.pe !== null && s.pe > 0 && s.pe <= 25 && (s.revYoY || 0) > 0)
    || (s.dividendYield !== null && s.dividendYield >= 3.8 && (s.revYoY || 0) > 0);
  const midMacdBull = (k.macdDif !== undefined && k.macdDif > 0) || (k.macdOsc !== undefined && k.macdOsc > 0);

  s.midFundStrong = gate2Pass && strongGrowth;
  s.midTrendBull = midMacdBull && (k.ma60Slope ?? 0) >= -0.35;
  s.midGreen = gate2Pass && midBuy && (gate1Pass || s.midFundStrong);
  s.midPowerGreen = s.midGreen && s.midFundStrong && s.midTrendBull;
  return s;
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

    // Gate 2: Fundamental health check (營收年增率 > 0 且 EPS > 0)
    const revOk = stock.revYoY !== null && stock.revYoY > 0;
    const epsOk = stock.eps !== null && stock.eps > 0;
    const peReasonable = stock.pe === null || (stock.pe > 0 && stock.pe <= 45);
    stock.fundamentalPass = isETF ? true : (revOk && epsOk);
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

    if (isCommonStock && (stock.trustStreak >= 2 || stock.foreignStreak >= 3 || watchlist.includes(stock.code))) {
      candidates.push(stock);
    } else if (watchlist.includes(stock.code)) {
      candidates.push(stock);
    }
  }

  // Pick top 75 candidates (plus ALL watchlist items) to enrich with 4-month K-line & 20MA signals!
  candidates.sort((a, b) => {
    const aw = watchlist.includes(a.code) ? 1 : 0;
    const bw = watchlist.includes(b.code) ? 1 : 0;
    if (aw !== bw) return bw - aw;
    return b.instScore - a.instScore;
  });

  const topPool = candidates.slice(0, 90);

  await mapConcurrent(topPool, 10, async (stock) => {
    const kline = await fetchStockKlineAndSignal(stock.code, stock.market, forceRefresh);
    if (kline) {
      stock.kline = kline;
    }
  });

  const enrichedStocks = topPool
    .filter(s => s.kline && s.kline.volumeLots >= 200) // Filter out illiquid cold stocks (<200 lots/day) unless in watchlist
    .concat(topPool.filter(s => s.kline && s.kline.volumeLots < 200 && watchlist.includes(s.code)));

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

    const signalBoost = sig === 'buy_a' ? 100 : sig === 'buy_b' ? 85 : sig === 'hold' ? 40 : sig === 'overheated' ? 15 : -30;
    const engineBoost = eng === 'ignited' ? 38 : eng === 'cruising' ? 10 : eng === 'overheated_turn' ? -18 : -15;
    const whaleBoost = s.whaleLock === 'heavy' ? 42 : s.whaleLock === 'mild' ? 22 : 0;

    s.totalRankScore = +(s.instScore + signalBoost + engineBoost + whaleBoost + (gate2Pass ? 30 : -20)).toFixed(1);
    finalStocks.push(s);
  }

  finalStocks.sort((a, b) => b.totalRankScore - a.totalRankScore);
  searchIndex.sort((a, b) => a.code.localeCompare(b.code));

  universeCache = {
    updatedAt: new Date().toISOString(),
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
