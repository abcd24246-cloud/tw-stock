const savedHorizon = localStorage.getItem('tw_screener_horizon') === 'mid' ? 'mid' : 'short';
const savedBudgetMode = localStorage.getItem('tw_screener_budget_mode_v1') === 'account' ? 'account' : 'single';
const state = {
  stocks: [],
  watchlist: [],
  positions: [],
  searchIndex: [],
  marketWeather: null,
  strategyHorizon: savedHorizon, // 'short' (20MA, 2~6w) | 'mid' (60MA, 2~6m)
  budgetMode: savedBudgetMode,   // 'single' (模式A：指定單筆預算，預設) | 'account' (模式B：總帳戶資金分配)
  activeTab: 'sop_buy',
  onlyFundPass: true,
  showExtraMA: false,
  chartZoomDays: savedHorizon === 'mid' ? 90 : (window.innerWidth < 680 ? 20 : 30),
  tallChart: false,
  selectedCode: null,
  selectedStock: null,
  lastSuggestedShares: 100
};

const el = (id) => document.getElementById(id);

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

function marketName(m) {
  return m === 'TPEX' ? '上櫃' : '上市';
}

const LS_WATCHLIST = 'tw_screener_watchlist_v1';
const LS_POSITIONS = 'tw_screener_positions_v1';
const LS_BUDGET_MODE = 'tw_screener_budget_mode_v1';
const LS_BUDGET_SINGLE = 'tw_screener_single_amt_v1';
const LS_BUDGET_ACCOUNT = 'tw_screener_account_amt_v1';
const LS_RISK_PCT = 'tw_screener_risk_pct_v3';
const LS_MAXPOS_PCT = 'tw_screener_maxpos_pct_v3';

// 【模組 2-6：動態讀取頂端量能參數並執行 MV5 > 500張、1.2x 起漲量、3.0x 爆量出貨排除／低檔爆量警示】
function getVolParams() {
  const volBreakoutMult = Math.max(0.5, Number(el('top-vol-breakout')?.value) || 1.2);
  const volClimaxMult = Math.max(1.5, Number(el('top-vol-climax')?.value) || 3.0);
  return { volBreakoutMult, volClimaxMult };
}

function evaluateDynamicVolume(s) {
  const k = s?.kline;
  if (!k) return { liquidityPass: false, climaxExcluded: false, climaxWarning: false, volBreakoutPass: false };
  const { volBreakoutMult, volClimaxMult } = getVolParams();
  const mv5 = k.mv5 ?? k.volumeLots ?? 0;
  const liquidityPass = mv5 > 500;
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

  return { liquidityPass, climaxExcluded, climaxWarning, volBreakoutPass, mv5 };
}

// 【模組 4-3：建議買進股數計算器（支援模式A指定單筆預算 & 模式B總帳戶分配；空值/0不強迫套用預設本金）】
function computePositionSize(close, stopPrice) {
  const mode = state.budgetMode === 'account' ? 'account' : 'single';
  const rawCapStr = (el('top-capital')?.value ?? '').trim();
  const amount = rawCapStr === '' ? 0 : Number(rawCapStr);
  const riskPct = Math.max(0.1, Number(el('top-risk-pct')?.value) || 1.5);
  const maxPosPct = Math.max(1, Number(el('top-max-pos-pct')?.value) || 25);

  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      valid: false,
      emptyBudget: true,
      mode,
      lotsText: '請於上方輸入預計投入金額',
      shares: 0,
      lots: 0,
      odd: 0,
      investAmt: 0,
      estLossAmt: 0,
      perShareRisk: 0,
      minFeeApplied: false,
      amount: 0,
      maxLossBudget: 0,
      maxPosBudget: 0
    };
  }

  const maxPosBudget = mode === 'single' ? amount : (amount * (maxPosPct / 100));
  const maxLossBudget = mode === 'single' ? (amount * 4 * (riskPct / 100)) : (amount * (riskPct / 100));
  const priceDiff = close - stopPrice;

  if (!close || close <= 0 || !stopPrice || stopPrice <= 0 || priceDiff <= 0) {
    return {
      valid: false,
      emptyBudget: false,
      mode,
      lotsText: '無效停損',
      shares: 0,
      lots: 0,
      odd: 0,
      investAmt: 0,
      estLossAmt: 0,
      perShareRisk: 0,
      minFeeApplied: false,
      amount,
      maxLossBudget,
      maxPosBudget
    };
  }

  // 同時滿足 (A) 0.6% 比例稅費上限 與 (B) 最低 40 元來回手續費緩衝上限
  const sharesByPctFee = Math.floor(maxLossBudget / (priceDiff + close * 0.006));
  const sharesByMinFee = maxLossBudget > 40 ? Math.floor((maxLossBudget - 40) / priceDiff) : 0;
  const sharesByRisk = Math.max(0, Math.min(sharesByPctFee, sharesByMinFee));
  const sharesByCap = Math.floor(maxPosBudget / close);

  const shares = Math.max(0, Math.min(sharesByRisk, sharesByCap));
  const lots = Math.floor(shares / 1000);
  const odd = shares % 1000;

  const rawPctFee = close * shares * 0.006;
  const totalFee = shares > 0 ? Math.max(rawPctFee, 40) : 0;
  const minFeeApplied = shares > 0 && rawPctFee < 40;
  const feePerShare = shares > 0 ? (totalFee / shares) : Math.max(close * 0.006, 40);
  const perShareRisk = priceDiff + feePerShare;

  const investAmt = Math.round(shares * close);
  const estLossAmt = shares > 0 ? Math.round(shares * perShareRisk) : 0;

  let lotsText = '0 股 (預算不足)';
  if (shares > 0) {
    if (lots === 0) {
      lotsText = `${odd} 股`;
    } else if (odd === 0) {
      lotsText = `${lots} 張`;
    } else {
      lotsText = `${lots} 張 ${odd} 股`;
    }
  }

  return {
    valid: true,
    emptyBudget: false,
    mode,
    shares,
    lots,
    odd,
    lotsText,
    investAmt,
    estLossAmt,
    perShareRisk,
    totalFee,
    minFeeApplied,
    cappedByPos: sharesByCap < sharesByRisk,
    amount,
    riskPct,
    maxPosPct,
    maxLossBudget,
    maxPosBudget
  };
}

function saveBudgetInputsToStorage() {
  const mode = state.budgetMode === 'account' ? 'account' : 'single';
  const rawCapStr = (el('top-capital')?.value ?? '').trim();
  const rawRiskStr = (el('top-risk-pct')?.value ?? '').trim();
  const rawMaxPosStr = (el('top-max-pos-pct')?.value ?? '').trim();

  localStorage.setItem(LS_BUDGET_MODE, mode);
  localStorage.setItem(mode === 'single' ? LS_BUDGET_SINGLE : LS_BUDGET_ACCOUNT, rawCapStr);
  if (rawRiskStr !== '') localStorage.setItem(LS_RISK_PCT, rawRiskStr);
  if (rawMaxPosStr !== '') localStorage.setItem(LS_MAXPOS_PCT, rawMaxPosStr);
}

function updateTopBarSummary() {
  const mode = state.budgetMode === 'account' ? 'account' : 'single';
  const rawCapStr = (el('top-capital')?.value ?? '').trim();
  const amount = rawCapStr === '' ? 0 : Number(rawCapStr);
  const riskPct = Math.max(0.1, Number(el('top-risk-pct')?.value) || 1.5);
  const maxPosPct = Math.max(1, Number(el('top-max-pos-pct')?.value) || 25);
  const sumEl = el('pcb-summary');
  if (!sumEl) return;

  if (!Number.isFinite(amount) || amount <= 0) {
    sumEl.textContent = mode === 'single'
      ? '💡 請於下方輸入「本筆預計投入預算」（自動記憶於瀏覽器，下次開啟免重填）'
      : '💡 請於下方輸入「總帳戶操作資金」（自動記憶於瀏覽器，下次開啟免重填）';
    sumEl.style.color = '#fde047';
    return;
  }

  sumEl.style.color = '#93c5fd';
  if (mode === 'single') {
    const lossCap = Math.round(amount * 4 * (riskPct / 100));
    sumEl.textContent = `本筆投入上限：${fmtInt(amount)} 元（不乘25%打折）｜ 本筆停損風控上限：${fmtInt(lossCap)} 元（依 ${riskPct}% 風控折算本筆 ${(riskPct * 4).toFixed(1)}%）`;
  } else {
    const posCap = Math.round(amount * (maxPosPct / 100));
    const lossCap = Math.round(amount * (riskPct / 100));
    sumEl.textContent = `單檔最高資金上限：${fmtInt(posCap)} 元（${maxPosPct}%）｜ 單筆最大可承受虧損：${fmtInt(lossCap)} 元（${riskPct}%）`;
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

// Client-side Trailing Stop evaluator (支援 🏃短波段 與 🐢中線大波段 兩種寬度)
function evaluatePositionClient(p, s) {
  const isMid = p.horizon === 'mid';
  const cur = s?.kline?.close ?? p.buyPrice;
  const ma20 = s?.kline?.ma20 ?? null;
  const ma60 = s?.kline?.ma60 ?? null;
  const guideMa = isMid ? (ma60 ?? ma20) : ma20;
  const bars = s?.kline?.bars || [];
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

  let trailingMode = 'none'; // 'none' | 'breakeven' | 'trailing'
  let effectiveStop = baseStop;

  const trailTriggerPct = isMid ? 22 : 15;
  const breakEvenTriggerPct = isMid ? 12 : 8;
  const pullRatio = isMid ? 0.89 : 0.93;
  const lockRatio = isMid ? 0.50 : 0.55;

  if (peakGainPct >= trailTriggerPct) {
    const pullStop = +(peakPrice * pullRatio).toFixed(2);
    const lockStop = +(buyPrice + (peakPrice - buyPrice) * lockRatio).toFixed(2);
    const maFloor = (isMid && ma60) ? +(ma60 * 0.98).toFixed(2) : 0;
    const raised = Math.max(baseStop, pullStop, lockStop, maFloor <= cur ? maFloor : 0);
    if (raised > baseStop) {
      trailingMode = 'trailing';
      effectiveStop = raised;
    }
  } else if (peakGainPct >= breakEvenTriggerPct) {
    const breakevenPlus = +(buyPrice * (isMid ? 1.018 : 1.012)).toFixed(2);
    if (breakevenPlus > baseStop) {
      trailingMode = 'breakeven';
      effectiveStop = breakevenPlus;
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
    baseStop,
    effectiveStop,
    targetPrice,
    trailingMode,
    alertType
  };
}

function renderDateGuard(latestPriceDate, latestInstDate) {
  const pEl = el('dg-price-date');
  const iEl = el('dg-inst-date');
  const hintEl = el('dg-sync-hint');
  if (pEl) pEl.textContent = latestPriceDate || '--';
  if (iEl) iEl.textContent = latestInstDate || '--';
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
    priceEl.innerHTML = `${fmtNum(idxData.close, digits)} <span class="${cls}" style="font-size:0.86rem;">(${sign}${fmtNum(idxData.change, 2)} / ${(idxData.changePct || 0).toFixed(2)}%)</span>`;
  } else {
    priceEl.textContent = '--';
  }

  const slopeVal = idxData.ma60Slope ?? 0;
  const slopeStr = `${slopeVal > 0 ? '+' : ''}${fmtNum(slopeVal, 2)}`;
  const slopeCol = slopeVal > 0 ? '#fca5a5' : slopeVal < 0 ? '#86efac' : '#cbd5e1';
  metaEl.innerHTML = `20MA <b>${fmtNum(idxData.ma20, digits)}</b> ｜ 60MA <b>${fmtNum(idxData.ma60, digits)}</b> ｜ 60MA斜率 <b style="color:${slopeCol}">${slopeStr}</b><br>📌 防誤判狀態：<b>${idxData.streakText || '--'}</b>`;
}

function renderWeatherBanner() {
  const w = state.marketWeather;
  if (!w) return;

  renderSingleIndexCard('taiex', w.taiex, 2);
  renderSingleIndexCard('otc', w.otc, 2);

  const pullBanner = el('tsmc-pull-banner');
  if (pullBanner) {
    pullBanner.style.display = w.tsmcPullAlert ? 'block' : 'none';
  }
}

// Compute traffic-light classification for any stock in plain beginner terms (supports both 'short' 20MA and 'mid' 60MA)
function getTrafficLight(s, horizon = state.strategyHorizon) {
  const k = s.kline;
  const isMid = horizon === 'mid';
  const refMa = isMid ? k?.ma60 : k?.ma20;

  if (!k || refMa === null || refMa === undefined) {
    return {
      color: 'yellow',
      badge: '🟡 資料不足先觀望',
      headline: isMid ? '🟡 黃燈：上市未滿一季，尚無 60 日生命線資料' : '🟡 黃燈：剛上市資料不足，先觀望不買',
      reason: '這檔股票交易天數還不夠畫出防守均線，新手先跳過看別檔。'
    };
  }

  if (isMid) {
    const midSig = k.midSignalType;
    const isETF = /^00/.test(s.code);
    const fundOk = isETF || s.fundamentalPass;
    const stopPrice = k.midStopLoss || +(refMa * 0.975).toFixed(2);
    const riskGap = Math.max(k.close - stopPrice, k.close * 0.05);
    const targetPrice = +(k.close + riskGap * 2.5).toFixed(2);
    const buyZoneLow = refMa;
    const buyZoneHigh = +(refMa * 1.07).toFixed(2);
    const stormWarn = state.marketWeather?.status === 'storm'
      ? ' ⚠️（目前大盤颳颱風，中線布局建議分 2～3 批慢慢買，不要一次買滿！）'
      : '';

    if (midSig === 'below') {
      return {
        color: 'red',
        badge: '🔴 破生命線不買(中線走弱)',
        headline: '🔴 中線紅燈：跌破 60 日紫色生命線！（中期走弱別碰）',
        reason: `股價（${fmtNum(k.close)} 元）已跌到紫色 60 日生命線（${fmtNum(refMa)} 元）下方，代表過去三個月買進的人平均都套牢，中線波段絕不逆勢接刀！`,
        p1Label: '🚫 空手可以買嗎？',
        p1Val: '中線不買！',
        p1Sub: `等重新站回生命線 ${fmtNum(refMa)} 元之上再觀察`,
        p2Label: '🚨 手上抱中線怎麼辦？',
        p2Val: `破線該下車（現價 ${fmtNum(k.close)}）`,
        p2Sub: `已跌破紫色生命線 ${fmtNum(refMa)} 元大防守區`,
        p3Label: '👀 中線重新轉強條件',
        p3Val: `站回 ${fmtNum(refMa)} 元`,
        p3Sub: '沒站回生命線前先保留現金',
        stopPrice,
        targetPrice
      };
    }

    if ((midSig === 'buy_a' || midSig === 'buy_b') && fundOk) {
      const isPower = Boolean(s.midPowerGreen);
      const growthNote = !isETF && s.revYoY !== null ? `、營收比去年成長 +${s.revYoY.toFixed(1)}%` : '';
      return {
        color: 'green',
        badge: isPower ? '⭐ 強力中線綠燈(業績＋生命線)' : '🐢 中線綠燈(靠近生命線)',
        headline: isPower
          ? '⭐ 強力中線綠燈：靠近 60 日生命線 ＋ 業績成長！（適合抱 2～6 個月）'
          : '🐢 中線綠燈：站穩 60 日紫色生命線買點區！（不用天天盯盤）',
        reason: `股價（${fmtNum(k.close)} 元）穩守在紫色 60 日生命線（${fmtNum(refMa)} 元）上方不遠處${growthNote}！買在這裡離中線大底很近，中間就算小跌幾天也不用怕被洗掉。${stormWarn}`,
        p1Label: '📥 中線建議買進區（抱 2～6 個月）',
        p1Val: `${fmtNum(k.close)} 元 附近`,
        p1Sub: `中線理想布局區：${fmtNum(buyZoneLow)} ～ ${fmtNum(buyZoneHigh)} 元`,
        p2Label: '🛑 跌破幾元認賠？（60日生命線防守）',
        p2Val: `跌破 ${fmtNum(stopPrice)} 元 才賣`,
        p2Sub: '沒破生命線前，幾天小震盪都不用理它！',
        p3Label: '🎯 中線大波段收割目標',
        p3Val: `波段目標 ${fmtNum(targetPrice)} 元`,
        p3Sub: '賺超 12%~22% 管家會自動啟動「中線寬版移動停利」！',
        stopPrice,
        targetPrice
      };
    }

    if (!fundOk && (midSig === 'buy_a' || midSig === 'buy_b')) {
      return {
        color: 'yellow',
        badge: '🟡 業績偏弱中線先跳過',
        headline: '🟡 中線黃燈：雖然站在季線上，但公司近期營收/獲利衰退，不適合抱長！',
        reason: `抱 2～6 個月的中線最重視公司業績！這檔目前營收衰退或虧損，建議換挑有賺錢的「⭐ 強力中線綠燈」更安心。`,
        p1Label: '⏳ 中線建議',
        p1Val: '換挑業績成長股',
        p1Sub: '中線只抱基本面健康的好公司',
        p2Label: '🛑 若已持有・生命線防守',
        p2Val: `跌破 ${fmtNum(stopPrice)} 元 賣`,
        p2Sub: '跌破 60 日線下方務必出場',
        p3Label: '🎯 若已持有・反彈參考',
        p3Val: `約 ${fmtNum(targetPrice)} 元`,
        p3Sub: '有賺可先分批落袋',
        stopPrice,
        targetPrice
      };
    }

    const isFar = midSig === 'overheated';
    return {
      color: 'yellow',
      badge: isFar ? '🟡 離季線太遠(有貨續抱)' : '🟡 中線順風抱牢(等回測買)',
      headline: isFar
        ? '🟡 中線黃燈：已經離季線很遠囉！（空手等回測再買 ／ 有貨繼續抱大波段）'
        : '🟡 中線黃燈：中線多頭順風車行進中！（有貨抱牢別太早賣 ／ 空手等小跌）',
      reason: `股價（${fmtNum(k.close)} 元）高出紫色 60 日生命線（${fmtNum(refMa)} 元）達 +${k.bias60}%。手上有貨的人只要沒跌破 ${fmtNum(stopPrice)} 元就一路抱著吃大魚；空手的人等它拉回靠近月線（${fmtNum(k.ma20)}）或季線再買！`,
      p1Label: '⏳ 空手中線想買等幾元？',
      p1Val: `等拉回 ${fmtNum(k.ma20 || buyZoneHigh)} 附近`,
      p1Sub: `或靠近生命線 ${fmtNum(buyZoneLow)}~${fmtNum(buyZoneHigh)} 元`,
      p2Label: '🛑 手上抱中線・幾元才賣？',
      p2Val: `跌破 ${fmtNum(stopPrice)} 元 才賣`,
      p2Sub: '沒跌破紫色生命線前，安心繼續抱！',
      p3Label: '🎯 中線大波段參考目標',
      p3Val: `${fmtNum(targetPrice)} 元（或破季線賣）`,
      p3Sub: '中線就是靠「抱得住」賺大段價差',
      stopPrice,
      targetPrice
    };
  }

  const sig = k.signalType;
  const isETF = /^00/.test(s.code);
  const fundOk = isETF || s.fundamentalPass;
  const instOk = s.trustStreak >= 2 || s.foreignStreak >= 2 || (s.trustTodayLots > 0 && s.foreignTodayLots > 0);
  const stopPrice = k.swingStopLoss ?? k.suggestedStopLoss;
  const swingLow20 = k.swingLow20 ?? +(stopPrice / 0.985).toFixed(2);
  const stopRiskPct = k.stopRiskPct ?? (k.close > 0 ? +(((k.close - stopPrice) / k.close) * 100).toFixed(2) : 0);
  const stopRiskHigh = stopRiskPct > 8;
  const stopSubText = stopRiskHigh
    ? `⚠️ 前低 ${fmtNum(swingLow20)}｜風險距離 ${stopRiskPct.toFixed(2)}% (>8% 離起漲點遠不宜追高！)`
    : `前波20日低點 ${fmtNum(swingLow20)} 元｜停損風險距離 ${stopRiskPct.toFixed(2)}% (≤8% 安全)`;
  const riskGap = Math.max(k.close - stopPrice, k.close * 0.03);
  const targetPrice = +(k.close + riskGap * 2).toFixed(2);
  const buyZoneLow = k.ma20;
  const buyZoneHigh = +(k.ma20 * 1.04).toFixed(2);

  const undercutPass = Boolean(
    s.undercutReversal &&
    k.ma20 !== null &&
    k.close >= +(k.ma20 * 0.97).toFixed(2) &&
    (k.bias20 === null || k.bias20 <= 10) &&
    !k.climaxExcluded
  );

  if (sig === 'climax_out') {
    return {
      color: 'red',
      badge: '🚫 爆量出貨嫌疑(剔除)',
      headline: '🚫 紅燈警戒：爆量留長上影線／收黑／乖離過大（疑似主力出貨）',
      reason: k.climaxExcludeReason || '今日成交量超過 5 日均量 3 倍且出現出貨訊號，系統已自動從選股清單剔除！',
      p1Label: '🚫 空手建議',
      p1Val: '嚴禁追高！',
      p1Sub: '疑似主力高檔倒貨或短線力竭',
      p2Label: '🛑 前波低點停損價（前20日低 × 0.985）',
      p2Val: `跌破 ${fmtNum(stopPrice)} 元 賣`,
      p2Sub: stopSubText,
      p2Warn: true,
      p3Label: '👀 觀察重點',
      p3Val: '爆量高點未過不碰',
      p3Sub: '切勿接主力出貨籌碼',
      stopPrice,
      targetPrice
    };
  }

  if ((sig === 'buy_a' || sig === 'buy_b' || sig === 'undercut_buy' || undercutPass) && fundOk) {
    const allPass = (s.trustStreak >= 2 || s.foreignStreak >= 2) || (undercutPass && (s.trustTodayLots > 0 || s.foreignTodayLots > 0 || s.trustStreak >= 1 || s.foreignStreak >= 1));
    const isIgnited = k.engineStatus === 'ignited' || k.kdMacdResonance;
    const isCooling = k.engineStatus === 'cooling' || k.engineStatus === 'overheated_turn';
    const isPower = allPass && (isIgnited || undercutPass) && !stopRiskHigh;
    const pullNote = (state.marketWeather?.tsmcPullAlert && s.market === 'TPEX')
      ? ' ⚠️（拉積盤警戒中：上櫃中小型股建議縮減買進股數！）'
      : '';
    const stormWarn = state.marketWeather?.status === 'storm'
      ? ' ⚠️（注意：目前大盤/櫃買亮紅燈偏空，想買建議減半資金或先模擬練習！）'
      : pullNote;
    const whaleNote = s.whaleLabel ? `、而且【${s.whaleLabel}】` : '';
    const undercutNote = s.undercutReversal ? '、觸發【⚡破底翻＋法人轉買】（洗盤跌破前20日低點後強勢收回）' : '';
    const engineNote = k.kdMacdResonance
      ? '、KD低檔＋MACD動能共振🔥'
      : isIgnited
        ? '、多頭動能延續🔥'
        : isCooling
          ? '（小提醒：短線 KD/MACD 仍在整理，可小量分批）'
          : '';

    const isUndercutBelowMa = undercutPass && k.close <= k.ma20;
    return {
      color: 'green',
      badge: isUndercutBelowMa
        ? '⚡ 破底翻綠燈(月線-3%內)'
        : isPower
          ? '⭐ 強力綠燈(動能共振)'
          : allPass
            ? '🟢 現在可買(三關過關)'
            : '🟢 買點出現(靠近起漲線)',
      headline: isUndercutBelowMa
        ? '⚡ 破底翻綠燈：洗盤跌破前低後收回 ＋ 法人轉買！（守穩月線 -3% 內轉折買點）'
        : isPower
          ? '⭐ 強力綠燈：動能共振 ＋ 大戶買進！（高勝率買點）'
          : allPass
            ? '🟢 綠燈：現在可以考慮買進！（大戶買進＋公司賺錢＋好買點）'
            : '🟢 綠燈：價格來到買點區！（靠近藍色起漲線，不追高好位置）',
      reason: isUndercutBelowMa
        ? `近3日出現【⚡破底翻＋法人轉買】！雖然現價（${fmtNum(k.close)} 元）略低於月線（${fmtNum(k.ma20)} 元，位於 -3% 容許轉折區內），但主力洗盤後已站回前低之上且公司有賺錢，停損守前低很近！${stormWarn}`
        : allPass
          ? `大戶正在買進${whaleNote}${undercutNote}、公司獲利與營益率過關${engineNote}，股價（${fmtNum(k.close)} 元）站穩上揚月線（${fmtNum(k.ma20)} 元）！${stormWarn}`
          : `股價（${fmtNum(k.close)} 元）站穩上揚月線（${fmtNum(k.ma20)} 元）${undercutNote}${engineNote}。${instOk ? '' : '（目前大戶還沒明顯連買，小量試單即可）'}${stormWarn}`,
      p1Label: '📥 哪裡買？（建議買進價）',
      p1Val: `${fmtNum(k.close)} 元 附近`,
      p1Sub: isUndercutBelowMa
        ? `破底翻轉折區（>= 月線×0.97 = ${fmtNum(k.ma20 * 0.97)} 元）`
        : `理想不追高區間：${fmtNum(buyZoneLow)} ～ ${fmtNum(buyZoneHigh)} 元`,
      p2Label: '🛑 建議停損價（前20日低點 × 0.985）',
      p2Val: `跌破 ${fmtNum(stopPrice)} 元 賣`,
      p2Sub: stopSubText,
      p2Warn: stopRiskHigh,
      p3Label: '🎯 漲到幾元賺錢賣？（目標＋移動停利）',
      p3Val: `首波目標 ${fmtNum(targetPrice)} 元`,
      p3Sub: `登記管家後，漲超過 8%~15% 會自動幫你往上墊高保底線！`,
      stopPrice,
      targetPrice
    };
  }

  if (sig === 'flat_ma') {
    return {
      color: 'yellow',
      badge: '🟡 均線下彎(防假反彈)',
      headline: '🟡 黃燈：雖站上月線，但月線斜率尚未翻揚向上（過濾空頭假反彈）',
      reason: `目前收盤（${fmtNum(k.close)} 元）雖在月線（${fmtNum(k.ma20)} 元）之上，但今日月線仍低於 5 日前月線（斜率 ${k.ma20SlopeDiff}），依規格必須等均線斜率正式向上再進場！`,
      p1Label: '⏳ 空手建議',
      p1Val: '等月線斜率翻正',
      p1Sub: '今日 20MA 須大於 5 日前 20MA',
      p2Label: '🛑 前波低點停損價（前20日低 × 0.985）',
      p2Val: `跌破 ${fmtNum(stopPrice)} 元 賣`,
      p2Sub: stopSubText,
      p2Warn: stopRiskHigh,
      p3Label: '🎯 若已持有・參考目標',
      p3Val: `約 ${fmtNum(targetPrice)} 元`,
      p3Sub: '均線走平期宜見好就收',
      stopPrice,
      targetPrice
    };
  }

  if (sig === 'below') {
    return {
      color: 'red',
      badge: '🔴 破線別買(有貨該賣)',
      headline: '🔴 紅燈：現在不能買！（手上有這檔的人，該賣出下車）',
      reason: `目前股價（${fmtNum(k.close)} 元）已經跌到藍色月線（${fmtNum(k.ma20)} 元）下面，正在走下坡，千萬別去接掉下來的刀子！`,
      p1Label: '🚫 空手可以買嗎？',
      p1Val: '千萬別買！',
      p1Sub: `等哪天重新站回 ${fmtNum(k.ma20)} 元以上再看`,
      p2Label: '🛑 前波低點停損價（前20日低 × 0.985）',
      p2Val: `${fmtNum(stopPrice)} 元（現價已破月線）`,
      p2Sub: stopSubText,
      p2Warn: stopRiskHigh,
      p3Label: '👀 下次轉強觀察價',
      p3Val: `站回 ${fmtNum(k.ma20)} 元`,
      p3Sub: '沒站回去前都不碰',
      stopPrice,
      targetPrice
    };
  }

  if (!fundOk && (sig === 'buy_a' || sig === 'buy_b')) {
    return {
      color: 'yellow',
      badge: '🟡 財報偏弱先觀望',
      headline: '🟡 黃燈：線型在買點，但公司最近營收/獲利偏弱，新手先跳過！',
      reason: `雖然股價站在藍色月線（${fmtNum(k.ma20)} 元）上方，但這家公司最新營收衰退或沒賺錢，新手建議優先挑「有賺錢」的綠燈股比較安全。`,
      p1Label: '⏳ 空手建議',
      p1Val: '建議換挑綠燈股',
      p1Sub: '避開營收衰退或虧損公司更穩',
      p2Label: '🛑 前波低點停損價（前20日低 × 0.985）',
      p2Val: `跌破 ${fmtNum(stopPrice)} 元 賣`,
      p2Sub: stopSubText,
      p2Warn: stopRiskHigh,
      p3Label: '🎯 若已持有・短線收割價',
      p3Val: `約 ${fmtNum(targetPrice)} 元`,
      p3Sub: '有賺可先見好就收',
      stopPrice,
      targetPrice
    };
  }

  // sig === 'hold' or 'overheated'
  const isTooHigh = sig === 'overheated';
  return {
    color: 'yellow',
    badge: isTooHigh ? '🟡 漲太高別追(有貨續抱)' : '🟡 已起漲別追(有貨續抱)',
    headline: isTooHigh
      ? '🟡 黃燈：漲太遠了先別追買！（空手等降價 ／ 手上有貨繼續抱）'
      : '🟡 黃燈：已經漲一段囉！（空手等拉回再買 ／ 手上有貨繼續抱著賺）',
    reason: `目前股價（${fmtNum(k.close)} 元）比藍色月線（${fmtNum(k.ma20)} 元）高了 +${k.bias20}%。現在才衝進去買很容易買在貴貴的山頂！等它休息跌回藍線附近再考慮。`,
    p1Label: '⏳ 空手想買要等幾元？',
    p1Val: `等跌回 ${fmtNum(buyZoneLow)}~${fmtNum(buyZoneHigh)}`,
    p1Sub: '先按上方「☆ 收藏自選」，降價不破線再買',
    p2Label: '🛑 前波低點停損價（前20日低 × 0.985）',
    p2Val: `跌破 ${fmtNum(stopPrice)} 元 才賣`,
    p2Sub: stopSubText,
    p2Warn: stopRiskHigh,
    p3Label: '🎯 手上已有這檔・收割參考',
    p3Val: `${fmtNum(targetPrice)} 元（或破藍線賣）`,
    p3Sub: isTooHigh ? '短線漲很急，也可先賣一半放口袋' : '順風上漲中，不用太早賣飛',
    stopPrice,
    targetPrice
  };
}

async function loadScreener(refresh = false) {
  const statusEl = el('status-line');
  const btnRefresh = el('btn-refresh');
  btnRefresh.disabled = true;
  btnRefresh.textContent = '⏳ 更新中...';
  statusEl.textContent = refresh
    ? '正在重新連線證交所 / 櫃買中心 / Yahoo 抓取最新收盤價...'
    : '正在載入台股最新盤後買賣訊號...';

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

    const res = await fetch(`/api/screener${qs.toString() ? '?' + qs.toString() : ''}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '載入失敗');

    state.stocks = data.stocks || [];
    state.marketWeather = data.marketWeather || null;
    state.searchIndex = data.searchIndex || [];

    const cloudInfo = data.cloudMemory || { enabled: false };
    const memBadge = el('cloud-mem-badge');
    if (memBadge) {
      if (cloudInfo.enabled && !cloudInfo.error) {
        memBadge.textContent = '☁️ 雲端永久記憶：保護中';
        memBadge.style.background = 'rgba(34, 197, 94, 0.16)';
        memBadge.style.color = '#86efac';
        memBadge.style.borderColor = 'rgba(34, 197, 94, 0.5)';
        memBadge.title = '已連結雲端永久保險箱！就算一個月不開網頁或換新手機，LINE 每天一樣記得你的持股！';
      } else if (cloudInfo.enabled && cloudInfo.error) {
        memBadge.textContent = '⚠️ 雲端記憶金鑰請檢查';
        memBadge.style.background = 'rgba(239, 68, 68, 0.18)';
        memBadge.style.color = '#fca5a5';
        memBadge.style.borderColor = 'rgba(239, 68, 68, 0.5)';
        memBadge.title = cloudInfo.error;
      } else {
        memBadge.textContent = '⚪ 本機記憶（待開通雲端庫）';
        memBadge.style.background = 'rgba(148, 163, 184, 0.14)';
        memBadge.style.color = '#cbd5e1';
        memBadge.style.borderColor = 'rgba(148, 163, 184, 0.3)';
        memBadge.title = '在 Render 設定 GITHUB_GIST_TOKEN 後即可開啟永久雲端記憶';
      }
    }

    if (cloudInfo.enabled && !cloudInfo.error) {
      // Permanent Cloud Memory is active! Cloud is the source of truth across Phone, PC & LINE.
      const serverPos = data.positions || [];
      const alreadyMigrated = localStorage.getItem('tw_cloud_migrated_v1') === '1';
      if (serverPos.length === 0 && Array.isArray(localPos) && localPos.length > 0 && !alreadyMigrated) {
        // First-time seamless upload of existing phone holdings into Cloud Memory
        state.positions = localPos;
        localStorage.setItem('tw_cloud_migrated_v1', '1');
        fetch('/api/positions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'migrate_if_empty', positions: localPos })
        }).catch(() => {});
      } else {
        state.positions = serverPos;
        localStorage.setItem('tw_cloud_migrated_v1', '1');
      }
      state.watchlist = Array.isArray(data.watchlist) ? data.watchlist : (localWatch || []);
      writeLocalJson(LS_WATCHLIST, state.watchlist);
      writeLocalJson(LS_POSITIONS, state.positions);
    } else {
      // Fallback when running locally without GITHUB_GIST_TOKEN
      state.watchlist = localWatch !== null ? localWatch : (data.watchlist || []);
      state.positions = localPos !== null ? localPos : (data.positions || []);
      writeLocalJson(LS_WATCHLIST, state.watchlist);
      writeLocalJson(LS_POSITIONS, state.positions);

      if (state.positions.length > 0) {
        fetch('/api/positions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'sync', positions: state.positions })
        }).catch(() => {});
      }
    }

    renderDateGuard(data.latestPriceDate || data.marketWeather?.lastDate, data.latestInstDate);
    renderWeatherBanner();

    statusEl.textContent = `已自動巡邏 ${fmtInt(data.totalScanned)} 檔台股 ｜ 股價日：${data.latestPriceDate || '--'} ｜ 法人日：${data.latestInstDate} ｜ 精選追蹤：${state.stocks.length} 檔`;

    renderButler();
    renderList();

    const visible = getFilteredStocks();
    // If sop_buy happens to be empty today, still select first stock overall or switch gracefully
    const toSelect = state.selectedCode
      ? (state.stocks.find(s => s.code === state.selectedCode) || visible[0] || state.stocks[0])
      : (visible[0] || state.stocks[0]);

    if (toSelect) {
      selectStock(toSelect);
    }
  } catch (err) {
    statusEl.textContent = `⚠️ 載入發生錯誤：${err.message}`;
    el('stock-list').innerHTML = `<div style="padding:20px; color:#fca5a5;">無法載入資料：${err.message}</div>`;
  } finally {
    btnRefresh.disabled = false;
    btnRefresh.textContent = '🔄 更新最新收盤價';
  }
}

// Top Automatic Sell/Hold Alert Butler
function renderButler() {
  const container = el('butler-body');
  const summaryEl = el('butler-summary');
  const positions = state.positions || [];

  if (positions.length === 0) {
    summaryEl.textContent = '（尚未登記股票）';
    container.innerHTML = `
      <div class="butler-empty">
        💡 你目前還沒有登記任何股票。在下方點選任一檔股票，按綠色的 <b>「➕ 登記買進 / 模擬練習」</b> 按鈕，系統每天就會在這裡用大白話提醒你 <b>「繼續抱著」</b> 還是 <b>「該賣出了」</b>！
      </div>
    `;
    return;
  }

  let sellAlertCount = 0;
  let profitAlertCount = 0;
  let peakUpdated = false;

  const cardsHtml = positions.map(p => {
    const s = state.stocks.find(x => x.code === p.code);
    const trail = evaluatePositionClient(p, s);
    const cur = trail.cur;
    const ma20 = trail.ma20;
    if (trail.peakPrice > (p.peakPrice || 0)) {
      p.peakPrice = trail.peakPrice;
      peakUpdated = true;
    }

    // Net P&L estimate including TW fee + tax
    const buyTotal = p.buyPrice * p.shares * 1.001425;
    const sellNet = cur * p.shares * (1 - 0.001425 - 0.003);
    const netPnl = Math.round(sellNet - buyTotal);
    const pnlPct = p.buyPrice > 0 ? (((cur - p.buyPrice) / p.buyPrice) * 100) : 0;
    const pnlCls = netPnl > 0 ? 'up' : netPnl < 0 ? 'down' : 'flat';
    const pnlSign = netPnl > 0 ? '+' : '';

    let boxCls = 'alert-hold';
    let statusBadge = '✅ 安全續抱中（還不用賣）';
    let actionMsg = trail.trailingMode === 'breakeven'
      ? `🛡️ 曾漲到 ${fmtNum(trail.peakPrice)} 元！管家已自動把防守線從 ${fmtNum(trail.baseStop)} 墊高到保本價 <b>${fmtNum(trail.effectiveStop)} 元</b>，安心續抱不怕賠！`
      : `現價 ${fmtNum(cur)} 元穩站在防守價（${fmtNum(trail.effectiveStop)} 元）上方，安心抱著！`;

    if (trail.alertType === 'trailing_take_profit') {
      boxCls = 'alert-profit';
      statusBadge = '💰 移動停利收割警報：跌破保底獲利線，該收割入袋囉！';
      actionMsg = `最高曾漲到 ${fmtNum(trail.peakPrice)} 元，目前拉回至 ${fmtNum(cur)} 元（跌破自動墊高的保底線 <b>${fmtNum(trail.effectiveStop)} 元</b>），建議獲利賣出把錢鎖進口袋！`;
      sellAlertCount++;
    } else if (trail.alertType === 'stop_loss') {
      boxCls = 'alert-sell';
      statusBadge = '🚨 賣出警報：跌破保命價，該賣出了！';
      actionMsg = `現價 ${fmtNum(cur)} 元已跌破認賠賣出價 ${fmtNum(trail.effectiveStop)} 元！請照紀律賣出下車，保護本金。`;
      sellAlertCount++;
    } else if (trail.alertType === 'below_ma' || trail.alertType === 'below_ma20') {
      boxCls = 'alert-warn';
      const lineTitle = trail.isMid ? `紫色60日生命線（${fmtNum(trail.guideMa)} 元）` : `藍色月線（${fmtNum(trail.guideMa)} 元）`;
      statusBadge = `⚠️ 警戒：跌到${trail.isMid ? '紫色生命線' : '藍色月線'}下面囉！`;
      actionMsg = `現價 ${fmtNum(cur)} 元跌破${lineTitle}開始轉弱；一旦跌破 ${fmtNum(trail.effectiveStop)} 元務必賣出！`;
      sellAlertCount++;
    } else if (trail.alertType === 'trailing_riding') {
      boxCls = 'alert-trail';
      const lockedPct = (((trail.effectiveStop - p.buyPrice) / p.buyPrice) * 100).toFixed(1);
      statusBadge = `🎢 移動停利護航中（保底線已墊高至 ${fmtNum(trail.effectiveStop)} 元！）`;
      actionMsg = `最高漲到 ${fmtNum(trail.peakPrice)} 元！不用急著太早賣飛，管家已幫你鎖住至少 <b>+${lockedPct}%</b> 保底獲利；沒跌破 <b>${fmtNum(trail.effectiveStop)} 元</b> 就繼續抱著賺大波段！`;
      profitAlertCount++;
    } else if (trail.alertType === 'target_hit') {
      boxCls = 'alert-profit';
      statusBadge = '🎉 恭喜達標：已到首波賺錢賣出價！';
      actionMsg = `現價 ${fmtNum(cur)} 元已達目標價 ${fmtNum(p.targetPrice)} 元！可先賣一半放口袋，剩下交給管家「移動停利（防守線已墊高至 <b>${fmtNum(trail.effectiveStop)} 元</b>）」繼續衝！`;
      profitAlertCount++;
    }

    const horizonTag = p.horizon === 'mid'
      ? `<span style="font-size:0.7rem; background:rgba(168,85,247,0.25); color:#e9d5ff; padding:1px 6px; border-radius:4px;">🐢中線</span>`
      : `<span style="font-size:0.7rem; background:rgba(59,130,246,0.2); color:#bfdbfe; padding:1px 6px; border-radius:4px;">🏃短波段</span>`;
    const modeTag = p.isSim
      ? `<span style="font-size:0.7rem; background:#334155; color:#cbd5e1; padding:1px 6px; border-radius:4px;">模擬</span>`
      : `<span style="font-size:0.7rem; background:rgba(34,197,94,0.22); color:#86efac; padding:1px 6px; border-radius:4px;">真錢</span>`;

    return `
      <div class="pos-card ${boxCls}" data-pos-code="${p.code}">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
          <div style="font-weight:800; font-size:0.95rem; display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
            <span>${p.code} ${s?.name || p.name}</span>
            ${horizonTag}${modeTag}
          </div>
          <button class="btn-close-pos btn" data-remove-code="${p.code}" style="padding:2px 8px; font-size:0.74rem;" title="移除這筆提醒">💰 已賣出移除</button>
        </div>
        <div style="font-weight:800; font-size:0.88rem; margin-top:6px; color:#f8fafc;">
          ${statusBadge}
        </div>
        <div style="display:flex; justify-content:space-between; font-size:0.82rem; margin-top:5px; color:#cbd5e1; font-variant-numeric:tabular-nums;">
          <span>買價 <b>${fmtNum(p.buyPrice)}</b> → 現價 <b>${fmtNum(cur)}</b> (${fmtInt(p.shares)}股)</span>
          <span class="${pnlCls}" style="font-weight:800;">預估損益 ${pnlSign}${fmtInt(netPnl)} 元 (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}%)</span>
        </div>
        <div style="font-size:0.77rem; color:#e2e8f0; margin-top:5px; line-height:1.45;">
          ${actionMsg}
        </div>
      </div>
    `;
  }).join('');

  if (peakUpdated) {
    writeLocalJson(LS_POSITIONS, state.positions);
  }

  let sumParts = [`追蹤中 ${positions.length} 檔`];
  if (sellAlertCount > 0) sumParts.push(`🚨 ${sellAlertCount} 檔出現賣出警示！`);
  if (profitAlertCount > 0) sumParts.push(`🎉 ${profitAlertCount} 檔達標賺錢價！`);
  summaryEl.textContent = `（${sumParts.join(' ｜ ')}）`;

  container.innerHTML = `<div class="butler-grid">${cardsHtml}</div>`;

  container.querySelectorAll('.pos-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.btn-close-pos')) return;
      const code = card.getAttribute('data-pos-code');
      if (code) selectStockByCode(code);
    });
  });

  container.querySelectorAll('.btn-close-pos').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const code = btn.getAttribute('data-remove-code');
      await removePosition(code);
    });
  });
}

function getFilteredStocks() {
  const tab = state.activeTab;
  const isMid = state.strategyHorizon === 'mid';
  const checkFund = state.onlyFundPass && tab !== 'watchlist';
  const heldCodes = new Set((state.positions || []).map(p => p.code));

  let list = state.stocks.filter(s => {
    if (!s.kline) return false;
    const isWatchOrHeld = state.watchlist.includes(s.code) || heldCodes.has(s.code);
    if (tab === 'watchlist') {
      return isWatchOrHeld;
    }

    // 【模組 2-6：基本流動性門檻 MV5 > 500 張 ＋ 爆量出貨直接剔除】
    const dynVol = evaluateDynamicVolume(s);
    if (!dynVol.liquidityPass || dynVol.climaxExcluded) return false;
    if (checkFund && !s.fundamentalPass && !/^00/.test(s.code)) return false;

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
    // 放寬「⚡ 破底翻+法人買」均線位階限制：收盤價 >= 20MA * 0.97 亦允許通過篩選！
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
    return true; // 'all'
  });

  if (tab === 'whale_lock') {
    list.sort((a, b) => (Math.max(b.trustTodaySharePct || 0, b.trust5dSharePct || 0) - Math.max(a.trustTodaySharePct || 0, a.trust5dSharePct || 0)) || (b.trustStreak - a.trustStreak));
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
    let hint = '目前沒有符合此條件的股票。';
    if (state.activeTab === 'sop_buy' || state.activeTab === 'power_green') {
      hint = '今天剛好沒有符合嚴格買點條件的綠燈股（這就是選股器在保護你：沒好買點就忍住不亂買！）。<br><br>👉 你可以先點上方 <b>「🐋 投信重金包場」</b> 或 <b>「🔥 大戶正在買」</b> 看看大戶正在鎖定哪些股票！';
    } else if (state.activeTab === 'watchlist') {
      hint = '你還沒有收藏自選股或登記持股喔！點選任一檔股票按「➕ 登記買進 / 模擬練習」或「☆ 收藏自選」就會出現在這裡。';
    }
    container.innerHTML = `<div style="padding:22px 14px; text-align:center; color:var(--muted); font-size:0.86rem; line-height:1.6;">${hint}</div>`;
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

    const tlBadgeCls = tl.color === 'green'
      ? 'sig-below' // green bg in TW CSS or custom inline
      : tl.color === 'red'
        ? 'sig-buy_a'
        : 'sig-overheated';

    const tlStyle = tl.color === 'green'
      ? 'background:rgba(34,197,94,0.2); color:#86efac; border:1px solid rgba(34,197,94,0.5);'
      : tl.color === 'red'
        ? 'background:rgba(239,68,68,0.2); color:#fca5a5; border:1px solid rgba(239,68,68,0.5);'
        : 'background:rgba(245,158,11,0.18); color:#fde047; border:1px solid rgba(245,158,11,0.4);';

    const dynVol = evaluateDynamicVolume(s);
    const instBadges = [];
    if (isHeld) instBadges.push(`<span class="badge" style="background:#2563eb; color:#fff;">🔔 盯盤管家中</span>`);
    if (dynVol.climaxWarning) {
      instBadges.push(`<span class="badge badge-climax-warn" title="低檔強勢爆量超過 5 日均量 3 倍！切勿在隔日開盤直接市價追高">⚠️ 爆量過熱（防隔日震盪）</span>`);
    }
    if (s.undercutReversal) {
      instBadges.push(`<span class="badge badge-undercut" title="近3日盤中跌破前20日低點後當日收復前低，且當日外資或投信買超！">⚡ 破底翻+法人買</span>`);
    }
    if (s.whaleLabel) {
      instBadges.push(`<span class="badge badge-whale">${s.whaleLabel}</span>`);
    } else if (s.trustStreak >= 2) {
      instBadges.push(`<span class="badge badge-inst">投信連買${s.trustStreak}天</span>`);
    } else if (s.foreignStreak >= 2) {
      instBadges.push(`<span class="badge badge-inst">外資連買${s.foreignStreak}天</span>`);
    }
    if (state.strategyHorizon === 'mid') {
      if (s.revYoY !== null && s.revYoY >= 15) {
        instBadges.push(`<span class="badge badge-engine">📈 營收+${s.revYoY.toFixed(0)}%</span>`);
      } else if (s.dividendYield !== null && s.dividendYield >= 4) {
        instBadges.push(`<span class="badge badge-fund-ok">💰 殖利率${s.dividendYield}%</span>`);
      }
    } else if (k.kdMacdResonance) {
      instBadges.push(`<span class="badge badge-engine">🔥 KD低檔+MACD共振</span>`);
    } else if (k.engineStatus === 'ignited') {
      instBadges.push(`<span class="badge badge-engine">⚡ 多頭動能續強</span>`);
    }

    // 【功能 B / 模組 4-1：前波低點自動停損計算 ＆ 超過 8% 警示顏色標註】
    const swingLow = k.swingLow20 ?? +(k.suggestedStopLoss / 0.985).toFixed(2);
    const swingStop = state.strategyHorizon === 'mid' ? (k.midStopLoss || k.swingStopLoss || k.suggestedStopLoss) : (k.swingStopLoss ?? k.suggestedStopLoss);
    const riskPct = k.close > 0 ? +(((k.close - swingStop) / k.close) * 100).toFixed(2) : 0;
    const isHighRisk = riskPct > 8;
    const riskBadgeHtml = isHighRisk
      ? `<span class="badge badge-risk-danger" title="距離前波低點停損已超過 8%，離起漲點太遠、不宜追高！">⚠️ 停損距離 ${riskPct.toFixed(1)}% (&gt;8%勿追)</span>`
      : `<span class="badge badge-risk-safe">🛡️ 停損距離 ${riskPct.toFixed(1)}%</span>`;

    // 【模組 4-3：針對每檔選出個股自動換算零股/整張、預估投入金額、停損預估虧損金額；空值/0時提示輸入】
    const sz = computePositionSize(k.close, swingStop);
    const posRowHtml = sz.emptyBudget
      ? `<div class="pos-size-row"><span style="color:#fde047;">💡 請於上方輸入預計投入金額</span></div>`
      : sz.valid
        ? (sz.shares > 0
          ? `<div class="pos-size-row">
               <span>📦 建議買進：<b style="color:#93c5fd;">${sz.lotsText}</b> (約 <b>${fmtInt(sz.investAmt)}</b> 元)</span>
               <span>停損虧 <b class="down">-${fmtInt(sz.estLossAmt)}</b> 元</span>
             </div>`
          : `<div class="pos-size-row"><span>📦 建議買進：<b style="color:#fde047;">0 股（預算不足）</b></span></div>`)
        : `<div class="pos-size-row"><span>📦 建議買進：<b class="down">無效停損</b></span></div>`;

    return `
      <div class="stock-card ${isSelected ? 'selected' : ''}" data-code="${s.code}">
        <div class="sc-top">
          <div class="sc-title">
            <span>${isStarred ? '⭐ ' : ''}${s.code} ${s.name}</span>
            <span class="market-tag">${marketName(s.market)}</span>
          </div>
          <div class="sc-price ${colorCls}">
            ${fmtNum(k.close)} <span style="font-size:0.8rem;">(${sign}${k.changePct.toFixed(2)}%)</span>
          </div>
        </div>
        <div class="badges">
          <span class="badge ${tlBadgeCls}" style="${tlStyle}">${tl.badge}</span>
          ${instBadges.join('')}
        </div>
        <div class="risk-stop-row ${isHighRisk ? 'risk-high' : ''}">
          <span>前低 <b>${fmtNum(swingLow)}</b> ➔ 停損 <b>${fmtNum(swingStop)}</b></span>
          ${riskBadgeHtml}
        </div>
        ${posRowHtml}
      </div>
    `;
  }).join('');

  container.querySelectorAll('.stock-card').forEach(card => {
    card.addEventListener('click', () => {
      const code = card.getAttribute('data-code');
      const found = state.stocks.find(x => x.code === code);
      if (found) selectStock(found);
    });
  });
}

async function selectStockByCode(code) {
  const existing = state.stocks.find(s => s.code === code);
  if (existing && existing.kline) {
    selectStock(existing);
    return;
  }
  el('d-title').textContent = `載入 ${code} 資料中...`;
  try {
    const res = await fetch(`/api/stock/${encodeURIComponent(code)}`);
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

  el('d-title').textContent = `${s.code} ${s.name}`;
  el('d-market').textContent = `${marketName(s.market)} · ${s.industry || '一般股票'}`;
  el('d-sub').textContent = `最新收盤日：${k.lastDate} ｜ 今日人氣(成交量)：${fmtInt(k.volumeLots)} 張 ｜ 1 張(${fmtInt(1000)}股)約需 ${fmtInt(k.close * 1000)} 元（零股100股約 ${fmtInt(k.close * 100)} 元）`;

  const priceEl = el('d-price');
  priceEl.textContent = `${fmtNum(k.close)} 元`;
  priceEl.className = `sh-price-big ${cls}`;

  const chgEl = el('d-change');
  chgEl.textContent = `${sign}${fmtNum(k.change)} 元 (${isUp ? '+' : ''}${k.changePct.toFixed(2)}%)`;
  chgEl.className = cls;

  updateStarButton();

  // Sync Step 5 Calculator defaults first so we know suggested safe shares
  const isMid = state.strategyHorizon === 'mid';
  el('c-entry').value = k.close;
  el('c-stop').value = isMid ? (k.midStopLoss || k.suggestedStopLoss) : k.suggestedStopLoss;
  recalcRisk();

  // Render Giant Foolproof Traffic Light Box
  const tl = getTrafficLight(s);
  const tBox = el('traffic-box');
  tBox.className = `traffic-box tl-${tl.color}`;
  el('tl-headline').textContent = tl.headline;
  el('tl-reason').textContent = tl.reason;

  el('tl-p1-label').textContent = tl.p1Label || '📥 哪裡買？';
  el('tl-p1-val').textContent = tl.p1Val || '--';
  el('tl-p1-sub').textContent = tl.p1Sub || '';

  el('tl-p2-label').textContent = tl.p2Label || '🛑 哪裡認賠賣？';
  el('tl-p2-val').textContent = tl.p2Val || '--';
  const p2SubEl = el('tl-p2-sub');
  p2SubEl.textContent = tl.p2Sub || '';
  p2SubEl.style.color = tl.p2Warn ? '#fca5a5' : '';
  p2SubEl.style.fontWeight = tl.p2Warn ? '700' : '';

  el('tl-p3-label').textContent = tl.p3Label || '🎯 哪裡賺錢賣？';
  el('tl-p3-val').textContent = tl.p3Val || '--';
  el('tl-p3-sub').textContent = tl.p3Sub || '';

  // Update Butler button state for this stock
  const held = (state.positions || []).find(p => p.code === s.code);
  const btnOpenSim = el('btn-open-sim');
  const btnRemovePos = el('btn-remove-pos');
  if (held) {
    btnOpenSim.textContent = `✏️ 已在提醒管家中（買價 ${fmtNum(held.buyPrice)} 元）— 點此修改`;
    btnRemovePos.style.display = 'inline-block';
  } else {
    btnOpenSim.textContent = '➕ 登記買進 / 模擬練習（自動幫我盯賣點）';
    btnRemovePos.style.display = 'none';
  }

  // Gate 1: Institutional + Whale Lock Ratio (Plain Chinese)
  const g1Pass = s.trustStreak >= 2 || s.foreignStreak >= 2 || (s.trustTodayLots > 0 && s.foreignTodayLots > 0);
  el('g1-icon').textContent = s.whaleLabel ? s.whaleLabel : (g1Pass ? '✅ 大戶在買' : '⚪ 大戶觀望');
  const tStr = s.trustStreak >= 2 ? `投信連買 ${s.trustStreak} 天` : `投信今天 ${s.trustTodayLots >= 0 ? '+' : ''}${fmtInt(s.trustTodayLots)} 張`;
  const fStr = s.foreignStreak >= 2 ? `外資連買 ${s.foreignStreak} 天` : `外資今天 ${s.foreignTodayLots >= 0 ? '+' : ''}${fmtInt(s.foreignTodayLots)} 張`;
  el('g1-main').textContent = `${tStr} ｜ ${fStr}`;
  const shareNote = (s.trustTodaySharePct > 0 || s.trust5dSharePct > 0)
    ? `（投信包場佔成交量：今日 ${s.trustTodaySharePct}% ／ 近5日 ${s.trust5dSharePct}%）`
    : '';
  el('g1-sub').textContent = `近5天：投信 ${s.trust5dLots >= 0 ? '+' : ''}${fmtInt(s.trust5dLots)} 張、外資 ${s.foreign5dLots >= 0 ? '+' : ''}${fmtInt(s.foreign5dLots)} 張 ${shareNote}`;

  // Gate 2: Fundamentals (Trailing 4Q EPS + Operating Margin + Revenue YoY + Freshness)
  const isETF = /^00/.test(s.code);
  if (isETF) {
    el('g2-icon').textContent = '📦 一籃子ETF';
    el('g2-main').textContent = 'ETF 分散投資多家公司，無單一公司財報地雷';
    el('g2-sub').textContent = `每年配息殖利率參考：${s.dividendYield ? s.dividendYield + '%' : '--'}`;
  } else {
    el('g2-icon').textContent = s.fundamentalPass ? '✅ 獲利與營益率過關' : '⚠️ 獲利或營收未過關';
    const yoyStr = s.revYoY !== null ? `${s.revYoY > 0 ? '+' : ''}${s.revYoY.toFixed(1)}%` : '無資料';
    const t4qStr = s.trailing4QEps !== null && s.trailing4QEps !== undefined
      ? `近四季EPS ${s.trailing4QEps}元`
      : (s.eps !== null ? `${s.epsPeriod || '累計'}EPS ${s.eps}元` : '無EPS');
    const opmStr = s.opMargin !== null && s.opMargin !== undefined ? `營益率 ${s.opMargin}%` : '金融/無營益率';
    el('g2-main').textContent = `${t4qStr} ｜ ${opmStr}`;
    const peStr = s.pe !== null ? `PE ${s.pe}倍` : '虧損無PE';
    const freshWarn = s.isFreshReport === false ? ' ⚠️(舊財報)' : ` (${s.epsPeriod || ''})`;
    el('g2-sub').textContent = `月營收年增(YoY)：${yoyStr} ｜ ${peStr}${freshWarn}`;
  }

  // Gate 3: 20MA (Short) or 60MA Life-Line (Mid) Slope & MV5 Liquidity
  if (isMid) {
    const slp60 = k.ma60SlopeDiff ?? 0;
    el('g3-icon').textContent = k.ma60 ? `60MA ${fmtNum(k.ma60)} (斜率 ${slp60 > 0 ? '+' : ''}${slp60})` : '--';
    el('g3-main').textContent = k.midSignalLabel || '--';
    el('g3-sub').textContent = `距季線 ${k.bias60 ?? '--'}% ｜ 5日均量(MV5) ${fmtInt(k.mv5)} 張 (今日 ${k.volRatio}x)`;
  } else {
    const slp20 = k.ma20SlopeDiff ?? 0;
    el('g3-icon').textContent = k.ma20 ? `20MA ${fmtNum(k.ma20)} (斜率 ${slp20 > 0 ? '+' : ''}${slp20})` : '--';
    el('g3-main').textContent = k.signalLabel;
    el('g3-sub').textContent = `距月線 ${k.bias20 ?? '--'}% ｜ 5日均量(MV5) ${fmtInt(k.mv5)} 張 (今日 ${k.volRatio}x)`;
  }

  // Gate 4: Taiwan 1/3 Recursive KD + MACD Resonance
  el('g4-icon').textContent = k.kdMacdResonance
    ? '🔥 低檔動能共振'
    : k.engineStatus === 'ignited'
      ? '✅ 多頭動能續強'
      : k.engineStatus === 'cruising'
        ? '⚡ 溫和推進'
        : '🧊 休息降溫';
  el('g4-main').textContent = k.engineLabel || '⚡ 動力計算中';
  el('g4-sub').textContent = `${k.engineDetail || ''} [三竹KD ${k.kdK ?? '--'}/${k.kdD ?? '--'}｜DIF ${k.macdDif ?? '--'} / OSC ${k.macdOsc ?? '--'}]`;

  const undercutBanner = s.undercutReversal && s.undercutInfo
    ? `<br><span style="color:#fde047; font-weight:700;">⚡ 加分訊號【破底翻+法人買】：</span>${s.undercutInfo.date} 盤中最低 ${fmtNum(s.undercutInfo.low)} 元跌破前20日低點(${fmtNum(s.undercutInfo.prior20Low)})後強勢收高至 ${fmtNum(s.undercutInfo.close)} 元，且當日法人轉買（投信 ${s.undercutInfo.trustLots >= 0 ? '+' : ''}${s.undercutInfo.trustLots} 張／外資 ${s.undercutInfo.foreignLots >= 0 ? '+' : ''}${s.undercutInfo.foreignLots} 張）！`
    : '';
  el('d-advice').innerHTML = `<strong>🧭 ${isMid ? '中線大波段（抱2～6個月）' : '短波段（抱2～6週）'}看盤解讀：</strong>${isMid ? (k.midSignalAdvice || k.signalAdvice) : k.signalAdvice}${undercutBanner}`;

  // Populate 6-day institutional table
  const tbody = el('inst-tbody');
  if (Array.isArray(s.instDaily) && s.instDaily.length > 0) {
    tbody.innerHTML = [...s.instDaily].reverse().map(d => {
      const tCls = d.trustLots > 0 ? 'up' : d.trustLots < 0 ? 'down' : 'flat';
      const fCls = d.foreignLots > 0 ? 'up' : d.foreignLots < 0 ? 'down' : 'flat';
      let note = '大戶沒大動作';
      if (d.trustLots > 0 && d.foreignLots > 0) note = '🔥 外資＋投信一起買！';
      else if (d.trustLots > 0) note = '🏦 國內投信買進';
      else if (d.foreignLots > 0) note = '🌍 外國大戶買進';
      else if (d.trustLots < 0 && d.foreignLots < 0) note = '❄️ 外資＋投信一起賣出';
      return `
        <tr>
          <td>${d.date}</td>
          <td class="${tCls}">${d.trustLots > 0 ? '+' : ''}${fmtInt(d.trustLots)}</td>
          <td class="${fCls}">${d.foreignLots > 0 ? '+' : ''}${fmtInt(d.foreignLots)}</td>
          <td>${note}</td>
        </tr>
      `;
    }).join('');
  } else {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--muted);">暫無近期大戶買賣明細</td></tr>`;
  }

  renderKlineChart(s);
}

// Compute clear historical Buy ▲ / Sell ▼ markers along active reference MA (ma20 for short-swing, ma60 for mid-term)
function computeChartSignals(bars, currentSignalType, maKey = 'ma20') {
  const markers = [];
  let firstValidIdx = bars.findIndex(b => b[maKey] !== null && b[maKey] !== undefined);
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
        markers.push({
          idx: i,
          type: 'buy',
          text: i === bars.length - 1 ? '★今買▲' : '買▲'
        });
        lastActionIdx = i;
      }
    } else if (inSwing && b.close < b[maKey] * breakBuf && prev.close >= prev[maKey] * breakBuf) {
      inSwing = false;
      if (i - lastActionIdx >= 2) {
        markers.push({
          idx: i,
          type: 'sell',
          text: i === bars.length - 1 ? '★今賣▼' : '賣▼'
        });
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

function renderKlineChart(s) {
  const svg = el('kline-svg');
  const fullBars = s.kline?.bars || [];
  if (fullBars.length === 0) {
    svg.innerHTML = '';
    return;
  }

  const isMid = state.strategyHorizon === 'mid';
  const activeMaKey = (isMid && s.kline.ma60 !== null) ? 'ma60' : 'ma20';
  const activeSig = isMid ? s.kline.midSignalType : s.kline.signalType;

  const guideBanner = el('chart-guide-banner');
  if (guideBanner) {
    guideBanner.innerHTML = isMid
      ? `👉 <b>3 秒中線看圖法（抱 2～6 個月）：</b>只要盯緊那條粗的 <b style="color:#d8b4fe;">━━ 紫色生命線（60日季線）</b>！站在紫線上就算幾天小跌都不用怕被洗掉；跌破紫線出現 <b style="color:#86efac;">【賣▼】</b> 才下車！`
      : `👉 <b>3 秒短波段看圖法（抱 2～6 週）：</b>只要看中間那條 <b style="color:#60a5fa;">━━ 藍色線（20日月線）</b> 就好！站上藍線出現 <b style="color:#fca5a5;">【買▲】</b> 才是買點；跌破藍線出現 <b style="color:#86efac;">【賣▼】</b> 就賣出！`;
    guideBanner.style.background = isMid ? 'rgba(168,85,247,0.14)' : 'rgba(59,130,246,0.12)';
  }

  // Compute historical buy/sell signals on full 90-day bars first so zooming never changes signals
  const allMarkers = computeChartSignals(fullBars, activeSig, activeMaKey);
  const zoomN = Math.min(state.chartZoomDays || 30, fullBars.length);
  const offset = fullBars.length - zoomN;
  const bars = fullBars.slice(offset);
  const markers = allMarkers
    .filter(m => m.idx >= offset)
    .map(m => ({ ...m, idx: m.idx - offset }));

  const isMobile = window.innerWidth < 680;
  const W = isMobile ? 460 : 780;
  const H = isMobile
    ? (state.tallChart ? 520 : 410)
    : (state.tallChart ? 600 : 460);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const held = (state.positions || []).find(p => p.code === s.code);
  const tl = getTrafficLight(s);
  const showExtra = state.showExtraMA;
  let minP = Infinity, maxP = -Infinity, maxV = 1;

  bars.forEach(b => {
    minP = Math.min(minP, b.low);
    maxP = Math.max(maxP, b.high);
    if (b.ma20 !== null) { minP = Math.min(minP, b.ma20); maxP = Math.max(maxP, b.ma20); }
    if ((isMid || showExtra) && b.ma60 !== null) { minP = Math.min(minP, b.ma60); maxP = Math.max(maxP, b.ma60); }
    if (showExtra && b.ma5 !== null) { minP = Math.min(minP, b.ma5); maxP = Math.max(maxP, b.ma5); }
    maxV = Math.max(maxV, b.volumeLots);
  });

  // Include stop/target/trailing lines in Y-axis range so beginners can visually see them on the chart!
  const heldTrail = held ? evaluatePositionClient(held, s) : null;
  const defaultStop = isMid
    ? (s.kline.close >= (s.kline.ma60 || 0) ? s.kline.midStopLoss : null)
    : (s.kline.close >= (s.kline.ma20 || 0) ? s.kline.suggestedStopLoss : null);
  const stopLineVal = heldTrail ? heldTrail.effectiveStop : defaultStop;
  const isTrailingLine = heldTrail && heldTrail.trailingMode !== 'none' && heldTrail.effectiveStop > heldTrail.baseStop;
  const targetLineVal = held?.targetPrice > 0 ? held.targetPrice : ((activeSig === 'buy_a' || activeSig === 'buy_b') ? tl.targetPrice : null);
  const buyCostVal = held?.buyPrice > 0 ? held.buyPrice : null;

  if (stopLineVal) minP = Math.min(minP, stopLineVal * 0.992);
  if (targetLineVal) maxP = Math.max(maxP, targetLineVal * 1.008);
  if (buyCostVal) {
    minP = Math.min(minP, buyCostVal * 0.995);
    maxP = Math.max(maxP, buyCostVal * 1.005);
  }

  const pad = (maxP - minP) * 0.15 || 1;
  minP -= pad;
  maxP += pad;

  const xLeft = isMobile ? 48 : 62;
  const xRight = W - 14;
  const yTop = 24;
  const yBot = H - 108;
  const sepY = H - 94;
  const vTop = H - 80;
  const vBot = H - 26;
  const dateY = H - 7;
  const fontAxis = isMobile ? 12 : 12.5;
  const fontRef = isMobile ? 12 : 12.5;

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

  let candlesHtml = '', volsHtml = '', datesHtml = '', hitsHtml = '';
  const w = Math.max(Math.min(stepX * 0.64, 22), 5);
  const dateStep = Math.max(3, Math.round(bars.length / (isMobile ? 4 : 6)));

  bars.forEach((b, i) => {
    const x = cx(i);
    const isRed = b.close >= b.open;
    const col = isRed ? '#ef4444' : '#22c55e';
    const bTop = py(Math.max(b.open, b.close));
    const bBot = py(Math.min(b.open, b.close));
    const bH = Math.max(bBot - bTop, 2.5);

    candlesHtml += `
      <line x1="${x}" y1="${py(b.high)}" x2="${x}" y2="${py(b.low)}" stroke="${col}" stroke-width="1.8" />
      <rect x="${x - w / 2}" y="${bTop}" width="${w}" height="${bH}" rx="1.5" fill="${col}" />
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

  // Reference lines (Stop Loss / Trailing Profit Floor, Target Profit, User Buy Cost)
  let refLinesHtml = '';
  if (stopLineVal) {
    const sy = py(stopLineVal);
    const strokeCol = isTrailingLine ? '#38bdf8' : '#22c55e';
    const textCol = isTrailingLine ? '#7dd3fc' : '#86efac';
    const label = isTrailingLine
      ? (heldTrail.trailingMode === 'trailing'
        ? `🎢 移動停利保底線 ${fmtNum(stopLineVal)}（已鎖住獲利）`
        : `🛡️ 自動保本防守線 ${fmtNum(stopLineVal)}`)
      : (held ? `🛑 我的認賠賣出線 ${fmtNum(stopLineVal)}` : `🛑 跌破認賠賣出線 ${fmtNum(stopLineVal)}`);
    refLinesHtml += `
      <line x1="${xLeft}" y1="${sy}" x2="${xRight}" y2="${sy}" stroke="${strokeCol}" stroke-width="2" stroke-dasharray="6 4" opacity="0.95" />
      <text x="${xLeft + 6}" y="${Math.min(sy + 15, yBot - 4)}" font-size="${fontRef}" font-weight="800" fill="${textCol}">${label}</text>
    `;
  }
  if (targetLineVal) {
    const ty = py(targetLineVal);
    const label = held ? `🎯 我的賺錢收割線 ${fmtNum(targetLineVal)}` : `🎯 參考賺錢收割線 ${fmtNum(targetLineVal)}`;
    refLinesHtml += `
      <line x1="${xLeft}" y1="${ty}" x2="${xRight}" y2="${ty}" stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="6 4" opacity="0.92" />
      <text x="${xLeft + 6}" y="${Math.max(ty - 6, yTop + 13)}" font-size="${fontRef}" font-weight="800" fill="#fde047">${label}</text>
    `;
  }
  if (buyCostVal) {
    const by = py(buyCostVal);
    refLinesHtml += `
      <line x1="${xLeft}" y1="${by}" x2="${xRight}" y2="${by}" stroke="#60a5fa" stroke-width="1.5" stroke-dasharray="3 3" opacity="0.9" />
      <text x="${xRight - 6}" y="${by - 5}" text-anchor="end" font-size="${fontRef}" font-weight="800" fill="#93c5fd">📥 買價 ${fmtNum(buyCostVal)}</text>
    `;
  }

  // Render Large, High-Contrast Buy ▲ and Sell ▼ Pill Badges!
  let markersHtml = '';
  markers.forEach(m => {
    const b = bars[m.idx];
    const bw = m.text.length >= 4 ? 60 : 42;
    const bh = 22;
    const x = Math.min(Math.max(cx(m.idx), xLeft + bw / 2 + 2), xRight - bw / 2 - 2);

    if (m.type === 'buy') {
      const tipY = py(b.low) + 5;
      const boxY = Math.min(tipY + 6, yBot - bh - 1);
      markersHtml += `
        <g pointer-events="none">
          <polygon points="${cx(m.idx)},${tipY - 3} ${cx(m.idx) - 5},${boxY} ${cx(m.idx) + 5},${boxY}" fill="#dc2626" />
          <rect x="${x - bw / 2}" y="${boxY}" width="${bw}" height="${bh}" rx="5" fill="#dc2626" stroke="#fecaca" stroke-width="1.2" />
          <text x="${x}" y="${boxY + 15.5}" text-anchor="middle" font-size="12.5" font-weight="800" fill="#ffffff">${m.text}</text>
        </g>
      `;
    } else {
      const tipY = py(b.high) - 5;
      const boxY = Math.max(tipY - bh - 6, yTop + 1);
      markersHtml += `
        <g pointer-events="none">
          <polygon points="${cx(m.idx)},${tipY + 3} ${cx(m.idx) - 5},${boxY + bh} ${cx(m.idx) + 5},${boxY + bh}" fill="#15803d" />
          <rect x="${x - bw / 2}" y="${boxY}" width="${bw}" height="${bh}" rx="5" fill="#15803d" stroke="#bbf7d0" stroke-width="1.2" />
          <text x="${x}" y="${boxY + 15.5}" text-anchor="middle" font-size="12.5" font-weight="800" fill="#ffffff">${m.text}</text>
        </g>
      `;
    }
  });

  svg.innerHTML = `
    ${gridHtml}
    ${refLinesHtml}
    ${candlesHtml}
    ${isMid ? buildMALine('ma20', '#3b82f6', 1.7) : (showExtra ? buildMALine('ma60', '#a855f7', 2.0) : '')}
    ${isMid ? buildMALine('ma60', '#a855f7', 3.6) : buildMALine('ma20', '#3b82f6', 3.4)}
    ${showExtra ? buildMALine('ma5', '#f59e0b', 1.8) : ''}
    ${markersHtml}
    <line x1="${xLeft}" y1="${sepY}" x2="${xRight}" y2="${sepY}" stroke="#334155" stroke-width="1" />
    <text x="${xLeft - 6}" y="${vTop + 12}" text-anchor="end" font-size="${fontAxis - 1}" fill="#94a3b8">量(張)</text>
    ${volsHtml}
    <line x1="${xLeft}" y1="${vBot}" x2="${xRight}" y2="${vBot}" stroke="#334155" stroke-width="1" />
    ${datesHtml}
    <line id="crosshair-x" x1="0" y1="${yTop}" x2="0" y2="${vBot}" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="3 3" visibility="hidden" />
    ${hitsHtml}
  `;

  const readout = el('hover-readout');
  const cross = document.getElementById('crosshair-x');
  const showBarInfo = (b) => {
    const isRed = b.close >= b.open;
    const cHex = isRed ? '#fca5a5' : '#86efac';
    const kdStr = b.k !== undefined ? ` ｜ KD <b>${b.k}/${b.d}</b>` : '';
    const maInfo = isMid
      ? `<span style="color:#d8b4fe">紫線(60日) <b>${b.ma60 ?? '--'}</b></span>`
      : `<span style="color:#60a5fa">藍線(20日) <b>${b.ma20 ?? '--'}</b></span>`;
    readout.innerHTML = `📅 <b>${b.date}</b> ｜ 收盤 <span style="color:${cHex}"><b>${b.close} 元</b></span>（高 ${b.high} / 低 ${b.low}）｜ ${maInfo}${kdStr} ｜ 量 <b>${fmtInt(b.volumeLots)} 張</b>`;
  };

  showBarInfo(bars[bars.length - 1]);

  svg.querySelectorAll('.bar-hit').forEach(rect => {
    rect.addEventListener('mouseenter', () => {
      const idx = Number(rect.getAttribute('data-idx'));
      const x = cx(idx);
      cross.setAttribute('x1', x);
      cross.setAttribute('x2', x);
      cross.setAttribute('visibility', 'visible');
      showBarInfo(bars[idx]);
    });
  });

  svg.addEventListener('mouseleave', () => {
    cross.setAttribute('visibility', 'hidden');
    showBarInfo(bars[bars.length - 1]);
  });

  // Mobile finger-slide inspection on K-line chart
  const handleTouch = (e) => {
    const touch = e.touches?.[0];
    if (!touch) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((touch.clientX - rect.left) / rect.width) * W;
    const idx = Math.min(bars.length - 1, Math.max(0, Math.floor((svgX - xLeft) / stepX)));
    const x = cx(idx);
    cross.setAttribute('x1', x);
    cross.setAttribute('x2', x);
    cross.setAttribute('visibility', 'visible');
    showBarInfo(bars[idx]);
  };
  svg.addEventListener('touchstart', handleTouch, { passive: true });
  svg.addEventListener('touchmove', handleTouch, { passive: true });
}

// 【模組 4-3：建議買進股數計算器（與頂端模式 A / 模式 B 連動並寫入 localStorage）】
function recalcRisk() {
  const entry = Number(el('c-entry')?.value) || 0;
  const stop = Number(el('c-stop')?.value) || 0;

  saveBudgetInputsToStorage();
  updateTopBarSummary();

  if (entry <= 0) return;

  const sz = computePositionSize(entry, stop);
  const target2R = stop > 0 && entry > stop ? +(entry + (entry - stop) * 2).toFixed(2) : null;

  if (sz.emptyBudget) {
    el('r-shares').textContent = '請於上方輸入預計投入金額';
    el('r-lots-hint').textContent = '輸入後自動記憶於瀏覽器，下次開啟免重填';
    el('r-cost').textContent = '--';
    const costPctEl = el('r-cost-pct');
    if (costPctEl) costPctEl.textContent = state.budgetMode === 'single' ? '模式 A：直接以單筆預算為上限（不乘25%）' : '模式 B：受單檔最高資金上限控管';
    el('r-max-loss').textContent = '--';
    el('r-loss-pct').textContent = '';
    el('r-target').textContent = target2R ? `${fmtNum(target2R)} 元` : '--';
    return;
  }

  if (!sz.valid) {
    el('r-shares').textContent = '無效停損';
    el('r-lots-hint').textContent = '停損價須低於最新收盤價／買進價';
    el('r-cost').textContent = '--';
    el('r-max-loss').textContent = '無效停損';
    el('r-loss-pct').textContent = '';
    el('r-target').textContent = '--';
    return;
  }

  state.lastSuggestedShares = sz.shares > 0 ? sz.shares : 100;

  let hint = `共 ${fmtInt(sz.shares)} 股`;
  if (sz.mode === 'single') {
    hint += sz.cappedByPos
      ? `（已用滿單筆預算 ${fmtInt(sz.amount)} 元上限）`
      : `（因停損距離較寬，由 ${sz.riskPct}% 風控自動縮減股數）`;
  } else {
    hint += sz.cappedByPos
      ? `（已受單檔最高資金上限 ${sz.maxPosPct}% 限制）`
      : `（由單筆最大虧損 ${sz.riskPct}% 風控決定）`;
  }

  const posRatio = sz.amount > 0 ? ((sz.investAmt / sz.amount) * 100).toFixed(1) : '0.0';
  const lossRatio = sz.amount > 0 ? ((sz.estLossAmt / sz.amount) * 100).toFixed(2) : '0.00';

  el('r-shares').textContent = sz.lotsText;
  el('r-lots-hint').textContent = hint;
  el('r-cost').textContent = `${fmtInt(sz.investAmt)} 元`;
  const costPctEl = el('r-cost-pct');
  if (costPctEl) {
    costPctEl.textContent = sz.mode === 'single'
      ? `佔本筆預算 ${posRatio}%（上限 ${fmtInt(sz.amount)} 元，不打折）`
      : `佔總操作資金 ${posRatio}%（上限 ${sz.maxPosPct}%）`;
  }
  const feeNote = sz.minFeeApplied ? '最低40元手續費緩衝' : '0.6%稅費';
  el('r-max-loss').textContent = `-${fmtInt(sz.estLossAmt)} 元`;
  el('r-loss-pct').textContent = `${sz.mode === 'single' ? '佔本筆預算' : '佔總資金'} ${lossRatio}%（每股風險含${feeNote} = ${fmtNum(sz.perShareRisk)} 元）`;
  el('r-target').textContent = target2R ? `${fmtNum(target2R)} 元` : '--';
}

// Open / Save / Remove Position in Automatic Sell Alert Butler
function openSimDrawer() {
  const s = state.selectedStock;
  if (!s || !s.kline) return;
  const drawer = el('sim-drawer');
  const held = (state.positions || []).find(p => p.code === s.code);
  const tl = getTrafficLight(s);

  if (held) {
    el('sim-buy').value = held.buyPrice;
    el('sim-shares').value = held.shares;
    el('sim-stop').value = held.stopPrice;
    el('sim-target').value = held.targetPrice;
    el('sim-horizon').value = held.horizon === 'mid' ? 'mid' : 'short';
    el('sim-is-paper').checked = held.isSim !== false;
  } else {
    el('sim-buy').value = s.kline.close;
    el('sim-shares').value = state.lastSuggestedShares || 100;
    el('sim-stop').value = tl.stopPrice;
    el('sim-target').value = tl.targetPrice;
    el('sim-horizon').value = state.strategyHorizon;
    el('sim-is-paper').checked = true;
  }
  drawer.classList.add('open');
}

async function saveSimPosition() {
  const s = state.selectedStock;
  if (!s) return;
  const buyVal = Number(el('sim-buy').value) || s.kline.close;
  const entry = {
    code: s.code,
    name: s.name,
    buyPrice: buyVal,
    peakPrice: Math.max(buyVal, s.kline.close),
    shares: Math.max(1, Math.round(Number(el('sim-shares').value) || 100)),
    stopPrice: Number(el('sim-stop').value) || s.kline.suggestedStopLoss,
    targetPrice: Number(el('sim-target').value) || +(s.kline.close * 1.08).toFixed(2),
    horizon: el('sim-horizon').value === 'mid' ? 'mid' : 'short',
    buyDate: new Date().toISOString().slice(0, 10),
    isSim: el('sim-is-paper').checked
  };
  const nextList = [...state.positions];
  const idx = nextList.findIndex(x => x.code === entry.code);
  if (idx >= 0) nextList[idx] = entry;
  else nextList.unshift(entry);

  state.positions = nextList;
  writeLocalJson(LS_POSITIONS, state.positions);
  el('sim-drawer').classList.remove('open');
  renderButler();
  selectStock(s);

  fetch('/api/positions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'upsert', position: entry })
  }).catch(() => {});
}

async function removePosition(code) {
  if (!code) return;
  state.positions = state.positions.filter(x => x.code !== code);
  writeLocalJson(LS_POSITIONS, state.positions);
  renderButler();
  if (state.selectedStock) selectStock(state.selectedStock);
  else renderList();

  fetch('/api/positions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'remove', code })
  }).catch(() => {});
}

// Watchlist toggle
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
  if (state.watchlist.includes(code)) {
    state.watchlist = state.watchlist.filter(c => c !== code);
  } else {
    state.watchlist = [code, ...state.watchlist];
  }
  writeLocalJson(LS_WATCHLIST, state.watchlist);
  updateStarButton();
  renderList();

  fetch('/api/watchlist', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ watchlist: state.watchlist })
  }).catch(() => {});
}

// Instant autocomplete search across all ~1,980 TWSE/TPEx stocks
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
      dropdown.innerHTML = `<div class="search-item" style="color:var(--muted);">找不到符合「${q}」的台股代號或名稱</div>`;
      dropdown.style.display = 'block';
      return;
    }

    dropdown.innerHTML = matches.map(m => `
      <div class="search-item" data-code="${m.code}">
        <span><b>${m.code}</b> ${m.name}</span>
        <span style="font-size:0.76rem; color:var(--muted);">${marketName(m.market)} · ${m.industry}</span>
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

// Wire up events
function init() {
  const savedRisk = localStorage.getItem(LS_RISK_PCT) ?? localStorage.getItem('tw_screener_risk_v2');
  const savedMaxPos = localStorage.getItem(LS_MAXPOS_PCT) ?? localStorage.getItem('tw_screener_maxpos_v2');
  const savedVolB = localStorage.getItem('tw_screener_vol_b_v2');
  const savedVolC = localStorage.getItem('tw_screener_vol_c_v2');
  if (savedRisk !== null && savedRisk !== '') el('top-risk-pct').value = savedRisk;
  if (savedMaxPos !== null && savedMaxPos !== '') el('top-max-pos-pct').value = savedMaxPos;
  if (savedVolB) el('top-vol-breakout').value = savedVolB;
  if (savedVolC) el('top-vol-climax').value = savedVolC;

  const syncBudgetModeUI = () => {
    const isSingle = state.budgetMode !== 'account';
    document.querySelectorAll('.bmode-pill').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-bmode') === state.budgetMode);
    });
    const lblAmt = el('lbl-budget-amt');
    const capInput = el('top-capital');
    const maxPosField = el('field-max-pos');
    if (lblAmt) {
      lblAmt.textContent = isSingle ? '💵 本筆預計投入預算（元）' : '💰 總帳戶操作資金（元）';
    }
    if (capInput) {
      capInput.placeholder = isSingle ? '例如 20000（不乘25%）' : '例如 100000（套用25%上限）';
      capInput.step = isSingle ? '1000' : '10000';
      const storedVal = localStorage.getItem(isSingle ? LS_BUDGET_SINGLE : LS_BUDGET_ACCOUNT);
      capInput.value = storedVal !== null ? storedVal : '';
    }
    if (maxPosField) {
      maxPosField.style.display = isSingle ? 'none' : 'block';
    }
    updateTopBarSummary();
  };

  document.querySelectorAll('.bmode-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextMode = btn.getAttribute('data-bmode') === 'account' ? 'account' : 'single';
      if (state.budgetMode === nextMode) return;
      state.budgetMode = nextMode;
      localStorage.setItem(LS_BUDGET_MODE, nextMode);
      syncBudgetModeUI();
      recalcRisk();
      renderList();
    });
  });

  syncBudgetModeUI();

  // Short-Swing vs Mid-Term Horizon Switch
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

  // When changing sim-horizon inside drawer on a new position, auto-fill matching stop & target!
  el('sim-horizon').addEventListener('change', () => {
    const s = state.selectedStock;
    if (!s || !s.kline) return;
    const tlMode = getTrafficLight(s, el('sim-horizon').value);
    if (tlMode.stopPrice) el('sim-stop').value = tlMode.stopPrice;
    if (tlMode.targetPrice) el('sim-target').value = tlMode.targetPrice;
  });

  syncHorizonUI();

  document.querySelectorAll('.tab-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-pill').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeTab = btn.getAttribute('data-tab');
      renderList();
    });
  });

  el('chk-fund').addEventListener('change', (e) => {
    state.onlyFundPass = e.target.checked;
    renderList();
  });

  el('chk-extra-ma').addEventListener('change', (e) => {
    state.showExtraMA = e.target.checked;
    if (state.selectedStock) renderKlineChart(state.selectedStock);
  });

  // Sync active zoom pill with initial mobile/desktop default & bind click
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

  el('btn-tall-chart').addEventListener('click', () => {
    state.tallChart = !state.tallChart;
    el('btn-tall-chart').classList.toggle('active', state.tallChart);
    el('btn-tall-chart').textContent = state.tallChart ? '🗕 恢復高度' : '⛶ 加高圖表';
    if (state.selectedStock) renderKlineChart(state.selectedStock);
  });

  window.addEventListener('resize', () => {
    if (state.selectedStock) renderKlineChart(state.selectedStock);
  });

  el('btn-star').addEventListener('click', toggleWatchlist);
  el('btn-refresh').addEventListener('click', () => loadScreener(true));

  el('btn-line-push').addEventListener('click', async () => {
    const btn = el('btn-line-push');
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ 傳送至 LINE 中...';
    try {
      const rawAmt = Number((el('top-capital')?.value ?? '').trim()) || 0;
      const maxPosPct = Math.max(1, Number(el('top-max-pos-pct')?.value) || 25);
      const effSingleBudget = rawAmt > 0
        ? (state.budgetMode === 'account' ? Math.round(rawAmt * maxPosPct / 100) : Math.round(rawAmt))
        : 0;
      const res = await fetch('/api/line/test-push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          positions: state.positions,
          ...(effSingleBudget > 0 ? { singleBudget: effSingleBudget } : {})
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

  el('btn-open-sim').addEventListener('click', () => {
    const drawer = el('sim-drawer');
    if (drawer.classList.contains('open')) drawer.classList.remove('open');
    else openSimDrawer();
  });
  el('btn-cancel-sim').addEventListener('click', () => el('sim-drawer').classList.remove('open'));
  el('btn-save-sim').addEventListener('click', saveSimPosition);
  el('btn-remove-pos').addEventListener('click', () => {
    if (state.selectedCode) removePosition(state.selectedCode);
  });

  ['top-capital', 'top-risk-pct', 'top-max-pos-pct'].forEach(id => {
    el(id).addEventListener('input', () => {
      recalcRisk();
      renderList();
    });
  });

  ['top-vol-breakout', 'top-vol-climax'].forEach(id => {
    el(id).addEventListener('input', () => {
      localStorage.setItem('tw_screener_vol_b_v2', el('top-vol-breakout').value);
      localStorage.setItem('tw_screener_vol_c_v2', el('top-vol-climax').value);
      renderList();
    });
  });

  ['c-entry', 'c-stop'].forEach(id => {
    el(id).addEventListener('input', recalcRisk);
  });

  setupSearch();
  loadScreener(false);
}

init();
