import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildScreenerData,
  getSingleStockDetail,
  getWatchlist,
  saveWatchlist,
  getPositions,
  savePositions
} from './dataEngine.mjs';
import {
  getLineStatus,
  verifyLineSignature,
  sendLinePush,
  buildDailyReportText,
  handleLineWebhookEvents,
  rememberLineBudget
} from './lineBot.mjs';
import { getCloudMemoryInfo } from './cloudStore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3888);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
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

async function readBody(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  return Buffer.concat(chunks).toString('utf8');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const pathname = url.pathname;

    if (pathname === '/healthz') {
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/screener' && req.method === 'GET') {
      const force = url.searchParams.get('refresh') === '1';
      const clientCodesRaw = url.searchParams.get('codes') || '';
      const clientCodes = clientCodesRaw
        .split(',')
        .map(s => s.trim().toUpperCase())
        .filter(Boolean)
        .slice(0, 30);

      const [universe, watchlist, positions] = await Promise.all([
        buildScreenerData(force),
        getWatchlist(),
        getPositions()
      ]);
      // Make sure all watchlist, held position stocks, & mobile localStorage codes are included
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
        cloudMemory: getCloudMemoryInfo(),
        watchlist,
        positions,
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

    if (pathname === '/api/watchlist') {
      if (req.method === 'GET') {
        const watchlist = await getWatchlist();
        return sendJson(res, 200, { watchlist });
      }
      if (req.method === 'POST') {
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

    if (pathname === '/api/positions') {
      if (req.method === 'GET') {
        const positions = await getPositions();
        return sendJson(res, 200, { positions });
      }
      if (req.method === 'POST') {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        let list = await getPositions();

        if (body.action === 'upsert' && body.position?.code) {
          const p = body.position;
          const code = String(p.code).trim().toUpperCase();
          const entry = {
            code,
            name: String(p.name || code).trim(),
            buyPrice: Number(p.buyPrice) || 0,
            peakPrice: Number(p.peakPrice) || Number(p.buyPrice) || 0,
            shares: Math.max(1, Math.round(Number(p.shares) || 100)),
            stopPrice: Number(p.stopPrice) || 0,
            targetPrice: Number(p.targetPrice) || 0,
            horizon: p.horizon === 'mid' ? 'mid' : 'short',
            buyDate: p.buyDate || new Date().toISOString().slice(0, 10),
            isSim: p.isSim !== false
          };
          const idx = list.findIndex(x => x.code === code);
          if (idx >= 0) list[idx] = entry;
          else list.unshift(entry);
          list = await savePositions(list);
        } else if (body.action === 'remove' && body.code) {
          const code = String(body.code).trim().toUpperCase();
          list = await savePositions(list.filter(x => x.code !== code));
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

    // LINE Messaging API status, test push, daily scheduled push, & chat webhook
    if (pathname === '/api/line/status' && req.method === 'GET') {
      const status = await getLineStatus();
      return sendJson(res, 200, status);
    }

    if (pathname === '/api/line/test-push' && req.method === 'POST') {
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
      // Reply asynchronously so LINE webhook receives 200 immediately within timeout
      handleLineWebhookEvents(payload.events || []).catch(err => {
        console.error('[LINE Webhook Error]', err.message);
      });
      return sendJson(res, 200, { ok: true });
    }

    // Serve static files from public/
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

server.listen(PORT, HOST, () => {
  console.log(`==================================================`);
  console.log(`🚀 台股 10 分鐘波段選股器已啟動！`);
  console.log(`👉 請在瀏覽器打開：http://localhost:${PORT}`);
  console.log(`==================================================`);
  // Pre-warm data in background right after listening
  buildScreenerData(false)
    .then(u => console.log(`✅ 已完成全市場 ${u.totalScanned} 檔台股掃描（法人最新資料日：${u.latestInstDate}，精選 ${u.stocks.length} 檔波段候選股）`))
    .catch(e => console.error('預載資料失敗：', e.message));
});
