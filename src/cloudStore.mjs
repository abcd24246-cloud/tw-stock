// Permanent $0 Cloud Memory Store backed by a private GitHub Secret Gist (with local disk mirror for offline dev).
// Persists: positions (with highestPrice & lastAlertRecord), closedTrades, watchlist, lineUserId, lineSingleBudget,
// alertDedup (morning US alert & daily system error dedup), and newsCache (tw-stock-news-cache.json).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const LOCAL_CLOUD_FALLBACK = path.join(DATA_DIR, 'cloud_memory_mirror.json');
const LOCAL_NEWS_FALLBACK = path.join(DATA_DIR, 'news_cache_mirror.json');

const GIST_FILENAME = 'tw-stock-butler-memory.json';
const GIST_NEWS_FILENAME = 'tw-stock-news-cache.json';
const GIST_DESC = '台股紅綠燈管家 - 雲端永久記憶庫 (系統自動同步，請勿刪除)';

let cachedGistId = (process.env.GITHUB_GIST_ID || '').trim();
let cachedState = null;
let cachedNews = null;
let lastFetchMs = 0;
let lastNewsFetchMs = 0;
let lastError = '';
let writeQueue = Promise.resolve();

function getToken() {
  return (process.env.GITHUB_GIST_TOKEN || process.env.GITHUB_TOKEN || '').trim();
}

export function isCloudMemoryConfigured() {
  return Boolean(getToken());
}

export function getCloudMemoryInfo() {
  return {
    enabled: isCloudMemoryConfigured(),
    connected: Boolean(cachedGistId && !lastError),
    gistId: cachedGistId ? `${cachedGistId.slice(0, 6)}...` : null,
    mode: isCloudMemoryConfigured() ? 'github_secret_gist' : 'local_disk_mirror',
    error: lastError || null
  };
}

function ghHeaders(token) {
  return {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'tw-stock-traffic-light-butler',
    'X-GitHub-Api-Version': '2022-11-28',
    'Cache-Control': 'no-cache'
  };
}

function normalizePositionItem(p) {
  if (!p || typeof p !== 'object' || !p.code) return null;
  const buyPrice = Number(p.buyPrice) || 0;
  const hi = Math.max(buyPrice, Number(p.highestPrice) || 0, Number(p.peakPrice) || 0);
  const lar = p.lastAlertRecord && typeof p.lastAlertRecord === 'object' ? p.lastAlertRecord : {};
  return {
    id: p.id || `${String(p.code).trim().toUpperCase()}_${p.isSim !== false ? 'sim' : 'real'}`,
    code: String(p.code).trim().toUpperCase(),
    name: String(p.name || p.code).trim(),
    sector: String(p.sector || '').trim(),
    buyPrice,
    highestPrice: hi,
    peakPrice: hi,
    shares: Math.max(1, Math.round(Number(p.shares) || 100)),
    stopPrice: Number(p.stopPrice) || 0,
    targetPrice: Number(p.targetPrice) || 0,
    horizon: p.horizon === 'mid' ? 'mid' : 'short',
    defenseStyle: p.defenseStyle === 'anti_whipsaw' ? 'anti_whipsaw' : 'standard',
    buyDate: p.buyDate || new Date().toISOString().slice(0, 10),
    isSim: p.isSim !== false,
    lastQuotePrice: Number(p.lastQuotePrice) || null,
    lastQuoteTime: p.lastQuoteTime || '',
    lastAlertRecord: {
      stopLoss: typeof lar.stopLoss === 'string' ? lar.stopLoss : '',
      takeProfit: typeof lar.takeProfit === 'string' ? lar.takeProfit : '',
      trailingStop: typeof lar.trailingStop === 'string' ? lar.trailingStop : '',
      breakMA20: typeof lar.breakMA20 === 'string' ? lar.breakMA20 : ''
    }
  };
}

export function normalizeState(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const dedup = obj.alertDedup && typeof obj.alertDedup === 'object' ? obj.alertDedup : {};
  return {
    positions: Array.isArray(obj.positions)
      ? obj.positions.map(normalizePositionItem).filter(Boolean)
      : [],
    closedTrades: Array.isArray(obj.closedTrades) ? obj.closedTrades.slice(0, 300) : [],
    watchlist: Array.isArray(obj.watchlist) ? obj.watchlist : null,
    lineUserId: typeof obj.lineUserId === 'string' ? obj.lineUserId : '',
    lineSingleBudget: Number(obj.lineSingleBudget) > 0 ? Number(obj.lineSingleBudget) : 0,
    alertDedup: {
      morningUsAlertDate: typeof dedup.morningUsAlertDate === 'string' ? dedup.morningUsAlertDate : '',
      dailyPushDate: typeof dedup.dailyPushDate === 'string' ? dedup.dailyPushDate : '',
      systemErrorAlertDate: typeof dedup.systemErrorAlertDate === 'string' ? dedup.systemErrorAlertDate : '',
      lastSystemError: typeof dedup.lastSystemError === 'string' ? dedup.lastSystemError : ''
    },
    updatedAt: obj.updatedAt || new Date().toISOString()
  };
}

async function readLocalMirror(filePath, fallbackVal = null) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallbackVal;
  }
}

async function writeLocalMirror(filePath, data) {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

async function fetchJsonGh(url, options = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`GitHub Gist HTTP ${res.status}: ${txt.slice(0, 160)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function discoverOrCreateGist(token, initialSeed = null) {
  if (cachedGistId) {
    const gist = await fetchJsonGh(`https://api.github.com/gists/${cachedGistId}`, {
      headers: ghHeaders(token)
    });
    const content = gist?.files?.[GIST_FILENAME]?.content;
    cachedState = normalizeState(content ? JSON.parse(content) : {});
    const newsContent = gist?.files?.[GIST_NEWS_FILENAME]?.content;
    if (newsContent) {
      try {
        cachedNews = JSON.parse(newsContent);
        lastNewsFetchMs = Date.now();
      } catch {}
    }
    lastFetchMs = Date.now();
    lastError = '';
    await writeLocalMirror(LOCAL_CLOUD_FALLBACK, cachedState);
    return cachedState;
  }

  const list = await fetchJsonGh('https://api.github.com/gists?per_page=100', {
    headers: ghHeaders(token)
  });

  if (Array.isArray(list)) {
    const found = list.find(g => g?.files && g.files[GIST_FILENAME]);
    if (found?.id) {
      cachedGistId = found.id;
      const full = await fetchJsonGh(`https://api.github.com/gists/${cachedGistId}`, {
        headers: ghHeaders(token)
      });
      const content = full?.files?.[GIST_FILENAME]?.content;
      cachedState = normalizeState(content ? JSON.parse(content) : {});
      const newsContent = full?.files?.[GIST_NEWS_FILENAME]?.content;
      if (newsContent) {
        try {
          cachedNews = JSON.parse(newsContent);
          lastNewsFetchMs = Date.now();
        } catch {}
      }
      lastFetchMs = Date.now();
      lastError = '';
      await writeLocalMirror(LOCAL_CLOUD_FALLBACK, cachedState);
      return cachedState;
    }
  }

  const seed = normalizeState(initialSeed || {
    positions: [],
    closedTrades: [],
    watchlist: ['2330', '2317', '2454'],
    lineUserId: ''
  });
  const created = await fetchJsonGh('https://api.github.com/gists', {
    method: 'POST',
    headers: ghHeaders(token),
    body: JSON.stringify({
      description: GIST_DESC,
      public: false,
      files: {
        [GIST_FILENAME]: {
          content: JSON.stringify(seed, null, 2)
        }
      }
    })
  });

  cachedGistId = created.id;
  cachedState = seed;
  lastFetchMs = Date.now();
  lastError = '';
  await writeLocalMirror(LOCAL_CLOUD_FALLBACK, cachedState);
  console.log(`☁️ 已自動建立雲端永久記憶庫 (Secret Gist ID: ${cachedGistId})`);
  return cachedState;
}

export async function readCloudMemory(forceFresh = false) {
  const token = getToken();
  if (!token) {
    if (!forceFresh && cachedState) return cachedState;
    const local = await readLocalMirror(LOCAL_CLOUD_FALLBACK, {});
    cachedState = normalizeState(local);
    return cachedState;
  }

  if (!forceFresh && cachedState && Date.now() - lastFetchMs < 15 * 1000) {
    return cachedState;
  }

  try {
    return await discoverOrCreateGist(token);
  } catch (err) {
    lastError = err.message;
    console.error('[CloudMemory Read Error]', err.message);
    if (cachedState) return cachedState;
    const local = await readLocalMirror(LOCAL_CLOUD_FALLBACK, {});
    cachedState = normalizeState(local);
    return cachedState;
  }
}

export function writeCloudMemory(patch) {
  const token = getToken();

  writeQueue = writeQueue.then(async () => {
    try {
      const current = token
        ? ((await discoverOrCreateGist(token)) || normalizeState({}))
        : normalizeState((await readLocalMirror(LOCAL_CLOUD_FALLBACK, cachedState || {})));

      const mergedAlertDedup = patch?.alertDedup
        ? { ...(current.alertDedup || {}), ...patch.alertDedup }
        : current.alertDedup;

      const next = normalizeState({
        ...current,
        ...patch,
        alertDedup: mergedAlertDedup,
        updatedAt: new Date().toISOString()
      });
      cachedState = next;
      lastFetchMs = Date.now();
      await writeLocalMirror(LOCAL_CLOUD_FALLBACK, next);

      if (token && cachedGistId) {
        await fetchJsonGh(`https://api.github.com/gists/${cachedGistId}`, {
          method: 'PATCH',
          headers: ghHeaders(token),
          body: JSON.stringify({
            description: GIST_DESC,
            files: {
              [GIST_FILENAME]: {
                content: JSON.stringify(next, null, 2)
              }
            }
          })
        });
        lastError = '';
      }
      return next;
    } catch (err) {
      lastError = err.message;
      console.error('[CloudMemory Write Error]', err.message);
      return cachedState;
    }
  });

  return writeQueue;
}

/**
 * 讀取與寫入雲端永久新聞／重訊快取（存入同一私密 Gist 之 tw-stock-news-cache.json）
 */
export async function readCloudNewsCache(forceFresh = false) {
  const token = getToken();
  if (!token) {
    if (!forceFresh && cachedNews) return cachedNews;
    cachedNews = await readLocalMirror(LOCAL_NEWS_FALLBACK, null);
    return cachedNews;
  }

  if (!forceFresh && cachedNews && Date.now() - lastNewsFetchMs < 60 * 1000) {
    return cachedNews;
  }

  try {
    await discoverOrCreateGist(token);
    if (cachedNews) return cachedNews;
    return await readLocalMirror(LOCAL_NEWS_FALLBACK, null);
  } catch {
    return cachedNews || (await readLocalMirror(LOCAL_NEWS_FALLBACK, null));
  }
}

export function writeCloudNewsCache(newsPayload) {
  const token = getToken();

  writeQueue = writeQueue.then(async () => {
    try {
      cachedNews = newsPayload;
      lastNewsFetchMs = Date.now();
      await writeLocalMirror(LOCAL_NEWS_FALLBACK, newsPayload);

      if (token) {
        if (!cachedGistId) await discoverOrCreateGist(token);
        if (cachedGistId) {
          await fetchJsonGh(`https://api.github.com/gists/${cachedGistId}`, {
            method: 'PATCH',
            headers: ghHeaders(token),
            body: JSON.stringify({
              description: GIST_DESC,
              files: {
                [GIST_NEWS_FILENAME]: {
                  content: JSON.stringify(newsPayload)
                }
              }
            })
          }, 15000);
          lastError = '';
        }
      }
      return newsPayload;
    } catch (err) {
      console.error('[CloudNews Write Error]', err.message);
      return cachedNews;
    }
  });

  return writeQueue;
}
