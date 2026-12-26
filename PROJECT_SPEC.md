# 台股小資金零股短波段看盤工具 × 純新聞趨勢專區 — 永久系統規格書（`PROJECT_SPEC.md`｜v4 最終定稿封版）

> **長期獨立運作憲法聲明：**
> 本系統為「零 AI API 依賴、零付費金鑰、零月租成本」之台股量化波段選股、盤中 5 分鐘賣出雷達與純新聞／官方重訊趨勢追蹤系統。**全程不串接任何 AI 模型 API、無須申請或填寫任何付費金鑰。** 後續任何維護或擴充，皆須嚴格遵守本文件所載之「六大既有防呆鐵則」與「十四項實戰封版規格」。

---

## 一、專案檔案架構與職責

* **`public/sharedMath.mjs`**：前後端 100% 共用計價與風控數學核心。實作台股升降單位對齊 `roundToTaiwanTick(price, mode)`、元大「投資先生」合法委託價 `computeYuantaOrderPrices()`、電子零股 1 元低消／一般 20 元低消雙模式股數與精確稅費計算 `calculateSuggestedPosition()`、近 60 日結構支撐壓力與費波那契價位 `computeStructureLevels()`、以及持股動態保本與移動鎖利防線 `computeDynamicDefense()`。
* **`public/sectorMap.mjs`**：前後端共用細分題材族群對照表與防誤匹配字典。收錄台股 17 大實戰題材（PCB/CCL、ABF載板、散熱/液冷、矽光子/CPO、重電/儲能、貨櫃/散裝/航空、AI伺服器、半導體/IC設計、先進封裝/CoWoS、記憶體、機器人、網通/低軌衛星、軍工航太、金融壽險、生技醫療）與美股熱門科技題材（AI晶片、雲端巨頭、半導體設備、電力核能、軟體SaaS），支援單股多標籤與官方數字產業代碼中文轉譯，並維護 `AMBIGUOUS_TW_NAMES`（2 字通用詞防誤匹配表）。
* **`src/dataEngine.mjs`**：核心市場資料與四維量化選股引擎。負責建立官方上市／上櫃 `marketMap`（`.TW` / `.TWO` 動態路由）、Yahoo Finance 4 併發／350ms 限流與 `query1`/`query2` 雙網域退避重試、1 年期還原權息 K 線運算、三竹 `1/3` 遞迴 KD、MACD、雙大盤紅綠燈（TWII + OTC）、美股隔夜三大指標（`^SOX`、`^IXIC`、`TSM`）、處置股／全額交割過濾、除權息 7 日預告、盤中持股輕量即時報價與連虧熔斷評估。
* **`src/newsEngine.mjs`**：零費用「📰 時事新聞與官方重訊趨勢專區」引擎。串接證交所／櫃買中心每日官方重大訊息公開 JSON 與 Google News／Yahoo 奇摩股市免費公開 RSS，執行 2 字通用詞與短英文代碼防誤匹配、廣告雜訊過濾、規則式事件分類（地雷／營收財報／訂單法說／一般）、同檔近 14 日合併、話題起點漲跌幅計算，以及「高檔利多出貨」技術位階交叉檢核。
* **`src/cloudStore.mjs`**：零成本雲端永久記憶庫。透過私密 GitHub Secret Gist 雙檔案架構（`tw-stock-butler-memory.json` 與 `tw-stock-news-cache.json`，無 Token 時自動退回本機 `data/*_mirror.json`）永久保存：持股明細（含 `highestPrice` 與 `lastAlertRecord` 同日防洗版紀錄）、已平倉戰績（`closedTrades`，區分實戰／模擬）、自選股（`watchlist`）、`lineUserId`、`lineSingleBudget`、每日警報去重（`alertDedup`）與新聞重訊快取，徹底防止免費雲端主機休眠重啟遺失狀態。
* **`src/lineBot.mjs`**：LINE Messaging API 推播與互動機器人。實作盤中 5 分鐘持股賣出雷達（`runIntradayHoldingsRadar`）、每日 08:30 美股重挫撤單警報（`runMorningUsCrashCheck`）、每日 16:10 收盤日報暨破月線（`20MA`）檢查、系統異常每日限報 1 次通報（`reportSystemErrorOncePerDay`），以及聊天室指令查股／帶預算試算。`sendLineReply` 內建 `replyToken` 過期（如 Render 免費主機冷啟動逾時）自動退回 `sendLinePush` 機制，且 Webhook 事件層完整包覆 `try/catch` 回傳友善錯誤提示，杜絕靜默無回應。
* **`src/server.mjs`**：Node.js 原生 HTTP 伺服器（預設 `0.0.0.0:3888`）。提供靜態資源、`APP_ACCESS_PIN` 簡易訪問密碼鎖、`CRON_SECRET` 驗證與 `< 1 秒` 非同步背景防逾時排程端點群（內建 `isRunning` 互斥鎖與台北時間常駐排程器）。
* **`public/index.html`、`public/app.js`、`public/styles.css`**：手機優先深色介面（Dark Mode `#0f172a` / `#1e293b`），提供「🚦 台股紅綠燈選股」與「📰 時事新聞趨勢專區」雙分頁切換、無遮擋互動式日 K 線 SVG（疊加 5/20/60MA、成交量副圖、R1/R2 紅色虛線與 S1/S2 綠色虛線）及 `localStorage` 全參數自動記憶。

---

## 二、所有外部免費公開 API ／ RSS 網址與欄位對應表（維修速查手冊）

> 所有外部請求皆強制帶入標準瀏覽器 `User-Agent`，並具備 Timeout 與 `try/catch` 單點容錯及模糊欄位匹配（`pickFuzzyField`）。

### 1. 台股基本資料與雙市場路由（`marketMap`）
| 用途 | 免費公開網址 | 關鍵欄位對應 |
| :--- | :--- | :--- |
| 上市公司基本資料（`.TW`） | `https://openapi.twse.com.tw/v1/opendata/t187ap03_L` | `公司代號`、`公司簡稱`、`公司名稱`、`產業別` |
| 上櫃公司基本資料（`.TWO`） | `https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O` | `SecuritiesCompanyCode`、`CompanyAbbreviation`、`CompanyName`、`SecuritiesIndustryCode` |

### 2. 股價 K 線、即時報價與大盤／美股指數
| 用途 | 免費公開網址 | 關鍵欄位對應與備註 |
| :--- | :--- | :--- |
| 台股個股 1 年日 K（還原權息） | `https://query1.finance.yahoo.com/v8/finance/chart/{CODE}.{TW\|TWO}?range=1y&interval=1d`（備援 `query2`） | `timestamp[]`、`indicators.quote[0].{open,high,low,close,volume}`、`indicators.adjclose[0].adjclose`（成交量除以 `1000` 為張；`adjclose` 空值退回係數 `1`） |
| 盤中持股 5 分鐘輕量報價 | `https://query1.finance.yahoo.com/v8/finance/chart/{CODE}.{TW\|TWO}?range=2d&interval=5m` | `meta.regularMarketPrice`、`meta.regularMarketDayHigh`、`meta.regularMarketVolume`、`meta.regularMarketTime`（驗證台北當日且量 `> 0`） |
| 台灣加權指數（TWII）日 K | `https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=9mo&interval=1d` | `timestamp[]`、`indicators.quote[0].close` |
| 櫃買指數（OTC）歷史／當月日 K | `https://www.tpex.org.tw/www/zh-tw/indexInfo/inx?date=YYYY/MM/01&response=json` 及 `https://www.tpex.org.tw/openapi/v1/tpex_index` | `tables[0].data`（`row[0]` 日期、`row[4]` 收盤指數）；OpenAPI 為 `Date`、`Close` |
| 隔夜美股三大指標／美股個股日 K | `https://query1.finance.yahoo.com/v8/finance/chart/{%5ESOX\|%5EIXIC\|TSM\|TICKER}?range=10d&interval=1d`（個股 `range=1y`） | 費半 `^SOX`、那指 `^IXIC`、台積電 ADR `TSM` 最新兩日 `close` 計算收盤漲跌幅 `%` |

### 3. 三大法人籌碼與基本面財報／月營收／估值
| 用途 | 免費公開網址 | 關鍵欄位對應 |
| :--- | :--- | :--- |
| 上市三大法人買賣超 | `https://www.twse.com.tw/rwd/zh/fund/T86?date=YYYYMMDD&selectType=ALLBUT0999&response=json` | `data[]`：`row[0]` 代號、`row[1]` 名稱、`row[4]+row[7]` 外資股數、`row[10]` 投信股數、`row[11]` 自營商股數（皆除以 `1000` 轉張） |
| 上櫃三大法人買賣超 | `https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=YYYY/MM/DD&id=&response=json` | `tables[0].data[]`：`row[0]` 代號、`row[10]` 外資股數、`row[13]` 投信股數、`row[22]` 自營商股數（皆除以 `1000` 轉張） |
| 上市本益比／殖利率／淨值比 | `https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL` | `Code`、`Name`、`PEratio`、`DividendYield`、`PBratio` |
| 上櫃本益比／殖利率／淨值比 | `https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis` | `SecuritiesCompanyCode`、`CompanyName`、`PriceEarningRatio`、`YieldRatio`、`PriceBookRatio` |
| 上市／上櫃月營收 | `https://openapi.twse.com.tw/v1/opendata/t187ap05_L` ／ `https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O` | `公司代號`、`資料年月`、`營業收入-去年同月增減(%)`、`營業收入-上月比較增減(%)` |
| 上市／上櫃季損益與累計 EPS | `https://openapi.twse.com.tw/v1/opendata/t187ap14_L` ／ `https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap14_O` | `公司代號`／`SecuritiesCompanyCode`、`年度`／`Year`、`季別`、`基本每股盈餘(元)`、`營業收入`、`營業利益` |

### 4. 處置股、全額交割（變更交易）與除權息預告（8 秒 Timeout 容錯）
| 用途 | 免費公開網址 | 關鍵欄位對應 |
| :--- | :--- | :--- |
| 上市公布處置股票 | `https://openapi.twse.com.tw/v1/announcement/punish` | `Code`、`Name`、`DispositionPeriod`、`DispositionMeasures` |
| 上市變更交易（全額交割） | `https://openapi.twse.com.tw/v1/exchangeReport/TWT85U` | `Code`、`Name`、`PeriodicCallAuctionTrading` |
| 上櫃處置有價證券 | `https://www.tpex.org.tw/openapi/v1/tpex_disposal_information` | `SecuritiesCompanyCode`、`CompanyName`、`DispositionPeriod`、`DispositionReasons` |
| 上櫃變更交易／分盤／管理 | `https://www.tpex.org.tw/openapi/v1/tpex_cmode` | 模糊匹配 `SecuritiesCompanyCode` / `Code` / `代號` |
| 上市除權除息預告表 | `https://openapi.twse.com.tw/v1/exchangeReport/TWT48U_ALL`（備援 `TWT48U`） | `Date`（民國年月日）、`Code`、`Name`、`Exdividend`、`CashDividend` |
| 上櫃除權除息預告表 | `https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost`（備援 `bulletin/prePost?response=json`） | `Date` / `除權息日期`、`Code` / `代號`、`Exdividend` / `除權息`、`CashDividend` / `現金股利` |

### 5. 官方重大訊息與免費時事新聞 RSS（8 秒 Timeout 容錯，零 AI）
| 用途 | 免費公開網址 | 關鍵欄位對應 |
| :--- | :--- | :--- |
| 上市公司每日重大訊息 | `https://openapi.twse.com.tw/v1/opendata/t187ap04_L` | `公司代號`、`公司名稱`、`發言日期`、`發言時間`、`主旨 `（注意官方鍵名含尾部空白，已由模糊鍵名處理）、`說明` |
| 上櫃公司每日重大訊息 | `https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap04_O` | `SecuritiesCompanyCode`、`CompanyName`、`發言日期`、`發言時間`、`主旨`、`說明` |
| Yahoo 奇摩股市新聞 RSS | `https://tw.stock.yahoo.com/rss?category={tw-market\|intl-markets\|research}` | 標準 RSS 2.0 `<item>`：`<title>`、`<link>`、`<pubDate>`、`<source>` |
| Google News 財經繁中搜尋 RSS | `https://news.google.com/rss/search?q={QUERY}+when:14d&hl=zh-TW&gl=TW&ceid=TW:zh-Hant` | 標準 RSS 2.0 `<item>`：`<title>`（自動拆解尾端 ` - 媒體名`）、`<link>`、`<pubDate>`、`<source>` |

---

## 三、絕對不可破壞的六大既有防呆鐵則（Regression Protection）

1. **真實資料源、單位統一、雙市場尾碼路由與限流保護**：
   * 嚴禁任何假資料或隨機模擬數據；成交量與法人買賣超入庫一律除以 `1,000` 轉為「**張**」。
   * 盤後 `adjclose` 若為 `null`／空值／非正數，還原係數自動退回 `1`（嚴防 `NaN`）；全面採用 **1 年期** 還原權息 K 線暖機。
   * 依官方基本資料表建立 `marketMap` 動態帶入 `.TW`（上市）或 `.TWO`（上櫃），嚴禁寫死 `.TW`（亦自動適應上櫃轉上市個股）。
   * Yahoo 批次查詢強制帶入瀏覽器 `User-Agent`，嚴守**併發上限 4 筆、每批間隔 350ms**，遇 `429` 或 `5xx` 自動切換 `query1` / `query2` 並指數退避重試 1 次。
2. **雙大盤紅綠燈（TWII ＋ OTC 防拉積盤）**：
   * 綠燈：連 3 日站穩 `20MA` 與 `60MA` 之上且 `60MA` 5 日斜率 `> 0`；紅燈：連 3 日跌破雙均線且 `60MA` 斜率 `< 0`；未滿 3 日維持黃燈並標示「防誤判觀察中（第 `1/3` 或 `2/3` 日）」。
   * 加權綠燈但櫃買黃／紅燈時，強制顯示 `⚠️ 拉積盤警戒：中小型股建議縮減部位`。
3. **核心四維選股濾網與台灣三竹標準公式**：
   * 籌碼追蹤外資／投信連買與 `🐋 投信重金包場`；基本面要求近四季累計 EPS > 0、營業利益率 > 0、月營收 YoY > 0，並維持證交法第 36 條法定申報期容錯（`getStatutoryMinReportPeriods`）。
   * 收盤須站上 `20MA` 且均線 5 日斜率嚴格 `> 0`（下彎歸入 `🟡 均線下彎（防假反彈）`）；9 日 KD 嚴格採用**台灣三竹 `2/3 前值 + 1/3 RSV` 遞迴公式**（初始值 `50`），搭配 MACD 動能共振。
4. **量能門檻與 3 倍爆量出貨過濾**：
   * `MV5 > 500 張`；起漲量 `> MV5 × 1.2`（可調）且收紅／收漲；爆量 `> MV5 × 3.0`（可調）時若留長上影線（`> 50%`）、收黑 K 或 `20MA` 正乖離 `> 10%` 直接剔除，低檔實體長紅保留並標示 `⚠️ 爆量過熱（防隔日震盪）`。
5. **前波低點停損與破底翻放行**：
   * 停損基準 `前 20 日最低價 × 0.985`（`floor` 對齊合法 Tick），風險距離 `> 8%` 紅字警示勿追；`⚡ 破底翻+法人買` 放寬至收盤 `>= 20MA × 0.97` 放行。
6. **雙模式預算、`localStorage` 與雲端永久持久化**：
   * 維持「模式 A：直接指定單筆預算（預設不打折）」與「模式 B：總帳戶分配（套用 25% 上限）」；前端設定自動存入 `localStorage`；所有新增狀態一律持久化至雲端記憶庫，嚴禁僅存 RAM。

---

## 四、v4 十四項實戰封版規格與核心公式

1. **台股升降單位（Tick）自動對齊與「投資先生」合法委託價**：
   * `roundToTaiwanTick(price, mode)` 以 `1,000,000` 倍整數縮放消除浮點尾巴，嚴格依證交所 6 級距（`<10: 0.01`、`10~<50: 0.05`、`50~<100: 0.1`、`100~<500: 0.5`、`500~<1000: 1`、`>=1000: 5`）執行 `floor` / `ceil` / `nearest`。
   * 產出投資先生可直接照抄之三價：`建議買進限價 = nearest(收盤價)`、`條件單停損觸發價 = floor(前20日低 × 0.985)`、`條件單停損委託限價 = floor(觸發價 × 0.975)`（若低於 `ceil(收盤價 × 0.90)` 參考跌停價則提示改選跌停價）。
   * 買不起 `1 股` 時明確顯示 `❌ 本筆預算或風控額度不足 1 股，請直接跳過此標的`。
2. **結構壓力（R1/R2）、支撐（S1/S2）、防撞天花板警示與費波那契價位**：
   * `R1/S1` 為近 20 日高低價、`R2/S2` 為近 60 日高低價；高於現價之最近壓力距離 `< 3%` 亮 `⚠️ 逼近前高壓力（空間 X.X%），留意解套賣壓`。
   * 以 `D = R1 - S1` 計算 `0.382 / 0.5 / 0.618` 回檔支撐與 `1.272 / 1.618` 波段擴展滿足點（台股對齊 Tick、美股小數後 2 位）。
   * K 線圖以紅色虛線畫 `R1/R2`、綠色虛線畫 `S1/S2`，所有說明面板嚴格置於圖表容器正下方（`flex-direction: column`），零遮擋。
3. **細分題材族群分類（`sectorMap.mjs`）與日 K 動能軌跡**：
   * 優先顯示自訂細分題材（支援主題材＋次題材），未收錄者退回官方中文產業別；綠燈清單同題材 `>= 3` 檔時頂端提示強勢共振族群並提醒勿重壓超過 2 檔；卡片直接顯示 `K / D` 與 `MACD 柱狀體（昨 ➔ 今）`。
4. **零股手續費方案切換與精準股數公式**：
   * **預設 `discount1`（電子零股 1 元低消，6 折）**：
     * `calcFee(amt) = max(floor(amt * 0.001425 * 0.6), 1)`，`calcTax(amt) = floor(amt * 0.003)`。
     * `perShareRisk = (buyPrice - stopLossTrigger) + buyPrice * 0.001425 * 0.6 + stopLossTrigger * (0.001425 * 0.6 + 0.003)`。
     * `maxSharesByRisk = floor(max(0, maxLossDollars - 2) / perShareRisk)`。
     * `maxSharesByBudget = floor(max(0, effectiveBudget - 1) / (buyPrice * (1 + 0.001425 * 0.6)))`。
     * `recommendedShares = max(0, min(maxSharesByRisk, maxSharesByBudget))`。
   * **切換 `standard20`（一般 20 元低消）**：維持來回總緩衝 `max(round(amt * 0.006), 40)`。
5. **零股流動性分級警示**：
   * `500 <= MV5 < 2,000 張` 標示黃色警示 `⚠️ 零股流動性偏低（5日均量 XXX 張），盤中零股慎防價差與滑價`；`MV5 >= 2,000 張` 正常顯示。
6. **盤中 5 分鐘「持股賣出雷達」與盤後破月線檢查**：
   * 週一至週五台北時間 `09:00–13:30` 每 5 分鐘僅針對已登記持股查價；驗證報價日期等於今日台北日期且成交量 `> 0` 防休市誤報。
   * 觸發 `🛑 觸及停損`（`<= 停損價`）、`🎯 達標停利`（`>= 2倍目標價`）、`💰 移動鎖利觸發`（最高曾賺 `>= +8%` 且自最高價回檔逾 `4%`）時推播 LINE，並將 `lastAlertRecord` 與 `highestPrice` 寫入雲端記憶庫確保同日同訊號最多推播 1 次；`16:10` 盤後同步檢查收盤跌破 `20MA`。
7. **持股管家「實戰／模擬分流」＋「動態保本與移動停利防線」**：
   * 新增持股預設為 `[模擬練習]`，可切換 `[實戰持股]`；最高獲利達 `+5% ~ <+8%` 建議上移至保本價 `ceil(買進價 × 1.008)`，達 `>= +8%` 建議上移至 `floor(highestPrice × 0.96)`。
8. **連虧熔斷機制與總持股／同族群上限提醒**：
   * 僅針對 `[實戰持股]` 統計：最近連虧 3 筆或當月累計虧損達月虧損上限（預設單筆預算 `20%`）時，頂端亮出紅色連虧熔斷橫幅；新增實戰持股時若總實戰持股 `>= 3` 檔或同細分題材已達 `2` 檔，跳出防重壓警示。
9. **每日 08:30 美股隔夜重挫撤單警報**：
   * 檢查 `^SOX <= -2.0%` 或 `^IXIC <= -2.0%` 或 `TSM <= -2.5%`，達標即推播 LINE 提醒於 `08:50` 前撤銷盤中零股買進預約單（同日雲端去重限 1 次），並於網頁頂端紅漲綠跌同步顯示。
10. **處置股與全額交割股防護**：
    * 自動從綠燈清單剔除處置股與變更交易股；手動查詢時頂端紅字警示圈存與流動性風險；官方 API 異常時安全降級標示「處置股狀態暫無法驗證」絕不崩潰。
11. **除權息預告警示**：
    * 未來 7 個日曆日（約 5 個交易日）內除權息標的自動標註提醒調整條件單停損價。
12. **雲端防休眠喚醒接口群（`< 1 秒` 非同步回傳）＋ 系統異常主動報錯**：
    * 三大 `/api/cron/*` 端點驗證 `?key=<CRON_SECRET>` 後透過 `isRunning` 互斥鎖在背景執行，`< 1 秒` 內立即回傳 `200 OK` JSON，避免外部排程器因 30 秒逾時停用；排程拋錯時每日最多推播 1 次 LINE 異常警報。
13. **「📰 時事新聞與官方重訊趨勢專區」（零 AI、零費用）**：
    * 嚴格防誤匹配（阻擋 `世界/創意/全新/大同/中砂/漢翔` 等 2 字通用詞裸匹配，阻擋 `ARM/ON/AMD/MU/F` 等短英文裸匹配，過濾促銷抽獎開箱廣告）。
    * 同檔（`market:symbol`）近 14 日合併為單一深色卡片（左上白字粗體股名、右上等寬代號＋市場／題材標籤，台美股統一紅漲綠跌），計算話題起點收盤價至今漲跌 `%`，交叉檢核 `⚠️ 高檔利多，嚴防主力出貨（勿追高）`；點擊展開純淨無遮擋 K 線圖（含 5/20/60MA、成交量、R1/R2、S1/S2）與正下方 14 日完整時間軸。
14. **網頁簡易訪問密碼鎖（`APP_ACCESS_PIN`）**：
    * 設定後開啟網頁需驗證一次並存入 `localStorage`；所有寫入持股／平倉／自選股、手動刷新與觸發 LINE 推播之 API 皆強制驗證 `x-app-pin`，未通過一律回傳 `401 Unauthorized`。

---

## 五、部署環境變數完整清單（無須任何 AI API Key）

| 環境變數名稱 | 必填／選填 | 用途說明 |
| :--- | :---: | :--- |
| `LINE_CHANNEL_ACCESS_TOKEN` | **必填**（既有） | LINE Messaging API 推播金鑰 |
| `LINE_USER_ID` | **必填**（既有） | 接收提醒的個人 LINE User ID |
| `GITHUB_GIST_TOKEN` | **強烈建議**（既有） | GitHub Fine-grained / Classic Token（`gist` 權限），驅動雲端永久記憶庫（Secret Gist） |
| `APP_ACCESS_PIN` | **建議設定** | 網頁登入與所有寫入／LINE 推播敏感 API 的個人通行密碼（自訂 6–8 碼英數） |
| `CRON_SECRET` | **建議設定** | `/api/cron/*` 外部防休眠喚醒端點的驗證密鑰（不符回傳 `403`） |
| `LINE_CHANNEL_SECRET` | 選填 | LINE Webhook 簽章驗證密鑰 |
| `PORT` | 選填 | HTTP 埠號（本機預設 `3888`，Render 自動注入） |

---

## 六、`cron-job.org` 外部免費防休眠喚醒排程設定指南

為避免免費雲端主機（Render Free Tier 閒置 15 分鐘休眠）錯過盤前、盤中與盤後監控，請至免費排程服務 **[cron-job.org](https://cron-job.org/)** 建立以下 **4 組排程**（時區請統一選擇 **`Asia/Taipei` (UTC+8)**；系統 `/healthz` 與 4 組 `/api/cron/*` 端點已同時支援 **`GET` 與 `HEAD`** 且 `< 1 秒` 非同步背景回傳。建議在 `cron-job.org` 的 **Advanced ➔ Request method 改選 `HEAD`**，回傳 0 byte 空本文，永久避免 Render 冷啟動載入頁觸發 `Response data too big` 自動停用！）：

### 排程 1：每日 08:30 美股隔夜重挫撤單警報
* **URL**：`https://tw-stock-fygn.onrender.com/api/cron/morning-check?key=你的CRON_SECRET`
* **執行時間（Asia/Taipei）**：週一至週五（Mon–Fri）每天 **`08:30`**（Cron 表達式：`30 8 * * 1-5`）
* **行為**：自動檢查隔夜費半、那指、台積電 ADR 是否重挫達撤單門檻，達標立即發送 LINE 提醒於 `08:50` 前撤銷盤中零股預約單。

### 排程 2：盤中 5 分鐘「持股賣出雷達」
* **URL**：`https://tw-stock-fygn.onrender.com/api/cron/check-holdings?key=你的CRON_SECRET`
* **執行時間（Asia/Taipei）**：週一至週五（Mon–Fri）**`09:00` 至 `13:30` 每 5 分鐘一次**（Cron 表達式：`*/5 9-13 * * 1-5`；`13:35~13:55` 會由交易時間／同日防洗版自動略過或可分拆 `*/5 9-12 * * 1-5` 與 `0-30/5 13 * * 1-5`）
* **行為**：僅針對雲端已登記之 `[實戰]` 與 `[模擬]` 持股查價，觸發停損、2 倍目標停利或 `+8%` 後回檔 `4%` 移動鎖利時推播 LINE（同日同訊號雲端去重最多 1 次）。

### 排程 3：時事新聞與官方重訊快取同步（零 LINE 額度消耗）
* **URL**：`https://tw-stock-fygn.onrender.com/api/cron/news-sync?key=你的CRON_SECRET`
* **執行時間（Asia/Taipei）**：每日 **`06:15`** 與 **`16:15`**（Cron 表達式：`15 6,16 * * *`）
* **行為**：背景抓取最新 TWSE/TPEx 官方重訊與台美股財經 RSS、合併近 14 日卡片並寫入雲端快取；**此端點絕不發送 LINE 推播**，完整保留每月 200 則免費推播額度給關鍵買賣警報。

### 排程 4：週一至週五 16:10 收盤 LINE 日報暨持股破月線檢查
* **URL**：`https://tw-stock-fygn.onrender.com/api/cron/daily-push?key=你的CRON_SECRET`
* **執行時間（Asia/Taipei）**：週一至週五（Mon–Fri）每天 **`16:10`**（Cron 表達式：`10 16 * * 1-5`）
* **行為**：強制刷新當日最新收盤與三大法人籌碼，背景產出並發送收盤 LINE 日報（含雙大盤燈號、綠燈精選、持股動態防線與收盤跌破 `20MA` 檢查），並透過雲端 `alertDedup.dailyPushDate` 保證**同日最多只寄送 1 次**（支援 `cron-job.org` 提早 2 分鐘喚醒：`8,10`）。

---

## 七、v4.1 十年期回測實戰增強（加分徽章與可選防洗盤寬版防線）

> **相容性聲明**：本節所有新增項目皆**完整保留第三章六大防呆鐵則與第四章 v4 十四項規格**，預設行為與 v4 完全一致；使用者可依風險偏好手動勾選「季線多頭排列」濾網或切換持股「防洗盤寬版」防守風格。

1. **核心技術診斷與加分徽章（`src/dataEngine.mjs`、`public/app.js`、`src/lineBot.mjs`）**：
   * **`trendAligned60`（`👑 季線多頭` 徽章）**：`ma20 !== null && ma60 !== null && last.close > ma20 && ma20 > ma60`。不影響既有選股過濾條件；前端左欄新增可選勾選框 **`#chk-trend60`（`只看「👑 季線多頭排列」順大勢股`）**，預設不勾選並自動記憶於 `localStorage`（鍵名：`tw_screener_only_trend60_v1`）。
   * **`breakout20High`（`🚀 創20日新高` 徽章）**：收盤價大於不含當日之過去 20 個交易日最高收盤價（`prior20.length >= 10 && last.close > maxPrev20Close`）。
   * **`breakMa20Consecutive2`**：連續 2 個交易日收盤價皆低於當日 `20MA`（`last.close < last.ma20 && prev.close < prev.ma20`）。
   * **`breakMa20Deep3`**：單日收盤跌破 `20MA` 逾 `3%`（`last.close < last.ma20 * 0.97`）。
   * LINE 每日收盤日報綠燈精選清單亦同步標示 `👑季線多頭` 與 `🚀創20日新高`。

2. **持股管家「出場防守風格」雙選項（`defenseStyle`）**：
   * 雲端記憶庫 `cloudStore.mjs`（`normalizePositionItem`）與 `POST /api/positions` 永久保存每檔持股的 `defenseStyle`（`'standard' | 'anti_whipsaw'`，預設 `'standard'`）。
   * **`standard`（⚡ 標準短線防線・預設）**：完整維持 v4 規格（`+5% ~ <+8%` 保本 `ceil(買價 × 1.008)`、`>= +8%` 移動鎖利 `floor(highestPrice × 0.96)`、盤中達 `2R` 提醒停利、收盤破 `20MA` 即提醒）。
   * **`anti_whipsaw`（🌊 10 年回測防洗盤寬版・可選）**：
     * `< +12%`：維持原始停損 `baseStop`，給股價呼吸空間。
     * `+12% ~ < +18%`：保本門檻上移至 `ceil(買進價 × 1.008)`。
     * `>= +18%`：啟動寬版移動鎖利 `floor(highestPrice × 0.92)`（自最高價回檔 `8%` 才賣）。
     * **盤中雷達與前端管家**：不因 `2R` 提前提醒停利（讓大波段獲利奔跑）。
     * **盤後破月線檢查**：改為僅當 `breakMa20Consecutive2 || breakMa20Deep3`（連 2 日破 `20MA` 或單日破 `20MA` 逾 `3%`）才亮轉弱出場提醒，降低假跌破洗盤誤報。

---

## 八、v4.2 量化資料分析評級、VCP／RS／法人吃貨佔比與新手極簡模式

> **相容性與零 AI 聲明**：本節新增之所有指標與評級皆完全基於既有免費公開 API 與新聞快取（**零 AI API Key、零新增外部網路端點**），完整保留第三章六大既有防呆鐵則、第四章 v4 十四項規格與第七章 v4.1 增強內容；所有新指標僅作為**評級、排序、標籤顯示與地雷降級／排除**，不改變既有 `all3GatesPass`、`powerGreen`、`undercutEntryPass` 布林定義。

1. **A / B / C 綜合量化評級引擎（`public/sharedMath.mjs`：`computeStockGrade`）**：
   * 前後端與 LINE Bot 共用同一套評分規則（`0–100` 分，預設以 `all3GatesPass` / `midGreen` 作為基準分 `52`，未過為 `32`）。
   * **紅旗地雷（`avoidReasons`）**：處置／全額交割、近 14 日官方重訊／新聞地雷（`hasMine`）、停損距離 `> 8%`、3 倍爆量過熱（`climaxWarning`）、逼近前高壓力（`< 3%`）。任一觸發即扣分（每項 `-22` 分）並強制降級為 **`🔴 建議避開`（C 級，`priority: 1`）**。
   * **加分項**：`👑 季線多頭` `+12`、停損距離 `<= 6%` `+10`（`<= 8%` `+4`）、`RS` 超額強弱 `>= +2%` `+8`（`> 0%` `+4`）、`🎯 VCP 縮口` `+8`、5 日三大法人買超佔比 `>= 10%` `+8`（`>= 5%` `+4`）、`KD/MACD 共振` `+6`、`⚡ 破底翻` `+6`、`🚀 創20日新高` `+5`。
   * **扣分項**：零股流動性偏低（`500 <= MV5 < 2000 張`）`-8`、未來 7 日除權息 `-6`。
   * **分級門檻**：無任何紅旗地雷且 `score >= 70`、流動性正常、停損距離 `<= 6.5%`（中線模式 `<= 8.0%`，停損紅旗門檻中線為 `> 10%`、短線為 `> 8%`）、並具季線多頭／RS 正值／VCP 縮口任一條件者，評為 **`🟢 A級首選`（`priority: 3`）**；其餘無地雷者為 **`🟡 B級次選`（`priority: 2`）**。
   * **大盤雙紅燈自動降級上限 B 級（`marketBear`）**：當台灣加權指數與櫃買指數（OTC）同時處於連 3 日破線且季線下彎之雙紅燈空頭時，原可達 A 級之標的強制降級上限為 **`🟡 B級(大盤雙紅燈)`**（`priority: 2`），防止逆大勢過度激進追價。
   * **`null` 防誤判保護**：`rs20ExcessPct` 與 `inst5dVolSharePct` 嚴格檢查非 `null`/`undefined` 且 `Number.isFinite`，避免資料缺失時被 `Number(null) === 0` 誤算為 `0%`。

2. **三大進階量化指標（`src/dataEngine.mjs`）**：
   * **VCP 波動收縮（`vcpTight`、`vcpRatio`、`atr5Pct`）**：計算不含當日突破棒之前 20 日真實波動率（`TR / Close × 100%`），比較近 5 日均波動 `atr5Pct` 與近 20 日均波動 `atr20Pct`；當 `vcpRatio <= 0.78`、`atr5Pct <= 4.2%`、收盤在 60 日高點 `85%` 以上且站穩上揚 `20MA` 時，標記 **`🎯 VCP縮口`**。
   * **大盤相對強弱 RS（`rs20ExcessPct`、`rsStrong`）**：`個股近 20 日漲幅 % - 加權指數近 20 日漲幅 %`；`>= +2.0%` 標記 **`💪 強於大盤 +X.X%`**。
   * **近 5 日三大法人吃貨佔比（`inst5dVolSharePct`、`instAccumStrong`）**：`(投信5日買超張數 + 外資5日買超張數) / 近5日總成交張數 × 100%`；買超為正且佔比 `>= 8.0%` 時標記 **`🏦 法人吃貨 X.X%`**。
   * **快取版本防舊資料**：`market_weather_v4_*` 與 `kline_v7_adj1y_*` 確保升級後不讀取缺少 `ret20Pct`/`vcpTight` 之舊快取。

3. **跨頁重訊地雷連動與自動排序（`src/dataEngine.mjs`、`src/lineBot.mjs`、`public/app.js`）**：
   * 選股引擎與單股查詢自動讀取雲端新聞快取 `twQuickMap`（非阻塞 `catch(() => null)`），標註 `hasMineNews` / `mineNewsTitle` 供評級降級與紅字警示。
   * **LINE 收盤日報（`buildDailyReportText`）與單股指令查詢（`formatSingleStockLineMsg`）**：日報自動排除近 14 日有地雷重訊的個股並依 `gradeInfo.priority` ➔ `gradeInfo.score` ➔ `powerGreen` 排序；單股查詢同步顯示 **`[評級 分數]`**、量化標籤（`👑季線多頭`／`🎯VCP縮口`／`💪強於大盤`／`🏦法人吃貨`／`🚀創20日新高`）與近 14 日重訊地雷紅字警報。
   * **前端清單與詳情頁**：`sop_buy` 與 `power_green` 頁籤自動依 `A ➔ B ➔ C` 排序；右欄個股副標題同步顯示評級、RS、5 日法人吃貨佔比與 VCP 狀態。

4. **🧸 新手極簡模式開關（`public/index.html`、`public/app.js`）**：
   * 左欄篩選區新增 `#chk-simple-mode` 勾選框（預設不勾選，自動記憶於 `localStorage` 鍵名 `tw_screener_simple_mode_v1`）。
   * 開啟時自動隱藏題材、動能軌跡、新聞摺疊與進階技術標籤，只保留 **「A/B/C 評級、紅綠燈、雷達盯盤狀態、避開原因（若為 C 級）、前低停損與建議股數」**，大幅降低新手判讀雜訊。

---

## 九、v4.3 下單前 4 項防手滑檢查清單與實戰／模擬勝率期望值儀表板

> **相容性與零 AI 聲明**：本節兩項功能皆屬前端風控紀律與既有 `closedTrades` 統計視覺化，**零 AI API Key、零新增外部網路端點**，完整保留第三章六大防呆鐵則及 v4／v4.1／v4.2 所有規格。

1. **下單前 4 項防手滑檢查清單（`#pre-order-checklist`，`public/index.html`、`public/app.js`）**：
   * 內建於「登記買進 / 模擬練習」抽屜內：
     1. **自動檢核大盤環境**：若為加權＋櫃買雙紅燈空頭，亮紅色警戒 `⚠️ 警戒：今日大盤「雙紅燈空頭」`。
     2. **自動檢核個股評級**：呼叫 `computeStockGrade`；若為 `C 級建議避開`，亮紅色警戒並列出 `avoidReasons`。
     3. **手動打勾**：`#chk-pre-limit`（確認使用投資先生**限價單**，不掛市價追高）。
     4. **手動打勾**：`#chk-pre-stop`（確認已記下停損觸發價／限價並會同步掛好**停損條件單**）。
   * **`[實戰持股]` 強制保護**：第 3、4 項未勾選時阻擋送出並彈出提醒；若大盤雙紅燈、個股 C 級或達總持股 `>= 3`／同題材 `>= 2`，合併顯示二次 `window.confirm` 確認框。
   * **`[模擬練習]` 不阻擋**：維持流暢無摩擦記帳練習體驗。

2. **實戰／模擬 勝率與期望值儀表板（`public/sharedMath.mjs`：`computeTradeStats`、`#closed-trades-stats`）**：
   * 將雲端 `closedTrades` 嚴格拆分為 **`💰 實戰戰績`**（`isSim === false`）與 **`🧪 模擬戰績`**（`isSim !== false`），自動計算並顯示：
     * **勝率**（`wins / count × 100%`）與勝敗筆數
     * **總淨損益**（`元`）
     * **平均賺**（獲利交易平均淨利）與 **平均賠**（虧損交易平均淨損）
     * **賺賠比**（`avgWin / avgLoss`，無虧損單顯示 `∞`）
     * **獲利因子 PF**（`總獲利 / 總虧損絕對值`，無虧損單顯示 `∞`）
     * **每筆期望值**（`totalNetPnl / count`，`元`）
