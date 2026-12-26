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
  fetchUsOvernightSnapshot,
  fetchIntradayQuotesForHoldings,
  evaluatePositionTrailing,
  calculateSuggestedPosition,
  roundToTaiwanTick,
  computeYuantaOrderPrices,
  estimateNetPnl,
  getTaipeiNow,
  computeStockGrade
} from './dataEngine.mjs';
import {
  readCloudMemory,
  writeCloudMemory,
  readCloudNewsCache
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
  const cloud = await readCloudMemory(false);
  if (cloud?.lineUserId) return cloud.lineUserId;
  const meta = await readLocalLineMeta();
  return meta?.userId || '';
}

async function rememberUserId(userId) {
  if (!userId) return;
  await writeLocalLineMeta({ userId });
  const cloud = await readCloudMemory(false);
  if (cloud?.lineUserId !== userId) {
    await writeCloudMemory({ lineUserId: userId });
  }
}

export async function getSavedLineBudget() {
  const cloud = await readCloudMemory(false);
  if (Number(cloud?.lineSingleBudget) > 0) return Number(cloud.lineSingleBudget);
  const meta = await readLocalLineMeta();
  return Number(meta?.lineSingleBudget) > 0 ? Number(meta.lineSingleBudget) : 0;
}

export async function rememberLineBudget(amount) {
  const clean = Math.round(Number(amount) || 0);
  if (clean <= 0) return 0;
  await writeLocalLineMeta({ lineSingleBudget: clean });
  await writeCloudMemory({ lineSingleBudget: clean });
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
  if (!secret) return true;
  if (!signature) return false;
  const hash = crypto.createHmac('SHA256', secret).update(rawBody).digest('base64');
  return hash === signature;
}

export async function sendLinePush(text, explicitUserId = '') {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const userId = explicitUserId || (await getSavedUserId());

  if (!token) {
    throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN');
  }
  if (!userId) {
    throw new Error('尚未設定 LINE_USER_ID');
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

/**
 * 安全發送推播：若已綁定 LINE 則實際推播，若本機開發未設定 Token 則記錄模擬推播而不崩潰
 */
async function safeLinePushIfConfigured(text) {
  const status = await getLineStatus();
  if (!status.ready) {
    return { sent: false, skippedNoConfig: true, preview: text.slice(0, 160) };
  }
  await sendLinePush(text);
  return { sent: true, skippedNoConfig: false };
}

/**
 * 【規格 12】系統異常主動報錯（雲端持久化限制每日最多 1 次，節省 LINE 每月 200 則免費額度）
 */
export async function reportSystemErrorOncePerDay(jobName, errorMsg) {
  try {
    const todayTaipei = getTaipeiNow().date;
    const cloud = await readCloudMemory(true);
    const alreadySent = cloud?.alertDedup?.systemErrorAlertDate === todayTaipei;
    const summary = `[${jobName}] ${String(errorMsg || '未知錯誤').slice(0, 220)}`;

    if (alreadySent) {
      return { reported: false, deduplicated: true, summary };
    }

    await writeCloudMemory({
      alertDedup: {
        systemErrorAlertDate: todayTaipei,
        lastSystemError: summary
      }
    });

    const pushRes = await safeLinePushIfConfigured(
      `⚠️【台股管家・系統異常通報】\n` +
      `排程任務：${jobName}\n` +
      `台北日期：${todayTaipei}\n` +
      `異常原因：${summary}\n` +
      `（系統已自動保護，同日最多通報 1 次以節省免費額度）`
    );
    return { reported: pushRes.sent, deduplicated: false, summary };
  } catch (err) {
    console.error('[SystemErrorReporter Failed]', err.message);
    return { reported: false, error: err.message };
  }
}

/**
 * 【規格 6】盤中 5 分鐘「持股賣出雷達」（含休市日防誤報 ＋ 雲端持久化 lastAlertRecord 同日防洗版 ＋ highestPrice 更新）
 */
export async function runIntradayHoldingsRadar(opts = {}) {
  const twNow = getTaipeiNow();
  const todayTaipei = opts.overrideDate || twNow.date;
  const positions = await getPositions(true);

  if (!Array.isArray(positions) || positions.length === 0) {
    return {
      ok: true,
      checkedAt: `${twNow.date} ${twNow.time}`,
      holdingsCount: 0,
      quotesFetched: 0,
      alertsTriggered: 0,
      alertsDeduplicated: 0,
      details: []
    };
  }

  const quotesMap = opts.mockQuotesMap instanceof Map
    ? opts.mockQuotesMap
    : await fetchIntradayQuotesForHoldings(positions);

  if (quotesMap.size === 0 && positions.length > 0) {
    await reportSystemErrorOncePerDay('check-holdings', `持股共 ${positions.length} 檔但即時報價全數抓取失敗`);
  }

  let dirtyCloud = false;
  let alertsTriggered = 0;
  let alertsDeduplicated = 0;
  const details = [];

  for (const p of positions) {
    const code = String(p.code || '').trim().toUpperCase();
    const q = quotesMap.get(code);
    if (!q) {
      details.push({ code, skipped: true, reason: 'quote_unavailable' });
      continue;
    }

    if (!p.lastAlertRecord || typeof p.lastAlertRecord !== 'object') {
      p.lastAlertRecord = { stopLoss: '', takeProfit: '', trailingStop: '', breakMA20: '' };
      dirtyCloud = true;
    }

    // 更新最後報價與報價時間供前端顯示
    if (p.lastQuotePrice !== q.price || p.lastQuoteTime !== q.quoteTimeTaipei) {
      p.lastQuotePrice = q.price;
      p.lastQuoteTime = q.quoteTimeTaipei;
      dirtyCloud = true;
    }

    // 休市日防誤報：必須報價交易日等於今日台北日期且當日成交量 > 0
    if (!q.isTradingToday && !opts.allowNonTradingTest) {
      details.push({
        code,
        price: q.price,
        quoteDate: q.quoteDateTaipei,
        volumeShares: q.volumeShares,
        skipped: true,
        reason: 'holiday_or_non_trading_day'
      });
      continue;
    }

    // 持續追蹤更新波段最高價 highestPrice
    const prevHighest = Math.max(Number(p.buyPrice) || 0, Number(p.highestPrice) || 0, Number(p.peakPrice) || 0);
    const nextHighest = Math.max(prevHighest, Number(q.dayHigh) || 0, q.price);
    if (nextHighest > prevHighest || p.highestPrice !== nextHighest) {
      p.highestPrice = nextHighest;
      p.peakPrice = nextHighest;
      dirtyCloud = true;
    }

    const buyPrice = Number(p.buyPrice) || q.price;
    const baseStop = roundToTaiwanTick(Number(p.stopPrice) || buyPrice * 0.95, 'floor');
    const target2R = roundToTaiwanTick(
      Number(p.targetPrice) > 0
        ? Number(p.targetPrice)
        : (buyPrice + Math.max(buyPrice - baseStop, buyPrice * 0.03) * 2),
      'nearest'
    );
    const isAntiWhipsaw = p.defenseStyle === 'anti_whipsaw';
    const maxGainPct = buyPrice > 0 ? ((nextHighest - buyPrice) / buyPrice) * 100 : 0;
    const trailTriggerPct = isAntiWhipsaw ? 18.0 : 8.0;
    const trailDropRatio = isAntiWhipsaw ? 0.92 : 0.96;
    const trailDropLabel = isAntiWhipsaw ? '8%' : '4%';
    const trailingStopPrice = roundToTaiwanTick(nextHighest * trailDropRatio, 'floor');

    // 檢查盤中賣出觸發條件（防洗盤寬版不因 2R 提前停利，讓大波段獲利奔跑）
    let signalKey = null;
    let signalTitle = '';
    let actionAdvice = '';

    if (baseStop > 0 && q.price <= baseStop) {
      signalKey = 'stopLoss';
      const limitSell = roundToTaiwanTick(q.price * 0.975, 'floor');
      signalTitle = '🛑 觸及停損';
      actionAdvice = `盤中價（${fmtNum(q.price)} 元）已觸及登記停損價（${fmtNum(baseStop)} 元），請立即於「投資先生」執行盤中零股停損賣出（參考委託限價 ${fmtNum(limitSell)} 元）！`;
    } else if (maxGainPct >= trailTriggerPct && q.price <= trailingStopPrice) {
      signalKey = 'trailingStop';
      const limitSell = roundToTaiwanTick(q.price * 0.975, 'floor');
      signalTitle = isAntiWhipsaw ? '🌊 寬版移動鎖利觸發' : '💰 移動鎖利觸發';
      actionAdvice = `持股自買進後最高曾漲至 ${fmtNum(nextHighest)} 元（+${maxGainPct.toFixed(1)}%），目前回檔逾 ${trailDropLabel} 跌破鎖利防線（${fmtNum(trailingStopPrice)} 元），建議獲利入袋（參考委託限價 ${fmtNum(limitSell)} 元）！`;
    } else if (!isAntiWhipsaw && target2R > 0 && q.price >= target2R) {
      signalKey = 'takeProfit';
      signalTitle = '🎯 達標停利';
      actionAdvice = `盤中價（${fmtNum(q.price)} 元）已達 2 倍風報比目標價（${fmtNum(target2R)} 元），建議可分批停利收割一半，剩餘部位改用高點回檔 4% 移動鎖利！`;
    }

    if (!signalKey) {
      details.push({
        code,
        price: q.price,
        highestPrice: nextHighest,
        triggered: false
      });
      continue;
    }

    // 雲端防洗版檢查：同一檔持股同一種訊號，同一交易日最多只推播 1 次
    if (p.lastAlertRecord[signalKey] === todayTaipei) {
      alertsDeduplicated++;
      details.push({
        code,
        price: q.price,
        highestPrice: nextHighest,
        signalKey,
        triggered: true,
        deduplicated: true
      });
      continue;
    }

    // 先寫入 lastAlertRecord 並持久化至雲端資料庫，嚴防重啟重複推播
    p.lastAlertRecord[signalKey] = todayTaipei;
    dirtyCloud = true;
    await savePositions(positions);
    dirtyCloud = false;

    const modeLabel = p.isSim !== false ? '[模擬]' : '[實戰]';
    const pnlInfo = estimateNetPnl(buyPrice, q.price, p.shares, 'discount1');
    const pnlSign = pnlInfo.netPnl >= 0 ? '+' : '';
    const pctSign = pnlInfo.pnlPct >= 0 ? '+' : '';

    const pushMsg = [
      `${signalTitle}｜${modeLabel} ${p.code} ${p.name}`,
      `━━━━━━━━━━━━━━`,
      `📍 現價：${fmtNum(q.price)} 元（${q.quoteTimeTaipei}）`,
      `📥 買進成本：${fmtNum(buyPrice)} 元｜股數：${fmtInt(p.shares)} 股`,
      `💵 預估淨損益：${pnlSign}${fmtInt(pnlInfo.netPnl)} 元（${pctSign}${pnlInfo.pnlPct.toFixed(2)}%）`,
      `📈 波段最高價：${fmtNum(nextHighest)} 元`,
      `━━━━━━━━━━━━━━`,
      `🧭 觸發原因與建議動作：\n${actionAdvice}`,
      `👉 開啟看盤管家：${getAppUrl()}`
    ].join('\n');

    const pushRes = await safeLinePushIfConfigured(pushMsg);
    alertsTriggered++;
    details.push({
      code,
      price: q.price,
      highestPrice: nextHighest,
      signalKey,
      triggered: true,
      deduplicated: false,
      lineSent: pushRes.sent
    });
  }

  if (dirtyCloud) {
    await savePositions(positions);
  }

  return {
    ok: true,
    checkedAt: `${twNow.date} ${twNow.time}`,
    todayTaipei,
    holdingsCount: positions.length,
    quotesFetched: quotesMap.size,
    alertsTriggered,
    alertsDeduplicated,
    details
  };
}

/**
 * 【規格 9】每日 08:30 美股隔夜重挫撤單警報（費半 <= -2%、那指 <= -2%、台積電 ADR <= -2.5%，同日限發 1 次）
 */
export async function runMorningUsCrashCheck(forceRefresh = true) {
  const twNow = getTaipeiNow();
  const us = await fetchUsOvernightSnapshot(forceRefresh);

  if (!us?.sox?.close && !us?.ixic?.close && !us?.tsm?.close) {
    await reportSystemErrorOncePerDay('morning-check', '無法取得費半(^SOX)、那指(^IXIC)與台積電ADR(TSM)收盤資料');
    return { ok: false, error: 'US market data unavailable', us };
  }

  if (!us.crashAlert) {
    return {
      ok: true,
      checkedAt: `${twNow.date} ${twNow.time}`,
      crashAlert: false,
      pushed: false,
      us
    };
  }

  const cloud = await readCloudMemory(true);
  if (cloud?.alertDedup?.morningUsAlertDate === twNow.date) {
    return {
      ok: true,
      checkedAt: `${twNow.date} ${twNow.time}`,
      crashAlert: true,
      pushed: false,
      deduplicated: true,
      us
    };
  }

  await writeCloudMemory({
    alertDedup: {
      morningUsAlertDate: twNow.date
    }
  });

  const pushRes = await safeLinePushIfConfigured(us.alertMessage);
  return {
    ok: true,
    checkedAt: `${twNow.date} ${twNow.time}`,
    crashAlert: true,
    pushed: pushRes.sent,
    deduplicated: false,
    alertMessage: us.alertMessage,
    us
  };
}

async function sendLineReply(replyToken, text, fallbackUserId = '') {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  if (!token) return { ok: false, mode: 'no_token' };

  const safeText = String(text || '').slice(0, 4900);
  if (replyToken) {
    try {
      const res = await fetch('https://api.line.me/v2/bot/message/reply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          replyToken,
          messages: [{ type: 'text', text: safeText }]
        })
      });
      if (res.ok) return { ok: true, mode: 'reply' };
      const errTxt = await res.text().catch(() => '');
      console.warn('[LINE Reply failed, falling back to Push]', res.status, errTxt.slice(0, 200));
    } catch (err) {
      console.warn('[LINE Reply error, falling back to Push]', err?.message || String(err));
    }
  }

  try {
    await sendLinePush(safeText, fallbackUserId);
    return { ok: true, mode: 'push_fallback' };
  } catch (pushErr) {
    console.error('[LINE Push Fallback failed]', pushErr?.message || String(pushErr));
    return { ok: false, mode: 'failed', error: pushErr?.message || String(pushErr) };
  }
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
  const yuanta = k.yuantaOrder || computeYuantaOrderPrices(k.close, stopPrice);
  const riskPct = k.stopRiskPct ?? +(((k.close - yuanta.stopLossTrigger) / k.close) * 100).toFixed(2);
  const riskWarn = riskPct > 8 ? ` ⚠️(風險 ${riskPct.toFixed(1)}% >8%勿追)` : ` (風險 ${riskPct.toFixed(1)}%)`;
  const riskGap = Math.max(yuanta.buyPrice - yuanta.stopLossTrigger, yuanta.buyPrice * 0.03);
  const targetPrice = roundToTaiwanTick(yuanta.buyPrice + riskGap * 2, 'nearest');
  const sign = k.change > 0 ? '+' : '';
  const undercutPass = Boolean(s.undercutEntryPass);

  let posLine = `💡 試算股數：輸入「${s.code} 20000」可指定單筆預算自動記憶！`;
  if (Number(singleBudget) > 0) {
    const sz = calculateSuggestedPosition(k.close, stopPrice, { mode: 'single', amount: singleBudget, feeMode: 'discount1' });
    posLine = sz.valid
      ? (sz.shares > 0
        ? `📦 建議買進：${sz.lotsText} (含手續費約 ${fmtInt(sz.investAmt)} 元)｜停損實虧 -${fmtInt(sz.estLossAmt)} 元 [單筆預算 ${fmtInt(singleBudget)} 元]`
        : `📦 ${sz.zeroShareText}`)
      : `📦 建議買進：無效停損`;
  }

  const orderSpecLines = [
    `📥 建議買進限價：${fmtNum(yuanta.buyPrice)} 元`,
    `🛑 停損觸發價：${fmtNum(yuanta.stopLossTrigger)} 元${riskWarn}`,
    `📉 停損委託限價：${fmtNum(yuanta.stopLossOrderLimit)} 元${yuanta.belowLimitDownWarning ? ' (若低於當日跌停請選跌停價)' : ''}`,
    `🎯 2倍目標價：${fmtNum(targetPrice)} 元`,
    posLine
  ];

  let light = '🟡 黃燈：已漲一段別追高（有貨續抱）';
  let guide = orderSpecLines.join('\n');

  if (s.isRestricted) {
    light = '🚫 處置股／全額交割（需預收款券圈存、流動性差，預約單易退單）';
  } else if (k.climaxExcluded) {
    light = '🚫 紅燈警戒：爆量出貨嫌疑（已剔除）';
    guide = [
      `🚫 空手建議：${k.climaxExcludeReason || '爆量留長上影/收黑/乖離過大'}`,
      `🛑 停損觸發價：${fmtNum(yuanta.stopLossTrigger)} 元${riskWarn}`,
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
  } else if (sig === 'below') {
    light = '🔴 紅燈：破線別買！（手上有貨該賣出）';
    guide = [
      `🚫 空手建議：線下走弱不接刀！`,
      `🛑 停損觸發價：${fmtNum(yuanta.stopLossTrigger)} 元${riskWarn}`,
      `👀 轉強條件：站回 ${fmtNum(k.ma20)} 元且均線翻揚`
    ].join('\n');
  } else if (sig === 'flat_ma') {
    light = '🟡 黃燈：均線下彎（防假反彈）';
  } else if (!fundOk) {
    light = '🟡 黃燈：公司近期獲利/營益率/營收未過關，先觀望';
  }

  const struct = k.structure;
  const structLine = struct
    ? `🧱 壓力 R1 ${fmtNum(struct.r1)} / R2 ${fmtNum(struct.r2)} ｜ 支撐 S1 ${fmtNum(struct.s1)} / S2 ${fmtNum(struct.s2)}` +
      (struct.nearResistanceWarning ? `\n${struct.nearResistanceText}` : '')
    : '';
  const liqWarn = k.oddLotLowLiquidity ? `\n${k.oddLotLiquidityWarning}` : '';
  const exDivWarn = s.exDividendWarning ? `\n${s.exDividendWarning}` : '';
  const mineWarn = s.hasMineNews
    ? `\n🚨 近14日重訊／新聞地雷：${s.mineNewsTitle || '請至新聞專區查閱'}`
    : '';

  const marketBear = Boolean(marketWeather?.taiex?.light === 'red' && marketWeather?.otc?.light === 'red');
  const gradeInfo = computeStockGrade(s, { hasMine: Boolean(s.hasMineNews), marketBear });
  const quantTags = [
    k.trendAligned60 ? '👑季線多頭' : '',
    k.vcpTight ? '🎯VCP縮口' : '',
    s.rsStrong && Number.isFinite(Number(s.rs20ExcessPct)) ? `💪強於大盤+${s.rs20ExcessPct}%` : '',
    s.instAccumStrong && Number.isFinite(Number(s.inst5dVolSharePct)) ? `🏦法人吃貨${s.inst5dVolSharePct}%` : '',
    k.breakout20High ? '🚀創20日新高' : ''
  ].filter(Boolean).join('・');

  const mktHeader = marketWeather?.taiex
    ? `🏛️ 加權 ${marketWeather.taiex.lightLabel} ｜ 🏪 櫃買 ${marketWeather.otc?.lightLabel || '--'}` +
      (marketWeather.tsmcPullAlert ? `\n⚠️ 拉積盤警戒：中小型股建議縮減部位` : '')
    : '';

  return [
    ...(mktHeader ? [mktHeader, `━━━━━━━━━━━━━━`] : []),
    `📊 ${s.code} ${s.name} [${s.sector || s.industry || '一般'}]`,
    `[${gradeInfo.badgeLabel} ${gradeInfo.score}分]${quantTags ? ` ${quantTags}` : ''}`,
    `現價：${fmtNum(k.close)} 元 (${sign}${k.changePct.toFixed(2)}%)`,
    `${light}${mineWarn}${liqWarn}${exDivWarn}`,
    `━━━━━━━━━━━━━━`,
    guide,
    `━━━━━━━━━━━━━━`,
    ...(structLine ? [structLine] : []),
    `📈 動能：K=${k.kdK}/${k.kdD} ｜ MACD柱 ${k.prevMacdOsc ?? '--'} ➔ ${k.macdOsc ?? '--'}`,
    `🏃 20MA：${fmtNum(k.ma20)} 元 (斜率 ${k.ma20SlopeDiff > 0 ? '+' : ''}${k.ma20SlopeDiff ?? '--'})`,
    `👉 完整圖表與新聞快篩：${getAppUrl()}`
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
    ...(Array.isArray(universe.hotSectors) && universe.hotSectors.length > 0
      ? [`🔥 今日強勢共振族群：${universe.hotSectors.map(h => `${h.sector}(${h.count}檔)`).join('、')}（同題材勿同時重壓超過 2 檔）`]
      : []),
    `━━━━━━━━━━━━━━`
  ];

  // Section 1: 持股管家 ＋ 盤後破月線（20MA）檢查
  if (positions.length > 0) {
    lines.push(`🔔 你的盯盤管家（共 ${positions.length} 檔）：`);
    let dirtyPos = false;
    const priceDate = universe.latestPriceDate || getTaipeiNow().date;

    for (const p of positions) {
      let s = universe.stocks.find(x => x.code === p.code);
      if (!s) s = await getSingleStockDetail(p.code);
      const trail = evaluatePositionTrailing(p, s);
      if (trail.highestPrice > (p.highestPrice || p.peakPrice || 0)) {
        p.highestPrice = trail.highestPrice;
        p.peakPrice = trail.highestPrice;
        dirtyPos = true;
      }

      const cur = trail.cur;
      const pSign = trail.pnlPct >= 0 ? '+' : '';
      let alertTitle = trail.stageBadge;

      // 【規格 6 & v4.1】盤後破月線檢查（防洗盤寬版須連 2 日破月線或單日破月線逾 3% 才亮轉弱警示）
      const isAntiWhipsaw = p.defenseStyle === 'anti_whipsaw';
      const breakMa20Triggered = isAntiWhipsaw
        ? Boolean(s?.kline?.breakMa20Consecutive2 || s?.kline?.breakMa20Deep3)
        : (trail.ma20 !== null && cur < trail.ma20);

      if (breakMa20Triggered) {
        alertTitle = isAntiWhipsaw
          ? `📉 連2日破月線或破月線逾3%（防洗盤確認轉弱），建議次日評估出場`
          : `📉 收盤跌破月線（20MA=${fmtNum(trail.ma20)}），波段趨勢轉弱，建議次日評估出場`;
        if (!p.lastAlertRecord) p.lastAlertRecord = { stopLoss: '', takeProfit: '', trailingStop: '', breakMA20: '' };
        if (p.lastAlertRecord.breakMA20 !== priceDate) {
          p.lastAlertRecord.breakMA20 = priceDate;
          dirtyPos = true;
        }
      } else if (trail.alertType === 'stop_loss') {
        alertTitle = `🛑 觸及停損警報！已跌破停損價 ${fmtNum(trail.baseStop)} 元`;
      } else if (trail.alertType === 'trailing_take_profit') {
        alertTitle = `💰 移動鎖利觸發！自高點 ${fmtNum(trail.highestPrice)} 回檔跌破 ${fmtNum(trail.effectiveStop)} 元`;
      } else if (!isAntiWhipsaw && trail.alertType === 'target_hit') {
        alertTitle = `🎯 達標 2 倍目標價 ${fmtNum(trail.targetPrice)} 元！`;
      }

      const modeBadge = p.isSim !== false ? '模擬' : '實戰';
      const exDivNote = s?.exDividendWarning ? `\n  ${s.exDividendWarning}` : '';
      lines.push(
        `• [${modeBadge}] ${p.code} ${s?.name || p.name}\n` +
        `  ${alertTitle}\n` +
        `  買價 ${fmtNum(p.buyPrice)} ➔ 收盤 ${fmtNum(cur)} (${pSign}${trail.pnlPct.toFixed(1)}%)${exDivNote}`
      );
    }
    if (dirtyPos && !Array.isArray(positionsInput)) {
      await savePositions(positions).catch(() => {});
    }
    lines.push(`━━━━━━━━━━━━━━`);
  } else {
    lines.push(`💡 目前管家內沒有登記持股（可在網頁點「➕登記買進」或在 LINE 輸入「買 2330 價格」追蹤）`);
    lines.push(`━━━━━━━━━━━━━━`);
  }

  // Section 2: 今日綠燈精選（已自動排除處置股、全額交割股與近 14 日重訊／新聞地雷股）
  const cachedNews = await readCloudNewsCache(false).catch(() => null);
  const twQuickMap = cachedNews?.twQuickMap || {};
  const marketBear = Boolean(tx.light === 'red' && ot.light === 'red');
  const greenList = universe.stocks
    .filter(s => Boolean(s.all3GatesPass) && !s.isRestricted && !Boolean(twQuickMap[s.code]?.hasMine || s.hasMineNews))
    .map(s => ({
      stock: s,
      gradeInfo: computeStockGrade(s, { hasMine: Boolean(twQuickMap[s.code]?.hasMine || s.hasMineNews), marketBear })
    }))
    .sort((a, b) => (b.gradeInfo.priority - a.gradeInfo.priority)
      || (b.gradeInfo.score - a.gradeInfo.score)
      || (Number(Boolean(b.stock.powerGreen)) - Number(Boolean(a.stock.powerGreen)))
      || (b.stock.totalRankScore - a.stock.totalRankScore))
    .slice(0, 5);

  if (greenList.length === 0) {
    lines.push(`🟢 今日現在可買清單：\n今天剛好沒有過關的綠燈買點股，空手忍住不亂買就是保護本金！`);
  } else {
    lines.push(`🟢 今日「現在可買」綠燈精選（前 ${greenList.length} 檔）：`);
    if (activeBudget > 0) {
      lines.push(`(依單筆預算 ${fmtInt(activeBudget)} 元・電子零股1元低消試算)`);
    } else {
      lines.push(`(💡 輸入如「選股 20000」即可指定單筆預算並自動記憶試算股數！)`);
    }
    for (const { stock: s, gradeInfo } of greenList) {
      const k = s.kline;
      const stopP = k.swingStopLoss ?? k.suggestedStopLoss;
      const yuanta = k.yuantaOrder || computeYuantaOrderPrices(k.close, stopP);
      const riskPct = k.stopRiskPct ?? 0;
      const riskStr = riskPct > 8 ? `風險 ${riskPct.toFixed(1)}% ⚠️>8%勿追` : `風險 ${riskPct.toFixed(1)}%`;
      let szLine = '';
      if (activeBudget > 0) {
        const sz = calculateSuggestedPosition(k.close, stopP, { mode: 'single', amount: activeBudget, feeMode: 'discount1' });
        szLine = sz.valid
          ? (sz.shares > 0 ? `\n  📦建議買進：${sz.lotsText} (約 ${fmtInt(sz.investAmt)} 元)` : `\n  📦${sz.zeroShareText}`)
          : `\n  📦建議買進：無效停損`;
      }
      const star = (s.undercutEntryPass && k.close <= k.ma20)
        ? '⚡破底翻綠燈 '
        : (s.powerGreen ? '⭐強力綠燈 ' : '🟢 ');
      const tags = [
        s.sector || '',
        k.trendAligned60 ? '👑季線多頭' : '',
        k.vcpTight ? '🎯VCP縮口' : '',
        s.rsStrong ? `💪強於大盤+${s.rs20ExcessPct}%` : '',
        s.instAccumStrong ? `🏦法人吃貨${s.inst5dVolSharePct}%` : '',
        k.breakout20High ? '🚀創20日新高' : '',
        s.undercutReversal ? '⚡破底翻+法人買' : '',
        k.climaxWarning ? '⚠️爆量過熱' : '',
        k.structure?.nearResistanceWarning ? `⚠️距前高${k.structure.resistanceRoomPct}%` : '',
        s.whaleLabel || '',
        k.kdMacdResonance ? '🔥KD低檔+MACD共振' : ''
      ].filter(Boolean).join('・');
      lines.push(
        `• [${gradeInfo.grade}級 ${gradeInfo.score}分] ${star}${s.code} ${s.name}（買價 ${fmtNum(yuanta.buyPrice)} 元）${tags ? `\n  [${tags}]` : ''}\n` +
        `  🛑停損觸發 ${fmtNum(yuanta.stopLossTrigger)} 元 / 限價 ${fmtNum(yuanta.stopLossOrderLimit)} 元 (${riskStr})${szLine}`
      );
    }
  }

  lines.push(`━━━━━━━━━━━━━━`);
  lines.push(`👉 點開手機選股器＆時事新聞專區：\n${getAppUrl()}`);
  return lines.join('\n');
}

export async function handleLineWebhookEvents(events = []) {
  for (const ev of events) {
    const uid = ev?.source?.userId || '';
    try {
    if (uid) await rememberUserId(uid);

    if (ev.type === 'follow' && ev.replyToken) {
      const msg = [
        `🎉 歡迎啟用【台股無腦紅綠燈】LINE 管家！`,
        ``,
        `你可以直接在這裡打字問我（零費用）：`,
        `1️⃣ 輸入任一股號或名稱（如：2330 20000 或 鴻海）➔ 秒看投資先生合法委託價、停損限價與零股股數！`,
        `2️⃣ 輸入「選股 20000」➔ 看今天最新🟢綠燈可買清單`,
        `3️⃣ 輸入「買 2330 1000」（或「賣 2330」）➔ 加入盤中 5 分鐘賣出雷達！`,
        ``,
        `🔑 你的專屬 LINE_USER_ID 為：\n${uid || '請傳送「ID」查詢'}`
      ].join('\n');
      await sendLineReply(ev.replyToken, msg, uid);
      continue;
    }

    if (ev.type === 'message' && ev.message?.type === 'text' && ev.replyToken) {
      const text = ev.message.text.trim();
      const upper = text.toUpperCase();

      if (upper === 'ID' || text === '我的ID') {
        await sendLineReply(ev.replyToken, `🔑 你的專屬 LINE_USER_ID 是：\n${uid}`, uid);
        continue;
      }

      if (['天氣', '大盤', '櫃買', '美股'].includes(text)) {
        const w = await fetchMarketWeather(false);
        const tx = w.taiex || {};
        const ot = w.otc || {};
        const us = w.usOvernight || {};
        const txSign = tx.change > 0 ? '+' : '';
        const otSign = ot.change > 0 ? '+' : '';
        const fmtUs = (o) => o?.close ? `${o.close} (${o.changePct > 0 ? '+' : ''}${o.changePct}%)` : '--';
        await sendLineReply(
          ev.replyToken,
          `${w.headline}\n━━━━━━━━━━━━━━\n` +
          `🏛️ 加權指數：${fmtNum(tx.close, 2)} (${txSign}${(tx.changePct || 0).toFixed(2)}%)\n` +
          `   ${tx.lightLabel}｜${tx.streakText}\n\n` +
          `🏪 櫃買指數(OTC)：${fmtNum(ot.close, 2)} (${otSign}${(ot.changePct || 0).toFixed(2)}%)\n` +
          `   ${ot.lightLabel}｜${ot.streakText}\n\n` +
          `🇺🇸 隔夜美股：費半 ${fmtUs(us.sox)} ｜ 那指 ${fmtUs(us.ixic)} ｜ 台積ADR ${fmtUs(us.tsm)}` +
          (w.tsmcPullAlert ? `\n\n${w.tsmcPullText}` : '') +
          (us.crashAlert ? `\n\n${us.alertMessage}` : ''),
          uid
        );
        continue;
      }

      const budgetOnlyMatch = text.match(/^(?:預算|金額|投入|本金)\s*([0-9,，]+)\s*元?$/);
      if (budgetOnlyMatch) {
        const bVal = parseBudgetArg(budgetOnlyMatch[1]);
        if (bVal > 0) {
          await rememberLineBudget(bVal);
          await sendLineReply(ev.replyToken, `✅ 已記住你的單筆預計投入預算：${fmtInt(bVal)} 元！`, uid);
          continue;
        }
      }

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
          .filter(s => s.midGreen && !s.isRestricted && s.kline?.ma60)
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
          for (const s of midList) {
            const k = s.kline;
            const stopP = k.midStopLoss ?? k.swingStopLoss;
            const riskPct = k.close > 0 ? +(((k.close - stopP) / k.close) * 100).toFixed(2) : 0;
            let szLine = '';
            if (activeBudget > 0) {
              const sz = calculateSuggestedPosition(k.close, stopP, { mode: 'single', amount: activeBudget, feeMode: 'discount1' });
              szLine = `\n  📦建議買進：${sz.shares > 0 ? `${sz.lotsText} (約 ${fmtInt(sz.investAmt)} 元)` : sz.zeroShareText}`;
            }
            msgLines.push(
              `• ${s.midPowerGreen ? '⭐強力中線 ' : '🐢 '}${s.code} ${s.name} [${s.sector}]（現價 ${fmtNum(k.close)}）\n` +
              `  🛑停損 ${fmtNum(stopP)} (風險 ${riskPct.toFixed(1)}%)${szLine}`
            );
          }
        }
        msgLines.push(`━━━━━━━━━━━━━━\n👉 ${getAppUrl()}`);
        await sendLineReply(ev.replyToken, msgLines.join('\n'), uid);
        continue;
      }

      const pickCmdMatch = text.match(/^(選股|綠燈|日報|推薦)(?:\s+([0-9,，]+)\s*元?)?$/);
      if (pickCmdMatch) {
        const argBudget = parseBudgetArg(pickCmdMatch[2]);
        if (argBudget > 0) await rememberLineBudget(argBudget);
        const universe = await buildScreenerData(false);
        const report = await buildDailyReportText(universe, null, argBudget > 0 ? argBudget : null);
        await sendLineReply(ev.replyToken, report, uid);
        continue;
      }

      if (['持股', '管家', '清單', '提醒'].includes(text)) {
        const universe = await buildScreenerData(false);
        const positions = await getPositions();
        if (positions.length === 0) {
          await sendLineReply(ev.replyToken, `🔔 你目前還沒有登記持股喔！\n可輸入「買 2330 1000」或到網頁點「➕ 登記買進」：\n${getAppUrl()}`, uid);
        } else {
          const report = await buildDailyReportText(universe, positions);
          await sendLineReply(ev.replyToken, report, uid);
        }
        continue;
      }

      const buyMatch = text.match(/^(中線)?買\s*([0-9A-Za-z]{4,6})(?:\s+([0-9.]+))?/);
      if (buyMatch) {
        const isMidBuy = Boolean(buyMatch[1]);
        const code = buyMatch[2].toUpperCase();
        const stock = await getSingleStockDetail(code);
        if (!stock || !stock.kline) {
          await sendLineReply(ev.replyToken, `找不到股號「${code}」，請確認股號是否正確喔！`, uid);
          continue;
        }
        const buyPrice = roundToTaiwanTick(buyMatch[3] ? Number(buyMatch[3]) : stock.kline.close, 'nearest');
        const rawStop = isMidBuy
          ? (stock.kline.midStopLoss || buyPrice * 0.92)
          : (stock.kline.swingStopLoss || buyPrice * 0.95);
        const stopPrice = roundToTaiwanTick(rawStop, 'floor');
        const mult = isMidBuy ? 2.5 : 2;
        const minGap = buyPrice * (isMidBuy ? 0.05 : 0.03);
        const targetPrice = roundToTaiwanTick(buyPrice + Math.max(buyPrice - stopPrice, minGap) * mult, 'nearest');
        const list = await getPositions(true);
        const hi = Math.max(buyPrice, stock.kline.close);
        const entry = {
          code: stock.code,
          name: stock.name,
          sector: stock.sector,
          buyPrice,
          highestPrice: hi,
          peakPrice: hi,
          shares: 100,
          stopPrice,
          targetPrice,
          horizon: isMidBuy ? 'mid' : 'short',
          buyDate: getTaipeiNow().date,
          isSim: true,
          lastAlertRecord: { stopLoss: '', takeProfit: '', trailingStop: '', breakMA20: '' }
        };
        const idx = list.findIndex(x => x.code === stock.code && Boolean(x.isSim) === true);
        if (idx >= 0) list[idx] = entry;
        else list.unshift(entry);
        await savePositions(list);

        await sendLineReply(
          ev.replyToken,
          `✅ 已將【${stock.code} ${stock.name}】以「[模擬] ${isMidBuy ? '🐢中線' : '🏃短波段'}」加入盤中 5 分鐘雷達！\n` +
          `📥 登記買價：${fmtNum(buyPrice)} 元\n` +
          `🛑 停損觸發價：${fmtNum(stopPrice)} 元\n` +
          `🎯 目標停利價：${fmtNum(targetPrice)} 元`,
          uid
        );
        continue;
      }

      const sellMatch = text.match(/^(?:賣|移除|刪)\s*([0-9A-Za-z]{4,6})/);
      if (sellMatch) {
        const code = sellMatch[1].toUpperCase();
        const list = await getPositions(true);
        const next = list.filter(x => x.code !== code);
        await savePositions(next);
        await sendLineReply(ev.replyToken, `💰 已將 ${code} 從提醒管家中移除！`, uid);
        continue;
      }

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
          await sendLineReply(ev.replyToken, formatSingleStockLineMsg(stock, universe.marketWeather, activeBudget), uid);
          continue;
        }
      }

      await sendLineReply(
        ev.replyToken,
        `🤖 我沒認出「${text}」這檔台股～\n\n你可以輸入：\n• 股號＋單筆預算（如：2330 20000）\n• 「選股 20000」或「選股」\n• 「中線 20000」或「中線」\n• 「天氣」看雙大盤與隔夜美股\n• 「持股」看移動鎖利提醒`,
        uid
      );
    }
    } catch (err) {
      console.error('[LINE Event Error]', err?.message || String(err));
      if (ev.replyToken || uid) {
        await sendLineReply(
          ev.replyToken,
          `⚠️ 剛剛雲端剛睡醒或資料抓取逾時，請再傳一次指令喔！（錯誤：${(err?.message || String(err)).slice(0, 120)}）`,
          uid
        );
      }
    }
  }
}
