// Permanent $0 Cloud Memory Store backed by a private GitHub Secret Gist.
// Prevents Render Free Tier 15-minute sleep/spin-down from ever losing user holdings, watchlist, or LINE User ID.

const GIST_FILENAME = 'tw-stock-butler-memory.json';
const GIST_DESC = '台股紅綠燈管家 - 雲端永久記憶庫 (系統自動同步，請勿刪除)';

let cachedGistId = (process.env.GITHUB_GIST_ID || '').trim();
let cachedState = null;
let lastFetchMs = 0;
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

function normalizeState(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    positions: Array.isArray(obj.positions) ? obj.positions : [],
    watchlist: Array.isArray(obj.watchlist) ? obj.watchlist : null,
    lineUserId: typeof obj.lineUserId === 'string' ? obj.lineUserId : '',
    lineSingleBudget: Number(obj.lineSingleBudget) > 0 ? Number(obj.lineSingleBudget) : 0,
    updatedAt: obj.updatedAt || new Date().toISOString()
  };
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
  // 1. If we already know the Gist ID, fetch it directly
  if (cachedGistId) {
    const gist = await fetchJsonGh(`https://api.github.com/gists/${cachedGistId}`, {
      headers: ghHeaders(token)
    });
    const content = gist?.files?.[GIST_FILENAME]?.content;
    cachedState = normalizeState(content ? JSON.parse(content) : {});
    lastFetchMs = Date.now();
    lastError = '';
    return cachedState;
  }

  // 2. Search user's gists for existing secret memory file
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
      lastFetchMs = Date.now();
      lastError = '';
      return cachedState;
    }
  }

  // 3. Not found yet -> automatically create a private Secret Gist!
  const seed = normalizeState(initialSeed || {
    positions: [],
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
  console.log(`☁️ 已自動建立雲端永久記憶庫 (Secret Gist ID: ${cachedGistId})`);
  return cachedState;
}

export async function readCloudMemory(forceFresh = false) {
  const token = getToken();
  if (!token) return null;

  if (!forceFresh && cachedState && Date.now() - lastFetchMs < 15 * 1000) {
    return cachedState;
  }

  try {
    return await discoverOrCreateGist(token);
  } catch (err) {
    lastError = err.message;
    console.error('[CloudMemory Read Error]', err.message);
    return cachedState;
  }
}

export function writeCloudMemory(patch) {
  const token = getToken();
  if (!token) return Promise.resolve(null);

  writeQueue = writeQueue.then(async () => {
    try {
      const current = (await discoverOrCreateGist(token)) || normalizeState({});
      const next = normalizeState({
        ...current,
        ...patch,
        updatedAt: new Date().toISOString()
      });
      cachedState = next;
      lastFetchMs = Date.now();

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
      return next;
    } catch (err) {
      lastError = err.message;
      console.error('[CloudMemory Write Error]', err.message);
      return cachedState;
    }
  });

  return writeQueue;
}
