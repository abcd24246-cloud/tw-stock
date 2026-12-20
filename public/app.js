import {
  roundToTaiwanTick,
  computeYuantaOrderPrices,
  calculateSuggestedPosition,
  computeStructureLevels,
  computeDynamicDefense,
  estimateNetPnl,
  computeStockGrade,
  computeTradeStats
} from './sharedMath.mjs';
import {
  ALL_CUSTOM_SECTORS,
  ALL_NEWS_SECTORS
} from './sectorMap.mjs';

const LS_WATCHLIST = 'tw_screener_watchlist_v1';
const LS_POSITIONS = 'tw_screener_positions_v1';
const LS_BUDGET_MODE = 'tw_screener_budget_mode_v1';
const LS_FEE_MODE = 'tw_screener_fee_mode_v1';
const LS_BUDGET_SINGLE = 'tw_screener_single_amt_v1';
const LS_BUDGET_ACCOUNT = 'tw_screener_account_amt_v1';
const LS_RISK_PCT = 'tw_screener_risk_pct_v3';
const LS_MAXPOS_PCT = 'tw_screener_maxpos_pct_v3';
const LS_MONTHLY_LOSS_PCT = 'tw_screener_monthly_loss_pct_v1';
const LS_ACCESS_PIN = 'tw_screener_access_pin';
const LS_CB_DISMISSED = 'tw_screener_cb_dismissed_v1';
const LS_ONLY_TREND60 = 'tw_screener_only_trend60_v1';
const LS_SIMPLE_MODE = 'tw_screener_simple_mode_v1';

const savedHorizon = localStorage.getItem('tw_screener_horizon') === 'mid' ? 'mid' : 'short';
const savedBudgetMode = localStorage.getItem(LS_BUDGET_MODE) === 'account' ? 'account' : 'single';
const savedFeeMode = localStorage.getItem(LS_FEE_MODE) === 'standard20' ? 'standard20' : 'discount1';
const savedOnlyTrend60 = localStorage.getItem(LS_ONLY_TREND60) === '1';
const savedSimpleMode = localStorage.getItem(LS_SIMPLE_MODE) === '1';

const state = {
  mainView: 'screener',        // 'screener' | 'news'
  pinRequired: false,
  stocks: [],
  watchlist: [],
  positions: [],
  closedTrades: [],
  twNewsQuickMap: {},
  hotSectors: [],
  restrictionStatus: null,
  searchIndex: [],
  marketWeather: null,
  strategyHorizon: savedHorizon,
  budgetMode: savedBudgetMode, // 'single' | 'account'
  feeMode: savedFeeMode,       // 'discount1' (預設1元低消) | 'standard20' (20元低消)
  activeTab: 'sop_buy',
  selectedSector: 'ALL',
  onlyFundPass: true,
  onlyTrend60: savedOnlyTrend60,
  simpleMode: savedSimpleMode,
  showExtraMA: true,
  chartZoomDays: savedHorizon === 'mid' ? 90 : (window.innerWidth < 680 ? 20 : 30),
  tallChart: false,
  selectedCode: null,
  selectedStock: null,
  lastSuggestedShares: 100,
  settlingPosition: null,
  // News tab state
  newsLoaded: false,
  newsCards: [],
  newsMeta: null,
  newsFilterMarket: 'ALL',
  newsFilterEvent: 'ALL',
  newsFilterSector: 'ALL',
  newsSortBy: 'latest',
  activeNewsCard: null
};

const el = (id) => document.getElementById(id);

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtNum(n, digits = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  const num = Number(n);
  // 若為整數或小數後1位（如合法 Tick 186.5 / 1055），保留自然精確度不補無意義零，或依需求顯示
  const cleanDigits = Number.isInteger(num) ? 0 : (Math.round(num * 10) === num * 10 ? 1 : digits);
  return num.toLocaleString('zh-TW', {
    minimumFractionDigits: Math.min(cleanDigits, digits),
    maximumFractionDigits: digits
  });
}

function fmtPriceFixed(n, digits = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  return Number(n).toLocaleString('zh-TW', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

function fmtInt(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '--';
  return Math.round(Number(n)).toLocaleString('zh-TW');
}

function marketName(m) {
  return m === 'TPEX' ? '上櫃' : '上市';
}

function getSavedPin() {
  return (localStorage.getItem(LS_ACCESS_PIN) || '').trim();
}

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  const pin = getSavedPin();
  if (pin) headers['x-app-pin'] = pin;
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    showPinOverlay('需要驗證通行密碼（或密碼已變更）');
  }
  return res;
}

function showPinOverlay(errMsg = '') {
  const ov = el('pin-lock-overlay');
  const errEl = el('pin-error');
  if (ov) ov.style.display = 'flex';
  if (errEl) {
    if (errMsg) {
      errEl.textContent = errMsg;
      errEl.style.display = 'block';
    } else {
      errEl.style.display = 'none';
    }
  }
  setTimeout(() => el('pin-input')?.focus(), 50);
}

function hidePinOverlay() {
  const ov = el('pin-lock-overlay');
  if (ov) ov.style.display = 'none';
}

function getVolParams() {
  const volBreakoutMult = Math.max(0.5, Number(el('top-vol-breakout')?.value) || 1.2);
  const volClimaxMult = Math.max(1.5, Number(el('top-vol-climax')?.value) || 3.0);
  return { volBreakoutMult, volClimaxMult };
}

function evaluateDynamicVolume(s) {
  const k = s?.kline;
  if (!k) return { liquidityPass: false, oddLotLowLiquidity: false, climaxExcluded: false, climaxWarning: false, volBreakoutPass: false, mv5: 0 };
  const { volBreakoutMult, volClimaxMult } = getVolParams();
  const mv5 = k.mv5 ?? k.volumeLots ?? 0;
  const liquidityPass = mv5 > 500;
  const oddLotLowLiquidity = mv5 >= 500 && mv5 < 2000;
  const prevClose = k.prevClose ?? (k.close - (k.change || 0));
  const isRedOrUp = (k.close >= k.open) || (k.close > prevClose);
  const volBreakoutPass = k.volumeLots > mv5 * volBreakoutMult && isRedOrUp;
  const isClimax = mv5 > 0 && k.volumeLots > mv5 * volClimaxMult;

  const hasRange = k.high > k.low;
  const longUpperShadow = hasRange && ((k.high - k.close) / (k.high - k.low) > 0.5);
  const blackCandle = k.close < k.open;
  const excessiveBias20 = k.bias20 !== null && k.bias20 > 10;

  const climaxExcluded = isClimax && (longUpperShadow || blackCandle || excessiveBias20);
  const climaxWarning = isClimax && !climaxExcluded;

  return { liquidityPass, oddLotLowLiquidity, climaxExcluded, climaxWarning, volBreakoutPass, mv5 };
}

function getActiveSingleBudgetEquiv() {
  const rawCapStr = (el('top-capital')?.value ?? '').trim();
  const amount = rawCapStr === '' ? 0 : Number(rawCapStr);
  const maxPosPct = Math.max(1, Number(el('top-max-pos-pct')?.value) || 25);
  if (!Number.isFinite(amount) || amount <= 0) return 20000;
  return state.budgetMode === 'account' ? Math.round(amount * (maxPosPct / 100)) : Math.round(amount);
}

function computePositionSize(close, stopPrice) {
  const mode = state.budgetMode === 'account' ? 'account' : 'single';
  const feeMode = state.feeMode === 'standard20' ? 'standard20' : 'discount1';
  const rawCapStr = (el('top-capital')?.value ?? '').trim();
  const amount = rawCapStr === '' ? 0 : Number(rawCapStr);
  const riskPct = Math.max(0.1, Number(el('top-risk-pct')?.value) || 1.5);
  const maxPosPct = Math.max(1, Number(el('top-max-pos-pct')?.value) || 25);

  return calculateSuggestedPosition(close, stopPrice, {
    mode,
    feeMode,
    amount,
    riskPct,
    maxPosPct
  });
}

function saveBudgetInputsToStorage() {
  const mode = state.budgetMode === 'account' ? 'account' : 'single';
  const feeMode = state.feeMode === 'standard20' ? 'standard20' : 'discount1';
  const rawCapStr = (el('top-capital')?.value ?? '').trim();
  const rawRiskStr = (el('top-risk-pct')?.value ?? '').trim();
  const rawMaxPosStr = (el('top-max-pos-pct')?.value ?? '').trim();
  const rawMonthLossStr = (el('top-monthly-loss-pct')?.value ?? '').trim();

  localStorage.setItem(LS_BUDGET_MODE, mode);
  localStorage.setItem(LS_FEE_MODE, feeMode);
  localStorage.setItem(mode === 'single' ? LS_BUDGET_SINGLE : LS_BUDGET_ACCOUNT, rawCapStr);
  if (rawRiskStr !== '') localStorage.setItem(LS_RISK_PCT, rawRiskStr);
  if (rawMaxPosStr !== '') localStorage.setItem(LS_MAXPOS_PCT, rawMaxPosStr);
  if (rawMonthLossStr !== '') localStorage.setItem(LS_MONTHLY_LOSS_PCT, rawMonthLossStr);
}

function updateTopBarSummary() {
  const mode = state.budgetMode === 'account' ? 'account' : 'single';
  const feeLabel = state.feeMode === 'standard20' ? '一般 20 元低消（40元緩衝）' : '電子零股 1 元低消（6折）';
  const rawCapStr = (el('top-capital')?.value ?? '').trim();
  const amount = rawCapStr === '' ? 0 : Number(rawCapStr);
  const riskPct = Math.max(0.1, Number(el('top-risk-pct')?.value) || 1.5);
  const maxPosPct = Math.max(1, Number(el('top-max-pos-pct')?.value) || 25);
  const sumEl = el('pcb-summary');
  const calcFeeBadge = el('calc-fee-badge');
  if (calcFeeBadge) {
    calcFeeBadge.textContent = `目前手續費方案：${feeLabel}`;
    calcFeeBadge.style.color = state.feeMode === 'discount1' ? '#86efac' : '#fde047';
  }
  if (!sumEl) return;

  if (!Number.isFinite(amount) || amount <= 0) {
    sumEl.textContent = mode === 'single'
      ? `💡 請輸入「本筆預計投入預算」（${feeLabel}，瀏覽器自動記憶）`
      : `💡 請輸入「總帳戶操作資金」（${feeLabel}，瀏覽器自動記憶）`;
    sumEl.style.color = '#fde047';
    return;
  }

  sumEl.style.color = '#93c5fd';
  if (mode === 'single') {
    const lossCap = Math.round(amount * (riskPct / 100));
    sumEl.textContent = `單筆預算上限：${fmtInt(amount)} 元（不打折）｜ 單筆風控上限：${fmtInt(lossCap)} 元（${riskPct}%）｜ ${feeLabel}`;
  } else {
    const posCap = Math.round(amount * (maxPosPct / 100));
    const lossCap = Math.round(amount * (riskPct / 100));
    sumEl.textContent = `單檔上限：${fmtInt(posCap)} 元（${maxPosPct}%）｜ 單筆最大虧損：${fmtInt(lossCap)} 元（${riskPct}%）｜ ${feeLabel}`;
  }
}

function readLocalJson(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeLocalJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {}
}

// 【規格 8】前端即時計算實戰連虧熔斷與當月實戰累計損益（模擬練習完全分開，絕不誤鎖實戰）
function evaluateCircuitBreakerClient() {
  const trades = Array.isArray(state.closedTrades) ? state.closedTrades : [];
  const realTrades = trades.filter(t => t && t.isSim === false);
  const nowTw = new Date(Date.now() + 8 * 3600 * 1000);
  const curYm = `${nowTw.getUTCFullYear()}-${String(nowTw.getUTCMonth() + 1).padStart(2, '0')}`;

  let realLossStreak = 0;
  for (const t of realTrades) {
    if (Number(t.netPnl) < 0) realLossStreak++;
    else break;
  }

  let monthRealPnl = 0;
  let monthSimPnl = 0;
  for (const t of trades) {
    if (String(t?.closeDate || '').slice(0, 7) === curYm) {
      if (t.isSim === false) monthRealPnl += Number(t.netPnl) || 0;
      else monthSimPnl += Number(t.netPnl) || 0;
    }
  }

  const singleBudget = getActiveSingleBudgetEquiv();
  const monthLossPct = Math.max(1, Number(el('top-monthly-loss-pct')?.value) || 20);
  const monthlyLossLimit = Math.round(singleBudget * (monthLossPct / 100));

  const streakHit = realLossStreak >= 3;
  const monthHit = monthRealPnl <= -monthlyLossLimit && monthlyLossLimit > 0;
  const triggered = streakHit || monthHit;

  const badge = el('real-month-pnl-badge');
  if (badge) {
    const sign = monthRealPnl > 0 ? '+' : '';
    badge.textContent = `📊 本月實戰損益：${sign}${fmtInt(monthRealPnl)} 元（連虧 ${realLossStreak} 筆）`;
    badge.style.color = monthRealPnl > 0 ? '#fca5a5' : monthRealPnl < 0 ? '#86efac' : '#cbd5e1';
  }

  const banner = el('circuit-breaker-banner');
  const bannerTxt = el('cb-banner-text');
  if (banner && bannerTxt) {
    const dismissKey = `${curYm}_s${realLossStreak}_p${Math.round(monthRealPnl)}`;
    const dismissed = sessionStorage.getItem(LS_CB_DISMISSED) === dismissKey;
    if (triggered && !dismissed) {
      bannerTxt.textContent = `🚨 觸發連虧熔斷保護（實戰已連虧 ${realLossStreak} 筆／本月累計損益 ${monthRealPnl >= 0 ? '+' : ''}${fmtInt(monthRealPnl)} 元，月警戒線 -${fmtInt(monthlyLossLimit)} 元）：強烈建議強制冷靜停手 3–5 個交易日或將預算砍半，禁止報復性加碼！`;
      banner.style.display = 'flex';
      banner.setAttribute('data-cb-key', dismissKey);
    } else {
      banner.style.display = 'none';
    }
  }
}

function renderDateGuard(latestPriceDate, latestInstDate, restrictionStatus) {
  const pEl = el('dg-price-date');
  const iEl = el('dg-inst-date');
  const rEl = el('dg-restrict-status');
  const hintEl = el('dg-sync-hint');
  if (pEl) pEl.textContent = latestPriceDate || '--';
  if (iEl) iEl.textContent = latestInstDate || '--';
  if (rEl) {
    if (restrictionStatus?.verified) {
      rEl.textContent = '已啟用保護';
      rEl.style.color = '#86efac';
    } else {
      rEl.textContent = '處置股狀態暫無法驗證';
      rEl.style.color = '#fde047';
    }
  }
  if (hintEl) {
    if (latestPriceDate && latestInstDate && latestPriceDate === latestInstDate) {
      hintEl.textContent = '✅ 股價與法人籌碼皆已同步至最新交易日';
      hintEl.style.color = '#86efac';
    } else {
      hintEl.textContent = '⏳ 股價與法人日期不同步（盤中或法人盤後資料尚未出爐）';
      hintEl.style.color = '#fde047';
    }
  }
}

function renderSingleIndexCard(prefix, idxData, digits = 2) {
  const card = el(`idx-card-${prefix}`);
  const priceEl = el(`${prefix}-price`);
  const badgeEl = el(`${prefix}-badge`);
  const metaEl = el(`${prefix}-meta`);
  if (!card || !idxData) return;

  const light = idxData.light || 'yellow';
  card.className = `idx-card idx-${light}`;
  badgeEl.textContent = idxData.lightLabel || '🟡 黃燈（盤整）';
  badgeEl.style.color = light === 'green' ? '#86efac' : light === 'red' ? '#fca5a5' : '#fde047';
  badgeEl.style.borderColor = light === 'green' ? '#22c55e' : light === 'red' ? '#ef4444' : '#f59e0b';

  if (idxData.close !== null && idxData.close !== undefined) {
    const isUp = idxData.change > 0;
    const isDown = idxData.change < 0;
    const cls = isUp ? 'up' : isDown ? 'down' : 'flat';
    const sign = isUp ? '▲ +' : isDown ? '▼ ' : '';
    priceEl.innerHTML = `${fmtPriceFixed(idxData.close, digits)} <span class="${cls}" style="font-size:0.85rem;">(${sign}${fmtPriceFixed(idxData.change, 2)} / ${(idxData.changePct || 0).toFixed(2)}%)</span>`;
  } else {
    priceEl.textContent = '--';
  }

  const slopeVal = idxData.ma60Slope ?? 0;
  const slopeStr = `${slopeVal > 0 ? '+' : ''}${fmtPriceFixed(slopeVal, 2)}`;
  const slopeCol = slopeVal > 0 ? '#fca5a5' : slopeVal < 0 ? '#86efac' : '#cbd5e1';
  metaEl.innerHTML = `20MA <b>${fmtPriceFixed(idxData.ma20, digits)}</b> ｜ 60MA <b>${fmtPriceFixed(idxData.ma60, digits)}</b> ｜ 60MA斜率 <b style="color:${slopeCol}">${slopeStr}</b><br>📌 防誤判狀態：<b>${escapeHtml(idxData.streakText || '--')}</b>`;
}

function renderWeatherAndUsOvernight() {
  const w = state.marketWeather;
  if (!w) return;

  renderSingleIndexCard('taiex', w.taiex, 2);
  renderSingleIndexCard('otc', w.otc, 2);

  const pullBanner = el('tsmc-pull-banner');
  if (pullBanner) {
    pullBanner.style.display = w.tsmcPullAlert ? 'block' : 'none';
  }

  // 強勢共振族群提醒（同細分題材 >= 3 檔）
  const hotBanner = el('hot-sector-banner');
  if (hotBanner) {
    if (Array.isArray(state.hotSectors) && state.hotSectors.length > 0) {
      const names = state.hotSectors.map(h => `${h.sector} (${h.count}檔)`).join('、');
      hotBanner.textContent = `🔥 今日強勢共振族群：${names}（提醒：同題材請勿同時重壓超過 2 檔）`;
      hotBanner.style.display = 'block';
    } else {
      hotBanner.style.display = 'none';
    }
  }

  // 【規格 9】隔夜美股三大指標（紅漲綠跌）
  const us = w.usOvernight;
  const pillsEl = el('us-overnight-pills');
  const crashEl = el('us-crash-banner');
  if (us && pillsEl) {
    const renderUsPill = (label, item) => {
      if (!item || item.close === null || item.close === undefined) {
        return `<span class="us-pill">${label} <b>暫無報價</b></span>`;
      }
      const isUp = item.changePct > 0;
      const isDown = item.changePct < 0;
      const cls = isUp ? 'up' : isDown ? 'down' : 'flat';
      const sign = isUp ? '▲ +' : isDown ? '▼ ' : '';
      return `<span class="us-pill">${label} <b>${fmtPriceFixed(item.close, 2)}</b> <span class="${cls}"><b>(${sign}${item.changePct.toFixed(2)}%)</b></span></span>`;
    };
    pillsEl.innerHTML = [
      renderUsPill('費城半導體 (^SOX)', us.sox),
      renderUsPill('那斯達克 (^IXIC)', us.ixic),
      renderUsPill('台積電 ADR (TSM)', us.tsm)
    ].join('');

    if (crashEl) {
      if (us.crashAlert && us.alertMessage) {
        crashEl.textContent = us.alertMessage;
        crashEl.style.display = 'block';
      } else {
        crashEl.style.display = 'none';
      }
    }
  }
}

function renderQuickNewsWidgetHtml(code, defaultOpen = false) {
  const qn = state.twNewsQuickMap?.[code];
  if (!qn || !Array.isArray(qn.items) || qn.items.length === 0) return '';
  const itemsHtml = qn.items.map(n => {
    const tagCls = n.eventType === 'mine' ? 'down' : 'up';
    return `<li><span style="color:#94a3b8;">[${escapeHtml(n.date)} ${escapeHtml(n.source)}]</span> <b class="${n.eventType === 'mine' ? '' : tagCls}" style="${n.eventType === 'mine' ? 'color:#fca5a5;' : ''}">${escapeHtml(n.eventLabel)}</b> <a href="${escapeHtml(n.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(n.title)}</a></li>`;
  }).join('');

  return `
    <details class="quick-news-fold" ${defaultOpen ? 'open' : ''}>
      <summary>📰 近 7 日重訊與新聞快篩（共 ${qn.items.length} 則${qn.hasMine ? ' · 🚨含地雷警示' : ''}）</summary>
      <ul class="quick-news-list">${itemsHtml}</ul>
    </details>
  `;
}

function getTrafficLight(s, horizon = state.strategyHorizon) {
  const k = s.kline;
  const isMid = horizon === 'mid';
  const refMa = isMid ? k?.ma60 : k?.ma20;

  if (!k || refMa === null || refMa === undefined) {
    return {
      color: 'yellow',
      badge: '🟡 資料不足先觀望',
      headline: isMid ? '🟡 黃燈：上市未滿一季，尚無 60 日生命線資料' : '🟡 黃燈：剛上市資料不足，先觀望不買',
      reason: '交易天數尚不足以計算均線，建議先看其他標的。'
    };
  }

  if (s.isRestricted) {
    const yuanta = k.yuantaOrder || computeYuantaOrderPrices(k.close, k.swingStopLoss);
    return {
      color: 'red',
      badge: '🚫 處置股／全額交割',
      headline: '🚫 處置股／全額交割（需預收款券圈存、流動性差，預約單易退單）',
      reason: '此標的目前列為處置或變更交易方法（全額交割），綠燈選股清單已自動剔除；未先向券商辦理圈存直接下單會被退單！',
      p1Label: '🚫 空手建議',
      p1Val: '禁止一般預約單',
      p1Sub: '需預收款券圈存且撮合流動性差',
      p2Label: '🛑 參考停損觸發 ／ 委託限價',
      p2Val: `${fmtNum(yuanta.stopLossTrigger)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
      p2Sub: `前20日低點 ${fmtNum(k.swingLow20)} 元`,
      p2Warn: true,
      p3Label: '👀 觀察重點',
      p3Val: '待解除處置再觀察',
      p3Sub: s.restrictedInfo?.period ? `處置期間：${s.restrictedInfo.period}` : '流動性風險高',
      stopPrice: yuanta.stopLossTrigger,
      targetPrice: roundToTaiwanTick(k.close * 1.08, 'nearest')
    };
  }

  if (isMid) {
    const midSig = k.midSignalType;
    const isETF = /^00/.test(s.code);
    const fundOk = isETF || s.fundamentalPass;
    const stopPrice = roundToTaiwanTick(k.midStopLoss || refMa * 0.975, 'floor');
    const yuanta = computeYuantaOrderPrices(k.close, stopPrice);
    const riskGap = Math.max(yuanta.buyPrice - yuanta.stopLossTrigger, yuanta.buyPrice * 0.05);
    const targetPrice = roundToTaiwanTick(yuanta.buyPrice + riskGap * 2.5, 'nearest');

    if (midSig === 'below') {
      return {
        color: 'red',
        badge: '🔴 破生命線不買',
        headline: '🔴 中線紅燈：跌破 60 日紫色生命線！（中期走弱別碰）',
        reason: `股價（${fmtNum(k.close)} 元）位於紫色 60 日季線（${fmtNum(refMa)} 元）下方，中期趨勢偏弱不逆勢接刀。`,
        p1Label: '🚫 空手建議',
        p1Val: '中線不買',
        p1Sub: `等重新站回 ${fmtNum(refMa)} 元且季線翻揚`,
        p2Label: '🛑 條件單停損觸發 ／ 限價',
        p2Val: `${fmtNum(yuanta.stopLossTrigger)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
        p2Sub: '跌破紫色生命線防守區應出場',
        p3Label: '👀 轉強條件',
        p3Val: `站回 ${fmtNum(refMa)} 元`,
        p3Sub: '保留現金等待多頭',
        stopPrice: yuanta.stopLossTrigger,
        targetPrice
      };
    }

    if ((midSig === 'buy_a' || midSig === 'buy_b') && fundOk) {
      const isPower = Boolean(s.midPowerGreen);
      return {
        color: 'green',
        badge: isPower ? '⭐ 強力中線綠燈' : '🐢 中線綠燈',
        headline: isPower
          ? '⭐ 強力中線綠燈：站穩上揚 60 日生命線 ＋ 業績成長！'
          : '🐢 中線綠燈：靠近上揚 60 日紫色生命線買點區！',
        reason: `股價（${fmtNum(k.close)} 元）穩守在上揚 60MA（${fmtNum(refMa)} 元）上方不遠處，適合波段配置。`,
        p1Label: '📥 投資先生・建議買進限價',
        p1Val: `${fmtNum(yuanta.buyPrice)} 元`,
        p1Sub: `季線支撐區：${fmtNum(roundToTaiwanTick(refMa))} ～ ${fmtNum(roundToTaiwanTick(refMa * 1.07))} 元`,
        p2Label: '🛑 停損觸發價 ／ 委託限價',
        p2Val: `${fmtNum(yuanta.stopLossTrigger)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
        p2Sub: yuanta.limitDownNote,
        p3Label: '🎯 波段參考目標價',
        p3Val: `${fmtNum(targetPrice)} 元`,
        p3Sub: '漲達 +5% 保本、+8% 自動啟動高點回檔 4% 鎖利',
        stopPrice: yuanta.stopLossTrigger,
        targetPrice
      };
    }

    return {
      color: 'yellow',
      badge: midSig === 'overheated' ? '🟡 離季線遠(有貨續抱)' : '🟡 中線觀察/續抱',
      headline: '🟡 中線黃燈：空手等拉回支撐再布局 ／ 有貨依防守線續抱',
      reason: `目前股價 ${fmtNum(k.close)} 元，季線 ${fmtNum(refMa)} 元（乖離 ${k.bias60 ?? '--'}%）。`,
      p1Label: '⏳ 回檔參考支撐',
      p1Val: `${fmtNum(roundToTaiwanTick(k.ma20 || refMa))} 元附近`,
      p1Sub: '不追高，拉回均線有撐再看',
      p2Label: '🛑 停損觸發價 ／ 委託限價',
      p2Val: `${fmtNum(yuanta.stopLossTrigger)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
      p2Sub: '未破防守線可續抱',
      p3Label: '🎯 波段參考目標價',
      p3Val: `${fmtNum(targetPrice)} 元`,
      p3Sub: '依移動鎖利防守',
      stopPrice: yuanta.stopLossTrigger,
      targetPrice
    };
  }

  // 短波段（20MA）
  const sig = k.signalType;
  const isETF = /^00/.test(s.code);
  const fundOk = isETF || s.fundamentalPass;
  const rawStop = k.rawSwingStop ?? k.swingStopLoss ?? k.suggestedStopLoss;
  const yuanta = k.yuantaOrder || computeYuantaOrderPrices(k.close, rawStop);
  const stopPrice = yuanta.stopLossTrigger;
  const swingLow20 = k.swingLow20 ?? stopPrice;
  const stopRiskPct = k.close > 0 ? +(((k.close - stopPrice) / k.close) * 100).toFixed(2) : 0;
  const stopRiskHigh = stopRiskPct > 8;
  const stopSubText = stopRiskHigh
    ? `⚠️ 前低 ${fmtNum(swingLow20)}｜停損距離 ${stopRiskPct.toFixed(1)}% (>8% 勿追)`
    : `前20日低 ${fmtNum(swingLow20)}｜停損距離 ${stopRiskPct.toFixed(1)}% (≤8% 安全)`;
  const riskGap = Math.max(yuanta.buyPrice - stopPrice, yuanta.buyPrice * 0.03);
  const targetPrice = roundToTaiwanTick(yuanta.buyPrice + riskGap * 2, 'nearest');

  const undercutPass = Boolean(
    s.undercutReversal &&
    k.ma20 !== null &&
    k.close >= +(k.ma20 * 0.97).toFixed(2) &&
    (k.bias20 === null || k.bias20 <= 10) &&
    !k.climaxExcluded &&
    !s.isRestricted
  );

  if (sig === 'climax_out') {
    return {
      color: 'red',
      badge: '🚫 爆量出貨嫌疑(剔除)',
      headline: '🚫 紅燈警戒：爆量留長上影線／收黑／乖離過大（疑似主力出貨）',
      reason: k.climaxExcludeReason || '今日成交量逾 5 日均量 3 倍且留長上影或收黑，已自動剔除！',
      p1Label: '🚫 空手建議',
      p1Val: '嚴禁追高',
      p1Sub: '疑似主力高檔倒貨',
      p2Label: '🛑 停損觸發價 ／ 委託限價',
      p2Val: `${fmtNum(stopPrice)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
      p2Sub: stopSubText,
      p2Warn: true,
      p3Label: '👀 觀察重點',
      p3Val: '爆量高點未過不碰',
      p3Sub: '嚴防短線套牢',
      stopPrice,
      targetPrice
    };
  }

  if ((sig === 'buy_a' || sig === 'buy_b' || sig === 'undercut_buy' || undercutPass) && fundOk) {
    const allPass = (s.trustStreak >= 2 || s.foreignStreak >= 2) || (undercutPass && (s.trustTodayLots > 0 || s.foreignTodayLots > 0 || s.trustStreak >= 1 || s.foreignStreak >= 1));
    const isIgnited = k.engineStatus === 'ignited' || k.kdMacdResonance;
    const isPower = allPass && (isIgnited || undercutPass) && !stopRiskHigh;
    const isUndercutBelowMa = undercutPass && k.close <= k.ma20;
    const ceilNote = k.structure?.nearResistanceWarning ? ` ${k.structure.nearResistanceText}！` : '';

    return {
      color: 'green',
      badge: isUndercutBelowMa
        ? '⚡ 破底翻綠燈(月線-3%內)'
        : isPower
          ? '⭐ 強力綠燈(動能共振)'
          : allPass
            ? '🟢 現在可買(三關過關)'
            : '🟢 買點區(靠近起漲線)',
      headline: isUndercutBelowMa
        ? '⚡ 破底翻綠燈：洗盤破前低後收回 ＋ 法人轉買！（月線 -3% 內轉折）'
        : isPower
          ? '⭐ 強力綠燈：三竹 KD 低檔＋MACD 共振 ＋ 法人買進！'
          : '🟢 綠燈：站穩上揚月線起漲區 ＋ 基本面獲利過關！',
      reason: `現價 ${fmtNum(k.close)} 元（上揚 20MA = ${fmtNum(k.ma20)} 元，斜率 +${k.ma20SlopeDiff}）。以下價格皆已對齊台股合法升降單位（Tick），可直接填入元大「投資先生」！${ceilNote}`,
      p1Label: '📥 投資先生・建議買進限價',
      p1Val: `${fmtNum(yuanta.buyPrice)} 元`,
      p1Sub: k.climaxWarning && k.structure?.fib
        ? `⚠️ 爆量勿追市價！回檔參考 0.382 支撐 ${fmtNum(k.structure.fib.fib382)} 元`
        : `不追高區間：${fmtNum(roundToTaiwanTick(k.ma20))} ～ ${fmtNum(roundToTaiwanTick(k.ma20 * 1.04))} 元`,
      p2Label: '🛑 停損觸發價 ／ 賣出委託限價',
      p2Val: `觸發 ${fmtNum(stopPrice)} ／ 限價 ${fmtNum(yuanta.stopLossOrderLimit)}`,
      p2Sub: yuanta.belowLimitDownWarning ? yuanta.limitDownNote : stopSubText,
      p2Warn: stopRiskHigh || yuanta.belowLimitDownWarning,
      p3Label: '🎯 2倍風報比目標價',
      p3Val: `${fmtNum(targetPrice)} 元`,
      p3Sub: '登記管家後：+5% 提示上移保本、+8% 啟動高點回檔 4% 鎖利！',
      stopPrice,
      targetPrice
    };
  }

  if (sig === 'flat_ma') {
    return {
      color: 'yellow',
      badge: '🟡 均線下彎（防假反彈）',
      headline: '🟡 黃燈：收盤雖站上月線，但 20MA 斜率尚未翻正（過濾空頭假反彈）',
      reason: `目前 20MA（${fmtNum(k.ma20)} 元）較 5 日前斜率為 ${k.ma20SlopeDiff}，須等均線斜率嚴格 > 0 再進場。`,
      p1Label: '⏳ 空手建議',
      p1Val: '等 20MA 斜率翻正',
      p1Sub: '今日 20MA 須 > 5 日前 20MA',
      p2Label: '🛑 停損觸發價 ／ 委託限價',
      p2Val: `${fmtNum(stopPrice)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
      p2Sub: stopSubText,
      p2Warn: stopRiskHigh,
      p3Label: '🎯 參考反彈目標',
      p3Val: `${fmtNum(targetPrice)} 元`,
      p3Sub: '均線走平期宜保守',
      stopPrice,
      targetPrice
    };
  }

  if (sig === 'below') {
    return {
      color: 'red',
      badge: '🔴 破線別買(有貨該賣)',
      headline: '🔴 紅燈：跌破月線走弱中！（空手不接刀 ／ 持股留意停損）',
      reason: `現價（${fmtNum(k.close)} 元）位於 20MA（${fmtNum(k.ma20)} 元）下方。`,
      p1Label: '🚫 空手建議',
      p1Val: '線下不買',
      p1Sub: `等站回 ${fmtNum(roundToTaiwanTick(k.ma20))} 元且月線翻揚`,
      p2Label: '🛑 停損觸發價 ／ 委託限價',
      p2Val: `${fmtNum(stopPrice)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
      p2Sub: stopSubText,
      p2Warn: stopRiskHigh,
      p3Label: '👀 轉強觀察價',
      p3Val: `站回 ${fmtNum(roundToTaiwanTick(k.ma20))} 元`,
      p3Sub: '未站回前保留現金',
      stopPrice,
      targetPrice
    };
  }

  return {
    color: 'yellow',
    badge: sig === 'overheated' ? '🟡 漲太高別追(有貨續抱)' : (!fundOk ? '🟡 財報未過先觀望' : '🟡 已起漲等拉回(有貨續抱)'),
    headline: !fundOk
      ? '🟡 黃燈：公司近期獲利／營益率／月營收未過關，先觀望'
      : '🟡 黃燈：已離起漲點一段距離（空手利用費波那契支撐等回檔 ／ 有貨續抱）',
    reason: `現價 ${fmtNum(k.close)} 元，20MA ${fmtNum(k.ma20)} 元（正乖離 ${k.bias20 ?? '--'}%）。`,
    p1Label: '⏳ 回檔掛單參考（費波那契 0.382）',
    p1Val: `${fmtNum(k.structure?.fib?.fib382 || roundToTaiwanTick(k.ma20 * 1.02))} 元`,
    p1Sub: `月線支撐區：${fmtNum(roundToTaiwanTick(k.ma20))} ～ ${fmtNum(roundToTaiwanTick(k.ma20 * 1.04))} 元`,
    p2Label: '🛑 停損觸發價 ／ 委託限價',
    p2Val: `${fmtNum(stopPrice)} ／ ${fmtNum(yuanta.stopLossOrderLimit)} 元`,
    p2Sub: stopSubText,
    p2Warn: stopRiskHigh,
    p3Label: '🎯 波段擴展參考（1.272 滿足點）',
    p3Val: `${fmtNum(k.structure?.fib?.ext1272 || targetPrice)} 元`,
    p3Sub: '有貨依移動鎖利續抱',
    stopPrice,
    targetPrice
  };
}

function populateSectorDropdowns() {
  const scrSel = el('screener-sector-select');
  if (scrSel && scrSel.options.length <= 1) {
    const dynamicSectors = new Set(ALL_CUSTOM_SECTORS);
    for (const s of state.stocks) {
      if (s.sector) dynamicSectors.add(s.sector);
    }
    scrSel.innerHTML = `<option value="ALL">全部題材族群</option>` +
      [...dynamicSectors].map(sec => `<option value="${escapeHtml(sec)}">${escapeHtml(sec)}</option>`).join('');
    scrSel.value = state.selectedSector;
  }

  const newsSel = el('news-sector-select');
  if (newsSel && newsSel.options.length <= 1) {
    newsSel.innerHTML = `<option value="ALL">🏷️ 全部細分題材</option>` +
      ALL_NEWS_SECTORS.map(sec => `<option value="${escapeHtml(sec)}">${escapeHtml(sec)}</option>`).join('');
  }
}

async function loadScreener(refresh = false) {
  const statusEl = el('status-line');
  const btnRefresh = el('btn-refresh');
  btnRefresh.disabled = true;
  btnRefresh.textContent = '⏳ 更新中...';
  statusEl.textContent = refresh
    ? '正在重新連線證交所 / 櫃買中心 / Yahoo 抓取最新報價...'
    : '正在載入台股最新盤後買賣訊號與風控防線...';

  try {
    const localWatch = readLocalJson(LS_WATCHLIST);
    const localPos = readLocalJson(LS_POSITIONS);
    const extraCodes = [
      ...(localWatch || []),
      ...((localPos || []).map(p => p.code))
    ].filter(Boolean);

    const qs = new URLSearchParams();
    if (refresh) qs.set('refresh', '1');
    if (extraCodes.length > 0) qs.set('codes', [...new Set(extraCodes)].join(','));

    const res = await apiFetch(`/api/screener${qs.toString() ? '?' + qs.toString() : ''}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '載入失敗');

    state.stocks = data.stocks || [];
    state.marketWeather = data.marketWeather || null;
    state.restrictionStatus = data.restrictionStatus || null;
    state.hotSectors = data.hotSectors || [];
    state.searchIndex = data.searchIndex || [];
    state.closedTrades = data.closedTrades || [];
    state.twNewsQuickMap = data.twNewsQuickMap || {};
    state.pinRequired = Boolean(data.pinRequired);

    const pinLogoutBtn = el('btn-pin-logout');
    if (pinLogoutBtn) {
      pinLogoutBtn.style.display = state.pinRequired ? 'inline-block' : 'none';
    }

    const cloudInfo = data.cloudMemory || { enabled: false };
    const memBadge = el('cloud-mem-badge');
    if (memBadge) {
      if (cloudInfo.enabled && !cloudInfo.error) {
        memBadge.textContent = '☁️ 雲端永久記憶：保護中';
        memBadge.style.background = 'rgba(34, 197, 94, 0.16)';
        memBadge.style.color = '#86efac';
        memBadge.style.borderColor = 'rgba(34, 197, 94, 0.5)';
      } else if (cloudInfo.enabled && cloudInfo.error) {
        memBadge.textContent = '⚠️ 雲端記憶金鑰請檢查';
        memBadge.style.background = 'rgba(239, 68, 68, 0.18)';
        memBadge.style.color = '#fca5a5';
      } else {
        memBadge.textContent = '💾 本機持久化鏡像';
      }
    }

    if (Array.isArray(data.positions)) {
      state.positions = data.positions;
      writeLocalJson(LS_POSITIONS, state.positions);
    }
    if (Array.isArray(data.watchlist)) {
      state.watchlist = data.watchlist;
      writeLocalJson(LS_WATCHLIST, state.watchlist);
    }

    populateSectorDropdowns();
    renderDateGuard(data.latestPriceDate || data.marketWeather?.lastDate, data.latestInstDate, state.restrictionStatus);
    renderWeatherAndUsOvernight();
    evaluateCircuitBreakerClient();

    statusEl.textContent = `已巡邏 ${fmtInt(data.totalScanned)} 檔台股 ｜ 股價日：${data.latestPriceDate || '--'} ｜ 法人日：${data.latestInstDate} ｜ 候選追蹤：${state.stocks.length} 檔`;

    renderButler();
    renderClosedTradesHistory();
    renderList();

    const visible = getFilteredStocks();
    const toSelect = state.selectedCode
      ? (state.stocks.find(s => s.code === state.selectedCode) || visible[0] || state.stocks[0])
      : (visible[0] || state.stocks[0]);

    if (toSelect) {
      selectStock(toSelect);
    }
  } catch (err) {
    statusEl.textContent = `⚠️ 載入發生錯誤：${err.message}`;
    el('stock-list').innerHTML = `<div style="padding:20px; color:#fca5a5;">無法載入資料：${escapeHtml(err.message)}</div>`;
  } finally {
    btnRefresh.disabled = false;
    btnRefresh.textContent = '🔄 更新最新報價';
  }
}

// 【規格 6, 7, 8, 11, 13B】持股賣出雷達管家（實戰／模擬分流 ＋ 動態保本與移動鎖利防線）
function renderButler() {
  const container = el('butler-body');
  const summaryEl = el('butler-summary');
  const positions = state.positions || [];

  if (positions.length === 0) {
    summaryEl.textContent = '（目前無登記持股）';
    container.innerHTML = `
      <div class="butler-empty">
        💡 你目前還沒有登記任何股票。點選下方任一檔股票按 <b>「➕ 登記買進 / 模擬練習」</b>，盤中每 5 分鐘就會自動依台股合法 Tick 幫你盯緊停損、+5% 保本與 +8% 移動鎖利！
      </div>
    `;
    return;
  }

  const realCount = positions.filter(p => p.isSim === false).length;
  const simCount = positions.length - realCount;
  let alertCount = 0;

  const cardsHtml = positions.map(p => {
    const s = state.stocks.find(x => x.code === p.code);
    const cur = p.lastQuotePrice && p.lastQuoteTime ? p.lastQuotePrice : (s?.kline?.close ?? p.buyPrice);
    const dyn = computeDynamicDefense(p, cur, s?.kline?.bars || []);
    const pnlInfo = estimateNetPnl(p.buyPrice, cur, p.shares, state.feeMode);
    const pnlCls = pnlInfo.netPnl > 0 ? 'up' : pnlInfo.netPnl < 0 ? 'down' : 'flat';
    const pnlSign = pnlInfo.netPnl > 0 ? '+' : '';
    const ma20 = s?.kline?.ma20 ?? null;

    let boxCls = 'alert-hold';
    let statusHeadline = dyn.stageBadge;

    const isAntiWhipsaw = p.defenseStyle === 'anti_whipsaw';
    const breakMa20Warn = isAntiWhipsaw
      ? Boolean(s?.kline?.breakMa20Consecutive2 || s?.kline?.breakMa20Deep3)
      : (ma20 !== null && cur < ma20);

    if (cur <= dyn.baseStop) {
      boxCls = 'alert-sell';
      statusHeadline = `🛑 觸及停損警報（跌破 ${fmtNum(dyn.baseStop)} 元，委託限價 ${fmtNum(dyn.suggestedOrderLimit)} 元）`;
      alertCount++;
    } else if (dyn.stage === 'trailing' && cur <= dyn.suggestedDefensePrice) {
      boxCls = 'alert-profit';
      statusHeadline = isAntiWhipsaw
        ? `🌊 寬版移動鎖利觸發！（自最高 ${fmtNum(dyn.highestPrice)} 回檔破 ${fmtNum(dyn.suggestedDefensePrice)} 元，建議收割）`
        : `💰 移動鎖利觸發！（自最高 ${fmtNum(dyn.highestPrice)} 回檔破 ${fmtNum(dyn.suggestedDefensePrice)} 元，建議收割）`;
      alertCount++;
    } else if (!isAntiWhipsaw && cur >= dyn.targetPrice) {
      boxCls = 'alert-profit';
      statusHeadline = `🎯 達標 2 倍目標價（${fmtNum(dyn.targetPrice)} 元）！`;
      alertCount++;
    } else if (breakMa20Warn) {
      boxCls = 'alert-warn';
      statusHeadline = isAntiWhipsaw
        ? `📉 連2日破月線或破月線逾3%（防洗盤確認轉弱），留意防守價 ${fmtNum(dyn.suggestedDefensePrice)} 元`
        : `📉 現價低於月線（20MA=${fmtNum(ma20)}），波段轉弱留意防守價 ${fmtNum(dyn.suggestedDefensePrice)} 元`;
    } else if (dyn.stage === 'trailing') {
      boxCls = 'alert-trail';
    }

    const isSim = p.isSim !== false;
    const modeTag = isSim
      ? `<span style="font-size:0.71rem; background:#334155; color:#cbd5e1; padding:1px 6px; border-radius:4px;">[模擬練習]</span>`
      : `<span style="font-size:0.71rem; background:rgba(239,68,68,0.22); color:#fecaca; border:1px solid #ef4444; padding:1px 6px; border-radius:4px; font-weight:800;">[實戰持股]</span>`;
    const styleTag = isAntiWhipsaw
      ? `<span style="font-size:0.71rem; background:rgba(14,165,233,0.2); color:#bae6fd; border:1px solid rgba(56,189,248,0.55); padding:1px 6px; border-radius:4px; font-weight:700;">[🌊寬版防洗盤]</span>`
      : '';
    const sectorTag = (p.sector || s?.sector)
      ? `<span class="badge badge-sector">${escapeHtml(p.sector || s?.sector)}</span>`
      : '';
    const quoteTimeNote = p.lastQuoteTime
      ? `最後報價：${escapeHtml(p.lastQuoteTime)}`
      : `收盤日：${escapeHtml(s?.kline?.lastDate || '--')}`;

    const qn = state.twNewsQuickMap?.[p.code];
    const mineTopWarn = qn?.hasMine
      ? `<div class="sc-top-alert">🚨 近7日重訊／新聞地雷警示：${escapeHtml(qn.mineTitle)}</div>`
      : '';
    const exDivWarn = s?.exDividendWarning
      ? `<div style="margin-top:5px; font-size:0.75rem; color:#fde047; font-weight:700;">${escapeHtml(s.exDividendWarning)}</div>`
      : '';

    return `
      <div class="pos-card ${boxCls}" data-pos-code="${escapeHtml(p.code)}" data-pos-id="${escapeHtml(p.id || p.code)}">
        ${mineTopWarn}
        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
          <div style="font-weight:800; font-size:0.95rem; display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
            <span>${escapeHtml(p.code)} ${escapeHtml(s?.name || p.name)}</span>
            ${modeTag}${styleTag}${sectorTag}
          </div>
          <button class="btn-close-pos btn" data-settle-id="${escapeHtml(p.id || '')}" data-settle-code="${escapeHtml(p.code)}" style="padding:2px 8px; font-size:0.74rem;">💰 平倉結算</button>
        </div>
        <div style="font-weight:800; font-size:0.85rem; margin-top:6px; color:#f8fafc;">
          ${statusHeadline}
        </div>
        <div style="display:flex; justify-content:space-between; font-size:0.81rem; margin-top:5px; color:#cbd5e1; font-variant-numeric:tabular-nums;">
          <span>買價 <b>${fmtNum(p.buyPrice)}</b> → 現價 <b>${fmtNum(cur)}</b> (${fmtInt(p.shares)}股)</span>
          <span class="${pnlCls}" style="font-weight:800;">淨損益 ${pnlSign}${fmtInt(pnlInfo.netPnl)} 元 (${dyn.currentPnlPct >= 0 ? '+' : ''}${dyn.currentPnlPct.toFixed(1)}%)</span>
        </div>
        <div style="font-size:0.75rem; color:#93c5fd; margin-top:4px; line-height:1.45;">
          ${escapeHtml(dyn.stageAdvice)}（最高價 ${fmtNum(dyn.highestPrice)} 元 ｜ ${quoteTimeNote}）
        </div>
        ${exDivWarn}
        ${renderQuickNewsWidgetHtml(p.code, false)}
      </div>
    `;
  }).join('');

  summaryEl.textContent = `（實戰 ${realCount} 檔・模擬 ${simCount} 檔${alertCount > 0 ? ` ｜ 🚨 ${alertCount} 檔觸發訊號` : ''}）`;
  container.innerHTML = `<div class="butler-grid">${cardsHtml}</div>`;

  container.querySelectorAll('.pos-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.btn-close-pos') || e.target.closest('details') || e.target.closest('a')) return;
      const code = card.getAttribute('data-pos-code');
      if (code) selectStockByCode(code);
    });
  });

  container.querySelectorAll('.btn-close-pos').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-settle-id');
      const code = btn.getAttribute('data-settle-code');
      openSettleModal(id, code);
    });
  });
}

function renderTradeStatCardHtml(title, st) {
  const pnlCls = st.totalNetPnl > 0 ? 'up' : st.totalNetPnl < 0 ? 'down' : 'flat';
  const pnlSign = st.totalNetPnl > 0 ? '+' : '';
  const expCls = st.expectancy > 0 ? 'up' : st.expectancy < 0 ? 'down' : 'flat';
  const expSign = st.expectancy > 0 ? '+' : '';
  const payoffText = st.payoffRatio === null ? '∞' : st.payoffRatio.toFixed(2);
  const pfText = st.profitFactor === null ? '∞' : st.profitFactor.toFixed(2);
  return `
    <div class="trade-stat-card">
      <div class="ts-head">
        <span>${escapeHtml(title)}（${st.count} 筆）</span>
        <span class="${pnlCls}">${pnlSign}${fmtInt(st.totalNetPnl)} 元</span>
      </div>
      <div class="ts-metrics">
        <div class="ts-metric"><small>勝率</small><b>${st.winRatePct.toFixed(1)}% (${st.wins}勝${st.losses}敗)</b></div>
        <div class="ts-metric"><small>賺賠比</small><b>${payoffText}</b></div>
        <div class="ts-metric"><small>獲利因子 PF</small><b>${pfText}</b></div>
        <div class="ts-metric"><small>平均賺</small><b class="up">+${fmtInt(st.avgWin)}</b></div>
        <div class="ts-metric"><small>平均賠</small><b class="down">-${fmtInt(st.avgLoss)}</b></div>
        <div class="ts-metric"><small>每筆期望值</small><b class="${expCls}">${expSign}${fmtInt(st.expectancy)} 元</b></div>
      </div>
    </div>
  `;
}

function renderClosedTradesHistory() {
  const wrap = el('closed-trades-details');
  const statsEl = el('closed-trades-stats');
  const listEl = el('closed-trades-list');
  const trades = state.closedTrades || [];
  if (!wrap || !listEl) return;

  if (trades.length === 0) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = 'block';
  if (statsEl) {
    const stats = computeTradeStats(trades);
    const cards = [];
    if (stats.real.count > 0) cards.push(renderTradeStatCardHtml('💰 實戰戰績', stats.real));
    if (stats.sim.count > 0) cards.push(renderTradeStatCardHtml('🧪 模擬戰績', stats.sim));
    statsEl.innerHTML = cards.join('');
  }
  listEl.innerHTML = trades.slice(0, 20).map(t => {
    const isReal = t.isSim === false;
    const cls = Number(t.netPnl) > 0 ? 'up' : Number(t.netPnl) < 0 ? 'down' : 'flat';
    const sign = Number(t.netPnl) > 0 ? '+' : '';
    return `
      <div class="closed-trade-row">
        <span>
          <b style="color:${isReal ? '#fca5a5' : '#94a3b8'};">[${isReal ? '實戰' : '模擬'}]</b>
          <b>${escapeHtml(t.code)} ${escapeHtml(t.name || '')}</b>
          (${escapeHtml(t.closeDate || '')}｜${fmtNum(t.buyPrice)} ➔ ${fmtNum(t.sellPrice)} × ${fmtInt(t.shares)}股)
        </span>
        <span class="${cls}" style="font-weight:800;">${sign}${fmtInt(t.netPnl)} 元 (${sign}${Number(t.pnlPct || 0).toFixed(1)}%)</span>
      </div>
    `;
  }).join('');
}

function getLiveStockGrade(s) {
  const qn = state.twNewsQuickMap?.[s.code];
  const marketBear = Boolean(
    state.marketWeather?.taiex?.light === 'red' &&
    state.marketWeather?.otc?.light === 'red'
  );
  return computeStockGrade(s, {
    hasMine: Boolean(qn?.hasMine || s.hasMineNews),
    mineTitle: qn?.mineTitle || s.mineNewsTitle || '',
    dynVol: evaluateDynamicVolume(s),
    strategyHorizon: state.strategyHorizon,
    marketBear
  });
}

function getFilteredStocks() {
  const tab = state.activeTab;
  const secFilter = state.selectedSector || 'ALL';
  const isMid = state.strategyHorizon === 'mid';
  const checkFund = state.onlyFundPass && tab !== 'watchlist';
  const heldCodes = new Set((state.positions || []).map(p => p.code));

  let list = state.stocks.filter(s => {
    if (!s.kline) return false;
    if (secFilter !== 'ALL') {
      const sectors = s.allSectors || [s.sector];
      if (!sectors.includes(secFilter)) return false;
    }

    const isWatchOrHeld = state.watchlist.includes(s.code) || heldCodes.has(s.code);
    if (tab === 'watchlist') return isWatchOrHeld;

    // 處置股與全額交割股自動排除於選股清單之外
    if (s.isRestricted) return false;

    const dynVol = evaluateDynamicVolume(s);
    if (!dynVol.liquidityPass || dynVol.climaxExcluded) return false;
    if (checkFund && !s.fundamentalPass && !/^00/.test(s.code)) return false;
    if (state.onlyTrend60 && tab !== 'watchlist' && !s.kline.trendAligned60) return false;

    if (tab === 'whale_lock') {
      return s.whaleLock === 'heavy' || s.whaleLock === 'mild' || (s.trustStreak >= 3 && s.trust5dSharePct >= 1.0);
    }

    if (isMid) {
      const midSig = s.kline.midSignalType;
      const midUndercutOk = Boolean(s.undercutReversal && s.kline.ma60 !== null && s.kline.close >= s.kline.ma60 * 0.97);
      const midSlopeOk = (Boolean(s.kline.ma60Rising) && s.kline.close > (s.kline.ma60 || Infinity)) || midUndercutOk;
      if (tab === 'sop_buy') return Boolean(s.midGreen) && midSlopeOk;
      if (tab === 'power_green') return Boolean(s.midPowerGreen) && midSlopeOk;
      if (tab === 'wait_pullback') return midSig === 'overheated';
      return true;
    }

    const sig = s.kline.signalType;
    const slopeAndAboveOk = Boolean(s.kline.ma20Rising) && s.kline.close > (s.kline.ma20 || Infinity);
    const isBuySignal = (sig === 'buy_a' && dynVol.volBreakoutPass) || sig === 'buy_b';
    const undercutPass = Boolean(
      s.undercutReversal &&
      s.kline.ma20 !== null &&
      s.kline.close >= s.kline.ma20 * 0.97 &&
      (s.kline.bias20 === null || s.kline.bias20 <= 10)
    );
    const instPass = (s.trustStreak >= 2 || s.foreignStreak >= 2)
      || (undercutPass && (s.trustTodayLots > 0 || s.foreignTodayLots > 0 || s.trustStreak >= 1 || s.foreignStreak >= 1));

    if (tab === 'sop_buy') {
      return instPass && ((slopeAndAboveOk && isBuySignal) || undercutPass);
    }
    if (tab === 'power_green') {
      return instPass && ((slopeAndAboveOk && isBuySignal && (s.kline.kdMacdResonance || s.kline.engineStatus === 'ignited')) || undercutPass) && !s.kline.stopRiskHigh;
    }
    if (tab === 'wait_pullback') {
      return sig === 'overheated';
    }
    return true;
  });

  if (tab === 'whale_lock') {
    list.sort((a, b) => (Math.max(b.trustTodaySharePct || 0, b.trust5dSharePct || 0) - Math.max(a.trustTodaySharePct || 0, a.trust5dSharePct || 0)) || (b.trustStreak - a.trustStreak));
  } else if (tab === 'sop_buy' || tab === 'power_green') {
    list.sort((a, b) => {
      const ga = getLiveStockGrade(a);
      const gb = getLiveStockGrade(b);
      return (gb.priority - ga.priority) || (gb.score - ga.score) || ((b.totalRankScore || 0) - (a.totalRankScore || 0));
    });
  } else if (isMid) {
    list.sort((a, b) => (Number(Boolean(b.midPowerGreen)) - Number(Boolean(a.midPowerGreen))) || (Number(Boolean(b.midGreen)) - Number(Boolean(a.midGreen))) || ((b.revYoY || 0) - (a.revYoY || 0)));
  }
  return list;
}

function renderList() {
  const container = el('stock-list');
  const list = getFilteredStocks();
  const heldCodes = new Set((state.positions || []).map(p => p.code));
  el('list-count').textContent = `共 ${list.length} 檔`;

  if (list.length === 0) {
    let hint = '目前沒有符合此篩選條件的股票。';
    if (state.activeTab === 'sop_buy' || state.activeTab === 'power_green') {
      hint = '今天沒有同時通過「法人買＋財報獲利＋上揚均線好買點」的綠燈股（沒好球就不揮棒，保護本金！）。<br><br>👉 可切換上方 <b>「🔥 大戶正在買」</b> 或調整細分題材查看觀察名單。';
    }
    container.innerHTML = `<div style="padding:22px 14px; text-align:center; color:var(--muted); font-size:0.85rem; line-height:1.6;">${hint}</div>`;
    return;
  }

  container.innerHTML = list.map(s => {
    const k = s.kline;
    const tl = getTrafficLight(s);
    const isUp = k.change > 0;
    const isDown = k.change < 0;
    const colorCls = isUp ? 'up' : isDown ? 'down' : 'flat';
    const sign = isUp ? '▲ +' : isDown ? '▼ ' : '';
    const isSelected = state.selectedCode === s.code;
    const isStarred = state.watchlist.includes(s.code);
    const isHeld = heldCodes.has(s.code);
    const qn = state.twNewsQuickMap?.[s.code];

    const tlStyle = tl.color === 'green'
      ? 'background:rgba(34,197,94,0.2); color:#86efac; border:1px solid rgba(34,197,94,0.5);'
      : tl.color === 'red'
        ? 'background:rgba(239,68,68,0.2); color:#fca5a5; border:1px solid rgba(239,68,68,0.5);'
        : 'background:rgba(245,158,11,0.18); color:#fde047; border:1px solid rgba(245,158,11,0.4);';

    const topAlerts = [];
    if (s.isRestricted) {
      topAlerts.push(`<div class="sc-top-alert">${escapeHtml(s.restrictedWarning)}</div>`);
    }
    if (qn?.hasMine) {
      topAlerts.push(`<div class="sc-top-alert">🚨 籌碼／營運地雷：${escapeHtml(qn.mineTitle)}</div>`);
    }

    const dynVol = evaluateDynamicVolume(s);
    const grade = getLiveStockGrade(s);
    const gradeBadgeHtml = `<span class="badge badge-grade-${grade.grade.toLowerCase()}">${escapeHtml(grade.badgeLabel)} ${grade.score}分</span>`;
    const badges = [];
    if (state.simpleMode) {
      if (isHeld) badges.push(`<span class="badge" style="background:#2563eb; color:#fff;">🔔 雷達盯盤中</span>`);
      if (grade.grade === 'C' && grade.avoidReasons.length > 0) {
        for (const r of grade.avoidReasons) {
          badges.push(`<span class="badge badge-risk-danger">⚠️ ${escapeHtml(r)}</span>`);
        }
      }
    } else {
      if (s.sector) {
        badges.push(`<span class="badge badge-sector">${escapeHtml(s.sector)}</span>`);
      }
      if (Array.isArray(s.secondarySectors)) {
        for (const sec2 of s.secondarySectors) {
          badges.push(`<span class="badge badge-sector">${escapeHtml(sec2)}</span>`);
        }
      }
      if (isHeld) badges.push(`<span class="badge" style="background:#2563eb; color:#fff;">🔔 雷達盯盤中</span>`);
      if (dynVol.climaxWarning) {
        badges.push(`<span class="badge badge-climax-warn">⚠️ 爆量過熱（防隔日震盪）</span>`);
      }
      if (k.structure?.nearResistanceWarning) {
        badges.push(`<span class="badge badge-bulltrap">${escapeHtml(k.structure.nearResistanceText)}</span>`);
      }
      if (dynVol.oddLotLowLiquidity) {
        badges.push(`<span class="badge badge-liq-warn">⚠️ 零股流動性偏低（MV5 ${fmtInt(dynVol.mv5)}張）</span>`);
      }
      if (s.exDividendWarning) {
        badges.push(`<span class="badge badge-climax-warn">⚠️ 即將除權息(${escapeHtml(s.upcomingExDividend?.date || '')})</span>`);
      }
      if (s.undercutReversal) {
        badges.push(`<span class="badge badge-undercut">⚡ 破底翻+法人買</span>`);
      }
      if (k.trendAligned60) {
        badges.push(`<span class="badge badge-trend60">👑 季線多頭</span>`);
      }
      if (k.vcpTight) {
        badges.push(`<span class="badge badge-vcp">🎯 VCP縮口</span>`);
      }
      if (s.rsStrong && Number.isFinite(Number(s.rs20ExcessPct))) {
        badges.push(`<span class="badge badge-rs">💪 強於大盤 +${s.rs20ExcessPct}%</span>`);
      }
      if (s.instAccumStrong && Number.isFinite(Number(s.inst5dVolSharePct))) {
        badges.push(`<span class="badge badge-inst-share">🏦 法人吃貨 ${s.inst5dVolSharePct}%</span>`);
      }
      if (k.breakout20High) {
        badges.push(`<span class="badge badge-breakout20">🚀 創20日新高</span>`);
      }
      if (s.whaleLabel) {
        badges.push(`<span class="badge badge-whale">${escapeHtml(s.whaleLabel)}</span>`);
      } else if (s.trustStreak >= 2) {
        badges.push(`<span class="badge badge-inst">投信連買${s.trustStreak}天</span>`);
      } else if (s.foreignStreak >= 2) {
        badges.push(`<span class="badge badge-inst">外資連買${s.foreignStreak}天</span>`);
      }
      if (k.kdMacdResonance) {
        badges.push(`<span class="badge badge-engine">🔥 KD低檔+MACD共振</span>`);
      }
    }

    // 【規格 3】日 K 動能數值軌跡（極簡模式隱藏以降低視覺雜訊）
    const oscPrev = k.prevMacdOsc !== undefined ? k.prevMacdOsc : '--';
    const oscNow = k.macdOsc !== undefined ? k.macdOsc : '--';
    const oscGrowing = Number(oscNow) >= Number(oscPrev);
    const momentumRowHtml = state.simpleMode ? '' : `
      <div class="momentum-trace-row">
        📊 日K動能：K <b>${k.kdK ?? '--'}</b> / D <b>${k.kdD ?? '--'}</b> ｜ MACD柱 <b>${oscPrev}</b> ➔ <b style="color:${oscGrowing ? '#fca5a5' : '#86efac'};">${oscNow}</b>
      </div>
    `;

    const rawStop = state.strategyHorizon === 'mid' ? (k.midStopLoss || k.swingStopLoss) : (k.rawSwingStop ?? k.swingStopLoss);
    const yuanta = computeYuantaOrderPrices(k.close, rawStop);
    const swingLow = k.swingLow20 ?? yuanta.stopLossTrigger;
    const swingStop = yuanta.stopLossTrigger;
    const riskPct = k.close > 0 ? +(((k.close - swingStop) / k.close) * 100).toFixed(2) : 0;
    const isHighRisk = riskPct > 8;
    const riskBadgeHtml = isHighRisk
      ? `<span class="badge badge-risk-danger">⚠️ 停損距離 ${riskPct.toFixed(1)}% (&gt;8%勿追)</span>`
      : `<span class="badge badge-risk-safe">🛡️ 停損距離 ${riskPct.toFixed(1)}%</span>`;

    const sz = computePositionSize(k.close, rawStop);
    const posRowHtml = sz.emptyBudget
      ? `<div class="pos-size-row"><span style="color:#fde047;">💡 請於上方輸入預計投入金額</span></div>`
      : sz.valid
        ? (sz.shares > 0
          ? `<div class="pos-size-row">
               <span>📦 建議買進：<b style="color:#93c5fd;">${escapeHtml(sz.lotsText)}</b> (含費 <b>${fmtInt(sz.investAmt)}</b> 元)</span>
               <span>停損實虧 <b class="down">-${fmtInt(sz.estLossAmt)}</b> 元</span>
             </div>`
          : `<div class="pos-size-row"><span style="color:#fca5a5; font-weight:700;">${escapeHtml(sz.zeroShareText)}</span></div>`)
        : `<div class="pos-size-row"><span class="down">${escapeHtml(sz.lotsText)}</span></div>`;

    return `
      <div class="stock-card ${isSelected ? 'selected' : ''}" data-code="${escapeHtml(s.code)}">
        ${topAlerts.join('')}
        <div class="sc-top">
          <div class="sc-title">
            <span>${isStarred ? '⭐ ' : ''}${escapeHtml(s.code)} ${escapeHtml(s.name)}</span>
            <span class="market-tag">${marketName(s.market)}</span>
          </div>
          <div class="sc-price ${colorCls}">
            ${fmtNum(k.close)} <span style="font-size:0.8rem;">(${sign}${k.changePct.toFixed(2)}%)</span>
          </div>
        </div>
        <div class="badges">
          ${gradeBadgeHtml}
          <span class="badge" style="${tlStyle}">${escapeHtml(tl.badge)}</span>
          ${badges.join('')}
        </div>
        ${momentumRowHtml}
        <div class="risk-stop-row ${isHighRisk ? 'risk-high' : ''}">
          <span>前低 <b>${fmtNum(swingLow)}</b> ➔ 停損觸發 <b>${fmtNum(swingStop)}</b></span>
          ${riskBadgeHtml}
        </div>
        ${posRowHtml}
        ${state.simpleMode ? '' : renderQuickNewsWidgetHtml(s.code, false)}
      </div>
    `;
  }).join('');

  container.querySelectorAll('.stock-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('details') || e.target.closest('a')) return;
      const code = card.getAttribute('data-code');
      const found = state.stocks.find(x => x.code === code);
      if (found) selectStock(found);
    });
  });
}

async function selectStockByCode(code) {
  if (state.mainView !== 'screener') {
    switchMainView('screener');
  }
  const existing = state.stocks.find(s => s.code === code);
  if (existing && existing.kline) {
    selectStock(existing);
    return;
  }
  el('d-title').textContent = `載入 ${code} 資料中...`;
  try {
    const res = await apiFetch(`/api/stock/${encodeURIComponent(code)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '查詢失敗');
    const idx = state.stocks.findIndex(s => s.code === data.stock.code);
    if (idx >= 0) state.stocks[idx] = data.stock;
    else state.stocks.unshift(data.stock);
    selectStock(data.stock);
  } catch (err) {
    alert(`查詢失敗：${err.message}`);
  }
}

function renderStructureAndFibBelowChart(k) {
  const panel = el('structure-fib-panel');
  if (!panel) return;
  const st = k?.structure || computeStructureLevels(k?.bars || [], k?.close, true);
  if (!st) {
    panel.innerHTML = '';
    return;
  }

  const roomText = st.nearestResistance !== null
    ? `${st.nearestResistanceLabel} ${fmtNum(st.nearestResistance)} 元（空間 ${st.resistanceRoomPct.toFixed(1)}%）`
    : '已創近 60 日新高（上方無前高套牢壓力）';

  const ceilBanner = st.nearResistanceWarning
    ? `<div style="background:rgba(245,158,11,0.2); border:1px solid #f59e0b; color:#fef08a; padding:6px 10px; border-radius:7px; font-weight:800;">${escapeHtml(st.nearResistanceText)}</div>`
    : '';

  panel.innerHTML = `
    ${ceilBanner}
    <div style="font-weight:700; color:#cbd5e1;">🧱 近 60 日結構壓力／支撐區 ＆ 距離天花板空間（目前收盤 ${fmtNum(k.close)} 元 ｜ ${escapeHtml(roomText)}）</div>
    <div class="sf-grid">
      <div class="sf-item">
        <div class="sf-label">🔴 波段大壓力 R2 (60日高)</div>
        <div class="sf-val up">${fmtNum(st.r2)} 元</div>
      </div>
      <div class="sf-item">
        <div class="sf-label">🔴 短期壓力 R1 (20日高)</div>
        <div class="sf-val up">${fmtNum(st.r1)} 元</div>
      </div>
      <div class="sf-item">
        <div class="sf-label">🟢 短期支撐 S1 (20日低)</div>
        <div class="sf-val down">${fmtNum(st.s1)} 元</div>
      </div>
      <div class="sf-item">
        <div class="sf-label">🟢 波段強支撐 S2 (60日低)</div>
        <div class="sf-val down">${fmtNum(st.s2)} 元</div>
      </div>
    </div>
    <div style="font-weight:700; color:#93c5fd; margin-top:2px;">📐 費波那契回檔掛單參考（爆量股不追高）＆ 波段擴展滿足點（已對齊合法 Tick）</div>
    <div class="sf-grid">
      <div class="sf-item">
        <div class="sf-label">0.382 強勢支撐</div>
        <div class="sf-val" style="color:#7dd3fc;">${fmtNum(st.fib.fib382)} 元</div>
      </div>
      <div class="sf-item">
        <div class="sf-label">0.5 中值支撐</div>
        <div class="sf-val" style="color:#7dd3fc;">${fmtNum(st.fib.fib500)} 元</div>
      </div>
      <div class="sf-item">
        <div class="sf-label">0.618 深度支撐</div>
        <div class="sf-val" style="color:#7dd3fc;">${fmtNum(st.fib.fib618)} 元</div>
      </div>
      <div class="sf-item">
        <div class="sf-label">1.272 波段滿足點</div>
        <div class="sf-val up">${fmtNum(st.fib.ext1272)} 元</div>
      </div>
      <div class="sf-item">
        <div class="sf-label">1.618 波段滿足點</div>
        <div class="sf-val up">${fmtNum(st.fib.ext1618)} 元</div>
      </div>
    </div>
  `;
}

function selectStock(s) {
  state.selectedCode = s.code;
  state.selectedStock = s;
  el('sim-drawer').classList.remove('open');
  renderList();

  const k = s.kline;
  const isUp = k.change > 0;
  const isDown = k.change < 0;
  const cls = isUp ? 'up' : isDown ? 'down' : 'flat';
  const sign = isUp ? '▲ +' : isDown ? '▼ ' : '';

  // Top Detail Critical Warnings (Disposal / Ex-Dividend / Mine News / Ceiling)
  const topAlertsEl = el('d-top-alerts');
  if (topAlertsEl) {
    const alerts = [];
    if (s.isRestricted) {
      alerts.push(`<div class="sc-top-alert" style="font-size:0.84rem; padding:7px 11px;">${escapeHtml(s.restrictedWarning)}</div>`);
    }
    const qn = state.twNewsQuickMap?.[s.code];
    if (qn?.hasMine) {
      alerts.push(`<div class="sc-top-alert" style="font-size:0.84rem; padding:7px 11px;">🚨 近7日重訊／營運地雷警示：${escapeHtml(qn.mineTitle)}</div>`);
    }
    if (s.exDividendWarning) {
      alerts.push(`<div class="liquidity-warn-box" style="margin-top:0;">${escapeHtml(s.exDividendWarning)}</div>`);
    }
    topAlertsEl.innerHTML = alerts.join('');
  }

  el('d-title').textContent = `${s.code} ${s.name}`;
  el('d-market').textContent = `${marketName(s.market)} (${k.yahooSymbol || (s.market === 'TPEX' ? s.code + '.TWO' : s.code + '.TW')})`;
  const secBadge = el('d-sector-badge');
  if (secBadge) {
    const allSec = (s.allSectors && s.allSectors.length > 0) ? s.allSectors.join(' · ') : (s.sector || s.industry || '一般股票');
    secBadge.textContent = `🏷️ ${allSec}`;
    secBadge.style.display = 'inline-block';
  }
  const dGrade = getLiveStockGrade(s);
  const hasRs20 = s.rs20ExcessPct !== null && s.rs20ExcessPct !== undefined && Number.isFinite(Number(s.rs20ExcessPct));
  const rsText = hasRs20
    ? (Number(s.rs20ExcessPct) >= 0 ? `強於大盤 +${s.rs20ExcessPct}%` : `落後大盤 ${s.rs20ExcessPct}%`)
    : 'RS --';
  const hasInstShare = s.inst5dVolSharePct !== null && s.inst5dVolSharePct !== undefined && Number.isFinite(Number(s.inst5dVolSharePct));
  const instShareText = hasInstShare
    ? `${s.inst5dVolSharePct}%`
    : '--';
  const vcpText = k.vcpTight
    ? `🎯 VCP縮口 (ATR縮比 ${k.vcpRatio ?? '--'})`
    : (k.vcpRatio != null ? `ATR縮比 ${k.vcpRatio}` : 'VCP --');
  el('d-sub').textContent = `評級：${dGrade.grade}級 ${dGrade.score}分 ｜ ${rsText} ｜ 5日法人吃貨佔比：${instShareText} ｜ ${vcpText} ｜ 最新收盤日：${k.lastDate} ｜ 今日成交量：${fmtInt(k.volumeLots)} 張（MV5：${fmtInt(k.mv5)} 張） ｜ 日K動能：K=${k.kdK}/D=${k.kdD}，MACD柱 ${k.prevMacdOsc ?? '--'}➔${k.macdOsc ?? '--'}`;

  const priceEl = el('d-price');
  priceEl.textContent = `${fmtNum(k.close)} 元`;
  priceEl.className = `sh-price-big ${cls}`;

  const chgEl = el('d-change');
  chgEl.textContent = `${sign}${fmtPriceFixed(k.change, 2)} 元 (${isUp ? '+' : ''}${k.changePct.toFixed(2)}%)`;
  chgEl.className = cls;

  updateStarButton();

  // 零股流動性分級警示
  const liqBox = el('calc-liquidity-warn');
  if (liqBox) {
    const dynVol = evaluateDynamicVolume(s);
    if (dynVol.oddLotLowLiquidity) {
      liqBox.textContent = `⚠️ 零股流動性偏低（5日均量 ${fmtInt(dynVol.mv5)} 張），盤中零股慎防價差與滑價`;
      liqBox.style.display = 'block';
    } else {
      liqBox.style.display = 'none';
    }
  }

  const isMid = state.strategyHorizon === 'mid';
  const rawStop = isMid ? (k.midStopLoss || k.swingStopLoss) : (k.rawSwingStop ?? k.swingStopLoss ?? k.suggestedStopLoss);
  const yuanta = computeYuantaOrderPrices(k.close, rawStop);
  el('c-entry').value = yuanta.buyPrice;
  el('c-stop').value = yuanta.stopLossTrigger;
  recalcRisk();

  const tl = getTrafficLight(s);
  const tBox = el('traffic-box');
  tBox.className = `traffic-box tl-${tl.color}`;
  el('tl-headline').textContent = tl.headline;
  el('tl-reason').textContent = tl.reason;

  el('tl-p1-label').textContent = tl.p1Label || '📥 投資先生・建議買進限價';
  el('tl-p1-val').textContent = tl.p1Val || '--';
  el('tl-p1-sub').textContent = tl.p1Sub || '';

  el('tl-p2-label').textContent = tl.p2Label || '🛑 停損觸發 ／ 委託限價';
  el('tl-p2-val').textContent = tl.p2Val || '--';
  const p2SubEl = el('tl-p2-sub');
  p2SubEl.textContent = tl.p2Sub || '';
  p2SubEl.style.color = tl.p2Warn ? '#fca5a5' : '';
  p2SubEl.style.fontWeight = tl.p2Warn ? '700' : '';

  el('tl-p3-label').textContent = tl.p3Label || '🎯 2倍風報比目標價';
  el('tl-p3-val').textContent = tl.p3Val || '--';
  el('tl-p3-sub').textContent = tl.p3Sub || '';

  const held = (state.positions || []).find(p => p.code === s.code);
  const btnOpenSim = el('btn-open-sim');
  const btnRemovePos = el('btn-remove-pos');
  if (held) {
    btnOpenSim.textContent = `✏️ 已在雷達管家中（[${held.isSim !== false ? '模擬' : '實戰'}] 買價 ${fmtNum(held.buyPrice)} 元）`;
    btnRemovePos.style.display = 'inline-block';
  } else {
    btnOpenSim.textContent = '➕ 登記買進 / 模擬練習（盤中雷達盯賣點）';
    btnRemovePos.style.display = 'none';
  }

  // Four-Gate Diagnostics
  const g1Pass = s.trustStreak >= 2 || s.foreignStreak >= 2 || (s.trustTodayLots > 0 && s.foreignTodayLots > 0);
  el('g1-icon').textContent = s.whaleLabel ? s.whaleLabel : (g1Pass ? '✅ 大戶在買' : '⚪ 大戶觀望');
  const tStr = s.trustStreak >= 2 ? `投信連買 ${s.trustStreak} 天` : `投信今日 ${s.trustTodayLots >= 0 ? '+' : ''}${fmtInt(s.trustTodayLots)} 張`;
  const fStr = s.foreignStreak >= 2 ? `外資連買 ${s.foreignStreak} 天` : `外資今日 ${s.foreignTodayLots >= 0 ? '+' : ''}${fmtInt(s.foreignTodayLots)} 張`;
  el('g1-main').textContent = `${tStr} ｜ ${fStr}`;
  el('g1-sub').textContent = `近5日合計：投信 ${s.trust5dLots >= 0 ? '+' : ''}${fmtInt(s.trust5dLots)} 張、外資 ${s.foreign5dLots >= 0 ? '+' : ''}${fmtInt(s.foreign5dLots)} 張`;

  const isETF = /^00/.test(s.code);
  if (isETF) {
    el('g2-icon').textContent = '📦 一籃子ETF';
    el('g2-main').textContent = 'ETF 分散持股，無單一公司財報地雷';
    el('g2-sub').textContent = `參考殖利率：${s.dividendYield ? s.dividendYield + '%' : '--'}`;
  } else {
    el('g2-icon').textContent = s.fundamentalPass ? '✅ 獲利與營益率過關' : '⚠️ 獲利或營收未過關';
    const yoyStr = s.revYoY !== null ? `${s.revYoY > 0 ? '+' : ''}${s.revYoY.toFixed(1)}%` : '無資料';
    const t4qStr = s.trailing4QEps !== null && s.trailing4QEps !== undefined
      ? `近四季EPS ${s.trailing4QEps}元`
      : (s.eps !== null ? `${s.epsPeriod || '累計'}EPS ${s.eps}元` : '無EPS');
    const opmStr = s.opMargin !== null && s.opMargin !== undefined ? `營益率 ${s.opMargin}%` : '金融/無營益率';
    el('g2-main').textContent = `${t4qStr} ｜ ${opmStr}`;
    el('g2-sub').textContent = `月營收年增(YoY)：${yoyStr} ｜ ${s.pe !== null ? `PE ${s.pe}倍` : '無PE'} (${s.epsPeriod || ''})`;
  }

  const slp = isMid ? (k.ma60SlopeDiff ?? 0) : (k.ma20SlopeDiff ?? 0);
  el('g3-icon').textContent = isMid
    ? `60MA ${fmtNum(k.ma60)} (斜率 ${slp > 0 ? '+' : ''}${slp})`
    : `20MA ${fmtNum(k.ma20)} (斜率 ${slp > 0 ? '+' : ''}${slp})`;
  el('g3-main').textContent = isMid ? (k.midSignalLabel || '--') : k.signalLabel;
  el('g3-sub').textContent = `乖離 ${isMid ? k.bias60 : k.bias20}% ｜ 5日均量(MV5) ${fmtInt(k.mv5)} 張 (今日 ${k.volRatio}x)`;

  el('g4-icon').textContent = k.kdMacdResonance ? '🔥 低檔動能共振' : (k.engineStatus === 'ignited' ? '✅ 多頭續強' : '⚡ 整理/巡航');
  el('g4-main').textContent = k.engineLabel || '--';
  el('g4-sub').textContent = `三竹KD ${k.kdK}/${k.kdD} ｜ MACD柱 ${k.prevMacdOsc ?? '--'} ➔ ${k.macdOsc ?? '--'}`;

  el('d-advice').innerHTML = `<strong>🧭 看盤解讀：</strong>${escapeHtml(isMid ? (k.midSignalAdvice || k.signalAdvice) : k.signalAdvice)}`;

  const tbody = el('inst-tbody');
  if (Array.isArray(s.instDaily) && s.instDaily.length > 0) {
    tbody.innerHTML = [...s.instDaily].reverse().map(d => {
      const tCls = d.trustLots > 0 ? 'up' : d.trustLots < 0 ? 'down' : 'flat';
      const fCls = d.foreignLots > 0 ? 'up' : d.foreignLots < 0 ? 'down' : 'flat';
      let note = '中性';
      if (d.trustLots > 0 && d.foreignLots > 0) note = '🔥 土洋同買';
      else if (d.trustLots > 0) note = '🏦 投信買超';
      else if (d.foreignLots > 0) note = '🌍 外資買超';
      else if (d.trustLots < 0 && d.foreignLots < 0) note = '❄️ 土洋同賣';
      return `
        <tr>
          <td>${escapeHtml(d.date)}</td>
          <td class="${tCls}">${d.trustLots > 0 ? '+' : ''}${fmtInt(d.trustLots)}</td>
          <td class="${fCls}">${d.foreignLots > 0 ? '+' : ''}${fmtInt(d.foreignLots)}</td>
          <td>${note}</td>
        </tr>
      `;
    }).join('');
  } else {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--muted);">暫無近期法人明細</td></tr>`;
  }

  const detailNewsEl = el('detail-news-quick');
  if (detailNewsEl) {
    detailNewsEl.innerHTML = renderQuickNewsWidgetHtml(s.code, true);
  }

  renderKlineChart(s);
  renderStructureAndFibBelowChart(k);
}

function computeChartSignals(bars, currentSignalType, maKey = 'ma20') {
  const markers = [];
  const firstValidIdx = bars.findIndex(b => b[maKey] !== null && b[maKey] !== undefined);
  if (firstValidIdx < 0) return markers;

  let inSwing = bars[firstValidIdx].close >= bars[firstValidIdx][maKey];
  let lastActionIdx = -5;
  const breakBuf = maKey === 'ma60' ? 0.992 : 0.996;

  for (let i = Math.max(1, firstValidIdx); i < bars.length; i++) {
    const b = bars[i];
    const prev = bars[i - 1];
    if (b[maKey] === null || prev[maKey] === null) continue;

    if (!inSwing && b.close > b[maKey] && prev.close <= prev[maKey]) {
      inSwing = true;
      if (i - lastActionIdx >= 2) {
        markers.push({ idx: i, type: 'buy', text: i === bars.length - 1 ? '★今買▲' : '買▲' });
        lastActionIdx = i;
      }
    } else if (inSwing && b.close < b[maKey] * breakBuf && prev.close >= prev[maKey] * breakBuf) {
      inSwing = false;
      if (i - lastActionIdx >= 2) {
        markers.push({ idx: i, type: 'sell', text: i === bars.length - 1 ? '★今賣▼' : '賣▼' });
        lastActionIdx = i;
      }
    }
  }

  const lastIdx = bars.length - 1;
  const hasRecentBuy = markers.some(m => m.type === 'buy' && lastIdx - m.idx <= 2);
  if ((currentSignalType === 'buy_a' || currentSignalType === 'buy_b' || currentSignalType === 'undercut_buy') && !hasRecentBuy) {
    markers.push({
      idx: lastIdx,
      type: 'buy',
      text: currentSignalType === 'undercut_buy' ? '★破底翻' : '★今買點'
    });
  }
  return markers;
}

/**
 * 共用無遮擋互動式日 K 線 SVG 繪製引擎（支援主選股區與時事新聞專區詳情視窗）
 * 統一「紅漲綠跌」、疊加 5MA / 20MA / 60MA、成交量副圖、紅色虛線 R1/R2 壓力線與綠色虛線 S1/S2 支撐線
 */
function drawInteractiveKlineSvg({
  svgEl,
  readoutEl,
  fullBars,
  zoomDays = 60,
  tall = false,
  isMid = false,
  showExtraMA = true,
  structure = null,
  markers = [],
  volUnitLabel = '量(張)',
  currencyLabel = '元'
}) {
  if (!svgEl || !Array.isArray(fullBars) || fullBars.length === 0) {
    if (svgEl) svgEl.innerHTML = '';
    return;
  }

  const zoomN = Math.min(zoomDays || 30, fullBars.length);
  const offset = fullBars.length - zoomN;
  const bars = fullBars.slice(offset);
  const visibleMarkers = markers
    .filter(m => m.idx >= offset)
    .map(m => ({ ...m, idx: m.idx - offset }));

  const isMobile = window.innerWidth < 680;
  const W = isMobile ? 460 : 780;
  const H = isMobile ? (tall ? 520 : 410) : (tall ? 600 : 460);
  svgEl.setAttribute('viewBox', `0 0 ${W} ${H}`);

  let minP = Infinity, maxP = -Infinity, maxV = 1;
  bars.forEach(b => {
    minP = Math.min(minP, b.low);
    maxP = Math.max(maxP, b.high);
    if (b.ma20 !== null && b.ma20 !== undefined) { minP = Math.min(minP, b.ma20); maxP = Math.max(maxP, b.ma20); }
    if ((isMid || showExtraMA) && b.ma60 !== null && b.ma60 !== undefined) { minP = Math.min(minP, b.ma60); maxP = Math.max(maxP, b.ma60); }
    if (showExtraMA && b.ma5 !== null && b.ma5 !== undefined) { minP = Math.min(minP, b.ma5); maxP = Math.max(maxP, b.ma5); }
    maxV = Math.max(maxV, b.volumeLots || 0);
  });

  if (structure) {
    if (structure.r1) maxP = Math.max(maxP, structure.r1);
    if (structure.r2 && zoomN >= 40) maxP = Math.max(maxP, structure.r2);
    if (structure.s1) minP = Math.min(minP, structure.s1);
    if (structure.s2 && zoomN >= 40) minP = Math.min(minP, structure.s2);
  }

  const pad = (maxP - minP) * 0.14 || 1;
  minP -= pad;
  maxP += pad;

  const xLeft = isMobile ? 50 : 64;
  const xRight = W - 14;
  const yTop = 22;
  const yBot = H - 108;
  const sepY = H - 94;
  const vTop = H - 80;
  const vBot = H - 26;
  const dateY = H - 7;
  const fontAxis = isMobile ? 11.5 : 12.2;

  const stepX = (xRight - xLeft) / bars.length;
  const cx = (i) => xLeft + stepX * i + stepX / 2;
  const py = (p) => yTop + ((maxP - p) / (maxP - minP)) * (yBot - yTop);
  const vy = (v) => vBot - (v / maxV) * (vBot - vTop);

  let gridHtml = '';
  for (let i = 0; i <= 4; i++) {
    const val = minP + ((maxP - minP) * i) / 4;
    const y = py(val);
    gridHtml += `
      <line x1="${xLeft}" y1="${y}" x2="${xRight}" y2="${y}" stroke="#1e293b" stroke-width="1" />
      <text x="${xLeft - 6}" y="${y + 4}" text-anchor="end" font-size="${fontAxis}" font-weight="600" fill="#cbd5e1">${val.toFixed(val >= 100 ? 0 : 1)}</text>
    `;
  }

  // 【規格 2 & 13C】紅色虛線標出 R1 / R2 壓力線，綠色虛線標出 S1 / S2 支撐線
  let structLinesHtml = '';
  if (structure) {
    const drawHLine = (price, label, strokeCol, textCol, alignRight = false, aboveLine = true) => {
      if (!price || price < minP || price > maxP) return '';
      const y = py(price);
      const tx = alignRight ? (xRight - 6) : (xLeft + 6);
      const anchor = alignRight ? 'end' : 'start';
      const ty = aboveLine ? Math.max(y - 4, yTop + 11) : Math.min(y + 13, yBot - 3);
      return `
        <line x1="${xLeft}" y1="${y}" x2="${xRight}" y2="${y}" stroke="${strokeCol}" stroke-width="1.6" stroke-dasharray="6 4" opacity="0.9" />
        <text x="${tx}" y="${ty}" text-anchor="${anchor}" font-size="${fontAxis - 0.5}" font-weight="700" fill="${textCol}">${label}</text>
      `;
    };

    if (structure.r2 && structure.r2 === structure.r1) {
      structLinesHtml += drawHLine(structure.r1, `R1/R2 壓力 ${fmtNum(structure.r1)}`, '#ef4444', '#fca5a5', false, true);
    } else {
      structLinesHtml += drawHLine(structure.r1, `R1 短壓 ${fmtNum(structure.r1)}`, '#ef4444', '#fca5a5', false, true);
      structLinesHtml += drawHLine(structure.r2, `R2 大壓 ${fmtNum(structure.r2)}`, '#dc2626', '#fecaca', true, true);
    }

    if (structure.s2 && structure.s2 === structure.s1) {
      structLinesHtml += drawHLine(structure.s1, `S1/S2 支撐 ${fmtNum(structure.s1)}`, '#22c55e', '#86efac', false, false);
    } else {
      structLinesHtml += drawHLine(structure.s1, `S1 短撐 ${fmtNum(structure.s1)}`, '#22c55e', '#86efac', false, false);
      structLinesHtml += drawHLine(structure.s2, `S2 強撐 ${fmtNum(structure.s2)}`, '#16a34a', '#bbf7d0', true, false);
    }
  }

  let candlesHtml = '', volsHtml = '', datesHtml = '', hitsHtml = '';
  const w = Math.max(Math.min(stepX * 0.64, 20), 4.2);
  const dateStep = Math.max(3, Math.round(bars.length / (isMobile ? 4 : 6)));

  bars.forEach((b, i) => {
    const x = cx(i);
    const isRed = b.close >= b.open; // 台美股統一紅漲綠跌
    const col = isRed ? '#ef4444' : '#22c55e';
    const bTop = py(Math.max(b.open, b.close));
    const bBot = py(Math.min(b.open, b.close));
    const bH = Math.max(bBot - bTop, 2.2);

    candlesHtml += `
      <line x1="${x}" y1="${py(b.high)}" x2="${x}" y2="${py(b.low)}" stroke="${col}" stroke-width="1.7" />
      <rect x="${x - w / 2}" y="${bTop}" width="${w}" height="${bH}" rx="1.2" fill="${col}" />
    `;
    volsHtml += `
      <rect x="${x - w / 2}" y="${vy(b.volumeLots)}" width="${w}" height="${Math.max(vBot - vy(b.volumeLots), 1.5)}" fill="${col}" fill-opacity="0.75" />
    `;
    if (i % dateStep === 0 || i === bars.length - 1) {
      datesHtml += `<text x="${x}" y="${dateY}" text-anchor="middle" font-size="${fontAxis}" fill="#94a3b8">${b.date.slice(5)}</text>`;
    }
    hitsHtml += `<rect class="bar-hit" data-idx="${i}" x="${x - stepX / 2}" y="${yTop}" width="${stepX}" height="${vBot - yTop}" fill="transparent" style="cursor:crosshair;" />`;
  });

  const buildMALine = (key, color, width) => {
    const pts = [];
    bars.forEach((b, i) => {
      if (b[key] !== null && b[key] !== undefined) {
        pts.push(`${cx(i).toFixed(1)},${py(b[key]).toFixed(1)}`);
      }
    });
    if (pts.length < 2) return '';
    return `<polyline fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(' ')}" />`;
  };

  let markersHtml = '';
  visibleMarkers.forEach(m => {
    const b = bars[m.idx];
    if (!b) return;
    const bw = m.text.length >= 4 ? 58 : 40;
    const bh = 20;
    const x = Math.min(Math.max(cx(m.idx), xLeft + bw / 2 + 2), xRight - bw / 2 - 2);
    if (m.type === 'buy') {
      const tipY = py(b.low) + 4;
      const boxY = Math.min(tipY + 5, yBot - bh - 1);
      markersHtml += `
        <g pointer-events="none">
          <polygon points="${cx(m.idx)},${tipY - 2} ${cx(m.idx) - 4},${boxY} ${cx(m.idx) + 4},${boxY}" fill="#dc2626" />
          <rect x="${x - bw / 2}" y="${boxY}" width="${bw}" height="${bh}" rx="4" fill="#dc2626" stroke="#fecaca" stroke-width="1" />
          <text x="${x}" y="${boxY + 14}" text-anchor="middle" font-size="11.5" font-weight="800" fill="#ffffff">${m.text}</text>
        </g>
      `;
    } else {
      const tipY = py(b.high) - 4;
      const boxY = Math.max(tipY - bh - 5, yTop + 1);
      markersHtml += `
        <g pointer-events="none">
          <polygon points="${cx(m.idx)},${tipY + 2} ${cx(m.idx) - 4},${boxY + bh} ${cx(m.idx) + 4},${boxY + bh}" fill="#15803d" />
          <rect x="${x - bw / 2}" y="${boxY}" width="${bw}" height="${bh}" rx="4" fill="#15803d" stroke="#bbf7d0" stroke-width="1" />
          <text x="${x}" y="${boxY + 14}" text-anchor="middle" font-size="11.5" font-weight="800" fill="#ffffff">${m.text}</text>
        </g>
      `;
    }
  });

  const crossId = `${svgEl.id}-cross`;
  svgEl.innerHTML = `
    ${gridHtml}
    ${structLinesHtml}
    ${candlesHtml}
    ${(isMid || showExtraMA) ? buildMALine('ma60', '#a855f7', isMid ? 3.2 : 1.9) : ''}
    ${buildMALine('ma20', '#3b82f6', isMid ? 1.8 : 3.0)}
    ${showExtraMA ? buildMALine('ma5', '#f59e0b', 1.6) : ''}
    ${markersHtml}
    <line x1="${xLeft}" y1="${sepY}" x2="${xRight}" y2="${sepY}" stroke="#334155" stroke-width="1" />
    <text x="${xLeft - 6}" y="${vTop + 12}" text-anchor="end" font-size="${fontAxis - 1}" fill="#94a3b8">${volUnitLabel}</text>
    ${volsHtml}
    <line x1="${xLeft}" y1="${vBot}" x2="${xRight}" y2="${vBot}" stroke="#334155" stroke-width="1" />
    ${datesHtml}
    <line id="${crossId}" x1="0" y1="${yTop}" x2="0" y2="${vBot}" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="3 3" visibility="hidden" />
    ${hitsHtml}
  `;

  const cross = document.getElementById(crossId);
  const showBarInfo = (b) => {
    if (!readoutEl || !b) return;
    const isRed = b.close >= b.open;
    const cHex = isRed ? '#fca5a5' : '#86efac';
    const kdStr = b.k !== undefined ? ` ｜ KD <b>${b.k}/${b.d}</b>` : '';
    readoutEl.innerHTML =
      `📅 <b>${b.date}</b> ｜ 收 <span style="color:${cHex}"><b>${b.close} ${currencyLabel}</b></span>（高 ${b.high} / 低 ${b.low}）` +
      ` ｜ <span style="color:#fcd34d">5MA ${b.ma5 ?? '--'}</span> · <span style="color:#60a5fa">20MA ${b.ma20 ?? '--'}</span> · <span style="color:#d8b4fe">60MA ${b.ma60 ?? '--'}</span>` +
      `${kdStr} ｜ 量 <b>${fmtInt(b.volumeLots)}</b>`;
  };

  showBarInfo(bars[bars.length - 1]);

  svgEl.querySelectorAll('.bar-hit').forEach(rect => {
    rect.addEventListener('mouseenter', () => {
      const idx = Number(rect.getAttribute('data-idx'));
      const x = cx(idx);
      if (cross) {
        cross.setAttribute('x1', x);
        cross.setAttribute('x2', x);
        cross.setAttribute('visibility', 'visible');
      }
      showBarInfo(bars[idx]);
    });
  });

  svgEl.addEventListener('mouseleave', () => {
    if (cross) cross.setAttribute('visibility', 'hidden');
    showBarInfo(bars[bars.length - 1]);
  });

  const handleTouch = (e) => {
    const touch = e.touches?.[0];
    if (!touch) return;
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((touch.clientX - rect.left) / rect.width) * W;
    const idx = Math.min(bars.length - 1, Math.max(0, Math.floor((svgX - xLeft) / stepX)));
    const x = cx(idx);
    if (cross) {
      cross.setAttribute('x1', x);
      cross.setAttribute('x2', x);
      cross.setAttribute('visibility', 'visible');
    }
    showBarInfo(bars[idx]);
  };
  svgEl.addEventListener('touchstart', handleTouch, { passive: true });
  svgEl.addEventListener('touchmove', handleTouch, { passive: true });
}

function renderKlineChart(s) {
  const fullBars = s.kline?.bars || [];
  const isMid = state.strategyHorizon === 'mid';
  const activeMaKey = (isMid && s.kline?.ma60 !== null) ? 'ma60' : 'ma20';
  const activeSig = isMid ? s.kline?.midSignalType : s.kline?.signalType;
  const allMarkers = computeChartSignals(fullBars, activeSig, activeMaKey);
  const structure = s.kline?.structure || computeStructureLevels(fullBars, s.kline?.close, true);

  drawInteractiveKlineSvg({
    svgEl: el('kline-svg'),
    readoutEl: el('hover-readout'),
    fullBars,
    zoomDays: state.chartZoomDays,
    tall: state.tallChart,
    isMid,
    showExtraMA: state.showExtraMA,
    structure,
    markers: allMarkers,
    volUnitLabel: '量(張)',
    currencyLabel: '元'
  });
}

// 【規格 1 & 4】個股試算明細與投資先生合法 Tick 委託價
function recalcRisk() {
  const rawEntry = Number(el('c-entry')?.value) || 0;
  const rawStop = Number(el('c-stop')?.value) || 0;

  saveBudgetInputsToStorage();
  updateTopBarSummary();
  evaluateCircuitBreakerClient();

  if (rawEntry <= 0) return;

  const sz = computePositionSize(rawEntry, rawStop);
  const target2R = sz.stopLossTrigger > 0 && sz.buyPrice > sz.stopLossTrigger
    ? roundToTaiwanTick(sz.buyPrice + (sz.buyPrice - sz.stopLossTrigger) * 2, 'nearest')
    : null;

  // 更新「元大投資先生」三個合法 Tick 價格
  el('yo-buy-price').textContent = `${fmtNum(sz.buyPrice)} 元`;
  el('yo-stop-trigger').textContent = `${fmtNum(sz.stopLossTrigger)} 元`;
  el('yo-stop-limit').textContent = `${fmtNum(sz.stopLossOrderLimit)} 元`;
  const limNoteEl = el('yo-limitdown-note');
  if (limNoteEl) {
    limNoteEl.textContent = sz.belowLimitDownWarning
      ? `⚠️ 低於參考跌停價(${fmtNum(sz.limitDownRef)}元)，若低於當日跌停價，下單請直接選跌停價`
      : '預留 2.5% 緩衝防盤中零股急跌穿價賣不掉';
    limNoteEl.style.color = sz.belowLimitDownWarning ? '#fca5a5' : '';
    limNoteEl.style.fontWeight = sz.belowLimitDownWarning ? '700' : '';
  }

  if (sz.emptyBudget) {
    el('r-shares').textContent = '請於上方輸入預計投入金額';
    el('r-shares').style.color = '#fde047';
    el('r-lots-hint').textContent = '輸入後自動記憶於瀏覽器，下次開啟免重填';
    el('r-cost').textContent = '--';
    el('r-cost-pct').textContent = state.budgetMode === 'single' ? '模式 A：單筆預算不打折' : '模式 B：套用 25% 單檔上限';
    el('r-max-loss').textContent = '--';
    el('r-loss-pct').textContent = '';
    el('r-target').textContent = target2R ? `${fmtNum(target2R)} 元` : '--';
    return;
  }

  if (!sz.valid) {
    el('r-shares').textContent = sz.lotsText;
    el('r-shares').style.color = '#fca5a5';
    el('r-lots-hint').textContent = '停損觸發價須低於買進限價';
    el('r-cost').textContent = '--';
    el('r-max-loss').textContent = '無效停損';
    el('r-loss-pct').textContent = '';
    el('r-target').textContent = '--';
    return;
  }

  // 【規格 1】0 股防呆提示
  if (sz.zeroShareWarning || sz.shares < 1) {
    el('r-shares').textContent = sz.zeroShareText;
    el('r-shares').style.color = '#fca5a5';
    el('r-lots-hint').textContent = `買進價 ${fmtNum(sz.buyPrice)} 元超出本筆有效預算（${fmtInt(sz.effectiveBudget)} 元）或單筆風控上限（${fmtInt(sz.maxLossDollars)} 元）`;
    el('r-cost').textContent = '0 元';
    el('r-cost-pct').textContent = '請直接跳過此高價／寬停損標的';
    el('r-max-loss').textContent = '0 元';
    el('r-loss-pct').textContent = '';
    el('r-target').textContent = target2R ? `${fmtNum(target2R)} 元` : '--';
    return;
  }

  state.lastSuggestedShares = sz.shares;
  el('r-shares').style.color = '#60a5fa';
  el('r-shares').textContent = sz.lotsText;

  const capReason = sz.cappedByPos
    ? `受有效預算上限 ${fmtInt(sz.effectiveBudget)} 元控管`
    : `由單筆最大虧損 ${sz.riskPct}%（上限 ${fmtInt(sz.maxLossDollars)} 元）控管`;
  el('r-lots-hint').textContent = `共 ${fmtInt(sz.shares)} 股（${capReason}）`;

  const posRatio = sz.amount > 0 ? ((sz.investAmt / sz.amount) * 100).toFixed(1) : '0.0';
  const lossRatio = sz.amount > 0 ? ((sz.estLossAmt / sz.amount) * 100).toFixed(2) : '0.00';

  el('r-cost').textContent = `${fmtInt(sz.investAmt)} 元`;
  el('r-cost-pct').textContent = `含買進手續費 ${fmtInt(sz.buyFee)} 元（佔輸入金額 ${posRatio}%）`;
  el('r-max-loss').textContent = `-${fmtInt(sz.estLossAmt)} 元`;
  el('r-loss-pct').textContent = state.feeMode === 'discount1'
    ? `含來回6折手續費(${sz.buyFee + sz.sellFee}元)＋證交稅(${sz.sellTax}元)，佔 ${lossRatio}%`
    : `含一般20元低消來回緩衝（最低40元），佔 ${lossRatio}%`;
  el('r-target').textContent = target2R ? `${fmtNum(target2R)} 元` : '--';
}

// 【規格 8】檢查實戰持股總上限 (>=3 檔) 與同細分題材重壓 (>=2 檔)
function checkRealConcentrationWarning(targetStock) {
  const isReal = el('sim-type-real')?.checked;
  const warnBox = el('sim-concentration-warn');
  if (!isReal || !targetStock) {
    if (warnBox) warnBox.style.display = 'none';
    return null;
  }

  const realHoldings = (state.positions || []).filter(p => p.isSim === false && p.code !== targetStock.code);
  const targetSector = targetStock.sector || '';
  const sameSectorList = targetSector
    ? realHoldings.filter(p => (p.sector || '') === targetSector)
    : [];

  if (realHoldings.length >= 3 || sameSectorList.length >= 2) {
    const detail = sameSectorList.length >= 2
      ? `目前【${targetSector}】已有 ${sameSectorList.length} 檔實戰持股（${sameSectorList.map(p => p.code).join('、')}）`
      : `目前實戰持股已達 ${realHoldings.length} 檔`;
    const msg = `⚠️ 總持股上限／同題材重壓提醒：避免單一族群利空導致連環停損（${detail}）`;
    if (warnBox) {
      warnBox.textContent = msg;
      warnBox.style.display = 'block';
    }
    return msg;
  }

  if (warnBox) warnBox.style.display = 'none';
  return null;
}

function refreshPreOrderChecklist(s, isEditing = false) {
  const mktEl = el('poc-auto-market');
  const gradeEl = el('poc-auto-grade');
  const limitChk = el('chk-pre-limit');
  const stopChk = el('chk-pre-stop');
  if (!s) return { marketBear: false, grade: { grade: 'B', avoidReasons: [] } };

  const marketBear = Boolean(
    state.marketWeather?.taiex?.light === 'red' &&
    state.marketWeather?.otc?.light === 'red'
  );
  if (mktEl) {
    mktEl.className = `poc-item ${marketBear ? 'poc-warn' : 'poc-ok'}`;
    mktEl.textContent = marketBear
      ? '⚠️ 1. 警戒：今日大盤「雙紅燈空頭」，建議減碼或觀望！'
      : '✅ 1. 大盤非雙紅燈空頭（環境允許操作）';
  }

  const grade = getLiveStockGrade(s);
  if (gradeEl) {
    const isC = grade.grade === 'C';
    gradeEl.className = `poc-item ${isC ? 'poc-warn' : 'poc-ok'}`;
    gradeEl.textContent = isC
      ? `⚠️ 2. 警戒：此股為「🔴 C 級建議避開」（${grade.avoidReasons.join('、')}）`
      : `✅ 2. 此股評級「${grade.badgeLabel} ${grade.score}分」（無紅旗地雷）`;
  }

  if (limitChk) limitChk.checked = Boolean(isEditing);
  if (stopChk) stopChk.checked = Boolean(isEditing);
  return { marketBear, grade };
}

function openSimDrawer() {
  const s = state.selectedStock;
  if (!s || !s.kline) return;
  const drawer = el('sim-drawer');
  const held = (state.positions || []).find(p => p.code === s.code);
  const tl = getTrafficLight(s);
  const yuanta = computeYuantaOrderPrices(s.kline.close, tl.stopPrice);

  if (held) {
    el('sim-buy').value = held.buyPrice;
    el('sim-shares').value = held.shares;
    el('sim-stop').value = held.stopPrice;
    el('sim-target').value = held.targetPrice;
    el('sim-horizon').value = held.horizon === 'mid' ? 'mid' : 'short';
    if (el('sim-defense-style')) el('sim-defense-style').value = held.defenseStyle === 'anti_whipsaw' ? 'anti_whipsaw' : 'standard';
    if (held.isSim === false) el('sim-type-real').checked = true;
    else el('sim-type-paper').checked = true;
  } else {
    el('sim-buy').value = yuanta.buyPrice;
    el('sim-shares').value = state.lastSuggestedShares || 100;
    el('sim-stop').value = yuanta.stopLossTrigger;
    el('sim-target').value = tl.targetPrice;
    el('sim-horizon').value = state.strategyHorizon;
    if (el('sim-defense-style')) el('sim-defense-style').value = 'standard';
    el('sim-type-paper').checked = true; // 預設為模擬練習
  }
  checkRealConcentrationWarning(s);
  refreshPreOrderChecklist(s, Boolean(held));
  drawer.classList.add('open');
}

async function saveSimPosition() {
  const s = state.selectedStock;
  if (!s) return;
  const isSim = !el('sim-type-real').checked;

  // 【v4.3】實戰持股下單前 4 項防手滑檢查清單與集中度警示
  if (!isSim) {
    const limitOk = Boolean(el('chk-pre-limit')?.checked);
    const stopOk = Boolean(el('chk-pre-stop')?.checked);
    if (!limitOk || !stopOk) {
      alert('⚠️ 實戰下單防呆提醒：\n請先勾選「下單前 4 項防手滑檢查清單」第 3、4 項（確認使用限價單並會同步掛停損條件單）再登記！');
      return;
    }

    const extraWarns = [];
    const marketBear = Boolean(
      state.marketWeather?.taiex?.light === 'red' &&
      state.marketWeather?.otc?.light === 'red'
    );
    if (marketBear) {
      extraWarns.push('⚠️ 今日大盤為「雙紅燈空頭」，逆勢買進風險極高。');
    }
    const grade = getLiveStockGrade(s);
    if (grade.grade === 'C') {
      extraWarns.push(`⚠️ 此股評級為「🔴 建議避開（C級）」：${grade.avoidReasons.join('、')}。`);
    }
    const warnMsg = checkRealConcentrationWarning(s);
    if (warnMsg) extraWarns.push(warnMsg);

    if (extraWarns.length > 0) {
      const ok = window.confirm(`${extraWarns.join('\n\n')}\n\n確定仍要新增這筆 [實戰持股] 嗎？`);
      if (!ok) return;
    }
  }

  const buyVal = roundToTaiwanTick(Number(el('sim-buy').value) || s.kline.close, 'nearest');
  const stopVal = roundToTaiwanTick(Number(el('sim-stop').value) || s.kline.swingStopLoss, 'floor');
  const targetVal = roundToTaiwanTick(Number(el('sim-target').value) || s.kline.close * 1.08, 'nearest');
  const hi = Math.max(buyVal, s.kline.close);

  const entry = {
    id: `${s.code}_${isSim ? 'sim' : 'real'}`,
    code: s.code,
    name: s.name,
    sector: s.sector || '',
    buyPrice: buyVal,
    highestPrice: hi,
    peakPrice: hi,
    shares: Math.max(1, Math.round(Number(el('sim-shares').value) || 100)),
    stopPrice: stopVal,
    targetPrice: targetVal,
    horizon: el('sim-horizon').value === 'mid' ? 'mid' : 'short',
    defenseStyle: el('sim-defense-style')?.value === 'anti_whipsaw' ? 'anti_whipsaw' : 'standard',
    buyDate: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
    isSim
  };

  const res = await apiFetch('/api/positions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'upsert', position: entry })
  });
  const data = await res.json();
  if (!res.ok) {
    alert(`儲存失敗：${data.error || '請確認通行密碼'}`);
    return;
  }

  state.positions = data.positions || [];
  writeLocalJson(LS_POSITIONS, state.positions);
  el('sim-drawer').classList.remove('open');
  renderButler();
  selectStock(s);
}

function openSettleModal(posId, code) {
  const pos = (state.positions || []).find(p => (posId && p.id === posId) || p.code === code);
  if (!pos) return;
  state.settlingPosition = pos;
  const s = state.stocks.find(x => x.code === pos.code);
  const cur = pos.lastQuotePrice || s?.kline?.close || pos.buyPrice;

  el('settle-title').textContent = `💰 [${pos.isSim !== false ? '模擬練習' : '實戰持股'}] ${pos.code} ${pos.name} 平倉結算`;
  el('settle-desc').textContent = `買進成本 ${fmtNum(pos.buyPrice)} 元 × ${fmtInt(pos.shares)} 股。確認平倉後將寫入雲端平倉紀錄（實戰與模擬分開計算連虧熔斷）。`;
  el('settle-sell-price').value = roundToTaiwanTick(cur, 'nearest');
  updateSettlePreview();
  el('settle-modal').style.display = 'flex';
}

function updateSettlePreview() {
  const pos = state.settlingPosition;
  if (!pos) return;
  const sellP = Number(el('settle-sell-price').value) || pos.buyPrice;
  const pnl = estimateNetPnl(pos.buyPrice, sellP, pos.shares, state.feeMode);
  const sign = pnl.netPnl > 0 ? '+' : '';
  const prevEl = el('settle-preview');
  prevEl.className = pnl.netPnl > 0 ? 'up' : pnl.netPnl < 0 ? 'down' : 'flat';
  prevEl.textContent = `預估結算淨損益：${sign}${fmtInt(pnl.netPnl)} 元（${sign}${pnl.pnlPct.toFixed(2)}%，含手續費與證交稅）`;
}

async function confirmSettlePosition() {
  const pos = state.settlingPosition;
  if (!pos) return;
  const sellPrice = Number(el('settle-sell-price').value) || pos.buyPrice;
  const res = await apiFetch('/api/positions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'close_settle',
      id: pos.id,
      code: pos.code,
      sellPrice,
      feeMode: state.feeMode,
      singleBudget: getActiveSingleBudgetEquiv()
    })
  });
  const data = await res.json();
  if (!res.ok) {
    alert(`平倉失敗：${data.error || '請確認通行密碼'}`);
    return;
  }
  state.positions = data.positions || [];
  state.closedTrades = data.closedTrades || [];
  writeLocalJson(LS_POSITIONS, state.positions);
  el('settle-modal').style.display = 'none';
  state.settlingPosition = null;
  renderButler();
  renderClosedTradesHistory();
  evaluateCircuitBreakerClient();
  if (state.selectedStock) selectStock(state.selectedStock);
}

async function deletePositionWithoutRecord() {
  const pos = state.settlingPosition;
  if (!pos) return;
  const res = await apiFetch('/api/positions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'remove', id: pos.id, code: pos.code })
  });
  const data = await res.json();
  if (!res.ok) return;
  state.positions = data.positions || [];
  writeLocalJson(LS_POSITIONS, state.positions);
  el('settle-modal').style.display = 'none';
  state.settlingPosition = null;
  renderButler();
  if (state.selectedStock) selectStock(state.selectedStock);
}

function updateStarButton() {
  const btn = el('btn-star');
  if (!state.selectedCode) return;
  const starred = state.watchlist.includes(state.selectedCode);
  btn.textContent = starred ? '⭐ 已收藏' : '☆ 收藏自選';
  btn.className = starred ? 'btn btn-primary' : 'btn';
}

async function toggleWatchlist() {
  if (!state.selectedCode) return;
  const code = state.selectedCode;
  const next = state.watchlist.includes(code)
    ? state.watchlist.filter(c => c !== code)
    : [code, ...state.watchlist];

  const res = await apiFetch('/api/watchlist', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ watchlist: next })
  });
  if (!res.ok) return;
  state.watchlist = next;
  writeLocalJson(LS_WATCHLIST, state.watchlist);
  updateStarButton();
  renderList();
}

// =====================================================================
// 【規格 13】📰 時事新聞與官方重訊趨勢專區（深色合併卡片 ＋ 無遮擋 K 線詳情）
// =====================================================================
async function loadNewsTrends(forceRefresh = false) {
  const grid = el('news-cards-grid');
  const btn = el('btn-news-sync');
  const metaEl = el('news-status-meta');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ 同步重訊＆新聞中...';
  }
  if (!state.newsLoaded && grid) {
    grid.innerHTML = `<div style="padding:28px; text-align:center; color:var(--muted);">正在從證交所／櫃買中心官方重訊與公開財經 RSS 彙整近 14 日趨勢卡片...</div>`;
  }

  try {
    const res = forceRefresh
      ? await apiFetch('/api/news/refresh', { method: 'POST' })
      : await apiFetch('/api/news');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '載入新聞失敗');

    state.newsLoaded = true;
    state.newsCards = data.cards || [];
    state.newsMeta = data;
    if (data.twQuickMap) {
      state.twNewsQuickMap = data.twQuickMap;
      renderButler();
      renderList();
    }

    if (metaEl) {
      const dtStr = data.updatedAt ? new Date(data.updatedAt).toLocaleString('zh-TW') : '--';
      metaEl.textContent = `最後更新：${dtStr} ｜ 已合併 ${state.newsCards.length} 檔台美股焦點標的（官方重訊 ${data.mopsCount || 0} 則・財經媒體命中 ${data.rssMatchedCount || 0} 則）`;
    }
    populateSectorDropdowns();
    renderNewsCards();
  } catch (err) {
    if (grid) {
      grid.innerHTML = `<div style="padding:24px; color:#fca5a5;">載入時事新聞失敗：${escapeHtml(err.message)}</div>`;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 立即同步最新重訊＆新聞';
    }
  }
}

function renderNewsCards() {
  const grid = el('news-cards-grid');
  if (!grid) return;

  let list = [...(state.newsCards || [])];
  if (state.newsFilterMarket !== 'ALL') {
    list = list.filter(c => c.market === state.newsFilterMarket);
  }
  if (state.newsFilterEvent !== 'ALL') {
    list = list.filter(c => c.newsItems?.some(n => n.eventType === state.newsFilterEvent));
  }
  if (state.newsFilterSector !== 'ALL') {
    list = list.filter(c => (c.allSectors || [c.sector]).includes(state.newsFilterSector));
  }

  if (state.newsSortBy === 'heat') {
    list.sort((a, b) => (b.count7d - a.count7d) || (b.latestPubMs - a.latestPubMs));
  } else if (state.newsSortBy === 'return_desc') {
    list.sort((a, b) => (Number(b.topicReturnPct) || 0) - (Number(a.topicReturnPct) || 0));
  } else if (state.newsSortBy === 'return_asc') {
    list.sort((a, b) => (Number(a.topicReturnPct) || 0) - (Number(b.topicReturnPct) || 0));
  } else {
    list.sort((a, b) => b.latestPubMs - a.latestPubMs);
  }

  if (list.length === 0) {
    grid.innerHTML = `<div style="padding:28px; text-align:center; color:var(--muted); grid-column:1/-1;">目前沒有符合篩選條件的新聞／重訊卡片。</div>`;
    return;
  }

  grid.innerHTML = list.map(c => {
    const ret = Number(c.topicReturnPct) || 0;
    const retCls = ret > 0 ? 'up' : ret < 0 ? 'down' : 'flat';
    const retSign = ret > 0 ? '▲ +' : ret < 0 ? '▼ ' : '';
    const latestHeadline = c.newsItems?.[0]?.title || '';

    const eventBadges = [];
    if (c.hasMine) {
      eventBadges.push(`<span class="badge badge-mine">🚨 籌碼／營運地雷</span>`);
    }
    if (c.bullTrapWarning) {
      eventBadges.push(`<span class="badge badge-bulltrap">${escapeHtml(c.bullTrapLabel)}</span>`);
    }
    if (!c.hasMine && c.primaryEventLabel) {
      const evStyle = c.primaryEventType === 'earnings'
        ? 'background:rgba(239,68,68,0.18); color:#fca5a5; border:1px solid rgba(239,68,68,0.45);'
        : c.primaryEventType === 'catalyst'
          ? 'background:rgba(59,130,246,0.18); color:#93c5fd; border:1px solid rgba(59,130,246,0.45);'
          : 'background:rgba(148,163,184,0.15); color:#cbd5e1;';
      eventBadges.push(`<span class="badge" style="${evStyle}">${escapeHtml(c.primaryEventLabel)}</span>`);
    }

    return `
      <article class="news-card ${c.hasMine ? 'has-mine' : ''}" data-news-key="${escapeHtml(c.key)}">
        <div class="nc-top">
          <div class="nc-name">${escapeHtml(c.name)}</div>
          <div class="nc-right-meta">
            <span class="news-code-badge">${escapeHtml(c.symbol)} <small style="color:#93c5fd;">${escapeHtml(c.market)}</small></span>
            <span class="badge badge-sector">${escapeHtml(c.sector || '一般')}</span>
          </div>
        </div>

        <div class="badges" style="margin-top:0;">
          ${eventBadges.join('')}
        </div>

        <div class="nc-mid">
          <span class="nc-heat">近 7 日 <b>${c.count7d}</b> 則報導 ｜ 最新 <b>${escapeHtml(c.latestMMDD)}</b></span>
          <span class="nc-topic-ret ${retCls}">話題至今 ${retSign}${ret.toFixed(2)}%</span>
        </div>

        <div class="nc-headline">${escapeHtml(latestHeadline)}</div>
      </article>
    `;
  }).join('');

  grid.querySelectorAll('.news-card').forEach(cardEl => {
    cardEl.addEventListener('click', () => {
      const key = cardEl.getAttribute('data-news-key');
      const found = state.newsCards.find(x => x.key === key);
      if (found) openNewsDetailModal(found);
    });
  });
}

function openNewsDetailModal(card) {
  state.activeNewsCard = card;
  const modal = el('news-detail-modal');
  if (!modal) return;

  el('nm-title').textContent = card.name;
  el('nm-code-tag').textContent = `${card.symbol} · ${card.market}`;
  el('nm-sector-tag').textContent = card.sector || '一般';
  const curUnit = card.market === 'US' ? 'USD' : '元';
  const chgPct = Number(card.changePct) || 0;
  el('nm-sub').innerHTML =
    `最新收盤：<b>${card.close ?? '--'} ${curUnit}</b> (<span class="${chgPct > 0 ? 'up' : chgPct < 0 ? 'down' : 'flat'}">${chgPct > 0 ? '+' : ''}${chgPct.toFixed(2)}%</span>) ｜ ` +
    `話題起點日：<b>${escapeHtml(card.topicBaseDate || '--')}</b>（基準價 ${card.topicBasePrice ?? '--'} ➔ 話題至今 <b class="${card.topicReturnPct > 0 ? 'up' : card.topicReturnPct < 0 ? 'down' : 'flat'}">${card.topicReturnPct > 0 ? '+' : ''}${Number(card.topicReturnPct || 0).toFixed(2)}%</b>）`;

  modal.style.display = 'flex';

  // 1. 繪製上半部純淨日 K 線（5/20/60MA + 成交量 + R1/R2 紅虛線 + S1/S2 綠虛線，零覆蓋遮擋）
  const k = card.kline;
  drawInteractiveKlineSvg({
    svgEl: el('news-kline-svg'),
    readoutEl: el('nm-hover-readout'),
    fullBars: k?.bars || [],
    zoomDays: 60,
    tall: false,
    isMid: false,
    showExtraMA: true,
    structure: k?.structure || card.structure || null,
    markers: [],
    volUnitLabel: card.market === 'US' ? '量(千股)' : '量(張)',
    currencyLabel: curUnit
  });

  // 2. 下半部技術位階與壓力支撐摘要列（嚴格置於 K 線圖正下方）
  const st = k?.structure || card.structure;
  const summaryEl = el('nm-tech-summary');
  if (summaryEl) {
    const bullTrapHtml = card.bullTrapWarning
      ? `<div style="background:rgba(245,158,11,0.22); border:1px solid #f59e0b; color:#fef08a; padding:7px 10px; border-radius:7px; font-weight:800;">${escapeHtml(card.bullTrapLabel)}（距離前低停損 ${k?.stopRiskPct ?? '--'}% ／ 距離最近前高壓力空間 ${st?.resistanceRoomPct ?? '--'}%）</div>`
      : '';
    const mineHtml = card.hasMine
      ? `<div class="sc-top-alert" style="margin-bottom:0; font-size:0.82rem; padding:7px 10px;">🚨 觸發籌碼／營運地雷關鍵字，請優先檢視下方重訊與新聞內容，避開潛在風險！</div>`
      : '';

    const maStatus = k?.ma20
      ? (k.close > k.ma20
        ? (k.ma20Rising ? `站穩上揚 20MA (${k.ma20})` : `站上 20MA (${k.ma20}) 但均線走平/下彎`)
        : `跌破 20MA (${k.ma20}) 偏弱`)
      : '資料計算中';

    summaryEl.innerHTML = `
      ${mineHtml}
      ${bullTrapHtml}
      <div class="sf-grid">
        <div class="sf-item">
          <div class="sf-label">目前收盤價 ／ 均線狀態</div>
          <div class="sf-val">${card.close ?? '--'} ${curUnit}</div>
          <div style="font-size:0.73rem; color:var(--muted);">${escapeHtml(maStatus)}</div>
        </div>
        <div class="sf-item">
          <div class="sf-label">距離 R1 短壓 ／ S1 短撐</div>
          <div class="sf-val">R1 ${st?.r1 ?? '--'} ／ S1 ${st?.s1 ?? '--'}</div>
          <div style="font-size:0.73rem; color:${st?.nearResistanceWarning ? '#fca5a5' : 'var(--muted)'};">
            距最近壓力空間：${st?.resistanceRoomPct !== null && st?.resistanceRoomPct !== undefined ? st.resistanceRoomPct.toFixed(1) + '%' : '創60日新高'} ｜ 距S1支撐：${st?.supportDistS1Pct ?? '--'}%
          </div>
        </div>
        <div class="sf-item">
          <div class="sf-label">波段 R2 大壓 ／ S2 強撐</div>
          <div class="sf-val">R2 ${st?.r2 ?? '--'} ／ S2 ${st?.s2 ?? '--'}</div>
          <div style="font-size:0.73rem; color:var(--muted);">前低停損風險距離：${k?.stopRiskPct ?? '--'}%</div>
        </div>
        <div class="sf-item">
          <div class="sf-label">KD ／ MACD 日K動能</div>
          <div class="sf-val">K ${k?.kdK ?? '--'} / D ${k?.kdD ?? '--'}</div>
          <div style="font-size:0.73rem; color:var(--muted);">MACD柱：${k?.prevMacdOsc ?? '--'} ➔ ${k?.macdOsc ?? '--'}</div>
        </div>
      </div>
    `;
  }

  // 3. 近 14 日完整新聞與官方重訊時間軸
  const timelineEl = el('nm-timeline-list');
  if (timelineEl) {
    timelineEl.innerHTML = (card.newsItems || []).map(n => {
      const srcBadgeStyle = n.isOfficialMops
        ? 'background:rgba(168,85,247,0.24); color:#e9d5ff; border:1px solid #a855f7;'
        : 'background:rgba(51,65,85,0.8); color:#cbd5e1;';
      const evBadgeCls = n.eventType === 'mine' ? 'badge-mine' : '';
      return `
        <div class="nm-timeline-item">
          <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:0.75rem;">
            <span style="color:#94a3b8; font-variant-numeric:tabular-nums;">${escapeHtml(n.date)}</span>
            <span class="badge" style="${srcBadgeStyle}">${escapeHtml(n.source)}</span>
            <span class="badge ${evBadgeCls}">${escapeHtml(n.eventLabel)}</span>
          </div>
          <a href="${escapeHtml(n.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(n.title)} ↗</a>
        </div>
      `;
    }).join('');
  }
}

function switchMainView(view) {
  state.mainView = view === 'news' ? 'news' : 'screener';
  document.querySelectorAll('.main-nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-main-view') === state.mainView);
  });
  el('view-screener').style.display = state.mainView === 'screener' ? 'block' : 'none';
  el('view-news').style.display = state.mainView === 'news' ? 'block' : 'none';

  if (state.mainView === 'news' && !state.newsLoaded) {
    loadNewsTrends(false);
  }
}

function setupSearch() {
  const input = el('search-input');
  const dropdown = el('search-dropdown');

  input.addEventListener('input', () => {
    const q = input.value.trim().toUpperCase();
    if (!q) {
      dropdown.style.display = 'none';
      return;
    }
    const matches = state.searchIndex
      .filter(item => item.code.includes(q) || item.name.toUpperCase().includes(q))
      .slice(0, 12);

    if (matches.length === 0) {
      dropdown.innerHTML = `<div class="search-item" style="color:var(--muted);">找不到符合「${escapeHtml(q)}」的台股代號或名稱</div>`;
      dropdown.style.display = 'block';
      return;
    }

    dropdown.innerHTML = matches.map(m => `
      <div class="search-item" data-code="${escapeHtml(m.code)}">
        <span><b>${escapeHtml(m.code)}</b> ${escapeHtml(m.name)} ${m.isRestricted ? '<b style="color:#fca5a5;">[處置/全額]</b>' : ''}</span>
        <span style="font-size:0.75rem; color:var(--muted);">${marketName(m.market)} · ${escapeHtml(m.sector || m.industry)}</span>
      </div>
    `).join('');
    dropdown.style.display = 'block';

    dropdown.querySelectorAll('.search-item[data-code]').forEach(row => {
      row.addEventListener('click', () => {
        const code = row.getAttribute('data-code');
        dropdown.style.display = 'none';
        input.value = '';
        selectStockByCode(code);
      });
    });
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const q = input.value.trim().toUpperCase();
      if (!q) return;
      const exact = state.searchIndex.find(m => m.code === q || m.name.toUpperCase() === q)
        || state.searchIndex.find(m => m.code.includes(q) || m.name.toUpperCase().includes(q));
      if (exact) {
        dropdown.style.display = 'none';
        input.value = '';
        selectStockByCode(exact.code);
      }
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) {
      dropdown.style.display = 'none';
    }
  });
}

async function initAuthAndBoot() {
  try {
    const res = await apiFetch('/api/auth/status');
    const auth = await res.json();
    state.pinRequired = Boolean(auth.pinRequired);
    if (auth.pinRequired && !auth.authenticated) {
      showPinOverlay('');
      return;
    }
    hidePinOverlay();
    loadScreener(false);
  } catch {
    loadScreener(false);
  }
}

function init() {
  // Restore localStorage inputs
  const savedRisk = localStorage.getItem(LS_RISK_PCT);
  const savedMaxPos = localStorage.getItem(LS_MAXPOS_PCT);
  const savedMonthLoss = localStorage.getItem(LS_MONTHLY_LOSS_PCT);
  const savedVolB = localStorage.getItem('tw_screener_vol_b_v2');
  const savedVolC = localStorage.getItem('tw_screener_vol_c_v2');
  if (savedRisk !== null && savedRisk !== '') el('top-risk-pct').value = savedRisk;
  if (savedMaxPos !== null && savedMaxPos !== '') el('top-max-pos-pct').value = savedMaxPos;
  if (savedMonthLoss !== null && savedMonthLoss !== '') el('top-monthly-loss-pct').value = savedMonthLoss;
  if (savedVolB) el('top-vol-breakout').value = savedVolB;
  if (savedVolC) el('top-vol-climax').value = savedVolC;

  // PIN Lock Form
  el('pin-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pinVal = (el('pin-input')?.value || '').trim();
    if (!pinVal) return;
    const res = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pinVal })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showPinOverlay(data.error || '通行密碼錯誤');
      return;
    }
    localStorage.setItem(LS_ACCESS_PIN, pinVal);
    hidePinOverlay();
    loadScreener(false);
  });

  el('btn-pin-logout')?.addEventListener('click', () => {
    localStorage.removeItem(LS_ACCESS_PIN);
    showPinOverlay('已鎖定，請重新輸入通行密碼');
  });

  // Circuit Breaker Dismiss Button
  el('btn-dismiss-cb')?.addEventListener('click', () => {
    const banner = el('circuit-breaker-banner');
    const key = banner?.getAttribute('data-cb-key') || '1';
    sessionStorage.setItem(LS_CB_DISMISSED, key);
    if (banner) banner.style.display = 'none';
  });

  // Main View Switcher
  document.querySelectorAll('.main-nav-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      switchMainView(btn.getAttribute('data-main-view'));
    });
  });

  // Budget Mode & Fee Mode Switches
  const syncBudgetAndFeeUI = () => {
    const isSingle = state.budgetMode !== 'account';
    document.querySelectorAll('.bmode-pill').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-bmode') === state.budgetMode);
    });
    document.querySelectorAll('.feemode-pill').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-feemode') === state.feeMode);
    });
    const lblAmt = el('lbl-budget-amt');
    const capInput = el('top-capital');
    const maxPosField = el('field-max-pos');
    if (lblAmt) lblAmt.textContent = isSingle ? '💵 本筆預計投入預算（元）' : '💰 總帳戶操作資金（元）';
    if (capInput) {
      capInput.placeholder = isSingle ? '例如 20000（不打折）' : '例如 100000（套用25%上限）';
      capInput.step = isSingle ? '1000' : '10000';
      const storedVal = localStorage.getItem(isSingle ? LS_BUDGET_SINGLE : LS_BUDGET_ACCOUNT);
      capInput.value = storedVal !== null ? storedVal : '';
    }
    if (maxPosField) maxPosField.style.display = isSingle ? 'none' : 'block';
    updateTopBarSummary();
  };

  document.querySelectorAll('.bmode-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextMode = btn.getAttribute('data-bmode') === 'account' ? 'account' : 'single';
      if (state.budgetMode === nextMode) return;
      state.budgetMode = nextMode;
      localStorage.setItem(LS_BUDGET_MODE, nextMode);
      syncBudgetAndFeeUI();
      recalcRisk();
      renderList();
    });
  });

  document.querySelectorAll('.feemode-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextFee = btn.getAttribute('data-feemode') === 'standard20' ? 'standard20' : 'discount1';
      if (state.feeMode === nextFee) return;
      state.feeMode = nextFee;
      localStorage.setItem(LS_FEE_MODE, nextFee);
      syncBudgetAndFeeUI();
      recalcRisk();
      renderButler();
      renderList();
    });
  });

  syncBudgetAndFeeUI();

  // Short vs Mid Horizon Switch
  const syncHorizonUI = () => {
    document.querySelectorAll('.horizon-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-horizon') === state.strategyHorizon);
    });
    const heading = el('list-heading');
    if (heading) {
      heading.textContent = state.strategyHorizon === 'mid'
        ? '🐢 中線大波段清單（守60日季線）'
        : '🏃 短波段清單（守20日月線）';
    }
    document.querySelectorAll('.zoom-pill[data-zoom]').forEach(btn => {
      const z = Number(btn.getAttribute('data-zoom'));
      btn.classList.toggle('active', z === state.chartZoomDays);
    });
  };

  document.querySelectorAll('.horizon-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextH = btn.getAttribute('data-horizon') === 'mid' ? 'mid' : 'short';
      if (state.strategyHorizon === nextH) return;
      state.strategyHorizon = nextH;
      localStorage.setItem('tw_screener_horizon', nextH);
      state.chartZoomDays = nextH === 'mid' ? 90 : (window.innerWidth < 680 ? 20 : 30);
      syncHorizonUI();
      renderList();
      if (state.selectedStock) selectStock(state.selectedStock);
    });
  });

  syncHorizonUI();

  document.querySelectorAll('#view-screener .tab-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#view-screener .tab-pill').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeTab = btn.getAttribute('data-tab');
      renderList();
    });
  });

  el('screener-sector-select')?.addEventListener('change', (e) => {
    state.selectedSector = e.target.value;
    renderList();
  });

  el('chk-fund')?.addEventListener('change', (e) => {
    state.onlyFundPass = e.target.checked;
    renderList();
  });

  const chkTrend60 = el('chk-trend60');
  if (chkTrend60) {
    chkTrend60.checked = state.onlyTrend60;
    chkTrend60.addEventListener('change', (e) => {
      state.onlyTrend60 = e.target.checked;
      localStorage.setItem(LS_ONLY_TREND60, state.onlyTrend60 ? '1' : '0');
      renderList();
    });
  }

  const chkSimpleMode = el('chk-simple-mode');
  if (chkSimpleMode) {
    chkSimpleMode.checked = state.simpleMode;
    chkSimpleMode.addEventListener('change', (e) => {
      state.simpleMode = e.target.checked;
      localStorage.setItem(LS_SIMPLE_MODE, state.simpleMode ? '1' : '0');
      renderList();
    });
  }

  el('chk-extra-ma')?.addEventListener('change', (e) => {
    state.showExtraMA = e.target.checked;
    if (state.selectedStock) renderKlineChart(state.selectedStock);
  });

  document.querySelectorAll('.zoom-pill[data-zoom]').forEach(btn => {
    const z = Number(btn.getAttribute('data-zoom'));
    btn.classList.toggle('active', z === state.chartZoomDays);
    btn.addEventListener('click', () => {
      document.querySelectorAll('.zoom-pill[data-zoom]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.chartZoomDays = z;
      if (state.selectedStock) renderKlineChart(state.selectedStock);
    });
  });

  el('btn-tall-chart')?.addEventListener('click', () => {
    state.tallChart = !state.tallChart;
    el('btn-tall-chart').classList.toggle('active', state.tallChart);
    el('btn-tall-chart').textContent = state.tallChart ? '🗕 恢復高度' : '⛶ 加高圖表';
    if (state.selectedStock) renderKlineChart(state.selectedStock);
  });

  window.addEventListener('resize', () => {
    if (state.selectedStock && state.mainView === 'screener') renderKlineChart(state.selectedStock);
    if (state.activeNewsCard && el('news-detail-modal')?.style.display !== 'none') openNewsDetailModal(state.activeNewsCard);
  });

  el('btn-star')?.addEventListener('click', toggleWatchlist);
  el('btn-refresh')?.addEventListener('click', () => {
    if (state.mainView === 'news') loadNewsTrends(true);
    else loadScreener(true);
  });

  el('btn-line-push')?.addEventListener('click', async () => {
    const btn = el('btn-line-push');
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ 傳送至 LINE 中...';
    try {
      const effSingleBudget = getActiveSingleBudgetEquiv();
      const res = await apiFetch('/api/line/test-push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          positions: state.positions,
          singleBudget: effSingleBudget
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '傳送失敗');
      btn.textContent = '✅ 已傳送到 LINE！';
      setTimeout(() => { btn.textContent = origText; }, 3000);
    } catch (err) {
      alert(`📲 LINE 傳送提示：\n${err.message}`);
      btn.textContent = origText;
    } finally {
      btn.disabled = false;
    }
  });

  // Sim / Real Holding Drawer
  el('btn-open-sim')?.addEventListener('click', () => {
    const drawer = el('sim-drawer');
    if (drawer.classList.contains('open')) drawer.classList.remove('open');
    else openSimDrawer();
  });
  el('btn-cancel-sim')?.addEventListener('click', () => el('sim-drawer').classList.remove('open'));
  el('btn-save-sim')?.addEventListener('click', saveSimPosition);
  ['sim-type-paper', 'sim-type-real'].forEach(id => {
    el(id)?.addEventListener('change', () => checkRealConcentrationWarning(state.selectedStock));
  });
  el('sim-horizon')?.addEventListener('change', () => {
    const s = state.selectedStock;
    if (!s || !s.kline) return;
    const tlMode = getTrafficLight(s, el('sim-horizon').value);
    if (tlMode.stopPrice) el('sim-stop').value = roundToTaiwanTick(tlMode.stopPrice, 'floor');
    if (tlMode.targetPrice) el('sim-target').value = roundToTaiwanTick(tlMode.targetPrice, 'nearest');
  });
  el('btn-remove-pos')?.addEventListener('click', () => {
    if (state.selectedCode) openSettleModal(null, state.selectedCode);
  });

  // Settle Modal Events
  el('settle-sell-price')?.addEventListener('input', updateSettlePreview);
  el('btn-settle-cancel')?.addEventListener('click', () => { el('settle-modal').style.display = 'none'; });
  el('btn-settle-confirm')?.addEventListener('click', confirmSettlePosition);
  el('btn-settle-delete-only')?.addEventListener('click', deletePositionWithoutRecord);

  // Top & Calculator Inputs
  ['top-capital', 'top-risk-pct', 'top-max-pos-pct', 'top-monthly-loss-pct'].forEach(id => {
    el(id)?.addEventListener('input', () => {
      recalcRisk();
      renderList();
    });
  });

  ['top-vol-breakout', 'top-vol-climax'].forEach(id => {
    el(id)?.addEventListener('input', () => {
      localStorage.setItem('tw_screener_vol_b_v2', el('top-vol-breakout').value);
      localStorage.setItem('tw_screener_vol_c_v2', el('top-vol-climax').value);
      renderList();
    });
  });

  ['c-entry', 'c-stop'].forEach(id => {
    el(id)?.addEventListener('input', recalcRisk);
  });

  // News Section Controls
  el('btn-news-sync')?.addEventListener('click', () => loadNewsTrends(true));
  document.querySelectorAll('#news-market-pills .tab-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#news-market-pills .tab-pill').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.newsFilterMarket = btn.getAttribute('data-nmarket');
      renderNewsCards();
    });
  });
  document.querySelectorAll('#news-event-pills .tab-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#news-event-pills .tab-pill').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.newsFilterEvent = btn.getAttribute('data-nevent');
      renderNewsCards();
    });
  });
  el('news-sector-select')?.addEventListener('change', (e) => {
    state.newsFilterSector = e.target.value;
    renderNewsCards();
  });
  el('news-sort-select')?.addEventListener('change', (e) => {
    state.newsSortBy = e.target.value;
    renderNewsCards();
  });
  el('btn-close-news-modal')?.addEventListener('click', () => {
    el('news-detail-modal').style.display = 'none';
  });
  el('news-detail-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'news-detail-modal') el('news-detail-modal').style.display = 'none';
  });

  setupSearch();
  initAuthAndBoot();
}

init();
