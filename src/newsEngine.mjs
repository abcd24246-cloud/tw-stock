// 零費用、零 AI API Key「📰 時事新聞與官方重訊趨勢專區」引擎
// 資料源：TWSE 上市重訊 (t187ap04_L)、TPEx 上櫃重訊 (mopsfin_t187ap04_O)、Google News 財經繁中 RSS、Yahoo 奇摩股市 RSS

import {
  UA,
  fetchJson,
  ensureMarketMap,
  getRuntimeMarketMap,
  getMarketRouting,
  fetchStockKlineAndSignal,
  fetchUsStockKline,
  mapYahooBatched,
  parseRocOrIsoDate,
  pickFuzzyField,
  getTaipeiNow
} from './dataEngine.mjs';
import {
  readCloudNewsCache,
  writeCloudNewsCache
} from './cloudStore.mjs';
import {
  resolveStockSector,
  AMBIGUOUS_TW_NAMES,
  TW_FULL_NAME_ALIASES,
  US_STOCK_UNIVERSE
} from '../public/sectorMap.mjs';

// 廣告與雜訊過濾規則
const AD_NOISE_RE = /促銷|抽獎|優惠碼|折扣碼|開箱|買一送一|限時特價|週年慶|購物節|免費領|贈品|開戶送禮|信用卡優惠|福袋|ETF除息廣告|定期定額手續費優惠/;

// 財經股市語境關鍵字（用於無 4 碼代號時確認新聞確實屬於財經／個股範疇）
const FINANCE_CONTEXT_RE = /台股|美股|股市|股價|個股|營收|財報|獲利|虧損|毛利率|營益率|EPS|法說|外資|投信|自營商|法人|買超|賣超|漲停|跌停|盤中|盤後|開盤|收盤|除息|除權|配息|殖利率|目標價|評等|大單|訂單|擴產|出貨|供應鏈|現增|現金增資|減資|私募|可轉債|處置|違約交割|下市|下櫃|半導體|晶圓|伺服器|散熱|載板|矽光子|重電|航運|ADR|經濟日報|工商時報|鉅亨|MoneyDJ|財訊|時報資訊|Yahoo奇摩股市|財經|聯合新聞網|自由財經|中時新聞網/;

// 事件分類關鍵字（依優先序：地雷 > 營收財報 > 訂單法說 > 一般時事）
const MINE_EVENT_RE = /現金增資|現增|減資|私募|可轉債|違約交割|掏空|財報難產|暫停交易|下市|下櫃|處置|虧損擴大|裁員|大火|停工|調降財測/;
const EARNINGS_EVENT_RE = /營收創高|年增|季增|歷史新高|EPS|獲利翻倍|轉虧為盈|毛利率創高|三率三升/;
const CATALYST_EVENT_RE = /法說會|大單|擴產|漲價|缺貨|打入供應鏈|新產品|AI訂單|通過認證|上調目標價/;

export function isNoiseOrAdHeadline(title = '') {
  return AD_NOISE_RE.test(String(title));
}

/**
 * 規則式「事件標籤」分類
 */
export function classifyNewsEvent(title = '', summary = '') {
  const text = `${title} ${summary}`;
  if (MINE_EVENT_RE.test(text)) {
    return { eventType: 'mine', eventLabel: '🚨 籌碼／營運地雷', priority: 4 };
  }
  if (EARNINGS_EVENT_RE.test(text)) {
    return { eventType: 'earnings', eventLabel: '📈 營收／財報焦點', priority: 3 };
  }
  if (CATALYST_EVENT_RE.test(text)) {
    return { eventType: 'catalyst', eventLabel: '🤝 訂單／法說題材', priority: 2 };
  }
  return { eventType: 'general', eventLabel: '📰 一般時事／重訊', priority: 1 };
}

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .trim();
}

async function fetchTextWithTimeout(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        'Accept': 'application/rss+xml, application/xml, text/xml, */*'
      },
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 輕量純文字 RSS 2.0 解析器（不依賴任何第三方套件或 AI）
 */
export function parseRssItems(xmlText = '', fallbackSource = '財經新聞') {
  const items = [];
  const itemBlocks = String(xmlText).match(/<item\b[\s\S]*?<\/item>/gi) || [];

  for (const block of itemBlocks) {
    const rawTitle = (block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]) || '';
    const rawLink = (block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1]) || '';
    const rawPubDate = (block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1]) || '';
    const rawSource = (block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1]) || '';

    let title = decodeXmlEntities(rawTitle).replace(/\s+/g, ' ').trim();
    const link = decodeXmlEntities(rawLink).trim();
    let source = decodeXmlEntities(rawSource).trim();

    // Google News RSS 標題常以「標題 - 媒體名稱」結尾，拆出媒體名稱並保留乾淨標題
    if (!source && title.includes(' - ')) {
      const idx = title.lastIndexOf(' - ');
      const tail = title.slice(idx + 3).trim();
      if (tail.length >= 2 && tail.length <= 20) {
        source = tail;
        title = title.slice(0, idx).trim();
      }
    } else if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(source.length + 3)).trim();
    }

    if (!title) continue;

    let pubMs = Date.parse(decodeXmlEntities(rawPubDate));
    if (!Number.isFinite(pubMs)) pubMs = Date.now();
    const twDt = getTaipeiNow(new Date(pubMs));

    items.push({
      title,
      link,
      source: source || fallbackSource,
      pubMs,
      date: twDt.date,
      isoTime: new Date(pubMs).toISOString()
    });
  }
  return items;
}

/**
 * 嚴格新聞關鍵字防誤匹配引擎：
 * 1. 過濾促銷／抽獎／開箱等雜訊廣告
 * 2. 台股：必須命中「4 碼股號」或「非 2 字通用詞之完整公司簡稱／全稱 ＋ 財經股市語境」
 * 3. 美股：必須命中「$TICKER / (TICKER) / NASDAQ:TICKER / NYSE:TICKER」或「中文正式譯名 ＋ 財經語境」，嚴禁裸匹配 2~3 字母英文單字
 */
export function matchHeadlineToStocks(title = '', source = '', twMarketMap = getRuntimeMarketMap()) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle || isNoiseOrAdHeadline(cleanTitle)) return [];

  const contextStr = `${cleanTitle} ${source || ''}`;
  const hasFinanceContext = FINANCE_CONTEXT_RE.test(contextStr);
  const matched = new Map(); // key `${market}:${symbol}` -> { market, symbol, name }

  // --- A. 台股 4 碼代號精準匹配 ---
  const codeRegex = /(?:^|[^0-9A-Za-z.])([1-9]\d{3})(?![0-9A-Za-z.%])/g;
  let m;
  while ((m = codeRegex.exec(cleanTitle)) !== null) {
    const code = m[1];
    const afterChar = cleanTitle.slice(m.index + m[0].length, m.index + m[0].length + 2);
    // 排除年份、點數、金額、人數等數字誤判（例如 2026年、3000點、1500元）
    if (/^[年月日時分秒億萬元點人家檔倍張股%]/.test(afterChar)) continue;

    const info = twMarketMap.get(code);
    if (!info) continue;

    // 若代號為 19xx / 20xx（易與西元年份重疊），必須帶括號如 (2002) 或標題同時含公司名稱
    if (/^(19|20)\d{2}$/.test(code)) {
      const inParens = new RegExp(`[(（\\[]\\s*${code}\\s*[)）\\]]`).test(cleanTitle);
      const hasName = info.name && cleanTitle.includes(info.name);
      if (!inParens && !hasName) continue;
    }

    matched.set(`TW:${code}`, {
      market: 'TW',
      exchange: info.market,
      symbol: code,
      name: info.name || code
    });
  }

  // --- B. 台股公司全稱／簡稱匹配（須具備財經語境，且嚴禁裸匹配 2 字通用中文詞） ---
  if (hasFinanceContext) {
    // B1. 優先比對完整無歧義公司別名（如「世界先進」、「創意電子」、「全新光電」、「漢翔航空」）
    for (const [code, aliases] of Object.entries(TW_FULL_NAME_ALIASES)) {
      if (matched.has(`TW:${code}`)) continue;
      for (const alias of aliases) {
        if (alias.length >= 2 && cleanTitle.includes(alias)) {
          // 若 alias 本身在 2 字通用詞清單內則跳過
          if (AMBIGUOUS_TW_NAMES.has(alias)) continue;
          const info = twMarketMap.get(code);
          matched.set(`TW:${code}`, {
            market: 'TW',
            exchange: info?.market || 'TWSE',
            symbol: code,
            name: info?.name || alias
          });
          break;
        }
      }
    }

    // B2. 比對官方公司簡稱（排除所有 2 字通用中文詞與過短名稱）
    for (const [code, info] of twMarketMap.entries()) {
      if (matched.has(`TW:${code}`)) continue;
      if (!/^[1-9]\d{3}$/.test(code)) continue;
      const shortName = String(info.name || '').replace(/\*$/, '').trim();
      if (!shortName || shortName.length < 2) continue;
      if (AMBIGUOUS_TW_NAMES.has(shortName) || AMBIGUOUS_TW_NAMES.has(info.name)) continue;

      // 若公司簡稱為純英文縮寫（如 M31、ABC-KY），避免短字母裸匹配
      if (/^[A-Za-z0-9]+$/.test(shortName) && shortName.length <= 3) continue;

      if (cleanTitle.includes(shortName)) {
        matched.set(`TW:${code}`, {
          market: 'TW',
          exchange: info.market,
          symbol: code,
          name: info.name
        });
      }
    }
  }

  // --- C. 美股嚴格匹配（嚴禁裸匹配 2~3 字母短英文單字如 ARM, ON, AMD, MU, F） ---
  for (const u of US_STOCK_UNIVERSE) {
    const sym = u.symbol;
    const explicitDollar = new RegExp(`\\$${sym}(?![A-Za-z])`).test(cleanTitle);
    const explicitParens = new RegExp(`[(（\\[]\\s*${sym}(?:\\.US|-US)?\\s*[)）\\]]`).test(cleanTitle);
    const explicitExchange = new RegExp(`(?:NASDAQ|NYSE)\\s*[:：]\\s*${sym}(?![A-Za-z])`, 'i').test(cleanTitle);

    let zhHit = false;
    if (hasFinanceContext && Array.isArray(u.zhAliases)) {
      zhHit = u.zhAliases.some(alias => alias.length >= 2 && cleanTitle.includes(alias));
    }

    if (explicitDollar || explicitParens || explicitExchange || zhHit) {
      matched.set(`US:${sym}`, {
        market: 'US',
        exchange: 'US',
        symbol: sym,
        name: u.name
      });
    }
  }

  return [...matched.values()];
}

/**
 * 抓取證交所（TWSE）與櫃買中心（TPEx）當日官方重大訊息公開 JSON（8 秒 Timeout ＋ 單點容錯）
 */
async function fetchOfficialMopsAnnouncements(twMarketMap) {
  const endpoints = [
    { source: 'TWSE重訊', exchange: 'TWSE', url: 'https://openapi.twse.com.tw/v1/opendata/t187ap04_L' },
    { source: 'TPEx重訊', exchange: 'TPEX', url: 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap04_O' }
  ];

  const settled = await Promise.allSettled(
    endpoints.map(ep => fetchJson(ep.url, 8000))
  );

  const items = [];
  settled.forEach((res, idx) => {
    const ep = endpoints[idx];
    if (res.status !== 'fulfilled' || !Array.isArray(res.value)) return;

    for (const row of res.value) {
      const rawCode = pickFuzzyField(row, ['公司代號', 'SecuritiesCompanyCode', 'Code']);
      if (!rawCode) continue;
      const code = String(rawCode).trim().toUpperCase();
      if (!/^[1-9]\d{3}$/.test(code)) continue;

      const rawName = pickFuzzyField(row, ['公司名稱', 'CompanyName', 'Name']) || twMarketMap.get(code)?.name || code;
      const rawSubject = pickFuzzyField(row, ['主旨', '主旨 ', 'Subject']) || '';
      const rawDesc = pickFuzzyField(row, ['說明', 'Description']) || '';
      const rawSpeakDate = pickFuzzyField(row, ['發言日期', 'Date', '出表日期']) || '';
      const rawSpeakTime = String(pickFuzzyField(row, ['發言時間', 'Time']) || '090000').padStart(6, '0');

      const subject = String(rawSubject).replace(/\s+/g, ' ').trim();
      if (!subject) continue;

      const isoDate = parseRocOrIsoDate(rawSpeakDate) || getTaipeiNow().date;
      const hh = rawSpeakTime.slice(0, 2) || '09';
      const mm = rawSpeakTime.slice(2, 4) || '00';
      const ss = rawSpeakTime.slice(4, 6) || '00';
      const pubMs = Date.parse(`${isoDate}T${hh}:${mm}:${ss}+08:00`) || Date.now();
      const sfx = ep.exchange === 'TPEX' ? 'TWO' : 'TW';

      items.push({
        market: 'TW',
        exchange: ep.exchange,
        symbol: code,
        name: twMarketMap.get(code)?.name || String(rawName).trim(),
        date: isoDate,
        pubMs,
        isoTime: new Date(pubMs).toISOString(),
        source: ep.source,
        isOfficialMops: true,
        title: subject,
        summary: String(rawDesc).replace(/\s+/g, ' ').slice(0, 220),
        link: `https://tw.stock.yahoo.com/quote/${code}.${sfx}/news`
      });
    }
  });

  return items;
}

/**
 * 批次抓取免費公開台美股 RSS（Google News 財經繁中搜尋 RSS ＋ Yahoo 奇摩股市 RSS，全部 8 秒 Timeout 單點容錯）
 */
async function fetchPublicFinanceRss(twMarketMap) {
  const gnewsUrl = (q) =>
    `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:14d')}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;

  const rssFeeds = [
    { label: 'Yahoo奇摩股市', url: 'https://tw.stock.yahoo.com/rss?category=tw-market' },
    { label: 'Yahoo國際財經', url: 'https://tw.stock.yahoo.com/rss?category=intl-markets' },
    { label: 'Yahoo研究報告', url: 'https://tw.stock.yahoo.com/rss?category=research' },
    { label: 'Google財經', url: gnewsUrl('台積電 2330 OR 鴻海 2317 OR 聯發科 2454 OR 廣達 2382 OR 緯穎 6669') },
    { label: 'Google財經', url: gnewsUrl('金像電 2368 OR 台光電 2383 OR 欣興 3037 OR 南電 8046 OR 健鼎 3044') },
    { label: 'Google財經', url: gnewsUrl('奇鋐 3017 OR 雙鴻 3324 OR 健策 3653 OR 勤誠 8210') },
    { label: 'Google財經', url: gnewsUrl('光聖 6442 OR 上詮 3363 OR 波若威 3163 OR 華星光 4979 OR 聯鈞 3450') },
    { label: 'Google財經', url: gnewsUrl('華城 1519 OR 中興電 1513 OR 士電 1503 OR 長榮海運 2603 OR 陽明海運 2609') },
    { label: 'Google財經', url: gnewsUrl('弘塑 3131 OR 辛耘 3583 OR 日月光投控 3711 OR 京元電子 2449 OR 世界先進 5347') },
    { label: 'Google財經', url: gnewsUrl('世芯-KY 3661 OR 創意電子 3443 OR 信驊 5274 OR 智邦 2345 OR 群聯 8299') },
    { label: 'Google財經', url: gnewsUrl('台股 現金增資 OR 私募 OR 可轉債 OR 處置股 OR 法說會 OR 營收創高') },
    { label: 'Google美股', url: gnewsUrl('輝達 NVDA OR 台積電ADR TSM OR 博通 AVGO OR 超微 AMD') },
    { label: 'Google美股', url: gnewsUrl('微軟 MSFT OR 蘋果公司 AAPL OR 美光 MU OR 艾司摩爾 ASML OR 特斯拉 TSLA') }
  ];

  // 分批抓取 RSS，單一來源逾時或失敗完全不影響整體
  const rawXmlResults = await Promise.allSettled(
    rssFeeds.map(f => fetchTextWithTimeout(f.url, 8000).then(xml => ({ label: f.label, xml })))
  );

  const matchedEvents = [];
  for (const res of rawXmlResults) {
    if (res.status !== 'fulfilled' || !res.value?.xml) continue;
    const parsed = parseRssItems(res.value.xml, res.value.label);
    for (const item of parsed) {
      const hits = matchHeadlineToStocks(item.title, item.source, twMarketMap);
      for (const h of hits) {
        matchedEvents.push({
          market: h.market,
          exchange: h.exchange,
          symbol: h.symbol,
          name: h.name,
          date: item.date,
          pubMs: item.pubMs,
          isoTime: item.isoTime,
          source: item.source,
          isOfficialMops: false,
          title: item.title,
          summary: '',
          link: item.link
        });
      }
    }
  }
  return matchedEvents;
}

// 記憶體快取（搭配雲端 Gist tw-stock-news-cache.json 持久化）
let memoryNewsCache = null;
let lastNewsSyncMs = 0;

/**
 * 同步並建構「近 14 日時事新聞與官方重訊趨勢專區」合併卡片與 K 線位階檢核
 * 注意：此函式僅更新網頁與雲端快取，絕不發送 LINE 推播！
 */
export async function syncNewsTrendsData(forceRefresh = false) {
  if (!forceRefresh && memoryNewsCache && Date.now() - lastNewsSyncMs < 30 * 60 * 1000) {
    return memoryNewsCache;
  }

  if (!forceRefresh) {
    const cloudCached = await readCloudNewsCache(false);
    if (cloudCached && Array.isArray(cloudCached.cards) && cloudCached.cards.length > 0) {
      const ageMs = Date.now() - (Date.parse(cloudCached.updatedAt) || 0);
      if (ageMs < 4 * 3600 * 1000) {
        memoryNewsCache = cloudCached;
        lastNewsSyncMs = Date.now();
        return cloudCached;
      }
    }
  }

  const twMarketMap = await ensureMarketMap(false);
  const [mopsItems, rssItems] = await Promise.all([
    fetchOfficialMopsAnnouncements(twMarketMap),
    fetchPublicFinanceRss(twMarketMap)
  ]);

  const nowMs = Date.now();
  const cutoff14dMs = nowMs - 14 * 24 * 3600 * 1000;
  const cutoff7dMs = nowMs - 7 * 24 * 3600 * 1000;

  // 以 market:symbol 為唯一鍵合併同檔多則新聞／重訊
  const grouped = new Map();

  for (const raw of [...mopsItems, ...rssItems]) {
    if (raw.pubMs < cutoff14dMs) continue;
    const key = `${raw.market}:${raw.symbol}`;
    const cls = classifyNewsEvent(raw.title, raw.summary);

    if (!grouped.has(key)) {
      const secInfo = resolveStockSector(
        raw.symbol,
        '',
        raw.market === 'US' ? 'US' : raw.exchange
      );
      grouped.set(key, {
        key,
        market: raw.market,       // 'TW' | 'US'
        exchange: raw.exchange,   // 'TWSE' | 'TPEX' | 'US'
        symbol: raw.symbol,
        name: raw.name,
        sector: secInfo.primary,
        allSectors: secInfo.allSectors,
        titleDedup: new Set(),
        newsItems: []
      });
    }

    const bucket = grouped.get(key);
    const normTitleKey = raw.title.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 28).toLowerCase();
    if (bucket.titleDedup.has(normTitleKey)) continue;
    bucket.titleDedup.add(normTitleKey);

    bucket.newsItems.push({
      date: raw.date,
      mmdd: raw.date.slice(5).replace('-', '/'),
      pubMs: raw.pubMs,
      isoTime: raw.isoTime,
      source: raw.source,
      isOfficialMops: raw.isOfficialMops,
      eventType: cls.eventType,
      eventLabel: cls.eventLabel,
      priority: cls.priority,
      title: raw.title,
      link: raw.link
    });
  }

  // 排序並挑選前 48 檔熱門新聞／重訊標的補齊日 K 線、支撐壓力與話題起點漲跌幅
  const mergedList = [...grouped.values()].map(card => {
    card.newsItems.sort((a, b) => b.pubMs - a.pubMs);
    const allIn14d = card.newsItems;
    const earliestDate = allIn14d[allIn14d.length - 1]?.date || getTaipeiNow().date;
    const count7d = allIn14d.filter(n => n.pubMs >= cutoff7dMs).length;
    const hasMine = allIn14d.some(n => n.eventType === 'mine');
    const hasEarnings = allIn14d.some(n => n.eventType === 'earnings');
    const hasCatalyst = allIn14d.some(n => n.eventType === 'catalyst');

    // 主事件標籤（地雷優先 > 營收財報 > 訂單法說 > 一般時事）
    let primaryEventType = 'general';
    let primaryEventLabel = '📰 一般時事／重訊';
    if (hasMine) {
      primaryEventType = 'mine';
      primaryEventLabel = '🚨 籌碼／營運地雷';
    } else if (hasEarnings) {
      primaryEventType = 'earnings';
      primaryEventLabel = '📈 營收／財報焦點';
    } else if (hasCatalyst) {
      primaryEventType = 'catalyst';
      primaryEventLabel = '🤝 訂單／法說題材';
    }

    return {
      key: card.key,
      market: card.market,
      exchange: card.exchange,
      symbol: card.symbol,
      name: card.name,
      sector: card.sector,
      allSectors: card.allSectors,
      primaryEventType,
      primaryEventLabel,
      hasMine,
      hasEarnings,
      hasCatalyst,
      count7d: Math.max(count7d, 1),
      total14d: allIn14d.length,
      latestPubMs: allIn14d[0]?.pubMs || 0,
      latestDate: allIn14d[0]?.date || '',
      latestMMDD: allIn14d[0]?.mmdd || '',
      earliestTopicDate: earliestDate,
      newsItems: allIn14d.slice(0, 10)
    };
  });

  // 依「地雷警示 / 近 7 日熱度 / 最新時間」排序，控制批次 K 線抓取上限防超時
  mergedList.sort((a, b) =>
    (Number(b.hasMine) - Number(a.hasMine)) ||
    (b.count7d - a.count7d) ||
    (b.latestPubMs - a.latestPubMs)
  );

  const selectedCards = mergedList.slice(0, 48);

  // 透過 Yahoo 4 併發 / 350ms 節流補齊日 K 線與位階檢核
  await mapYahooBatched(selectedCards, async (card) => {
    let kline = null;
    if (card.market === 'US') {
      kline = await fetchUsStockKline(card.symbol, false);
    } else {
      const routing = getMarketRouting(card.symbol, card.exchange);
      kline = await fetchStockKlineAndSignal(card.symbol, routing.market, false);
    }

    if (!kline || !Array.isArray(kline.bars) || kline.bars.length === 0) {
      card.close = null;
      card.changePct = 0;
      card.topicBaseDate = card.earliestTopicDate;
      card.topicBasePrice = null;
      card.topicReturnPct = 0;
      card.bullTrapWarning = false;
      card.bullTrapLabel = '';
      card.kline = null;
      return;
    }

    const bars = kline.bars;
    const lastBar = bars[bars.length - 1];
    // 話題起點基準價：最早焦點新聞發布日（遇休市順延至次一交易日）之收盤價
    const baseBar = bars.find(b => b.date >= card.earliestTopicDate) || lastBar;
    const topicBasePrice = baseBar.close;
    const topicReturnPct = topicBasePrice > 0
      ? +(((lastBar.close - topicBasePrice) / topicBasePrice) * 100).toFixed(2)
      : 0;

    // 防「高檔利多出貨」位階交叉檢核：出現營收/訂單利多，但停損距離 > 8% 或逼近 R1/R2 前高壓力 < 3%
    const nearRes = Boolean(kline.structure?.nearResistanceWarning);
    const highStopRisk = Number(kline.stopRiskPct) > 8;
    const hasBullNews = card.hasEarnings || card.hasCatalyst;
    const bullTrapWarning = hasBullNews && (highStopRisk || nearRes);

    card.close = kline.close;
    card.change = kline.change;
    card.changePct = kline.changePct;
    card.lastPriceDate = kline.lastDate;
    card.topicBaseDate = baseBar.date;
    card.topicBasePrice = topicBasePrice;
    card.topicReturnPct = topicReturnPct;
    card.stopRiskPct = kline.stopRiskPct;
    card.stopRiskHigh = highStopRisk;
    card.structure = kline.structure;
    card.bullTrapWarning = bullTrapWarning;
    card.bullTrapLabel = bullTrapWarning ? '⚠️ 高檔利多，嚴防主力出貨（勿追高）' : '';
    card.kline = {
      lastDate: kline.lastDate,
      close: kline.close,
      change: kline.change,
      changePct: kline.changePct,
      ma5: kline.ma5,
      ma20: kline.ma20,
      ma60: kline.ma60,
      ma20Rising: kline.ma20Rising,
      kdK: kline.kdK,
      kdD: kline.kdD,
      prevMacdOsc: kline.prevMacdOsc,
      macdOsc: kline.macdOsc,
      swingStopLoss: kline.swingStopLoss,
      stopRiskPct: kline.stopRiskPct,
      structure: kline.structure,
      bars: bars.slice(-60) // 保留近 60 日 K 線供詳情頁繪製 K 線＋5/20/60MA＋成交量＋R1/R2/S1/S2
    };
  }, { concurrency: 4, batchDelayMs: 350 });

  const validCards = selectedCards
    .filter(c => c.newsItems.length > 0)
    .sort((a, b) => b.latestPubMs - a.latestPubMs);

  // 建立台股近 7 日快篩索引（供紅綠燈選股區與持股管家雙區連動顯示最新 3 則與地雷警告）
  const twQuickMap = {};
  for (const c of validCards) {
    if (c.market !== 'TW') continue;
    const recent7d = c.newsItems.filter(n => n.pubMs >= cutoff7dMs).slice(0, 3);
    if (recent7d.length > 0 || c.hasMine) {
      twQuickMap[c.symbol] = {
        hasMine: c.hasMine,
        mineTitle: c.newsItems.find(n => n.eventType === 'mine')?.title || '',
        bullTrapWarning: c.bullTrapWarning,
        topicReturnPct: c.topicReturnPct,
        items: (recent7d.length > 0 ? recent7d : c.newsItems.slice(0, 3)).map(n => ({
          date: n.mmdd,
          source: n.source,
          eventType: n.eventType,
          eventLabel: n.eventLabel,
          title: n.title,
          link: n.link
        }))
      };
    }
  }

  const payload = {
    updatedAt: new Date().toISOString(),
    totalCards: validCards.length,
    mopsCount: mopsItems.length,
    rssMatchedCount: rssItems.length,
    cards: validCards,
    twQuickMap
  };

  memoryNewsCache = payload;
  lastNewsSyncMs = Date.now();
  await writeCloudNewsCache(payload);
  return payload;
}

export async function getCachedOrSyncNews() {
  if (memoryNewsCache) return memoryNewsCache;
  const cloud = await readCloudNewsCache(false);
  if (cloud && Array.isArray(cloud.cards)) {
    memoryNewsCache = cloud;
    lastNewsSyncMs = Date.now();
    return cloud;
  }
  return syncNewsTrendsData(false);
}
