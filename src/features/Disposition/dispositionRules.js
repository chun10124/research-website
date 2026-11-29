/**
 * 處置股交易：策略、因子定義與回測摘要（每日同步與頁面共用）。
 * 規則來源：output/20261130_處置股事件研究報告_v6.pdf（第 11、12 節）。
 */

// 處置期間做多一趟成本：手續費 0.1425%×6 折×2、證交稅 0.3%、滑價單邊 0.3%×2
export const COST_RT = 2 * 0.001425 * 0.6 + 0.003 + 0.006;
export const SIM_START_EQUITY = 10_000_000;
export const SIM_K = 5;          // 策略 A：同時最多 5 檔
export const SIM_CAP = 1.0;      // 總部位上限（不借錢）
export const SIM_LIQ = 0.05;     // 單檔不超過 20 日均成交值 5%
export const REL_WINDOW = 250;   // 相對成交值門檻：過去 250 個交易日處置事件中位數
export const ENTRY_DAY = 4;      // 處置第 4 個交易日開盤買進

/** 9 項因子（多因子組合第二版）。key 對應 event.conds */
export const CONDS = [
  { key: 'round2', label: '第二次處置', short: '二次', desc: '最近 30 個營業日內第二次以上遭處置' },
  { key: 'relHigh', label: '相對成交值高', short: '量大', desc: '20 日均成交值占全市場比例 ≥ 過去一年處置股中位數' },
  { key: 'tActive', label: '投信有交易', short: '投信', desc: '進場前 5 日投信有買賣' },
  { key: 'fBuy', label: '外資 5 日買超', short: '外資', desc: '進場前 5 日外資淨買超 > 0' },
  { key: 'hlOk', label: 'HL ≤ 0.95', short: 'HL', desc: '近半年區間位置未貼近高點' },
  { key: 'earlyFlat', label: '處置首 3 日未漲', short: '首3日', desc: '處置第 1 日開盤至進場前未上漲（進場前以第 3 日收盤估）' },
  { key: 'preMgFlat', label: '處置前融資未增', short: '融資前', desc: '處置前 5 日融資餘額未增加' },
  { key: 'disMgDown', label: '處置期間融資減少', short: '融資減', desc: '處置第 1 日至進場前融資餘額減少' },
  { key: 'up20', label: '大盤站上月線', short: '月線', desc: '所屬指數前一日收盤在 20 日均線之上' },
];

/** 策略（頁面選單）。match(event) 用 event.flags */
export const STRATEGIES = [
  { key: 'A', label: '策略 A（建議）', rule: '相對成交值高＋大盤站上 20 日均線；第二次處置或投信買超者部位 2 倍並優先；最多 5 檔、不借錢',
    bt: 'IS 年化 +69%／回檔 −21%，OOS +173%／−21%，實際成交勝率 65–68%，10/7 後 −7%' },
  { key: 's3', label: '策略三（新版）', rule: '相對成交值高；最多 5 檔、等權',
    bt: 'IS 年化 +67%／−19%，OOS +161%／−40%，勝率 63–64%' },
  { key: 's2', label: '策略二', rule: '只做第二次處置；最多 10 檔',
    bt: '每筆 IS +4.8%、OOS +5.5%，勝率 61–65%' },
  { key: 's1b', label: '策略一之一', rule: '進場前 5 日投信淨買超 > 0',
    bt: '每筆 IS +6.1%、OOS +6.3%，訊號少' },
  { key: 's1', label: '策略一（全部）', rule: '所有普通股處置事件；最多 10 檔',
    bt: 'IS 年化 +51%／−17%，OOS +108%／−32%，勝率 56–57%' },
];

export const RULE_TEXT = '處置第 4 個交易日開盤買進，出關日（處置最後一日的下一個交易日）開盤賣出。開盤一字漲停不買。跌幅造成的處置不列入任何策略。';

/** 進場日追蹤：處置開始前 3/2/1 個交易日、處置第 1–5 日開盤，出場一律出關日開盤 */
export const TRACK_KEYS = [-3, -2, -1, 1, 2, 3, 4, 5];
export const trackLabel = (k) => (k < 0 ? `處置前 ${-k} 日` : `處置第 ${k} 日`);

/** 由因子算出條件與策略旗標。decline（跌幅造成的處置）不列入任何策略，但照樣追蹤 */
export function evaluate(f, round, decline = false) {
  const conds = {
    round2: round === 2,
    relHigh: f.relHigh === true,
    tActive: f.tActive === true,
    fBuy: f.f5 != null && f.f5 > 0,
    hlOk: f.hl != null && f.hl <= 0.95,
    earlyFlat: f.early != null && f.early <= 0,
    preMgFlat: f.preMg != null && f.preMg <= 0,
    disMgDown: f.disMg != null && f.disMg < 0,
    up20: f.up20 === true,
  };
  const score = Object.values(conds).filter(Boolean).length;
  const trustBuy = f.t5 != null && f.t5 > 0;
  const ok = !decline;
  const flags = {
    s1: ok,
    s1b: ok && trustBuy,
    s2: ok && round === 2,
    s3: ok && conds.relHigh,
    A: ok && conds.relHigh && conds.up20,
  };
  flags.w = flags.A && (round === 2 || trustBuy) ? 2 : 1;
  return { conds, score, flags };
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
