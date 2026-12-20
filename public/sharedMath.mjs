// 前後端共用台股升降單位（Tick）、元大「投資先生」合法委託價、零股手續費雙模式與結構支撐壓力／費波那契計算模組

/**
 * 取得台股單一價格對應之升降單位（Tick Size）
 */
export function getTaiwanTickSize(price) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return 0.01;
  if (p < 10) return 0.01;
  if (p < 50) return 0.05;
  if (p < 100) return 0.1;
  if (p < 500) return 0.5;
  if (p < 1000) return 1;
  return 5;
}

/**
 * 嚴格依照臺灣證券交易所升降單位級距對齊價格（整數縮放運算，杜絕 IEEE-754 浮點數尾巴）
 * @param {number} price 原始價格
 * @param {'nearest'|'floor'|'ceil'} mode 對齊方向
 * @returns {number} 合法台股價格
 */
export function roundToTaiwanTick(price, mode = 'nearest') {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return 0;

  // 以 1,000,000 倍微米整數縮放，徹底消除 1.13 * 100 = 112.99999999999999 等浮點誤差
  const SCALE = 1000000;
  const scaled = Math.round(p * SCALE);

  let stepScaled = 10000; // 0.01
  let decimals = 2;

  if (scaled < 10 * SCALE) {
    stepScaled = 10000;   // 0.01
    decimals = 2;
  } else if (scaled < 50 * SCALE) {
    stepScaled = 50000;   // 0.05
    decimals = 2;
  } else if (scaled < 100 * SCALE) {
    stepScaled = 100000;  // 0.1
    decimals = 1;
  } else if (scaled < 500 * SCALE) {
    stepScaled = 500000;  // 0.5
    decimals = 1;
  } else if (scaled < 1000 * SCALE) {
    stepScaled = 1000000; // 1
    decimals = 0;
  } else {
    stepScaled = 5000000; // 5
    decimals = 0;
  }

  let units;
  if (mode === 'floor') {
    units = Math.floor(scaled / stepScaled);
  } else if (mode === 'ceil') {
    units = Math.ceil(scaled / stepScaled);
  } else {
    units = Math.round(scaled / stepScaled);
  }

  const aligned = (units * stepScaled) / SCALE;
  return Number(aligned.toFixed(decimals));
}

/**
 * 計算元大「投資先生」App 可直接照抄輸入的合法委託價與停損條件單價格
 * @param {number} close 最新收盤價（或參考買價）
 * @param {number} rawStopPrice 原始停損基準（如前 20 日低點 × 0.985）
 */
export function computeYuantaOrderPrices(close, rawStopPrice) {
  const buyPrice = roundToTaiwanTick(close, 'nearest');
  const stopLossTrigger = roundToTaiwanTick(rawStopPrice, 'floor');
  const stopLossOrderLimit = roundToTaiwanTick(stopLossTrigger * 0.975, 'floor');
  // 台股當日 10% 參考跌停價（依證交所規則跌停價向上取合法 Tick）
  const limitDownRef = roundToTaiwanTick(buyPrice * 0.90, 'ceil');
  const belowLimitDownWarning = stopLossOrderLimit > 0 && limitDownRef > 0 && stopLossOrderLimit < limitDownRef;

  return {
    buyPrice,
    stopLossTrigger,
    stopLossOrderLimit,
    limitDownRef,
    belowLimitDownWarning,
    limitDownNote: belowLimitDownWarning
      ? `⚠️ 停損委託限價（${stopLossOrderLimit} 元）低於以現價估算之參考跌停價（${limitDownRef} 元）；若觸發當日低於跌停價，下單請直接選「跌停價」`
      : `盤中零股無市價單，預留 2.5% 讓價緩衝防急跌穿價不成交`
  };
}

/**
 * 電子零股 1 元低消（預設 6 折）單邊手續費與賣出證交稅
 */
export function calcDiscount1Fee(amount, discount = 0.6) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return 0;
  return Math.max(Math.floor(amt * 0.001425 * discount), 1);
}

export function calcStandard20Fee(amount) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return 0;
  return Math.max(Math.floor(amt * 0.001425), 20);
}

export function calcTaiwanSellTax(amount) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return 0;
  return Math.floor(amt * 0.003);
}

/**
 * 估算賣出淨損益（支援 discount1 / standard20）
 */
export function estimateNetPnl(buyPrice, sellPrice, shares, feeMode = 'discount1') {
  const s = Math.max(0, Math.round(Number(shares) || 0));
  const bp = Number(buyPrice) || 0;
  const sp = Number(sellPrice) || 0;
  if (s <= 0 || bp <= 0 || sp <= 0) return { netPnl: 0, pnlPct: 0, buyCostTotal: 0, sellNetTotal: 0 };

  const buyRaw = Math.round(bp * s);
  const sellRaw = Math.round(sp * s);
  if (feeMode === 'standard20') {
    const buyFee = calcStandard20Fee(buyRaw);
    const sellFee = calcStandard20Fee(sellRaw);
    const tax = calcTaiwanSellTax(sellRaw);
    const buyCostTotal = buyRaw + buyFee;
    const sellNetTotal = sellRaw - sellFee - tax;
    const netPnl = sellNetTotal - buyCostTotal;
    const pnlPct = ((sp - bp) / bp) * 100;
    return { netPnl, pnlPct, buyCostTotal, sellNetTotal };
  }
  const buyFee = calcDiscount1Fee(buyRaw);
  const sellFee = calcDiscount1Fee(sellRaw);
  const tax = calcTaiwanSellTax(sellRaw);
  const buyCostTotal = buyRaw + buyFee;
  const sellNetTotal = sellRaw - sellFee - tax;
  const netPnl = sellNetTotal - buyCostTotal;
  const pnlPct = ((sp - bp) / bp) * 100;
  return { netPnl, pnlPct, buyCostTotal, sellNetTotal };
}

/**
 * 統一無歧義之建議買進股數公式（支援電子零股 1 元低消 discount1 ＆ 一般 20 元低消 standard20）
 */
export function calculateSuggestedPosition(rawClose, rawStopPrice, opts = {}) {
  const mode = opts.mode === 'account' ? 'account' : 'single';
  const feeMode = opts.feeMode === 'standard20' ? 'standard20' : 'discount1';
  const rawAmt = opts.amount !== undefined ? Number(opts.amount) : Number(opts.capital);
  const amount = Number.isFinite(rawAmt) && rawAmt > 0 ? rawAmt : 0;
  const riskPct = Number(opts.riskPct) > 0 ? Number(opts.riskPct) : 1.5;
  const maxPosPct = Number(opts.maxPosPct) > 0 ? Number(opts.maxPosPct) : 25;

  const yuanta = computeYuantaOrderPrices(rawClose, rawStopPrice);
  const buyPrice = yuanta.buyPrice;
  const stopLossTrigger = yuanta.stopLossTrigger;

  if (amount <= 0) {
    return {
      valid: false,
      emptyBudget: true,
      zeroShareWarning: false,
      mode,
      feeMode,
      ...yuanta,
      lotsText: '請於上方輸入預計投入金額',
      shares: 0,
      lots: 0,
      odd: 0,
      investAmt: 0,
      estLossAmt: 0,
      buyFee: 0,
      sellFee: 0,
      sellTax: 0,
      perShareRisk: 0,
      minFeeApplied: false,
      amount: 0,
      effectiveBudget: 0,
      maxPosBudget: 0,
      maxLossDollars: 0,
      maxLossBudget: 0,
      riskPct,
      maxPosPct
    };
  }

  if (!buyPrice || buyPrice <= 0 || !stopLossTrigger || stopLossTrigger <= 0 || buyPrice <= stopLossTrigger) {
    return {
      valid: false,
      emptyBudget: false,
      zeroShareWarning: false,
      mode,
      feeMode,
      ...yuanta,
      lotsText: '⚠️ 停損價異常（須低於買進價）',
      shares: 0,
      lots: 0,
      odd: 0,
      investAmt: 0,
      estLossAmt: 0,
      buyFee: 0,
      sellFee: 0,
      sellTax: 0,
      perShareRisk: 0,
      minFeeApplied: false,
      amount,
      effectiveBudget: mode === 'single' ? amount : amount * (maxPosPct / 100),
      maxPosBudget: mode === 'single' ? amount : amount * (maxPosPct / 100),
      maxLossDollars: amount * (riskPct / 100),
      maxLossBudget: amount * (riskPct / 100),
      riskPct,
      maxPosPct
    };
  }

  const maxRiskRate = riskPct / 100;
  const effectiveBudget = mode === 'single' ? amount : amount * (maxPosPct / 100);
  const maxLossDollars = amount * maxRiskRate;
  const priceDiff = buyPrice - stopLossTrigger;

  let maxSharesByRisk = 0;
  let maxSharesByBudget = 0;
  let perShareRisk = 0;
  let recommendedShares = 0;
  let investAmt = 0;
  let estLossAmt = 0;
  let buyFee = 0;
  let sellFee = 0;
  let sellTax = 0;
  let minFeeApplied = false;

  if (feeMode === 'discount1') {
    // 電子零股 1 元低消（6 折）精準公式
    perShareRisk =
      priceDiff +
      buyPrice * 0.001425 * 0.6 +
      stopLossTrigger * (0.001425 * 0.6 + 0.003);
    maxSharesByRisk = Math.floor(Math.max(0, maxLossDollars - 2) / perShareRisk);
    maxSharesByBudget = Math.floor(Math.max(0, effectiveBudget - 1) / (buyPrice * (1 + 0.001425 * 0.6)));
    recommendedShares = Math.max(0, Math.min(maxSharesByRisk, maxSharesByBudget));

    if (recommendedShares > 0) {
      const rawBuy = Math.round(recommendedShares * buyPrice);
      buyFee = calcDiscount1Fee(rawBuy);
      investAmt = rawBuy + buyFee;

      const rawSell = Math.round(recommendedShares * stopLossTrigger);
      sellFee = calcDiscount1Fee(rawSell);
      sellTax = calcTaiwanSellTax(rawSell);
      const netSell = rawSell - sellFee - sellTax;
      estLossAmt = Math.max(0, investAmt - netSell);
      minFeeApplied = buyFee === 1 || sellFee === 1;
    }
  } else {
    // 一般 20 元低消：維持來回總緩衝 Math.max(Math.round(amount * 0.006), 40)
    const sharesByPctFee = Math.floor(maxLossDollars / (priceDiff + buyPrice * 0.006));
    const sharesByMinFee = maxLossDollars > 40 ? Math.floor((maxLossDollars - 40) / priceDiff) : 0;
    maxSharesByRisk = Math.max(0, Math.min(sharesByPctFee, sharesByMinFee));

    // 確保買進總額（含買進單邊 20 元低消或千分之 1.425）不超過 effectiveBudget
    const byMin20 = effectiveBudget > 20 ? Math.floor((effectiveBudget - 20) / buyPrice) : 0;
    const byPct20 = Math.floor(effectiveBudget / (buyPrice * (1 + 0.001425)));
    maxSharesByBudget = Math.max(0, Math.min(byMin20, byPct20) || (effectiveBudget >= buyPrice + 20 ? 1 : 0));
    // 若預算足夠高 (> 14,035 元)，單邊手續費走比例制而非 20 元低消，取精確上限
    let candBudget = Math.floor(effectiveBudget / buyPrice);
    while (candBudget > 0 && Math.round(candBudget * buyPrice) + calcStandard20Fee(Math.round(candBudget * buyPrice)) > effectiveBudget) {
      candBudget--;
    }
    maxSharesByBudget = Math.max(0, candBudget);

    recommendedShares = Math.max(0, Math.min(maxSharesByRisk, maxSharesByBudget));
    if (recommendedShares > 0) {
      const rawBuy = Math.round(recommendedShares * buyPrice);
      buyFee = calcStandard20Fee(rawBuy);
      investAmt = rawBuy + buyFee;
      const roundTripBuffer = Math.max(Math.round(rawBuy * 0.006), 40);
      minFeeApplied = Math.round(rawBuy * 0.006) < 40;
      perShareRisk = priceDiff + roundTripBuffer / recommendedShares;
      estLossAmt = Math.round(recommendedShares * priceDiff) + roundTripBuffer;
    } else {
      perShareRisk = priceDiff + Math.max(buyPrice * 0.006, 40);
    }
  }

  const lots = Math.floor(recommendedShares / 1000);
  const odd = recommendedShares % 1000;
  const zeroShareWarning = recommendedShares < 1;

  let lotsText = '❌ 本筆預算或風控額度不足 1 股，請直接跳過此標的';
  if (recommendedShares > 0) {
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
    zeroShareWarning,
    zeroShareText: '❌ 本筆預算或風控額度不足 1 股，請直接跳過此標的',
    mode,
    feeMode,
    ...yuanta,
    shares: recommendedShares,
    recommendedShares,
    lots,
    odd,
    lotsText,
    investAmt,
    estLossAmt,
    buyFee,
    sellFee,
    sellTax,
    perShareRisk: +perShareRisk.toFixed(3),
    minFeeApplied,
    maxSharesByRisk,
    maxSharesByBudget,
    cappedByPos: maxSharesByBudget < maxSharesByRisk,
    amount,
    effectiveBudget: Math.round(effectiveBudget),
    maxPosBudget: Math.round(effectiveBudget),
    maxLossDollars: Math.round(maxLossDollars),
    maxLossBudget: Math.round(maxLossDollars),
    riskPct,
    maxPosPct
  };
}

/**
 * 計算近 60 日結構壓力區（R1/R2）、支撐區（S1/S2）、防撞天花板警示（<3%）與費波那契回檔／擴展價位
 */
export function computeStructureLevels(bars, rawClose, isTaiwan = true) {
  if (!Array.isArray(bars) || bars.length === 0) return null;
  const close = Number(rawClose) || bars[bars.length - 1]?.close || 0;
  if (close <= 0) return null;

  const align = (val, mode = 'nearest') => {
    if (!Number.isFinite(val) || val <= 0) return 0;
    return isTaiwan ? roundToTaiwanTick(val, mode) : Number(val.toFixed(2));
  };

  const recent20 = bars.slice(-20);
  const recent60 = bars.slice(-60);

  let rawR1 = -Infinity, rawS1 = Infinity;
  for (const b of recent20) {
    if (b.high > rawR1) rawR1 = b.high;
    if (b.low < rawS1) rawS1 = b.low;
  }

  let rawR2 = -Infinity, rawS2 = Infinity;
  for (const b of recent60) {
    if (b.high > rawR2) rawR2 = b.high;
    if (b.low < rawS2) rawS2 = b.low;
  }

  const r1 = align(rawR1, 'nearest');
  const r2 = align(rawR2, 'nearest');
  const s1 = align(rawS1, 'nearest');
  const s2 = align(rawS2, 'nearest');

  // 找出高於最新收盤價的最近壓力價（R1 或 R2）
  const higherRes = [r1, r2].filter(r => r > close);
  const nearestResistance = higherRes.length > 0 ? Math.min(...higherRes) : null;
  const nearestResistanceLabel = nearestResistance !== null
    ? (nearestResistance === r1 ? 'R1(20日高)' : 'R2(60日高)')
    : '已創60日新高';
  const resistanceRoomPct = nearestResistance !== null
    ? +(((nearestResistance - close) / close) * 100).toFixed(2)
    : null;
  const nearResistanceWarning = resistanceRoomPct !== null && resistanceRoomPct < 3.0;
  const nearResistanceText = nearResistanceWarning
    ? `⚠️ 逼近前高壓力（空間 ${resistanceRoomPct.toFixed(1)}%），留意解套賣壓`
    : '';

  const supportDistS1Pct = s1 > 0 ? +(((close - s1) / close) * 100).toFixed(2) : 0;

  // 費波那契參考價位（近 20 日高低價差 D = R1 - S1）
  const diff20 = Math.max(0, rawR1 - rawS1);
  const fib = {
    fib382: align(rawR1 - diff20 * 0.382, 'nearest'),
    fib500: align(rawR1 - diff20 * 0.5, 'nearest'),
    fib618: align(rawR1 - diff20 * 0.618, 'nearest'),
    ext1272: align(rawS1 + diff20 * 1.272, 'nearest'),
    ext1618: align(rawS1 + diff20 * 1.618, 'nearest')
  };

  return {
    r1,
    r2,
    s1,
    s2,
    nearestResistance,
    nearestResistanceLabel,
    resistanceRoomPct,
    nearResistanceWarning,
    nearResistanceText,
    supportDistS1Pct,
    fib
  };
}

/**
 * 持股管家「波段最高價追蹤與動態保本／移動鎖利防守價」（對齊合法台股 Tick）
 * 支援兩種防守風格（defenseStyle）：
 * - 'standard'（預設既有防線）：+5% ~ <+8% 保本（買價×1.008 ceil）；>= +8% 移動鎖利（最高價×0.96 floor）
 * - 'anti_whipsaw'（10年回測防洗盤寬版）：+12% ~ <+18% 保本（買價×1.008 ceil）；>= +18% 寬版移動鎖利（最高價×0.92 floor）
 */
export function computeDynamicDefense(position, currentPrice, bars = []) {
  const defenseStyle = position?.defenseStyle === 'anti_whipsaw' ? 'anti_whipsaw' : 'standard';
  const buyPrice = Number(position?.buyPrice) || Number(currentPrice) || 0;
  const cur = Number(currentPrice) || buyPrice;
  const rawHighest = Math.max(
    buyPrice,
    Number(position?.highestPrice) || 0,
    Number(position?.peakPrice) || 0,
    cur
  );

  let highestPrice = rawHighest;
  const buyDate = position?.buyDate || '2000-01-01';
  if (Array.isArray(bars)) {
    for (const b of bars) {
      if (b.date >= buyDate && b.high > highestPrice) {
        highestPrice = b.high;
      }
    }
  }

  const baseStop = roundToTaiwanTick(Number(position?.stopPrice) || buyPrice * 0.95, 'floor');
  const rawTarget = Number(position?.targetPrice) || (buyPrice + Math.max(buyPrice - baseStop, buyPrice * 0.03) * 2);
  const targetPrice = roundToTaiwanTick(rawTarget, 'nearest');

  const maxGainPct = buyPrice > 0 ? ((highestPrice - buyPrice) / buyPrice) * 100 : 0;
  const currentPnlPct = buyPrice > 0 ? ((cur - buyPrice) / buyPrice) * 100 : 0;

  let stage = 'initial'; // 'initial' | 'breakeven' | 'trailing'
  let suggestedDefensePrice = baseStop;
  let stageBadge = `🛑 維持原始停損防守（${baseStop} 元）`;
  let stageAdvice = `目前最高漲幅 +${maxGainPct.toFixed(1)}%（未滿 +5%），請維持「投資先生」原始停損條件單 ${baseStop} 元。`;

  if (defenseStyle === 'anti_whipsaw') {
    stageAdvice = `防洗盤寬版：未滿 +12% 維持原始停損（${baseStop} 元），給股價呼吸空間`;
    if (maxGainPct >= 18.0) {
      const lockStop = roundToTaiwanTick(highestPrice * 0.92, 'floor');
      suggestedDefensePrice = Math.max(baseStop, lockStop);
      stage = 'trailing';
      stageBadge = `🌊 寬版移動鎖利（高點回檔 8%：${suggestedDefensePrice} 元，讓大波段獲利奔跑）`;
      stageAdvice = `🌊 寬版移動鎖利已啟動，建議將條件單停損上移至高點回檔 8%（波段最高 ${highestPrice} 元 × 0.92 = ${suggestedDefensePrice} 元）`;
    } else if (maxGainPct >= 12.0) {
      const beStop = roundToTaiwanTick(buyPrice * 1.008, 'ceil');
      suggestedDefensePrice = Math.max(baseStop, beStop);
      stage = 'breakeven';
      stageBadge = `🛡️ 寬版保本門檻（+12%達標，停損上移至保本價 ${suggestedDefensePrice} 元）`;
      stageAdvice = `🛡️ 寬版保本門檻已達標，建議將投資先生條件單停損上移至保本價（買進價 ${buyPrice} × 1.008 = ${suggestedDefensePrice} 元）`;
    }
  } else {
    if (maxGainPct >= 8.0) {
      const lockStop = roundToTaiwanTick(highestPrice * 0.96, 'floor');
      suggestedDefensePrice = Math.max(baseStop, lockStop);
      stage = 'trailing';
      stageBadge = `🔒 啟動移動鎖利（高點回檔 4%：${suggestedDefensePrice} 元）`;
      stageAdvice = `🔒 啟動移動鎖利，建議將條件單停損上移至高點回檔 4%（波段最高 ${highestPrice} 元 × 0.96 = ${suggestedDefensePrice} 元）`;
    } else if (maxGainPct >= 5.0) {
      const beStop = roundToTaiwanTick(buyPrice * 1.008, 'ceil');
      suggestedDefensePrice = Math.max(baseStop, beStop);
      stage = 'breakeven';
      stageBadge = `🛡️ 已達保本門檻（保本防守價：${suggestedDefensePrice} 元）`;
      stageAdvice = `🛡️ 已達保本門檻，建議將投資先生條件單停損上移至保本價（買進價 ${buyPrice} × 1.008 = ${suggestedDefensePrice} 元）`;
    }
  }

  const orderLimit = roundToTaiwanTick(suggestedDefensePrice * 0.975, 'floor');

  return {
    defenseStyle,
    buyPrice,
    currentPrice: cur,
    highestPrice: +highestPrice.toFixed(2),
    baseStop,
    targetPrice,
    maxGainPct: +maxGainPct.toFixed(2),
    currentPnlPct: +currentPnlPct.toFixed(2),
    stage,
    suggestedDefensePrice,
    suggestedOrderLimit: orderLimit,
    stageBadge,
    stageAdvice
  };
}

/**
 * v4.2 前後端共用：A / B / C 綜合量化評級（零 AI、純數據與風控規則）
 * @param {object} stock - 個股物件（含 kline、rs20ExcessPct、inst5dVolSharePct、hasMineNews 等）
 * @param {object} [options] - { hasMine, mineTitle, dynVol, strategyHorizon, marketBear }
 */
export function computeStockGrade(stock, options = {}) {
  const k = stock?.kline || {};
  const hasMine = Boolean(options.hasMine ?? stock?.hasMineNews);
  const climaxWarning = Boolean(options.dynVol ? options.dynVol.climaxWarning : k.climaxWarning);
  const oddLotLowLiquidity = Boolean(options.dynVol ? options.dynVol.oddLotLowLiquidity : k.oddLotLowLiquidity);
  const nearResistance = Boolean(k.structure?.nearResistanceWarning);
  const strategyHorizon = options.strategyHorizon === 'mid' ? 'mid' : 'short';
  const marketBear = Boolean(options.marketBear);

  let stopRiskPct = Number.isFinite(Number(k.stopRiskPct)) ? Number(k.stopRiskPct) : 0;
  if (strategyHorizon === 'mid' && Number(k.close) > 0 && Number(k.midStopLoss) > 0) {
    stopRiskPct = +(((Number(k.close) - Number(k.midStopLoss)) / Number(k.close)) * 100).toFixed(2);
  }
  const maxSafeStopPct = strategyHorizon === 'mid' ? 10 : 8;
  const gradeAStopPct = strategyHorizon === 'mid' ? 8 : 6.5;
  const stopRiskHigh = stopRiskPct > maxSafeStopPct;

  const avoidReasons = [];
  if (stock?.isRestricted) avoidReasons.push('處置/全額交割');
  if (hasMine) avoidReasons.push('近14日地雷重訊');
  if (stopRiskHigh) avoidReasons.push(`停損過遠(${stopRiskPct.toFixed(1)}%)`);
  if (climaxWarning) avoidReasons.push('3倍爆量過熱');
  if (nearResistance) avoidReasons.push('逼近前高壓力');

  const basePass = Boolean(strategyHorizon === 'mid' ? stock?.midGreen : stock?.all3GatesPass);
  let rawScore = basePass ? 52 : 32;

  if (k.trendAligned60) rawScore += 12;

  if (stopRiskPct > 0 && stopRiskPct <= (strategyHorizon === 'mid' ? 7.5 : 6)) rawScore += 10;
  else if (stopRiskPct > 0 && stopRiskPct <= maxSafeStopPct) rawScore += 4;

  const hasRs20 = stock?.rs20ExcessPct !== null && stock?.rs20ExcessPct !== undefined && Number.isFinite(Number(stock.rs20ExcessPct));
  const rs20 = hasRs20 ? Number(stock.rs20ExcessPct) : null;
  if (rs20 !== null) {
    if (rs20 >= 2) rawScore += 8;
    else if (rs20 > 0) rawScore += 4;
  }

  if (k.vcpTight) rawScore += 8;

  const hasInstShare = stock?.inst5dVolSharePct !== null && stock?.inst5dVolSharePct !== undefined && Number.isFinite(Number(stock.inst5dVolSharePct));
  const instShare = hasInstShare ? Number(stock.inst5dVolSharePct) : null;
  if (instShare !== null) {
    if (instShare >= 10) rawScore += 8;
    else if (instShare >= 5) rawScore += 4;
  }

  if (k.kdMacdResonance) rawScore += 6;
  if (stock?.undercutReversal) rawScore += 6;
  if (k.breakout20High) rawScore += 5;

  if (oddLotLowLiquidity) rawScore -= 8;
  if (stock?.upcomingExDividend) rawScore -= 6;
  rawScore -= 22 * avoidReasons.length;

  const score = Math.max(0, Math.min(100, Math.round(rawScore)));

  let grade = 'B';
  let priority = 2;
  let badgeLabel = '🟡 B級次選';

  if (avoidReasons.length > 0) {
    grade = 'C';
    priority = 1;
    badgeLabel = '🔴 建議避開';
  } else if (
    score >= 70 &&
    !oddLotLowLiquidity &&
    stopRiskPct > 0 &&
    stopRiskPct <= gradeAStopPct &&
    (k.trendAligned60 || (rs20 !== null && rs20 > 0) || k.vcpTight)
  ) {
    if (marketBear) {
      grade = 'B';
      priority = 2;
      badgeLabel = '🟡 B級(大盤雙紅燈)';
    } else {
      grade = 'A';
      priority = 3;
      badgeLabel = '🟢 A級首選';
    }
  }

  return {
    grade,
    priority,
    score,
    badgeLabel,
    avoidReasons
  };
}

/**
 * v4.3 前後端共用：實戰／模擬已平倉戰績統計（勝率、平均賺賠、賺賠比、獲利因子、每筆期望值）
 * @param {Array<object>} closedTrades
 */
export function computeTradeStats(closedTrades = []) {
  const arr = Array.isArray(closedTrades) ? closedTrades : [];
  const calcGroup = (list) => {
    const count = list.length;
    let wins = 0;
    let losses = 0;
    let sumWin = 0;
    let sumLossAbs = 0;
    let totalNetPnl = 0;

    for (const t of list) {
      const pnl = Number(t?.netPnl);
      if (!Number.isFinite(pnl)) continue;
      totalNetPnl += pnl;
      if (pnl > 0) {
        wins++;
        sumWin += pnl;
      } else if (pnl < 0) {
        losses++;
        sumLossAbs += Math.abs(pnl);
      }
    }

    const winRatePct = count > 0 ? +((wins / count) * 100).toFixed(1) : 0;
    const avgWin = wins > 0 ? Math.round(sumWin / wins) : 0;
    const avgLoss = losses > 0 ? Math.round(sumLossAbs / losses) : 0;
    const payoffRatio = avgLoss > 0 ? +(avgWin / avgLoss).toFixed(2) : (avgWin > 0 ? null : 0);
    const profitFactor = sumLossAbs > 0 ? +(sumWin / sumLossAbs).toFixed(2) : (sumWin > 0 ? null : 0);
    const expectancy = count > 0 ? Math.round(totalNetPnl / count) : 0;

    return {
      count,
      wins,
      losses,
      winRatePct,
      totalNetPnl: Math.round(totalNetPnl),
      avgWin,
      avgLoss,
      payoffRatio,
      profitFactor,
      expectancy
    };
  };

  const real = arr.filter(t => t?.isSim === false);
  const sim = arr.filter(t => t?.isSim !== false);
  return {
    real: calcGroup(real),
    sim: calcGroup(sim),
    all: calcGroup(arr)
  };
}
