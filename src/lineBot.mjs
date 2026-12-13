import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildScreenerData,
  getSingleStockDetail,
  getPositions,
  savePositions,
  fetchMarketWeather,
  evaluatePositionTrailing,
  calculateSuggestedPosition
} from './dataEngine.mjs';
import {
  isCloudMemoryConfigured,
  readCloudMemory,
  writeCloudMemory
} from './cloudStore.mjs';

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

async function readLocalLineMeta() {
  try {
    const raw = await fs.readFile(LINE_USER_CACHE, 'utf8');
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

async function writeLocalLineMeta(patch) {
  try {
    const cur = await readLocalLineMeta();
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    await fs.mkdir(path.dirname(LINE_USER_CACHE), { recursive: true });
    await fs.writeFile(LINE_USER_CACHE, JSON.stringify(next, null, 2), 'utf8');
  } catch {}
}

async function getSavedUserId() {
  if (process.env.LINE_USER_ID && process.env.LINE_USER_ID.trim()) {
    return process.env.LINE_USER_ID.trim();
  }
  if (isCloudMemoryConfigured()) {
    const cloud = await readCloudMemory(false);
    if (cloud?.lineUserId) return cloud.lineUserId;
  }
  const meta = await readLocalLineMeta();
  return meta?.userId || '';
}

async function rememberUserId(userId) {
  if (!userId) return;
  await writeLocalLineMeta({ userId });
  if (isCloudMemoryConfigured()) {
    const cloud = await readCloudMemory(false);
    if (cloud?.lineUserId !== userId) {
      await writeCloudMemory({ lineUserId: userId });
    }
  }
}

export async function getSavedLineBudget() {
  if (isCloudMemoryConfigured()) {
    const cloud = await readCloudMemory(false);
    if (Number(cloud?.lineSingleBudget) > 0) return Number(cloud.lineSingleBudget);
  }
  const meta = await readLocalLineMeta();
  return Number(meta?.lineSingleBudget) > 0 ? Number(meta.lineSingleBudget) : 0;
}

export async function rememberLineBudget(amount) {
  const clean = Math.round(Number(amount) || 0);
  if (clean <= 0) return 0;
  await writeLocalLineMeta({ lineSingleBudget: clean });
  if (isCloudMemoryConfigured()) {
    await writeCloudMemory({ lineSingleBudget: clean });
  }
  return clean;
}

function parseBudgetArg(rawStr) {
  if (!rawStr) return 0;
  const cleaned = String(rawStr).replace(/[,，元$\s]/g, '').trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return 0;
  const val = Math.round(Number(cleaned));
  return val >= 500 ? val : 0;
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

export function formatSingleStockLineMsg(s, marketWeather = null, singleBudget = 0) {
  const k = s.kline;
  if (!k || k.ma20 === null) {
    return `📊 ${s.code} ${s.name}\n目前收盤：${k?.close ?? '--'} 元\n🟡 上市時間較短尚無月線資料，建議先觀望。`;
  }

  const sig = k.signalType;
  const isETF = /^00/.test(s.code);
  const fundOk = isETF || s.fundamentalPass;
  const stopPrice = k.swingStopLoss ?? k.suggestedStopLoss;
  const riskPct = k.stopRiskPct ?? +(((k.close - stopPrice) / k.close) * 100).toFixed(2);
  const riskWarn = riskPct > 8 ? ` ⚠️(風險 ${riskPct.toFixed(1)}% >8%不宜追高)` : ` (風險 ${riskPct.toFixed(1)}%)`;
  const riskGap = Math.max(k.close - stopPrice, k.close * 0.03);
  const targetPrice = +(k.close + riskGap * 2).toFixed(2);
  const sign = k.change > 0 ? '+' : '';
  const undercutPass = Boolean(s.undercutEntryPass || (s.undercutReversal && k.ma20 !== null && k.close >= k.ma20 * 0.97 && !k.climaxExcluded));

  let posLine = `💡 試算股數：可輸入「${s.code} 20000」指定單筆預算自動記憶！`;
  if (Number(singleBudget) > 0) {
    const sz = calculateSuggestedPosition(k.close, stopPrice, { mode: 'single', amount: singleBudget });
    posLine = sz.valid
      ? (sz.shares > 0
        ? `📦 建議買進：${sz.lotsText} (約 ${fmtInt(sz.investAmt)} 元)｜停損虧 -${fmtInt(sz.estLossAmt)} 元 [單筆預算 ${fmtInt(singleBudget)} 元]`
        : `📦 建議買進：0 股 (預算 ${fmtInt(singleBudget)} 元不足買進 1 股或超過風險上限)`)
      : `📦 建議買進：無效停損`;
  }

  let light = '🟡 黃燈：已漲一段別追高（有貨續抱）';
  let guide = [
    `⏳ 空手等跌回：${fmtNum(k.ma20)}～${fmtNum(k.ma20 * 1.04)} 元`,
    `🛑 建議停損價：${fmtNum(stopPrice)} 元${riskWarn}`,
    `🎯 首波收割價：約 ${fmtNum(targetPrice)} 元`,
    posLine
  ].join('\n');

  if (k.climaxExcluded) {
    light = '🚫 紅燈警戒：爆量出貨嫌疑（已剔除）';
    guide = [
      `🚫 空手建議：${k.climaxExcludeReason || '爆量留長上影/收黑/乖離過大'}`,
      `🛑 建議停損價：${fmtNum(stopPrice)} 元${riskWarn}`,
      `👀 觀察重點：爆量高點未站穩前切勿進場`
    ].join('\n');
  } else if ((sig === 'buy_a' || sig === 'buy_b' || sig === 'undercut_buy' || undercutPass) && fundOk) {
    const allPass = (s.trustStreak >= 2 || s.foreignStreak >= 2) || undercutPass;
    const isPower = allPass && (k.kdMacdResonance || k.engineStatus === 'ignited' || undercutPass) && riskPct <= 8;
    light = (undercutPass && k.close <= k.ma20)
      ? '⚡ 破底翻綠燈：洗盤收復前低＋法人轉買！（月線-3%內）'
      : isPower
        ? '⭐ 強力綠燈：動能共振＋大戶買進！'
        : allPass
          ? '🟢 綠燈：現在可考慮買進！（三關過關）'
          : '🟢 綠燈：靠近藍色起漲線（買點區）';
    guide = [
      `📥 參考買進價：${fmtNum(k.close)} 元附近`,
      `🛑 建議停損價：${fmtNum(stopPrice)} 元${riskWarn}`,
      `🎯 首波目標價：${fmtNum(targetPrice)} 元（賺8%~15%啟動移動停利）`,
      posLine
    ].join('\n');
  } else if (sig === 'below') {
    light = '🔴 紅燈：破線別買！（手上有貨該賣出）';
    guide = [
      `🚫 空手建議：正在走下坡，千萬別買！`,
      `🛑 建議停損價：${fmtNum(stopPrice)} 元${riskWarn}`,
      `👀 轉強條件：等站回 ${fmtNum(k.ma20)} 元且均線翻揚再看`
    ].join('\n');
  } else if (sig === 'flat_ma') {
    light = '🟡 黃燈：站上月線但月線尚未翻揚（防假反彈）';
    guide = [
      `⏳ 空手建議：等 20MA 斜率翻正向上再買`,
      `🛑 建議停損價：${fmtNum(stopPrice)} 元${riskWarn}`,
      posLine
    ].join('\n');
  } else if (!fundOk) {
    light = '🟡 黃燈：公司近期獲利/營益率/營收未過關，先觀望';
  }

  const instNote = s.whaleLabel
    ? `${s.whaleLabel} (連買${s.trustStreak}天)`
    : s.trustStreak >= 2
      ? `投信連買 ${s.trustStreak} 天`
      : s.foreignStreak >= 2
        ? `外資連買 ${s.foreignStreak} 天`
        : '大戶無明顯連買';

  const engineLine = `🚀 引擎：${k.engineLabel || '動力正常'} (KD ${k.kdK ?? '--'}/${k.kdD ?? '--'})`;
  const midLine = k.ma60
    ? `🐢 中線(60日生命線 ${fmtNum(k.ma60)} 元)：${k.midSignalLabel || '--'}`
    : '';
  const undercutLine = s.undercutReversal
    ? `⚡ 加分訊號：破底翻+法人買（${s.undercutInfo?.date || '近期'}收復前低 ${fmtNum(s.undercutInfo?.prior20Low)}）`
    : '';
  const climaxLine = k.climaxExcluded
    ? `🚫 爆量警示：${k.climaxExcludeReason}`
    : k.climaxWarning
      ? `⚠️ 爆量過熱（防隔日震盪）：今日量達5日均量 ${k.volRatio} 倍，切勿隔日開盤市價追高！`
      : '';
  const pullWarn = marketWeather?.tsmcPullAlert
    ? `\n⚠️ 拉積盤警戒：中小型股建議縮減部位！`
    : '';
  const weatherWarn = marketWeather?.status === 'storm'
    ? `\n🔴 指數空頭警戒：目前大盤/櫃買偏弱，想買請減半資金或先觀望！`
    : pullWarn;

  const mktHeader = marketWeather?.taiex
    ? `🏛️ 加權 ${marketWeather.taiex.lightLabel} ｜ 🏪 櫃買 ${marketWeather.otc?.lightLabel || '--'}` +
      (marketWeather.tsmcPullAlert ? `\n⚠️ 拉積盤警戒：中小型股建議縮減部位` : '')
    : '';

  return [
    ...(mktHeader ? [mktHeader, `━━━━━━━━━━━━━━`] : []),
    `📊 ${s.code} ${s.name}`,
    `現價：${fmtNum(k.close)} 元 (${sign}${k.changePct.toFixed(2)}%)`,
    `${light}${weatherWarn}`,
    `━━━━━━━━━━━━━━`,
    guide,
    `━━━━━━━━━━━━━━`,
    `💡 大戶：${instNote}`,
    ...(undercutLine ? [undercutLine] : []),
    ...(climaxLine ? [climaxLine] : []),
    `${engineLine}`,
    `🏃 短波段藍線(月線)：${fmtNum(k.ma20)} 元 (5日斜率 ${k.ma20SlopeDiff > 0 ? '+' : ''}${k.ma20SlopeDiff ?? '--'})`,
    ...(midLine ? [midLine] : []),
    `📈 看大圖表：${getAppUrl()}`
  ].join('\n');
}

export async function buildDailyReportText(universe, positionsInput = null, budgetOverride = null) {
  const positions = Array.isArray(positionsInput) ? positionsInput : (await getPositions(true));
  const activeBudget = Number(budgetOverride) > 0 ? Number(budgetOverride) : (await getSavedLineBudget());
  const w = universe.marketWeather || (await fetchMarketWeather(false));
  const tx = w?.taiex || {};
  const ot = w?.otc || {};
  const lines = [
    `🚦【台股紅綠燈】收盤提醒日報`,
    `📈 最新股價日：${universe.latestPriceDate || w?.lastDate || '--'} ｜ 🏦 籌碼日：${universe.latestInstDate}`,
    `🏛️ 加權：${tx.lightLabel || '--'} (${fmtNum(tx.close, 0)}｜斜率 ${tx.ma60Slope > 0 ? '+' : ''}${tx.ma60Slope ?? '--'})`,
    `🏪 櫃買OTC：${ot.lightLabel || '--'} (${fmtNum(ot.close, 2)}｜斜率 ${ot.ma60Slope > 0 ? '+' : ''}${ot.ma60Slope ?? '--'})`,
    ...(w?.tsmcPullAlert ? [`⚠️ 拉積盤警戒：中小型股建議縮減部位！`] : []),
    `━━━━━━━━━━━━━━`
  ];

  // Section 1: Check user's tracked holdings / simulated positions with Trailing Stop
  if (positions.length > 0) {
    lines.push(`🔔 你的盯盤管家（共 ${positions.length} 檔）：`);
    let dirtyPeak = false;
    for (const p of positions) {
      let s = universe.stocks.find(x => x.code === p.code);
      if (!s) s = await getSingleStockDetail(p.code);
      const trail = evaluatePositionTrailing(p, s);
      if (trail.peakPrice > (p.peakPrice || 0)) {
        p.peakPrice = trail.peakPrice;
        dirtyPeak = true;
      }
      const cur = trail.cur;
      const pSign = trail.pnlPct >= 0 ? '+' : '';

      let alertTitle = trail.trailingMode === 'breakeven'
        ? `🛡️ 安全續抱（防守線已自動墊高至保本 ${fmtNum(trail.effectiveStop)} 元）`
        : `✅ 安全續抱（防守線 ${fmtNum(trail.effectiveStop)} 元）`;

      if (trail.alertType === 'trailing_take_profit') {
        alertTitle = `💰 移動停利收割警報！自高點 ${fmtNum(trail.peakPrice)} 拉回跌破保底線 ${fmtNum(trail.effectiveStop)}，建議獲利入袋！`;
      } else if (trail.alertType === 'stop_loss') {
        alertTitle = `🚨 賣出警報！已跌破保命價 ${fmtNum(trail.effectiveStop)}`;
      } else if (trail.alertType === 'below_ma' || trail.alertType === 'below_ma20') {
        const lineName = trail.isMid ? '紫色生命線(季線)' : '藍線(月線)';
        alertTitle = `⚠️ 警戒！跌破${lineName} ${fmtNum(trail.guideMa)}，留意停損 ${fmtNum(trail.effectiveStop)}`;
      } else if (trail.alertType === 'trailing_riding') {
        alertTitle = `🎢 ${trail.isMid ? '中線' : ''}移動停利護航中！保底獲利線已自動墊高至 ${fmtNum(trail.effectiveStop)} 元，沒破繼續賺大波段！`;
      } else if (trail.alertType === 'target_hit') {
        alertTitle = `🎉 恭喜達標 ${fmtNum(trail.targetPrice)}！（可先收割一半，保底線已墊高至 ${fmtNum(trail.effectiveStop)}）`;
      }

      const modeBadge = `${trail.isMid ? '🐢中線' : '🏃短波段'}${p.isSim ? '·模擬' : ''}`;
      lines.push(
        `• ${p.code} ${s?.name || p.name} [${modeBadge}]\n` +
        `  ${alertTitle}\n` +
        `  買價 ${fmtNum(p.buyPrice)} ➔ 現價 ${fmtNum(cur)} (${pSign}${trail.pnlPct.toFixed(1)}%)`
      );
    }
    if (dirtyPeak && !Array.isArray(positionsInput)) {
      await savePositions(positions).catch(() => {});
    }
    lines.push(`━━━━━━━━━━━━━━`);
  } else {
    lines.push(`💡 目前管家內沒有登記持股（可在網頁點「➕登記買進」或在 LINE 輸入「買 2330 價格」追蹤）`);
    lines.push(`━━━━━━━━━━━━━━`);
  }

  // Section 2: Today's Green-Light Buy Candidates (includes >= 20MA*0.97 Undercut Reversals, MV5>500, Climax filters)
  const greenList = universe.stocks
    .filter(s => Boolean(s.all3GatesPass))
    .sort((a, b) => (Number(Boolean(b.powerGreen)) - Number(Boolean(a.powerGreen))) || (b.totalRankScore - a.totalRankScore))
    .slice(0, 5);

  if (greenList.length === 0) {
    lines.push(`🟢 今日現在可買清單：\n今天剛好沒有過關的綠燈買點股，空手忍住不亂買就是保護本金！`);
  } else {
    lines.push(`🟢 今日「現在可買」綠燈精選（前 ${greenList.length} 檔）：`);
    if (activeBudget > 0) {
      lines.push(`(依你設定的單筆預算 ${fmtInt(activeBudget)} 元試算｜輸入「選股 新金額」可隨時更改)`);
    } else {
      lines.push(`(💡 輸入如「選股 20000」即可指定單筆預算並自動記住試算零股數！)`);
    }
    for (const s of greenList) {
      const k = s.kline;
      const stopP = k.swingStopLoss ?? k.suggestedStopLoss;
      const riskPct = k.stopRiskPct ?? (k.close > 0 ? +(((k.close - stopP) / k.close) * 100).toFixed(2) : 0);
      const riskStr = riskPct > 8 ? `風險 ${riskPct.toFixed(1)}% ⚠️>8%勿追` : `風險 ${riskPct.toFixed(1)}%`;
      let szLine = '';
      if (activeBudget > 0) {
        const sz = calculateSuggestedPosition(k.close, stopP, { mode: 'single', amount: activeBudget });
        szLine = sz.valid
          ? (sz.shares > 0 ? `\n  📦建議買進：${sz.lotsText} (約 ${fmtInt(sz.investAmt)} 元)` : `\n  📦建議買進：0 股 (預算不足)`)
          : `\n  📦建議買進：無效停損`;
      }
      const star = (s.undercutEntryPass && k.close <= k.ma20)
        ? '⚡破底翻綠燈 '
        : (s.powerGreen ? '⭐強力綠燈 ' : '🟢 ');
      const tags = [
        s.undercutReversal ? '⚡破底翻+法人買' : '',
        k.climaxWarning ? '⚠️爆量過熱(防隔日震盪)' : '',
        s.whaleLabel || '',
        k.kdMacdResonance ? '🔥KD低檔+MACD共振' : (k.engineStatus === 'ignited' ? '⚡動能續強' : '')
      ].filter(Boolean).join('・');
      lines.push(
        `• ${star}${s.code} ${s.name}（現價 ${fmtNum(k.close)} 元）${tags ? `\n  [${tags}]` : ''}\n` +
        `  🛑停損 ${fmtNum(stopP)} 元 (${riskStr})${szLine}`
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

      if (['天氣', '大盤', '櫃買'].includes(text)) {
        const w = await fetchMarketWeather(false);
        const tx = w.taiex || {};
        const ot = w.otc || {};
        const txSign = tx.change > 0 ? '+' : '';
        const otSign = ot.change > 0 ? '+' : '';
        await sendLineReply(
          ev.replyToken,
          `${w.headline}\n━━━━━━━━━━━━━━\n` +
          `🏛️ 加權指數：${fmtNum(tx.close, 2)} (${txSign}${(tx.changePct || 0).toFixed(2)}%)\n` +
          `   ${tx.lightLabel}｜${tx.streakText}\n` +
          `   20MA ${fmtNum(tx.ma20, 0)} / 60MA ${fmtNum(tx.ma60, 0)} (斜率 ${tx.ma60Slope > 0 ? '+' : ''}${tx.ma60Slope})\n\n` +
          `🏪 櫃買指數(OTC)：${fmtNum(ot.close, 2)} (${otSign}${(ot.changePct || 0).toFixed(2)}%)\n` +
          `   ${ot.lightLabel}｜${ot.streakText}\n` +
          `   20MA ${fmtNum(ot.ma20, 2)} / 60MA ${fmtNum(ot.ma60, 2)} (斜率 ${ot.ma60Slope > 0 ? '+' : ''}${ot.ma60Slope})` +
          (w.tsmcPullAlert ? `\n\n${w.tsmcPullText}` : '')
        );
        continue;
      }

      // Standalone budget setter: e.g. "預算 20000" or "金額 20000"
      const budgetOnlyMatch = text.match(/^(?:預算|金額|投入|本金)\s*([0-9,，]+)\s*元?$/);
      if (budgetOnlyMatch) {
        const bVal = parseBudgetArg(budgetOnlyMatch[1]);
        if (bVal > 0) {
          await rememberLineBudget(bVal);
          await sendLineReply(ev.replyToken, `✅ 已記住你的單筆預計投入預算：${fmtInt(bVal)} 元！\n之後輸入「選股」、「中線」或任意股號（如 2330），都會自動用 ${fmtInt(bVal)} 元幫你算建議買進股數！`);
          continue;
        }
      }

      // Mid-term command with optional budget: e.g. "中線" or "中線 20000"
      const midCmdMatch = text.match(/^(中線|季線|長波段)(?:\s+([0-9,，]+)\s*元?)?$/);
      if (midCmdMatch) {
        let activeBudget = parseBudgetArg(midCmdMatch[2]);
        if (activeBudget > 0) {
          await rememberLineBudget(activeBudget);
        } else {
          activeBudget = await getSavedLineBudget();
        }
        const universe = await buildScreenerData(false);
        const w = universe.marketWeather || {};
        const midList = universe.stocks
          .filter(s => s.midGreen && s.kline?.ma60)
          .sort((a, b) => (Number(Boolean(b.midPowerGreen)) - Number(Boolean(a.midPowerGreen))) || (b.totalRankScore - a.totalRankScore))
          .slice(0, 6);
        const msgLines = [
          `🐢【中線大波段】季線生命線精選`,
          `🏛️ 加權：${w?.taiex?.lightLabel || '--'} ｜ 🏪 櫃買：${w?.otc?.lightLabel || '--'}`,
          ...(w?.tsmcPullAlert ? [`⚠️ 拉積盤警戒：中小型股建議縮減部位！`] : []),
          `━━━━━━━━━━━━━━`
        ];
        if (midList.length === 0) {
          msgLines.push(`今天剛好沒有符合「站穩上揚60日生命線＋業績成長」的中線好買點，耐心等待最安全！`);
        } else {
          msgLines.push(
            activeBudget > 0
              ? `(依單筆預算 ${fmtInt(activeBudget)} 元試算｜輸入「中線 新金額」可更改)`
              : `(💡 輸入如「中線 20000」可指定單筆預算試算股數！)`
          );
          for (const s of midList) {
            const k = s.kline;
            const stopP = k.midStopLoss ?? k.swingStopLoss ?? k.suggestedStopLoss;
            const riskPct = k.close > 0 ? +(((k.close - stopP) / k.close) * 100).toFixed(2) : 0;
            const riskStr = riskPct > 8 ? `風險 ${riskPct.toFixed(1)}% ⚠️>8%勿追` : `風險 ${riskPct.toFixed(1)}%`;
            let szLine = '';
            if (activeBudget > 0) {
              const sz = calculateSuggestedPosition(k.close, stopP, { mode: 'single', amount: activeBudget });
              const szText = sz.valid
                ? (sz.shares > 0 ? `${sz.lotsText} (約 ${fmtInt(sz.investAmt)} 元)` : `0 股 (預算不足)`)
                : '無效停損';
              szLine = `\n  📦建議買進：${szText}`;
            }
            const tag = s.midPowerGreen ? '⭐強力中線 ' : '🐢 ';
            const extraTags = [
              s.revYoY !== null ? `營收+${s.revYoY.toFixed(0)}%` : 'ETF',
              s.undercutReversal ? '⚡破底翻+法人買' : '',
              k.climaxWarning ? '⚠️爆量過熱' : ''
            ].filter(Boolean).join('・');
            msgLines.push(
              `• ${tag}${s.code} ${s.name}（現價 ${fmtNum(k.close)}）\n` +
              `  [${extraTags}｜季線 ${fmtNum(k.ma60)}]\n` +
              `  🛑停損 ${fmtNum(stopP)} (${riskStr})${szLine}`
            );
          }
        }
        msgLines.push(`━━━━━━━━━━━━━━\n👉 打開網頁切換「🐢中線模式」看半年圖：\n${getAppUrl()}`);
        await sendLineReply(ev.replyToken, msgLines.join('\n'));
        continue;
      }

      // Screener command with optional budget: e.g. "選股" or "選股 20000"
      const pickCmdMatch = text.match(/^(選股|綠燈|日報|推薦)(?:\s+([0-9,，]+)\s*元?)?$/);
      if (pickCmdMatch) {
        const argBudget = parseBudgetArg(pickCmdMatch[2]);
        if (argBudget > 0) {
          await rememberLineBudget(argBudget);
        }
        const universe = await buildScreenerData(false);
        const report = await buildDailyReportText(universe, null, argBudget > 0 ? argBudget : null);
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

      // Quick add position from LINE chat: e.g. "買 2330 1050" or "中線買 2330 1050"
      const buyMatch = text.match(/^(中線)?買\s*([0-9A-Za-z]{4,6})(?:\s+([0-9.]+))?/);
      if (buyMatch) {
        const isMidBuy = Boolean(buyMatch[1]);
        const code = buyMatch[2].toUpperCase();
        const stock = await getSingleStockDetail(code);
        if (!stock || !stock.kline) {
          await sendLineReply(ev.replyToken, `找不到股號「${code}」，請確認股號是否正確喔！`);
          continue;
        }
        const buyPrice = buyMatch[3] ? Number(buyMatch[3]) : stock.kline.close;
        const stopPrice = isMidBuy
          ? (stock.kline.midStopLoss || +(buyPrice * 0.92).toFixed(2))
          : (stock.kline.suggestedStopLoss || +(buyPrice * 0.95).toFixed(2));
        const mult = isMidBuy ? 2.5 : 2;
        const minGap = buyPrice * (isMidBuy ? 0.05 : 0.03);
        const targetPrice = +(buyPrice + Math.max(buyPrice - stopPrice, minGap) * mult).toFixed(2);
        const list = await getPositions();
        const entry = {
          code: stock.code,
          name: stock.name,
          buyPrice,
          peakPrice: Math.max(buyPrice, stock.kline.close),
          shares: 100,
          stopPrice,
          targetPrice,
          horizon: isMidBuy ? 'mid' : 'short',
          buyDate: new Date().toISOString().slice(0, 10),
          isSim: true
        };
        const idx = list.findIndex(x => x.code === stock.code);
        if (idx >= 0) list[idx] = entry;
        else list.unshift(entry);
        await savePositions(list);

        await sendLineReply(
          ev.replyToken,
          `✅ 已幫你把【${stock.code} ${stock.name}】以「${isMidBuy ? '🐢中線大波段' : '🏃短波段'}」加入管家！\n` +
          `📥 登記買價：${fmtNum(buyPrice)} 元\n` +
          `🛑 跌破認賠價：${fmtNum(stopPrice)} 元\n` +
          `🎯 波段目標價：${fmtNum(targetPrice)} 元\n\n` +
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

      // Otherwise treat input as stock code or stock name lookup, with optional budget: e.g. "2330 20000" or "鴻海 20000" or "2330"
      const stockWithBudgetMatch = text.match(/^(\S+)\s+([0-9,，]+)\s*元?$/);
      let queryToken = upper;
      let activeBudget = 0;
      if (stockWithBudgetMatch) {
        const parsedAmt = parseBudgetArg(stockWithBudgetMatch[2]);
        if (parsedAmt > 0) {
          queryToken = stockWithBudgetMatch[1].trim().toUpperCase();
          activeBudget = await rememberLineBudget(parsedAmt);
        }
      }
      if (!activeBudget) {
        activeBudget = await getSavedLineBudget();
      }

      const universe = await buildScreenerData(false);
      const exact = universe.searchIndex.find(m => m.code === queryToken || m.name.toUpperCase() === queryToken)
        || universe.searchIndex.find(m => m.code.includes(queryToken) || m.name.toUpperCase().includes(queryToken));

      if (exact) {
        const stock = await getSingleStockDetail(exact.code);
        if (stock) {
          await sendLineReply(ev.replyToken, formatSingleStockLineMsg(stock, universe.marketWeather, activeBudget));
          continue;
        }
      }

      await sendLineReply(
        ev.replyToken,
        `🤖 我沒認出「${text}」這檔台股～\n\n你可以輸入：\n• 股號＋單筆預算（如：2330 20000）➔ 試算股數並自動記住金額\n• 「選股 20000」或「選股」➔ 看今日綠燈股\n• 「中線 20000」或「中線」➔ 看中線大波段股\n• 「天氣」看雙大盤紅綠燈\n• 「持股」看你的移動停利提醒`
      );
    }
  }
}
