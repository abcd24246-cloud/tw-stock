// 台美股細分題材族群對照表（支援主題材＋次題材多標籤；未收錄者自動退回官方產業別）
// 同步提供時事新聞專區之精準別名與「2字通用詞防誤匹配」清單

export const SECTOR_GROUPS = [
  {
    sector: 'PCB / CCL',
    codes: [
      '2368', // 金像電
      '3044', // 健鼎
      '4958', // 臻鼎-KY
      '2313', // 華通
      '2316', // 楠梓電
      '2383', // 台光電
      '6274', // 台燿
      '6213', // 聯茂
      '8358', // 金居
      '1815', // 富喬
      '3715', // 定穎投控
      '5469', // 瀚宇博
      '6191', // 精成科
      '4927', // 泰鼎-KY
      '6269', // 台郡
      '8039', // 台虹
      '5349', // 先豐
      '8155'  // 博智
    ]
  },
  {
    sector: 'ABF載板',
    codes: [
      '3037', // 欣興
      '8046', // 南電
      '3189'  // 景碩
    ]
  },
  {
    sector: '散熱模組 / 液冷',
    codes: [
      '3017', // 奇鋐
      '3324', // 雙鴻
      '2421', // 建準
      '3653', // 健策
      '6230', // 尼得科超眾
      '3483', // 力致
      '8996', // 高力
      '8210', // 勤誠
      '3013', // 晟銘電
      '6117', // 迎廣
      '3338', // 泰碩
      '2486', // 一詮
      '6235'  // 華孚
    ]
  },
  {
    sector: '矽光子 / CPO',
    codes: [
      '6442', // 光聖
      '3363', // 上詮
      '3163', // 波若威
      '4979', // 華星光
      '3450', // 聯鈞
      '3081', // 聯亞
      '6451', // 訊芯-KY
      '4908', // 前鼎
      '4977', // 眾達-KY
      '2455', // 全新
      '3234', // 光環
      '4903', // 聯光通
      '6426'  // 統新
    ]
  },
  {
    sector: '重電 / 綠能儲能',
    codes: [
      '1519', // 華城
      '1513', // 中興電
      '1503', // 士電
      '1514', // 亞力
      '2371', // 大同
      '1504', // 東元
      '6806', // 森崴能源
      '6869', // 雲豹能源
      '1609', // 大亞
      '1605', // 華新
      '9958', // 世紀鋼
      '6873', // 泓德能源
      '1618'  // 合機
    ]
  },
  {
    sector: '貨櫃航運',
    codes: [
      '2603', // 長榮
      '2609', // 陽明
      '2615'  // 萬海
    ]
  },
  {
    sector: '散裝航運',
    codes: [
      '2606', // 裕民
      '2637', // 慧洋-KY
      '2605', // 新興
      '2612', // 中航
      '2617', // 台航
      '5608', // 四維航
      '2641'  // 正德
    ]
  },
  {
    sector: '航空',
    codes: [
      '2618', // 長榮航
      '2610', // 華航
      '2646', // 星宇航空
      '6757'  // 台灣虎航
    ]
  },
  {
    sector: 'AI伺服器 / 代工組裝',
    codes: [
      '2317', // 鴻海
      '2382', // 廣達
      '3231', // 緯創
      '6669', // 緯穎
      '2376', // 技嘉
      '2357', // 華碩
      '2356', // 英業達
      '2324', // 仁寶
      '3706', // 神達
      '2308', // 台達電
      '2301', // 光寶科
      '2377', // 微星
      '4938'  // 和碩
    ]
  },
  {
    sector: '半導體晶圓 / IC設計',
    codes: [
      '2330', // 台積電
      '2303', // 聯電
      '5347', // 世界
      '2454', // 聯發科
      '3661', // 世芯-KY
      '3443', // 創意
      '3529', // 力旺
      '3034', // 聯詠
      '2379', // 瑞昱
      '5269', // 祥碩
      '5274', // 信驊
      '6770', // 力積電
      '3035', // 智原
      '6643', // M31
      '6531', // 愛普*
      '4961', // 天鈺
      '8016', // 矽創
      '6415', // 矽力*-KY
      '2458'  // 義隆
    ]
  },
  {
    sector: '先進封裝 / CoWoS設備',
    codes: [
      '3131', // 弘塑
      '3583', // 辛耘
      '6187', // 萬潤
      '6640', // 均華
      '5443', // 均豪
      '2467', // 志聖
      '3680', // 家登
      '3711', // 日月光投控
      '2449', // 京元電子
      '1560', // 中砂
      '6223', // 旺矽
      '6515', // 穎崴
      '6510', // 精測
      '3413', // 京鼎
      '6196', // 帆宣
      '5536', // 聖暉*
      '6667'  // 信紘科
    ]
  },
  {
    sector: '記憶體',
    codes: [
      '2408', // 南亞科
      '2344', // 華邦電
      '8299', // 群聯
      '3260', // 威剛
      '4967', // 十銓
      '2337', // 旺宏
      '5289', // 宜鼎
      '8271', // 宇瞻
      '3006'  // 晶豪科
    ]
  },
  {
    sector: '機器人 / 自動化',
    codes: [
      '2359', // 所羅門
      '2049', // 上銀
      '4576', // 大銀微系統
      '1590', // 亞德客-KY
      '1597', // 直得
      '4583', // 台灣精銳
      '2464', // 盟立
      '2365', // 昆盈
      '8374', // 羅昇
      '4540', // 全球傳動
      '6188', // 廣明
      '2395', // 研華
      '6414'  // 樺漢
    ]
  },
  {
    sector: '網通 / 低軌衛星',
    codes: [
      '2345', // 智邦
      '6285', // 啟碁
      '5388', // 中磊
      '3596', // 智易
      '3491', // 昇達科
      '2313', // 華通（次題材）
      '2367', // 燿華
      '3380', // 明泰
      '2419', // 仲琦
      '4906', // 正文
      '3704'  // 合勤控
    ]
  },
  {
    sector: '軍工航太',
    codes: [
      '2634', // 漢翔
      '8033', // 雷虎
      '6753', // 龍德造船
      '2645', // 長榮航太
      '4541', // 晟田
      '5284', // jpp-KY
      '8222', // 寶一
      '3004', // 豐達科
      '6829'  // 千附精密
    ]
  },
  {
    sector: '金融／壽險',
    codes: [
      '2881', '2882', '2891', '2886', '2884', '2892', '2885',
      '2880', '2883', '2887', '2890', '5880', '2801', '2834', '5876'
    ]
  },
  {
    sector: '生技醫療',
    codes: [
      '6446', // 藥華藥
      '1795', // 美時
      '4743', // 合一
      '6472', // 保瑞
      '4147', // 中裕
      '1760', // 寶齡富錦
      '6589', // 台康生技
      '1799'  // 易威
    ]
  }
];

// 美股熱門追蹤池與題材分類（嚴格禁止裸匹配 2~3 字母短英文單字）
export const US_STOCK_UNIVERSE = [
  { symbol: 'NVDA', name: '輝達 NVIDIA', sector: 'AI晶片', zhAliases: ['輝達'] },
  { symbol: 'TSM', name: '台積電 ADR', sector: 'AI晶片', zhAliases: ['台積電ADR', '台積電 ADR', '台積ADR'] },
  { symbol: 'AVGO', name: '博通 Broadcom', sector: 'AI晶片', zhAliases: ['博通'] },
  { symbol: 'AMD', name: '超微 AMD', sector: 'AI晶片', zhAliases: ['超微'] },
  { symbol: 'ARM', name: '安謀 Arm', sector: 'AI晶片', zhAliases: ['安謀'] },
  { symbol: 'MRVL', name: '邁威爾 Marvell', sector: 'AI晶片', zhAliases: ['邁威爾'] },
  { symbol: 'MSFT', name: '微軟 Microsoft', sector: '雲端巨頭', zhAliases: ['微軟'] },
  { symbol: 'AAPL', name: '蘋果 Apple', sector: '雲端巨頭', zhAliases: ['蘋果公司', 'Apple財報', 'iPhone供應鏈'] },
  { symbol: 'GOOGL', name: 'Alphabet (Google)', sector: '雲端巨頭', zhAliases: ['Google母公司', 'Alphabet'] },
  { symbol: 'AMZN', name: '亞馬遜 Amazon', sector: '雲端巨頭', zhAliases: ['亞馬遜', 'AWS雲端'] },
  { symbol: 'META', name: 'Meta', sector: '雲端巨頭', zhAliases: ['臉書母公司', 'Meta財報'] },
  { symbol: 'TSLA', name: '特斯拉 Tesla', sector: '雲端巨頭', zhAliases: ['特斯拉'] },
  { symbol: 'ASML', name: '艾司摩爾 ASML', sector: '半導體設備', zhAliases: ['艾司摩爾'] },
  { symbol: 'AMAT', name: '應用材料 Applied Materials', sector: '半導體設備', zhAliases: ['應用材料'] },
  { symbol: 'MU', name: '美光 Micron', sector: '半導體設備', zhAliases: ['美光'] },
  { symbol: 'SMCI', name: '美超微 Supermicro', sector: 'AI伺服器 / 代工組裝', zhAliases: ['美超微'] },
  { symbol: 'VST', name: 'Vistra 電力', sector: '電力核能', zhAliases: ['Vistra電力'] },
  { symbol: 'CEG', name: 'Constellation 核能', sector: '電力核能', zhAliases: ['Constellation核能'] },
  { symbol: 'OKLO', name: 'Oklo 核能', sector: '電力核能', zhAliases: ['Oklo核能'] },
  { symbol: 'PLTR', name: 'Palantir', sector: '軟體SaaS', zhAliases: ['Palantir'] },
  { symbol: 'ORCL', name: '甲骨文 Oracle', sector: '軟體SaaS', zhAliases: ['甲骨文'] },
  { symbol: 'CRM', name: 'Salesforce', sector: '軟體SaaS', zhAliases: ['Salesforce'] }
];

// 證交所／櫃買中心官方數字產業別代碼對照表（退回官方產業別時轉為易讀中文）
export const OFFICIAL_INDUSTRY_CODE_MAP = {
  '01': '水泥工業',
  '02': '食品工業',
  '03': '塑膠工業',
  '04': '紡織纖維',
  '05': '電機機械',
  '06': '電器電纜',
  '07': '化學生技醫療',
  '08': '玻璃陶瓷',
  '09': '造紙工業',
  '10': '鋼鐵工業',
  '11': '橡膠工業',
  '12': '汽車工業',
  '13': '電子工業',
  '14': '建材營造',
  '15': '航運業',
  '16': '觀光餐旅',
  '17': '金融／壽險',
  '18': '貿易百貨',
  '19': '綜合企業',
  '20': '其他業',
  '21': '化學工業',
  '22': '生技醫療',
  '23': '油電燃氣',
  '24': '半導體業',
  '25': '電腦及週邊',
  '26': '光電業',
  '27': '通信網路業',
  '28': '電子零組件',
  '29': '電子通路業',
  '30': '資訊服務業',
  '31': '其他電子業',
  '32': '文化創意業',
  '33': '農業科技業',
  '34': '電子商務',
  '35': '綠能環保',
  '36': '數位雲端',
  '37': '運動休閒',
  '38': '居家生活'
};

// 容易與日常中文詞彙或非該公司地名／機構混淆的 2 字台股簡稱：新聞匹配時嚴禁裸匹配 2 字，必須帶 4 碼股號或完整公司全稱！
export const AMBIGUOUS_TW_NAMES = new Set([
  '世界', '創意', '全新', '大同', '中砂', '漢翔', '統一', '新興', '長榮', '陽明',
  '萬海', '第一', '大眾', '光明', '世紀', '精英', '高峰', '大成', '中和', '中華',
  '材料', '正文', '合一', '東元', '高力', '直得', '中航', '台航', '正德', '華航',
  '大亞', '華新', '光環', '前鼎', '力致', '金居', '美時', '中裕', '寶一', '盟立',
  '上銀', '威剛', '家登', '志聖', '萬潤', '力旺', '台泥', '亞泥', '遠東', '裕隆',
  '富喬', '易威', '雷虎', '昆盈', '羅昇', '十銓', '中磊', '智易', '保瑞', '華城'
]);

// 台股完整公司別名補強（避免 2 字通用詞誤抓，同時讓完整公司稱呼能精準命中）
export const TW_FULL_NAME_ALIASES = {
  '5347': ['世界先進'],
  '3443': ['創意電子'],
  '2455': ['全新光電'],
  '2371': ['大同公司'],
  '1560': ['中國砂輪'],
  '2634': ['漢翔航空'],
  '2603': ['長榮海運'],
  '2609': ['陽明海運'],
  '2615': ['萬海航運'],
  '2330': ['台積電', '台灣積體電路'],
  '2317': ['鴻海精密', '鴻海'],
  '2454': ['聯發科'],
  '2382': ['廣達電腦'],
  '3711': ['日月光投控', '日月光'],
  '2449': ['京元電子', '京元電'],
  '2368': ['金像電'],
  '2383': ['台光電'],
  '3037': ['欣興電子'],
  '3017': ['奇鋐科技'],
  '3324': ['雙鴻科技'],
  '6442': ['光聖科技'],
  '1519': ['華城電機'],
  '1513': ['中興電工', '中興電'],
  '3661': ['世芯-KY', '世芯'],
  '6669': ['緯穎科技', '緯穎'],
  '2359': ['所羅門'],
  '3491': ['昇達科'],
  '6446': ['藥華藥', '藥華醫藥']
};

// 建立 code -> string[] 多標籤快速索引
const CODE_TO_SECTORS = new Map();
for (const grp of SECTOR_GROUPS) {
  for (const code of grp.codes) {
    const arr = CODE_TO_SECTORS.get(code) || [];
    if (!arr.includes(grp.sector)) arr.push(grp.sector);
    CODE_TO_SECTORS.set(code, arr);
  }
}

const US_MAP = new Map(US_STOCK_UNIVERSE.map(u => [u.symbol, u]));

export function normalizeOfficialIndustry(rawInd = '', code = '') {
  if (/^00/.test(code)) return 'ETF';
  const trimmed = String(rawInd || '').trim();
  if (!trimmed) return '一般股票';
  if (OFFICIAL_INDUSTRY_CODE_MAP[trimmed]) {
    return OFFICIAL_INDUSTRY_CODE_MAP[trimmed];
  }
  const padded = trimmed.padStart(2, '0');
  if (OFFICIAL_INDUSTRY_CODE_MAP[padded]) {
    return OFFICIAL_INDUSTRY_CODE_MAP[padded];
  }
  if (/金融|銀行|保險|金控|證券/.test(trimmed)) return '金融／壽險';
  if (/生技|醫療|製藥/.test(trimmed)) return '生技醫療';
  return trimmed;
}

/**
 * 解析個股細分題材（支援主題材＋次題材多標籤；未收錄者自動退回官方產業別）
 */
export function resolveStockSector(code, officialIndustry = '', market = 'TWSE') {
  const sym = String(code || '').trim().toUpperCase();
  if (market === 'US' || US_MAP.has(sym)) {
    const u = US_MAP.get(sym);
    const primary = u?.sector || officialIndustry || '美股科技';
    return {
      primary,
      secondary: [],
      allSectors: [primary],
      isCustom: Boolean(u)
    };
  }

  const custom = CODE_TO_SECTORS.get(sym);
  const officialLabel = normalizeOfficialIndustry(officialIndustry, sym);

  if (custom && custom.length > 0) {
    return {
      primary: custom[0],
      secondary: custom.slice(1),
      allSectors: [...custom],
      isCustom: true,
      officialIndustry: officialLabel
    };
  }

  return {
    primary: officialLabel,
    secondary: [],
    allSectors: [officialLabel],
    isCustom: false,
    officialIndustry: officialLabel
  };
}

export const ALL_CUSTOM_SECTORS = SECTOR_GROUPS.map(g => g.sector);
export const ALL_NEWS_SECTORS = [
  ...SECTOR_GROUPS.map(g => g.sector),
  'AI晶片',
  '雲端巨頭',
  '半導體設備',
  '電力核能',
  '軟體SaaS'
];
