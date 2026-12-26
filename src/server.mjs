import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildScreenerData,
  getSingleStockDetail,
  getWatchlist,
  saveWatchlist,
  getPositions,
  savePositions,
  getClosedTrades,
  saveClosedTrades,
  evaluateCircuitBreaker,
  estimateNetPnl,
  getTaipeiNow
} from './dataEngine.mjs';
import {
  getLineStatus,
  verifyLineSignature,
  sendLinePush,
  buildDailyReportText,
  handleLineWebhookEvents,
  rememberLineBudget,
  getSavedLineBudget,
  runIntradayHoldingsRadar,
  runMorningUsCrashCheck,
  reportSystemErrorOncePerDay
} from './lineBot.mjs';
import {
  syncNewsTrendsData,
  getCachedOrSyncNews
} from './newsEngine.mjs';
import {
  getCloudMemoryInfo,
  readCloudMemory,
  writeCloudMemory,
  readCloudNewsCache
} from './cloudStore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3888);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function sendCronAck(req, res, status, data) {
  if (req.method === 'HEAD') {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    return res.end();
  }
  return sendJson(res, status, data);
}

async function readBody(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  return Buffer.concat(chunks).toString('utf8');
}

// =====================================================================
// 【規格 14】網頁簡易訪問密碼鎖（APP_ACCESS_PIN）
// =====================================================================
function getAccessPin() {
  return (process.env.APP_ACCESS_PIN || '').trim();
}

function isPinRequired() {
  return Boolean(getAccessPin());
}

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyRequestPin(req, candidatePin = '') {
  const expected = getAccessPin();
  if (!expected) return true; // 未設定環境變數時維持直接進入（方便本機開發）

  const headerPin = String(req.headers['x-app-pin'] || '').trim();
  const authHeader = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  const provided = candidatePin || headerPin || authHeader;
  if (!provided) return false;
  return safeTimingEqual(provided, expected);
}

function verifyCronOrPin(req, url) {
  const hasCron = Boolean((process.env.CRON_SECRET || '').trim());
  const hasPin = isPinRequired();
  if (hasCron && hasPin) return verifyCronSecret(req, url) || verifyRequestPin(req);
  if (hasCron) return verifyCronSecret(req, url);
  if (hasPin) return verifyRequestPin(req);
  return true;
}
function verifyCronSecret(req, url) {
  const secret = (process.env.CRON_SECRET || '').trim();
  if (!secret) return true;
  const queryKey = String(url.searchParams.get('key') || '').trim();
  const headerKey = String(req.headers['x-cron-secret'] || '').trim();
  const provided = queryKey || headerKey;
  if (!provided) return false;
  return safeTimingEqual(provided, secret);
}

const cronJobStates = {
  'morning-check': { isRunning: false, runCount: 0, lastStartedAt: null, lastFinishedAt: null, lastResult: null, lastError: null },
  'check-holdings': { isRunning: false, runCount: 0, lastStartedAt: null, lastFinishedAt: null, lastResult: null, lastError: null },
  'news-sync': { isRunning: false, runCount: 0, lastStartedAt: null, lastFinishedAt: null, lastResult: null, lastError: null },
  'daily-push': { isRunning: false, runCount: 0, lastStartedAt: null, lastFinishedAt: null, lastResult: null, lastError: null }
};

async function runDailyPostMarketLinePush() {
  const status = await getLineStatus();
  if (!status.ready) {
    return { ok: false, skipped: true, reason: 'LINE 尚未綁定完成' };
  }
  const todayTaipei = getTaipeiNow().date;
  const cloud = await readCloudMemory(true);
  if (cloud?.alertDedup?.dailyPushDate === todayTaipei) {
    return { ok: true, skipped: true, deduplicated: true, pushedDate: todayTaipei };
  }
  const universe = await buildScreenerData(true);
  const text = await buildDailyReportText(universe);
  await sendLinePush(text);
  await writeCloudMemory({
    alertDedup: {
      dailyPushDate: todayTaipei
    }
  });
  return { ok: true, pushedDate: todayTaipei, instDate: universe.latestInstDate };
}

function triggerBackgroundCronJob(jobName, asyncWorker) {
  const st = cronJobStates[jobName];
  if (st.isRunning) {
    return {
      ok: true,
      job: jobName,
      status: 'already_running_skipped',
      isRunning: true,
      lastStartedAt: st.lastStartedAt
    };
  }

  st.isRunning = true;
  st.runCount += 1;
  st.lastStartedAt = new Date().toISOString();
  st.lastError = null;

  // 非同步背景執行，確保 HTTP 端點在 < 1 秒（數毫秒內）立即回傳 200 OK
  setImmediate(async () => {
    try {
      const res = await asyncWorker();
      st.lastResult = res;
      st.lastFinishedAt = new Date().toISOString();
    } catch (err) {
      st.lastError = err.message || String(err);
      st.lastFinishedAt = new Date().toISOString();
      console.error(`[Cron ${jobName} Error]`, st.lastError);
      await reportSystemErrorOncePerDay(jobName, st.lastError);
    } finally {
      st.isRunning = false;
    }
  });

  return {
    ok: true,
    job: jobName,
    status: 'accepted_background',
    isRunning: true,
    triggeredAt: st.lastStartedAt
  };
}

// 伺服器常駐期間之內建台北時間排程巡檢（每 60 秒檢查一次，與外部 cron-job.org 互補且共用互斥鎖與雲端防重複）
const internalScheduleMarks = {
  morningDate: '',
  holdingSlot: '',
  newsSlot: '',
  postMarketDate: ''
};

function startInternalTaipeiScheduler() {
  setInterval(() => {
    const tw = getTaipeiNow();

    // 1. 週一至週五 08:30 美股隔夜重挫撤單警報
    if (tw.isWeekday && tw.hm === '08:30' && internalScheduleMarks.morningDate !== tw.date) {
      internalScheduleMarks.morningDate = tw.date;
      triggerBackgroundCronJob('morning-check', () => runMorningUsCrashCheck(true));
    }

    // 2. 週一至週五 09:00–13:30 每 5 分鐘盤中持股賣出雷達
    const mins = Number(tw.hm.slice(3, 5));
    const slotKey = `${tw.date}_${tw.hm}`;
    if (tw.isWeekday && tw.hmNum >= 900 && tw.hmNum <= 1330 && mins % 5 === 0 && internalScheduleMarks.holdingSlot !== slotKey) {
      internalScheduleMarks.holdingSlot = slotKey;
      triggerBackgroundCronJob('check-holdings', () => runIntradayHoldingsRadar());
    }

    // 3. 每日 06:15 與 16:15 同步時事新聞與官方重訊快取（僅更新快取，不發 LINE）
    if ((tw.hm === '06:15' || tw.hm === '16:15') && internalScheduleMarks.newsSlot !== slotKey) {
      internalScheduleMarks.newsSlot = slotKey;
      triggerBackgroundCronJob('news-sync', () => syncNewsTrendsData(true));
    }

    // 4. 週一至週五 16:10 收盤 LINE 日報暨持股破月線檢查
    if (tw.isWeekday && tw.hm === '16:10' && internalScheduleMarks.postMarketDate !== tw.date) {
      internalScheduleMarks.postMarketDate = tw.date;
      triggerBackgroundCronJob('daily-push', runDailyPostMarketLinePush);
    }
  }, 45 * 1000).unref();
}

export function createAppServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://localhost:${PORT}`);
      const pathname = url.pathname;

      if (pathname === '/healthz') {
        return sendCronAck(req, res, 200, { ok: true, taipei: getTaipeiNow() });
      }

      // --- 訪問密碼鎖驗證 API ---
      if (pathname === '/api/auth/status' && req.method === 'GET') {
        return sendJson(res, 200, {
          pinRequired: isPinRequired(),
          authenticated: verifyRequestPin(req)
        });
      }

      if (pathname === '/api/auth/verify' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        if (!verifyRequestPin(req, String(body.pin || '').trim())) {
          return sendJson(res, 401, { ok: false, error: '通行密碼錯誤，請重新輸入' });
        }
        return sendJson(res, 200, { ok: true });
      }

      // --- 外部防休眠喚醒排程接口群（< 1 秒立即回傳 200 OK；同時支援 GET 與 HEAD 以防 cron-job.org 回報 Response data too big） ---
      if (pathname === '/api/cron/morning-check' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!verifyCronSecret(req, url)) {
          return sendCronAck(req, res, 403, { ok: false, error: 'Forbidden: Invalid CRON_SECRET' });
        }
        const ack = triggerBackgroundCronJob('morning-check', () => runMorningUsCrashCheck(true));
        return sendCronAck(req, res, 200, ack);
      }

      if (pathname === '/api/cron/check-holdings' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!verifyCronSecret(req, url)) {
          return sendCronAck(req, res, 403, { ok: false, error: 'Forbidden: Invalid CRON_SECRET' });
        }
        const ack = triggerBackgroundCronJob('check-holdings', () => runIntradayHoldingsRadar());
        return sendCronAck(req, res, 200, ack);
      }

      if (pathname === '/api/cron/news-sync' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!verifyCronSecret(req, url)) {
          return sendCronAck(req, res, 403, { ok: false, error: 'Forbidden: Invalid CRON_SECRET' });
        }
        const ack = triggerBackgroundCronJob('news-sync', async () => {
          const news = await syncNewsTrendsData(true);
          return {
            updatedAt: news.updatedAt,
            totalCards: news.totalCards,
            mopsCount: news.mopsCount,
            rssMatchedCount: news.rssMatchedCount,
            linePushSent: false // 嚴格遵守不發送 LINE 推播
          };
        });
        return sendCronAck(req, res, 200, ack);
      }

      if (pathname === '/api/cron/daily-push' && (req.method === 'GET' || req.method === 'HEAD')) {
        if (!verifyCronSecret(req, url)) {
          return sendCronAck(req, res, 403, { ok: false, error: 'Forbidden: Invalid CRON_SECRET' });
        }
        const ack = triggerBackgroundCronJob('daily-push', runDailyPostMarketLinePush);
        return sendCronAck(req, res, 200, ack);
      }

      if (pathname === '/api/cron/status' && req.method === 'GET') {
        if (!verifyCronOrPin(req, url)) {
          return sendJson(res, 403, { ok: false, error: 'Forbidden' });
        }
        return sendJson(res, 200, { ok: true, jobs: cronJobStates });
      }

      // --- 主選股器資料 API ---
      if (pathname === '/api/screener' && req.method === 'GET') {
        const force = url.searchParams.get('refresh') === '1';
        if (force && !verifyRequestPin(req)) {
          return sendJson(res, 401, { error: 'Unauthorized: 手動刷新須通過 APP_ACCESS_PIN 驗證' });
        }

        const clientCodesRaw = url.searchParams.get('codes') || '';
        const clientCodes = clientCodesRaw
          .split(',')
          .map(s => s.trim().toUpperCase())
          .filter(Boolean)
          .slice(0, 30);

        const [universe, watchlist, positions, closedTrades, savedBudget, cachedNews] = await Promise.all([
          buildScreenerData(force),
          getWatchlist(),
          getPositions(),
          getClosedTrades(),
          getSavedLineBudget(),
          readCloudNewsCache(false)
        ]);

        const codesInList = new Set(universe.stocks.map(s => s.code));
        const mustIncludeCodes = [...new Set([...watchlist, ...positions.map(p => p.code), ...clientCodes])];
        const extraWatch = [];
        for (const code of mustIncludeCodes) {
          if (!codesInList.has(code)) {
            const detail = await getSingleStockDetail(code);
            if (detail) {
              codesInList.add(code);
              extraWatch.push(detail);
            }
          }
        }

        return sendJson(res, 200, {
          updatedAt: universe.updatedAt,
          latestPriceDate: universe.latestPriceDate,
          latestInstDate: universe.latestInstDate,
          instDates: universe.instDates,
          totalScanned: universe.totalScanned,
          marketWeather: universe.marketWeather,
          restrictionStatus: universe.restrictionStatus,
          hotSectors: universe.hotSectors,
          cloudMemory: getCloudMemoryInfo(),
          pinRequired: isPinRequired(),
          watchlist,
          positions,
          closedTrades,
          circuitBreaker: evaluateCircuitBreaker(closedTrades, savedBudget || 20000),
          twNewsQuickMap: cachedNews?.twQuickMap || {},
          stocks: [...universe.stocks, ...extraWatch],
          searchIndex: universe.searchIndex
        });
      }

      if (pathname.startsWith('/api/stock/') && req.method === 'GET') {
        const code = decodeURIComponent(pathname.replace('/api/stock/', '')).trim();
        const stock = await getSingleStockDetail(code);
        if (!stock) {
          return sendJson(res, 404, { error: `找不到股號 ${code} 的資料` });
        }
        return sendJson(res, 200, { stock });
      }

      // --- 時事新聞與官方重訊專區 API ---
      if (pathname === '/api/news' && req.method === 'GET') {
        const news = await getCachedOrSyncNews();
        return sendJson(res, 200, news);
      }

      if (pathname === '/api/news/refresh' && req.method === 'POST') {
        if (!verifyRequestPin(req)) {
          return sendJson(res, 401, { error: 'Unauthorized: 請輸入 APP_ACCESS_PIN 通行密碼' });
        }
        const news = await syncNewsTrendsData(true);
        return sendJson(res, 200, news);
      }

      // --- 自選股 API ---
      if (pathname === '/api/watchlist') {
        if (req.method === 'GET') {
          const watchlist = await getWatchlist();
          return sendJson(res, 200, { watchlist });
        }
        if (req.method === 'POST') {
          if (!verifyRequestPin(req)) {
            return sendJson(res, 401, { error: 'Unauthorized: 請輸入 APP_ACCESS_PIN 通行密碼' });
          }
          const raw = await readBody(req);
          const body = JSON.parse(raw || '{}');
          let list = await getWatchlist();
          if (Array.isArray(body.watchlist)) {
            list = await saveWatchlist(body.watchlist);
          } else if (body.toggle) {
            const code = String(body.toggle).trim().toUpperCase();
            if (list.includes(code)) {
              list = await saveWatchlist(list.filter(c => c !== code));
            } else {
              list = await saveWatchlist([code, ...list]);
            }
          }
          return sendJson(res, 200, { watchlist: list });
        }
      }

      // --- 持股管家與平倉結算 API（寫入一律受 APP_ACCESS_PIN 保護） ---
      if (pathname === '/api/positions') {
        if (req.method === 'GET') {
          const positions = await getPositions();
          return sendJson(res, 200, { positions });
        }
        if (req.method === 'POST') {
          if (!verifyRequestPin(req)) {
            return sendJson(res, 401, { error: 'Unauthorized: 請輸入 APP_ACCESS_PIN 通行密碼' });
          }
          const raw = await readBody(req);
          const body = JSON.parse(raw || '{}');
          let list = await getPositions(true);

          if (body.action === 'upsert' && body.position?.code) {
            const p = body.position;
            const code = String(p.code).trim().toUpperCase();
            const isSim = p.isSim !== false;
            const hi = Math.max(Number(p.buyPrice) || 0, Number(p.highestPrice) || 0, Number(p.peakPrice) || 0);
            const entry = {
              id: p.id || `${code}_${isSim ? 'sim' : 'real'}`,
              code,
              name: String(p.name || code).trim(),
              sector: String(p.sector || '').trim(),
              buyPrice: Number(p.buyPrice) || 0,
              highestPrice: hi,
              peakPrice: hi,
              shares: Math.max(1, Math.round(Number(p.shares) || 100)),
              stopPrice: Number(p.stopPrice) || 0,
              targetPrice: Number(p.targetPrice) || 0,
              horizon: p.horizon === 'mid' ? 'mid' : 'short',
              defenseStyle: p.defenseStyle === 'anti_whipsaw' ? 'anti_whipsaw' : 'standard',
              buyDate: p.buyDate || getTaipeiNow().date,
              isSim,
              lastAlertRecord: p.lastAlertRecord || { stopLoss: '', takeProfit: '', trailingStop: '', breakMA20: '' }
            };
            // 同股號且同模式（實戰 vs 模擬）視為覆蓋更新，不同模式可分開並存
            const idx = list.findIndex(x => (x.id && x.id === entry.id) || (x.code === code && Boolean(x.isSim) === isSim));
            if (idx >= 0) {
              entry.lastAlertRecord = list[idx].lastAlertRecord || entry.lastAlertRecord;
              list[idx] = entry;
            } else {
              list.unshift(entry);
            }
            list = await savePositions(list);
          } else if (body.action === 'close_settle' && body.code) {
            // 平倉結算並寫入雲端平倉紀錄（供連虧熔斷與當月實戰累計損益統計）
            const code = String(body.code).trim().toUpperCase();
            const targetId = body.id || null;
            const foundIdx = list.findIndex(x => (targetId && x.id === targetId) || x.code === code);
            let closedList = await getClosedTrades(true);

            if (foundIdx >= 0) {
              const pos = list[foundIdx];
              const sellPrice = Number(body.sellPrice) > 0 ? Number(body.sellPrice) : pos.buyPrice;
              const feeMode = body.feeMode === 'standard20' ? 'standard20' : 'discount1';
              const pnlInfo = estimateNetPnl(pos.buyPrice, sellPrice, pos.shares, feeMode);
              const tradeRecord = {
                id: `tr_${Date.now()}_${pos.code}`,
                code: pos.code,
                name: pos.name,
                sector: pos.sector || '',
                isSim: pos.isSim !== false,
                buyPrice: pos.buyPrice,
                sellPrice,
                shares: pos.shares,
                netPnl: Math.round(pnlInfo.netPnl),
                pnlPct: +pnlInfo.pnlPct.toFixed(2),
                buyDate: pos.buyDate,
                closeDate: body.closeDate || getTaipeiNow().date,
                feeMode
              };
              closedList = await saveClosedTrades([tradeRecord, ...closedList]);
              list.splice(foundIdx, 1);
              list = await savePositions(list);
            }
            const savedBudget = await getSavedLineBudget();
            return sendJson(res, 200, {
              positions: list,
              closedTrades: closedList,
              circuitBreaker: evaluateCircuitBreaker(closedList, Number(body.singleBudget) || savedBudget || 20000),
              cloudMemory: getCloudMemoryInfo()
            });
          } else if (body.action === 'remove' && (body.code || body.id)) {
            const code = String(body.code || '').trim().toUpperCase();
            const targetId = body.id || null;
            list = await savePositions(
              list.filter(x => targetId ? x.id !== targetId : x.code !== code)
            );
          } else if (body.action === 'migrate_if_empty' && Array.isArray(body.positions)) {
            if (list.length === 0 && body.positions.length > 0) {
              list = await savePositions(body.positions);
            }
          } else if (body.action === 'sync' && Array.isArray(body.positions)) {
            list = await savePositions(body.positions);
          }
          return sendJson(res, 200, { positions: list, cloudMemory: getCloudMemoryInfo() });
        }
      }

      if (pathname === '/api/closed-trades') {
        if (req.method === 'GET') {
          const closedTrades = await getClosedTrades();
          return sendJson(res, 200, { closedTrades });
        }
        if (req.method === 'POST') {
          if (!verifyRequestPin(req)) {
            return sendJson(res, 401, { error: 'Unauthorized: 請輸入 APP_ACCESS_PIN 通行密碼' });
          }
          const raw = await readBody(req);
          const body = JSON.parse(raw || '{}');
          let list = await getClosedTrades(true);
          if (body.action === 'append' && body.trade) {
            list = await saveClosedTrades([body.trade, ...list]);
          } else if (body.action === 'delete' && body.id) {
            list = await saveClosedTrades(list.filter(t => t.id !== body.id));
          } else if (body.action === 'replace' && Array.isArray(body.closedTrades)) {
            list = await saveClosedTrades(body.closedTrades);
          }
          return sendJson(res, 200, {
            closedTrades: list,
            circuitBreaker: evaluateCircuitBreaker(list, Number(body.singleBudget) || 20000)
          });
        }
      }

      // --- LINE Messaging API ---
      if (pathname === '/api/line/status' && req.method === 'GET') {
        const status = await getLineStatus();
        return sendJson(res, 200, status);
      }

      if (pathname === '/api/line/test-push' && req.method === 'POST') {
        if (!verifyRequestPin(req)) {
          return sendJson(res, 401, { error: 'Unauthorized: 觸發 LINE 推播須通過 APP_ACCESS_PIN 驗證' });
        }
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        let positions = null;
        if (Array.isArray(body.positions)) {
          positions = await savePositions(body.positions);
        }
        const singleBudget = Number(body.singleBudget) > 0 ? Number(body.singleBudget) : null;
        if (singleBudget) {
          await rememberLineBudget(singleBudget);
        }
        const universe = await buildScreenerData(false);
        const text = await buildDailyReportText(universe, positions, singleBudget);
        await sendLinePush(text);
        return sendJson(res, 200, { ok: true, message: '已成功發送到你的 LINE！' });
      }

      if (pathname === '/api/line/daily-push' && (req.method === 'POST' || req.method === 'GET')) {
        // 支援 CRON_SECRET 或 APP_ACCESS_PIN（若未設則相容既有 GitHub Actions 16:10 排程）
        if (!verifyCronOrPin(req, url)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
        const status = await getLineStatus();
        if (!status.ready) {
          return sendJson(res, 200, { ok: false, skipped: true, reason: 'LINE 尚未綁定完成' });
        }
        const universe = await buildScreenerData(true);
        const text = await buildDailyReportText(universe);
        await sendLinePush(text);
        return sendJson(res, 200, { ok: true, pushedDate: universe.latestInstDate });
      }

      if (pathname === '/api/line/webhook' && req.method === 'POST') {
        const raw = await readBody(req);
        const sig = req.headers['x-line-signature'];
        if (!verifyLineSignature(raw, sig)) {
          return sendJson(res, 401, { error: 'Invalid LINE signature' });
        }
        const payload = JSON.parse(raw || '{}');
        handleLineWebhookEvents(payload.events || []).catch(err => {
          console.error('[LINE Webhook Error]', err.message);
        });
        return sendJson(res, 200, { ok: true });
      }

      // --- Serve static files from public/ ---
      let relPath = pathname === '/' ? 'index.html' : pathname.slice(1);
      const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
      const filePath = path.join(PUBLIC_DIR, safePath);
      if (!filePath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }

      const data = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(data);
    } catch (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('找不到頁面');
      }
      console.error('[Server Error]', err);
      sendJson(res, 500, { error: err.message || '伺服器發生錯誤' });
    }
  });
}

// 僅在直接以主程式執行時監聽埠口（方便自我驗收測試匯入 createAppServer 建立測試實例）
const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const server = createAppServer();
  server.listen(PORT, HOST, () => {
    console.log(`==================================================`);
    console.log(`🚀 台股紅綠燈選股器 × 時事新聞趨勢專區 (v4 封版) 已啟動！`);
    console.log(`👉 請在瀏覽器打開：http://localhost:${PORT}`);
    console.log(`==================================================`);
    startInternalTaipeiScheduler();
    buildScreenerData(false)
      .then(u => {
        console.log(`✅ 已完成全市場 ${u.totalScanned} 檔台股掃描（法人最新資料日：${u.latestInstDate}，精選 ${u.stocks.length} 檔）`);
        // 背景預熱時事新聞快取（不阻塞啟動、不發送 LINE）
        return getCachedOrSyncNews().catch(e => console.error('新聞預熱略過：', e.message));
      })
      .catch(e => console.error('預載資料失敗：', e.message));
  });
}
