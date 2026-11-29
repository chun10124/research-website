/**
 * 處置股交易：策略、因子定義與回測摘要（每日同步與頁面共用）。
 * 規則來源：output/disposition_report_v7（排除跌幅處置）與 temp_scripts/20261130_disp_margin_overweight_tmp.py。
 */

// 處置期間做多一趟成本：手續費 0.1425%×6 折×2、證交稅 0.3%、滑價單邊 0.3%×2
export const COST_RT = 2 * 0.001425 * 0.6 + 0.003 + 0.006;
export const BORROW_RATE = 0.065; // 借款年息（部位上限 > 1 倍時）
export const SIM_START_EQUITY = 1_000_000;
export const SIM_K = 5;          // 同時最多 5 檔
export const ENTRY_DAY = 2;      // 處置第幾個交易日開盤買進（研究回測用第 4 日；11/30 起自動模擬改第 2 日）
export const SIM_LIQ = 0.05;     // 單檔不超過 20 日均成交值 5%
export const REL_WINDOW = 250;   // 相對成交值門檻：過去 250 個交易日處置事件中位數
export const MG_LO = -0.20;      // 融資減少 5–20%
export const MG_HI = -0.05;

/** 策略用到的 5 個條件。前 2 個是進場條件，後 3 個是加碼條件 */
export const CONDS = [
  { key: 'relHigh', label: '相對成交值高', short: '量大', role: 'entry', desc: '20 日均成交值占全市場比例 ≥ 過去一年處置股中位數' },
  { key: 'up20', label: '大盤站上月線', short: '月線', role: 'entry', desc: '所屬指數（上市看加權指數、上櫃看櫃買指數）前一日收盤在 20 日均線之上' },
  { key: 'round2', label: '第二次處置', short: '二次', role: 'boost', desc: '最近 30 個營業日內第二次以上遭處置' },
  { key: 'trustBuy', label: '投信買超', short: '投信', role: 'boost', desc: '進場前 5 個交易日投信淨買超 > 0' },
  { key: 'mgDown', label: '融資減少 5–20%', short: '融資減', role: 'boost', desc: '處置前一日至進場前一日，融資餘額減少 5%～20%' },
];

/**
 * 四個策略：選股相同（相對成交值高＋大盤站上月線，排除跌幅處置），差在加碼方式與部位上限。
 * mode：any＝符合任一加碼條件部位 2 倍；tier＝符合 1 項 2 倍、2 項以上 3 倍。
 */
export const STRATEGIES = [
  { key: 'S1', label: '標準', mode: 'any', cap: 1.0, short: '加碼 2 倍・不借錢',
    rule: '第二次處置、投信買超、融資減少 5–20%，任一符合部位 2 倍並優先；總部位不超過 1 倍',
    bt: { note: '回測為處置第 4 日進場', is: '+69%／−25%', oos: '+169%／−21%', win: '65%／67%', n1: '+27%', n2: '−7%' } },
  { key: 'S2', label: '標準_槓', mode: 'any', cap: 1.5, short: '加碼 2 倍・1.5 倍槓桿',
    rule: '加碼方式同「標準」；總部位最多 1.5 倍（借款按年息 6.5% 計）',
    bt: { note: '回測為處置第 4 日進場', is: '+68%／−26%', oos: '+241%／−23%', win: '65%／69%', n1: '+34%', n2: '−8%' } },
  { key: 'S3', label: '加權', mode: 'tier', cap: 1.0, short: '分級加碼・不借錢',
    rule: '三個加碼條件符合 1 項部位 2 倍、2 項以上 3 倍並優先；總部位不超過 1 倍',
    bt: { note: '回測為處置第 4 日進場', is: '+69%／−25%', oos: '+180%／−19%', win: '66%／68%', n1: '+20%', n2: '−7%' } },
  { key: 'S4', label: '加權_槓', mode: 'tier', cap: 1.5, short: '分級加碼・1.5 倍槓桿',
    rule: '加碼方式同「加權」；總部位最多 1.5 倍（借款按年息 6.5% 計）',
    bt: { note: '回測為處置第 4 日進場', is: '+69%／−24%', oos: '+248%／−25%', win: '65%／69%', n1: '+30%', n2: '−10%' } },
];

export const RULE_TEXT = '共同規則：只買相對成交值高的處置股；所屬大盤在 20 日均線下不開新倉；處置第 2 個交易日開盤買、出關日開盤賣；同時最多 5 檔；跌幅造成的處置不列入。';

/** 進場日追蹤：處置開始前 3/2/1 個交易日、處置第 1–5 日開盤，出場一律出關日開盤 */
export const TRACK_KEYS = [-3, -2, -1, 1, 2, 3, 4, 5];
export const trackLabel = (k) => (k < 0 ? `處置前 ${-k} 日` : `處置第 ${k} 日`);

/** 依策略算部位倍數 */
export const weightOf = (mode, nBoost) => (nBoost <= 0 ? 1 : mode === 'tier' ? (nBoost >= 2 ? 3 : 2) : 2);

/** 由因子算出條件與策略旗標。decline（跌幅造成的處置）不列入任何策略，但照樣追蹤 */
export function evaluate(f, round, decline = false) {
  const conds = {
    relHigh: f.relHigh === true,
    up20: f.up20 === true,
    round2: round === 2,
    trustBuy: f.t5 != null && f.t5 > 0,
    mgDown: f.disMg != null && f.disMg <= MG_HI && f.disMg >= MG_LO,
  };
  const nBoost = (conds.round2 ? 1 : 0) + (conds.trustBuy ? 1 : 0) + (conds.mgDown ? 1 : 0);
  const pick = !decline && conds.relHigh && conds.up20;
  const flags = { pick };
  for (const s of STRATEGIES) { flags[s.key] = pick; flags[`w_${s.key}`] = pick ? weightOf(s.mode, nBoost) : 0; }
  return { conds, nBoost, flags };
}

export const taipeiToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });

/** 下一個平日（不知道國定假日，僅供預估顯示） */
export function nextWeekday(dateStr, n = 1) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  let k = 0;
  while (k < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) k += 1;
  }
  return d.toISOString().slice(0, 10);
}
