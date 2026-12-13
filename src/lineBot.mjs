import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildScreenerData,
  getSingleStockDetail,
  getPositions,
  savePositions
} from './dataEngine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LINE_USER_CACHE = path.resolve(__dirname, '..', 'data', 'line_user.json');

function fmtNum(n, digits = 2) {
  if (n === null || n === undefined || Number.isNaN(n)) return '--';
  return Number(n).toLocaleString('zh-TW', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

function fmtInt(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '--';
  return Math.round(Number(n)).toLocaleString('zh-TW');
}

async function getSavedUserId() {
  if (process.env.LINE_USER_ID && process.env.LINE_USER_ID.trim()) {
    return process.env.LINE_USER_ID.trim();
  }
  try {
    const raw = await fs.readFile(LINE_USER_CACHE, 'utf8');
    const obj = JSON.parse(raw);
    return obj?.userId || '';
  } catch {
    return '';
  }
}

async function rememberUserId(userId) {
  if (!userId) return;
  try {
    await fs.mkdir(path.dirname(LINE_USER_CACHE), { recursive: true });
    await fs.writeFile(LINE_USER_CACHE, JSON.stringify({ userId, updatedAt: new Date().toISOString() }), 'utf8');
  } catch {}
}

export async function getLineStatus() {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const userId = await getSavedUserId();
  return {
    hasToken: Boolean(token),
    hasUserId: Boolean(userId),
    ready: Boolean(token && userId)
  };
}

export function verifyLineSignature(rawBody, signature) {
  const secret = (process.env.LINE_CHANNEL_SECRET || '').trim();
  if (!secret) return true; // Optional if user only sets token
  if (!signature) return false;
  const hash = crypto.createHmac('SHA256', secret).update(rawBody).digest('base64');
  return hash === signature;
}

export async function sendLinePush(text, explicitUserId = '') {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const userId = explicitUserId || (await getSavedUserId());

  if (!token) {
    throw new Error('尚未在 Render 設定 LINE_CHANNEL_ACCESS_TOKEN');
  }
  if (!userId) {
    throw new Error('尚未取得你的 LINE_USER_ID（請先在 LINE 傳一句「嗨」給你的機器人，或在 Render 填入 LINE_USER_ID）');
  }

  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({
      to: userId,
      messages: [{ type: 'text', text: text.slice(0, 4900) }]
    })
  });

  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`LINE 傳送失敗 (${res.status}): ${errTxt}`);
  }
  return { ok: true };
}

async function sendLineReply(replyToken, text) {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  if (!token || !replyToken) return;

  await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({
      replyToken,
      messages: [{ type: 'text', text: text.slice(0, 4900) }]
    })
  }).catch(() => {});
}

function getAppUrl() {
  return (process.env.RENDER_EXTERNAL_URL || 'https://tw-stock-fygn.onrender.com').replace(/\/$/, '');
}

export function formatSingleStockLineMsg(s) {
  const k = s.kline;
  if (!k || k.ma20 === null) {
    return `📊 ${s.code} ${s.name}\n目前收盤：${k?.close ?? '--'} 元\n🟡 上市時間較短尚無月線資料，建議先觀望。`;
  }

  const sig = k.signalType;
  const isETF = /^00/.test(s.code);
  const fundOk = isETF || s.fundamentalPass;
  const stopPrice = k.suggestedStopLoss;
  const riskGap = Math.max(k.close - stopPrice, k.close * 0.03);
  const targetPrice = +(k.close + riskGap * 2).toFixed(2);
  const sign = k.change > 0 ? '+' : '';

  let light = '🟡 黃燈：已漲一段別追高（有貨續抱）';
  let guide = [
    `⏳ 空手等跌回：${fmtNum(k.ma20)}～${fmtNum(k.ma20 * 1.04)} 元`,
    `🛑 有貨認賠線：跌破 ${fmtNum(stopPrice)} 元才賣`,
    `🎯 有貨收割價：約 ${fmtNum(targetPrice)} 元`
  ].join('\n');

  if (sig === 'below') {
    light = '🔴 紅燈：破線別買！（手上有貨該賣出）';
    guide = [
      `🚫 空手建議：正在走下坡，千萬別買！`,
      `🚨 有貨建議：已跌破藍線(${fmtNum(k.ma20)})，建議賣出`,
      `👀 轉強條件：等站回 ${fmtNum(k.ma20)} 元以上再看`
    ].join('\n');
  } else if ((sig === 'buy_a' || sig === 'buy_b') && fundOk) {
    const allPass = s.trustStreak >= 2 || s.foreignStreak >= 2;
    light = allPass
      ? '🟢 綠燈：現在可考慮買進！（三關全過）'
      : '🟢 綠燈：靠近藍色起漲線（買點區）';
    guide = [
      `📥 參考買進價：${fmtNum(k.close)} 元附近`,
      `🛑 認賠保命價：跌破 ${fmtNum(stopPrice)} 元立刻賣`,
      `🎯 賺錢收割價：漲到 ${fmtNum(targetPrice)} 元可賣`
    ].join('\n');
  } else if (!fundOk) {
    light = '🟡 黃燈：公司近期營收/獲利偏弱，先觀望';
  }

  const instNote = s.trustStreak >= 2
    ? `投信連買 ${s.trustStreak} 天`
    : s.foreignStreak >= 2
      ? `外資連買 ${s.foreignStreak} 天`
      : '大戶無明顯連買';

  return [
    `📊 ${s.code} ${s.name}`,
    `現價：${fmtNum(k.close)} 元 (${sign}${k.changePct.toFixed(2)}%)`,
    `${light}`,
    `━━━━━━━━━━━━━━`,
    guide,
    `━━━━━━━━━━━━━━`,
    `💡 大戶：${instNote} ｜ 藍線(月線)：${fmtNum(k.ma20)} 元`,
    `📈 看大圖表：${getAppUrl()}`
  ].join('\n');
}

export async function buildDailyReportText(universe, positionsInput = null) {
  const positions = Array.isArray(positionsInput) ? positionsInput : (await getPositions());
  const lines = [
    `🚦【台股紅綠燈】收盤提醒日報`,
    `📅 資料日：${universe.latestInstDate}`,
    `━━━━━━━━━━━━━━`
  ];

  // Section 1: Check user's tracked holdings / simulated positions
  if (positions.length > 0) {
    lines.push(`🔔 你的盯盤管家（共 ${positions.length} 檔）：`);
    for (const p of positions) {
      let s = universe.stocks.find(x => x.code === p.code);
      if (!s) s = await getSingleStockDetail(p.code);
      const cur = s?.kline?.close ?? p.buyPrice;
      const ma20 = s?.kline?.ma20 ?? null;
      const pnlPct = p.buyPrice > 0 ? (((cur - p.buyPrice) / p.buyPrice) * 100) : 0;
      const pSign = pnlPct >= 0 ? '+' : '';

      let alertTitle = '✅ 安全續抱（不用賣）';
      if (p.stopPrice > 0 && cur <= p.stopPrice) {
        alertTitle = `🚨 賣出警報！已跌破保命價 ${fmtNum(p.stopPrice)}`;
      } else if (ma20 !== null && cur < ma20) {
        alertTitle = `⚠️ 警戒！跌破藍線 ${fmtNum(ma20)}，留意停損`;
      } else if (p.targetPrice > 0 && cur >= p.targetPrice) {
        alertTitle = `🎉 恭喜達標收割價 ${fmtNum(p.targetPrice)}！`;
      }

      lines.push(
        `• ${p.code} ${s?.name || p.name}${p.isSim ? '(模擬)' : ''}\n` +
        `  ${alertTitle}\n` +
        `  買價 ${fmtNum(p.buyPrice)} ➔ 現價 ${fmtNum(cur)} (${pSign}${pnlPct.toFixed(1)}%)`
      );
    }
    lines.push(`━━━━━━━━━━━━━━`);
  } else {
    lines.push(`💡 目前管家內沒有登記持股（可在網頁點「➕登記買進」或在 LINE 輸入「買 2330 價格」追蹤）`);
    lines.push(`━━━━━━━━━━━━━━`);
  }

  // Section 2: Today's Green-Light Buy Candidates
  const greenList = universe.stocks.filter(s => {
    if (!s.kline || (!s.fundamentalPass && !/^00/.test(s.code))) return false;
    const sig = s.kline.signalType;
    return (s.trustStreak >= 2 || s.foreignStreak >= 2) && (sig === 'buy_a' || sig === 'buy_b');
  }).slice(0, 5);

  if (greenList.length === 0) {
    lines.push(`🟢 今日現在可買清單：\n今天剛好沒有「三關全過」的綠燈買點股，空手忍住不亂買就是保護本金！`);
  } else {
    lines.push(`🟢 今日「現在可買」綠燈精選（前 ${greenList.length} 檔）：`);
    for (const s of greenList) {
      const k = s.kline;
      const stopP = k.suggestedStopLoss;
      const targetP = +(k.close + Math.max(k.close - stopP, k.close * 0.03) * 2).toFixed(2);
      lines.push(
        `• ${s.code} ${s.name}（現價 ${fmtNum(k.close)} 元）\n` +
        `  🛑跌破 ${fmtNum(stopP)} 賣 ／ 🎯目標 ${fmtNum(targetP)}`
      );
    }
  }

  lines.push(`━━━━━━━━━━━━━━`);
  lines.push(`👉 點開手機選股器看買賣箭頭：\n${getAppUrl()}`);
  return lines.join('\n');
}

export async function handleLineWebhookEvents(events = []) {
  for (const ev of events) {
    const uid = ev?.source?.userId || '';
    if (uid) await rememberUserId(uid);

    if (ev.type === 'follow' && ev.replyToken) {
      const msg = [
        `🎉 歡迎啟用【台股無腦紅綠燈】LINE 管家！`,
        ``,
        `你可以直接在這裡打字問我（完全免費）：`,
        `1️⃣ 輸入任一股號或名稱（如：2330 或 鴻海）➔ 秒看現在能不能買、幾元該賣！`,
        `2️⃣ 輸入「選股」➔ 看今天最新🟢綠燈可買清單`,
        `3️⃣ 輸入「買 2330 1000」（或「賣 2330」）➔ 直接把股票加進賣出提醒管家！`,
        ``,
        `🔑 你的專屬 LINE_USER_ID 為：`,
        `${uid || '請傳送「ID」查詢'}`,
        `（把上面這串 U 開頭英文數字貼到 Render，就能每天收盤自動收到提醒囉！）`
      ].join('\n');
      await sendLineReply(ev.replyToken, msg);
      continue;
    }

    if (ev.type === 'message' && ev.message?.type === 'text' && ev.replyToken) {
      const text = ev.message.text.trim();
      const upper = text.toUpperCase();

      if (upper === 'ID' || text === '我的ID') {
        await sendLineReply(ev.replyToken, `🔑 你的專屬 LINE_USER_ID 是：\n${uid}\n\n請複製上面這串 U 開頭代碼貼到 Render 的環境變數即可！`);
        continue;
      }

      if (['選股', '綠燈', '日報', '推薦'].includes(text)) {
        const universe = await buildScreenerData(false);
        const report = await buildDailyReportText(universe);
        await sendLineReply(ev.replyToken, report);
        continue;
      }

      if (['持股', '管家', '清單', '提醒'].includes(text)) {
        const universe = await buildScreenerData(false);
        const positions = await getPositions();
        if (positions.length === 0) {
          await sendLineReply(ev.replyToken, `🔔 你目前還沒有登記持股喔！\n可以在聊天室輸入例如：\n「買 2330 1000」\n或到網頁點「➕ 登記買進」：\n${getAppUrl()}`);
        } else {
          const report = await buildDailyReportText(universe, positions);
          await sendLineReply(ev.replyToken, report);
        }
        continue;
      }

      // Quick add position from LINE chat: e.g. "買 2330 1050" or "買 2330"
      const buyMatch = text.match(/^買\s*([0-9A-Za-z]{4,6})(?:\s+([0-9.]+))?/);
      if (buyMatch) {
        const code = buyMatch[1].toUpperCase();
        const stock = await getSingleStockDetail(code);
        if (!stock || !stock.kline) {
          await sendLineReply(ev.replyToken, `找不到股號「${code}」，請確認股號是否正確喔！`);
          continue;
        }
        const buyPrice = buyMatch[2] ? Number(buyMatch[2]) : stock.kline.close;
        const stopPrice = stock.kline.suggestedStopLoss || +(buyPrice * 0.95).toFixed(2);
        const targetPrice = +(buyPrice + Math.max(buyPrice - stopPrice, buyPrice * 0.03) * 2).toFixed(2);
        const list = await getPositions();
        const entry = {
          code: stock.code,
          name: stock.name,
          buyPrice,
          shares: 100,
          stopPrice,
          targetPrice,
          buyDate: new Date().toISOString().slice(0, 10),
          isSim: true
        };
        const idx = list.findIndex(x => x.code === stock.code);
        if (idx >= 0) list[idx] = entry;
        else list.unshift(entry);
        await savePositions(list);

        await sendLineReply(
          ev.replyToken,
          `✅ 已幫你把【${stock.code} ${stock.name}】加入賣出提醒管家！\n` +
          `📥 登記買價：${fmtNum(buyPrice)} 元\n` +
          `🛑 跌破認賠價：${fmtNum(stopPrice)} 元\n` +
          `🎯 賺錢收割價：${fmtNum(targetPrice)} 元\n\n` +
          `（若想移除請輸入：賣 ${stock.code}）`
        );
        continue;
      }

      // Quick remove position from LINE chat: e.g. "賣 2330"
      const sellMatch = text.match(/^(?:賣|移除|刪)\s*([0-9A-Za-z]{4,6})/);
      if (sellMatch) {
        const code = sellMatch[1].toUpperCase();
        const list = await getPositions();
        const next = list.filter(x => x.code !== code);
        await savePositions(next);
        await sendLineReply(ev.replyToken, `💰 已將 ${code} 從提醒管家中移除！`);
        continue;
      }

      // Otherwise treat input as stock code or stock name lookup!
      const universe = await buildScreenerData(false);
      const exact = universe.searchIndex.find(m => m.code === upper || m.name.toUpperCase() === upper)
        || universe.searchIndex.find(m => m.code.includes(upper) || m.name.toUpperCase().includes(upper));

      if (exact) {
        const stock = await getSingleStockDetail(exact.code);
        if (stock) {
          await sendLineReply(ev.replyToken, formatSingleStockLineMsg(stock));
          continue;
        }
      }

      await sendLineReply(
        ev.replyToken,
        `🤖 我沒認出「${text}」這檔台股～\n\n你可以輸入：\n• 股號或股名（如：2330、鴻海、0050）\n• 「選股」看今日綠燈可買股\n• 「持股」看你的賣出提醒\n• 「ID」查詢你的 LINE_USER_ID`
      );
    }
  }
}
