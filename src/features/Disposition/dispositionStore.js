/**
 * 處置股交易頁的每日預算（GitHub Actions，SYNC_MODE=disposition；排在 21:37 holdingsRevenue 之後，
 * 此時投信 20:00、融資 21:00 皆已公布）。頁面只讀 Firestore，不在瀏覽器抓資料。
 *
 * 存放（ibdRsMeta 允許無身分的每日同步寫入，見 firestore.rules）：
 *   ibdRsMeta/disposition      ：{ schema, json }  事件、因子、交易引導、大盤狀態
 *   ibdRsMeta/dispositionSim   ：{ schema, json }  策略 A 自動模擬（帳戶、持股、成交紀錄、淨值）
 *   ibdRsMeta/dispositionHist  ：{ schema, json }  事件歷史（判斷第幾次處置）與相對成交值歷史（滾動門檻）
 *
 * 資料來源：
 *   處置名單：證交所 OpenAPI announcement/punish、櫃買 OpenAPI tpex_disposal_information（OpenAPI 不在證交所條款第 6 條禁止範圍）
 *   個股日 K：Yahoo（沿用 stockApi）；大盤收盤與成交金額：FinMind TaiwanStockPrice（TAIEX、TPEx）
 *   投信／外資：FinMind TaiwanStockInstitutionalInvestorsBuySell；融資：FinMind TaiwanStockMarginPurchaseShortSale
 *   RS：ibdRsRatings/{code}.ibdRsRating（每日 RS 同步已算好）
 * FinMind 只抓「處置中、尚未進場」的事件（每日約數十檔），每檔 2 個請求。
 */
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from '../../utils/firebaseConfig';
import { fetchYahooHistoricalPriceVolumeMaps } from '../StockAnalysis/api/stockApi';
import SEED from './dispositionSeed.json';
import { COST_RT, SIM_START_EQUITY, SIM_K, SIM_CAP, SIM_LIQ, REL_WINDOW, TRACK_KEYS, evaluate, taipeiToday, nextWeekday } from './dispositionRules';

const SCHEMA = 1;
const MAIN_REF = () => doc(db, 'ibdRsMeta', 'disposition');
const SIM_REF = () => doc(db, 'ibdRsMeta', 'dispositionSim');
const HIST_REF = () => doc(db, 'ibdRsMeta', 'dispositionHist');
const PROXY = 'https://stock-proxy.tzuchun11232004.workers.dev/?url=';
const FINMIND = 'https://api.finmindtrade.com/api/v4/data';
const TOKEN = globalThis.process?.env?.FINMIND_TOKEN || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const addDays = (s, n) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);

// ── 抓取 ───────────────────────────────────────────────────────────────
async function getJson(url, { proxy = false, tries = 3, headers = {} } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const u = proxy ? PROXY + encodeURIComponent(url) : url;
      const r = await fetch(u, { headers: { accept: 'application/json', ...headers } });
      if (r.status === 402) throw Object.assign(new Error('FinMind 402（每小時配額用完）'), { quota: true });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      last = e;
      if (e.quota) throw e;
      await sleep(1500 * (i + 1));
    }
  }
  throw last;
}

let finmindCount = 0;
async function finmind(dataset, dataId, start) {
  const q = new URLSearchParams({ dataset, data_id: dataId, start_date: start });
  const url = `${FINMIND}?${q}`;
  finmindCount += 1;
  await sleep(400);
  // Actions 有 token（repo secret）直連；本機沒有 token 時走代理（代理只對本站與 localhost 來源補 token）
  const j = TOKEN
    ? await getJson(url, { headers: { Authorization: `Bearer ${TOKEN}` } })
    : await getJson(url, { proxy: true, headers: { Origin: 'http://localhost:3000' } });
  if (j?.msg && j.msg !== 'success') throw new Error(`FinMind ${dataset} ${dataId}: ${j.msg}`);
  return j?.data || [];
}

const rocToIso = (s) => {
  const m = String(s).match(/(\d{2,3})\D?(\d{2})\D?(\d{2})/);
  return m ? `${Number(m[1]) + 1911}-${m[2]}-${m[3]}` : null;
};
const isCommon = (code) => /^[1-9]\d{3}$/.test(code);

async function fetchDispositionList() {
  const out = [];
  try {
    const tw = await getJson('https://openapi.twse.com.tw/v1/announcement/punish');
    for (const r of tw || []) {
      const code = String(r.Code || '').trim();
      if (!isCommon(code)) continue;
      const [a, b] = String(r.DispositionPeriod || '').split(/[～~]/);
      const m = String(r.DispositionMeasures || '');
      out.push({
        market: 'TWSE', code, name: String(r.Name || '').trim(), announce: rocToIso(r.Date),
        start: rocToIso(a), end: rocToIso(b), reason: String(r.ReasonsOfDisposition || ''),
        roundText: m.includes('第二次') ? 2 : m.includes('第一次') ? 1 : null,
        manual: m.includes('人工管制') && !m.includes('次'),
      });
    }
  } catch (e) { console.warn('[disposition] 證交所處置名單抓取失敗：', e.message); }
  const tpexUrl = 'https://www.tpex.org.tw/openapi/v1/tpex_disposal_information';
  let tp = null;
  try { tp = await getJson(tpexUrl); } catch { try { tp = await getJson(tpexUrl, { proxy: true }); } catch (e) { console.warn('[disposition] 櫃買處置名單抓取失敗：', e.message); } }
  for (const r of tp || []) {
    const code = String(r.SecuritiesCompanyCode || '').trim();
    if (!isCommon(code)) continue;
    const [a, b] = String(r.DispositionPeriod || '').split('~');
    const txt = String(r.DisposalCondition || '');
    out.push({
      market: 'TPEX', code, name: String(r.CompanyName || '').trim(), announce: rocToIso(r.Date),
      start: rocToIso(a), end: rocToIso(b), reason: String(r.DispositionReasons || ''),
      roundText: txt.includes('再次') ? 2 : null, manual: false,
    });
  }
  return out.filter((e) => e.start && e.end);
}

/** 注意股名單（每天存一份，供判斷跌幅處置、日後做「從注意開始」的公平回測）。
    回傳 { date: [[market, code, kind]] }，kind：dn＝跌幅、up＝漲幅、ot＝其他（週轉率、當沖等） */
async function fetchAttention() {
  const out = {};
  const kind = (s) => (/跌/.test(s) ? 'dn' : /漲/.test(s) ? 'up' : 'ot');
  const push = (d, m, c, txt) => { if (!d || !isCommon(c)) return; (out[d] ||= []).push([m, c, kind(txt)]); };
  try {
    const tw = await getJson('https://openapi.twse.com.tw/v1/announcement/notice');
    for (const r of tw || []) push(rocToIso(r.Date), 'TWSE', String(r.Code || '').trim(), String(r.TradingInfoForAttention || ''));
  } catch (e) { console.warn('[disposition] 證交所注意股抓取失敗：', e.message); }
  const u = 'https://www.tpex.org.tw/openapi/v1/tpex_trading_warning_information';
  let tp = null;
  try { tp = await getJson(u); } catch { try { tp = await getJson(u, { proxy: true }); } catch (e) { console.warn('[disposition] 櫃買注意股抓取失敗：', e.message); } }
  for (const r of tp || []) push(rocToIso(r.Date), 'TPEX', String(r.SecuritiesCompanyCode || '').trim(), String(r.TradingInformation || ''));
  return out;
}

async function fetchIndexes(start) {
  const res = {};
  for (const id of ['TAIEX', 'TPEx']) {
    const rows = await finmind('TaiwanStockPrice', id, start);
    res[id] = rows.map((r) => ({ d: r.date, c: Number(r.close), money: Number(r.Trading_money) })).filter((r) => r.c > 0);
  }
  return res;
}

async function fetchBars(code, market, start, end) {
  const r = await fetchYahooHistoricalPriceVolumeMaps(code, start, end, { market });
  return (r.ohlcSeries || []).map((b) => [b.dateStr, b.open, b.high, b.low, b.close, b.volume]);
}

// ── 計算 ───────────────────────────────────────────────────────────────
function marketState(idx) {
  const cal = idx.TAIEX.map((r) => r.d);
  const money = {};
  for (const id of ['TAIEX', 'TPEx']) for (const r of idx[id]) money[r.d] = (money[r.d] || 0) + (r.money || 0);
  const ma = (arr, i, n) => (i + 1 >= n ? arr.slice(i + 1 - n, i + 1).reduce((a, b) => a + b, 0) / n : null);
  const st = {};
  for (const id of ['TAIEX', 'TPEx']) {
    const cs = idx[id].map((r) => r.c);
    st[id] = {};
    idx[id].forEach((r, i) => { const m = ma(cs, i, 20); st[id][r.d] = { c: r.c, ma20: m, up: m != null ? r.c > m : null }; });
  }
  const mv = cal.map((d) => money[d] || 0);
  const mkt20 = {};
  cal.forEach((d, i) => { mkt20[d] = ma(mv, i, 20); });
  return { cal, st, mkt20 };
}

function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 以 asOf（含）為止的資料算因子；asOf 為處置第 3 日時即為進場決策時點 */
function computeFactors(ev, bars, inst, margin, M, asOf, relThr, rs) {
  const b = bars.filter((x) => x[0] <= asOf);
  const f = { asOf };
  if (b.length >= 5) {
    const last20 = b.slice(-20);
    f.val20 = last20.reduce((a, x) => a + x[4] * x[5], 0) / last20.length; // 元
    const m20 = M.mkt20[asOf];
    f.rel = m20 ? (f.val20 / m20) * 1e4 : null;  // 萬分之
    f.relHigh = f.rel != null && relThr != null ? f.rel >= relThr : null;
    const from6m = addDays(asOf, -183);
    const cs = b.filter((x) => x[0] >= from6m).map((x) => x[4]);
    const hi = Math.max(...cs), lo = Math.min(...cs);
    f.hl = cs.length >= 20 && hi > lo ? (cs[cs.length - 1] - lo) / (hi - lo) : null;
    const d1 = b.find((x) => x[0] >= ev.start);
    f.early = d1 ? b[b.length - 1][4] / d1[1] - 1 : null; // 進場前以第 3 日收盤估；進場後改為第 4 日開盤（見 freeze）
    const v5 = b.slice(-5).reduce((a, x) => a + x[5], 0);
    if (inst) {
      const days = new Set(b.slice(-5).map((x) => x[0]));
      const net = (nm) => inst.filter((r) => days.has(r.date) && r.name === nm).reduce((a, r) => a + (Number(r.buy) - Number(r.sell)), 0);
      const tr = net('Investment_Trust');
      f.t5 = v5 > 0 ? tr / v5 : null;
      f.f5 = v5 > 0 ? net('Foreign_Investor') / v5 : null;
      f.tActive = inst.some((r) => days.has(r.date) && r.name === 'Investment_Trust' && (Number(r.buy) || Number(r.sell)));
    }
    if (margin) {
      const bal = Object.fromEntries(margin.map((r) => [r.date, Number(r.MarginPurchaseTodayBalance)]));
      const cal = M.cal;
      const si = cal.indexOf(ev.start);
      const g = (i) => (i >= 0 && i < cal.length ? bal[cal[i]] : undefined);
      if (si >= 6) {
        const b6 = g(si - 6), b1 = g(si - 1), bp = bal[asOf];
        f.preMg = b6 > 0 && b1 != null ? b1 / b6 - 1 : null;
        f.disMg = b1 > 0 && bp != null ? bp / b1 - 1 : null;
      }
    }
  }
  const idxSt = M.st[ev.market === 'TWSE' ? 'TAIEX' : 'TPEx'][asOf];
  f.up20 = idxSt?.up ?? null;
  f.rs = rs ?? null;
  for (const k of ['val20', 'rel', 'hl', 'early', 't5', 'f5', 'preMg', 'disMg']) if (f[k] != null) f[k] = k === 'val20' ? Math.round(f[k]) : r4(f[k]);
  return f;
}

// ── 主流程 ─────────────────────────────────────────────────────────────
export async function buildAndStoreDisposition({ dryRun = false, onLog = console.log } = {}) {
  const today = taipeiToday();
  const [mainSnap, simSnap, histSnap] = await Promise.all([getDoc(MAIN_REF()), getDoc(SIM_REF()), getDoc(HIST_REF())]);
  const parse = (s) => (s.exists() && s.data()?.schema === SCHEMA ? JSON.parse(s.data().json || 'null') : null);
  const prevMain = parse(mainSnap);
  let sim = parse(simSnap);
  const hist = parse(histSnap) || { events: SEED.events.map((e) => ({ ...e })), relHist: SEED.relHist.slice() };

  // 1. 大盤與交易日曆
  const idx = await fetchIndexes(addDays(today, -150));
  const M = marketState(idx);
  const asOf = M.cal[M.cal.length - 1];
  const calPos = Object.fromEntries(M.cal.map((d, i) => [d, i]));
  onLog(`[disposition] 資料日 ${asOf}（加權 ${M.st.TAIEX[asOf]?.c}、櫃買 ${M.st.TPEx[asOf]?.c}）`);

  // 2. 注意股（逐日累積，保留 90 天）與處置名單 → 事件
  hist.att = hist.att || {};
  const att = await fetchAttention();
  for (const [d, rows] of Object.entries(att)) hist.att[d] = rows;
  for (const d of Object.keys(hist.att)) if (d < addDays(asOf, -90)) delete hist.att[d];
  hist.done = hist.done || [];
  const list = await fetchDispositionList();
  onLog(`[disposition] 處置名單（普通股）${list.length} 筆`);
  const prevEvents = Object.fromEntries((prevMain?.events || []).map((e) => [e.id, e]));
  const histKey = (e) => `${e.market}_${e.code}_${e.start}`;
  const histMap = Object.fromEntries(hist.events.map((e) => [histKey(e), e]));
  for (const x of list) if (!histMap[histKey(x)]) histMap[histKey(x)] = { code: x.code, market: x.market, start: x.start, end: x.end, name: x.name, round: null };
  const allHist = Object.values(histMap).sort((a, b) => a.start.localeCompare(b.start));
  // 第幾次處置：證交所看公告欄位；櫃買看「再次」字樣；都沒有就用「30 個營業日內曾被處置」判斷（研究資料回測 101/102 吻合）
  const tdBetween = (a, b) => { // a<b 之交易日數（含 b 不含 a）；日曆不足時以平日估
    if (calPos[a] != null && calPos[b] != null) return calPos[b] - calPos[a];
    let n = 0, d = a; while (d < b && n < 400) { d = nextWeekday(d); n += 1; } return n;
  };
  const roundOf = (x) => {
    if (x.roundText) return x.roundText;
    const prev = allHist.filter((h) => h.code === x.code && h.start < x.start);
    return prev.some((h) => tdBetween(h.start, x.start) <= 30) ? 2 : 1;
  };
  const merged = {};
  for (const x of list) {
    const id = histKey(x);
    merged[id] = { ...(prevEvents[id] || {}), id, code: x.code, name: x.name, market: x.market, announce: x.announce, start: x.start, end: x.end, reason: x.reason, round: prevEvents[id]?.round || roundOf(x) };
    histMap[id].round = merged[id].round;
  }
  // 名單已下架但仍在追蹤期（出關後 25 個交易日內、或仍有模擬持股）者保留
  const keepCodes = new Set((sim?.positions || []).map((p) => p.id));
  for (const e of Object.values(prevEvents)) {
    if (merged[e.id]) continue;
    const afterEnd = M.cal.filter((d) => d > e.end).length;
    if (afterEnd <= 25 || keepCodes.has(e.id)) merged[e.id] = e;
  }
  const events = Object.values(merged);

  // 3. 相對成交值門檻（過去 250 個交易日內進場之處置事件中位數）
  // 日曆只抓約 100 個交易日，250 個交易日以一年（365 日曆天）近似
  const cutDate = addDays(asOf, -Math.round(REL_WINDOW * 365 / 245));
  hist.relHist = hist.relHist.filter((x) => x[0] >= cutDate);
  const relThr = median(hist.relHist.map((x) => x[1]));

  // 4. 逐事件更新
  let rsCache = {};
  const getRs = async (code) => {
    if (code in rsCache) return rsCache[code];
    try { const s = await getDoc(doc(db, 'ibdRsRatings', code)); rsCache[code] = s.exists() ? s.data().ibdRsRating ?? null : null; } catch { rsCache[code] = null; }
    return rsCache[code];
  };
  let quotaHit = false;
  for (const e of events) {
    const status = asOf < e.start ? 'upcoming' : asOf <= e.end ? 'active' : 'released';
    const known = M.cal.filter((d) => d >= e.start && d <= e.end);           // 已發生的處置交易日
    const dayIdx = status === 'upcoming' ? 0 : known.length;
    // 處置天數：已發生的交易日＋未來平日（未知國定假日，僅估計）
    let nd = known.length;
    for (let d = asOf >= e.start ? asOf : addDays(e.start, -1); ;) { d = nextWeekday(d); if (d > e.end) break; nd += 1; }
    const afterStart = M.cal.filter((d) => d >= e.start);
    const decisionDate = afterStart[ENTRY_IDX - 1] && afterStart[ENTRY_IDX - 1] <= e.end ? afterStart[ENTRY_IDX - 1] : null;
    const entryDate = afterStart[ENTRY_IDX] && afterStart[ENTRY_IDX] <= e.end ? afterStart[ENTRY_IDX] : null;
    const exitDate = M.cal.find((d) => d > e.end) || null;
    const planEntry = entryDate || (status === 'upcoming' ? nextWeekday(addDays(e.start, -1), ENTRY_IDX + 1) : nextWeekday(asOf, ENTRY_IDX + 1 - dayIdx));
    const planExit = exitDate || nextWeekday(e.end);
    Object.assign(e, { status, dayIdx, nd, entryDate, exitDate, decisionDate, planEntry, planExit, entryPossible: nd > ENTRY_IDX });

    const afterExit = exitDate ? M.cal.filter((d) => d >= exitDate).length : 0;
    const frozen = e.f && e.f.frozen;
    const needFetch = status !== 'released' || !e.exitPx || afterExit <= 10 || !frozen;
    if (needFetch) {
      let fetched = [];
      try { fetched = await fetchBars(e.code, e.market, addDays(e.start, -200), today); } catch (err) { onLog(`[disposition] ${e.code} 日 K 失敗：${err.message}`); }
      if (fetched.length) e.barsFull = fetched;
    }
    const bars = e.barsFull || e.bars || [];
    // 決策時點：已過第 3 日用第 3 日；否則用 asOf
    const fAsOf = decisionDate && decisionDate <= asOf ? decisionDate : asOf;
    if (!frozen && status !== 'upcoming' && bars.length) {
      let inst = null, margin = null;
      if (!quotaHit) {
        try {
          inst = await finmind('TaiwanStockInstitutionalInvestorsBuySell', e.code, addDays(e.start, -20));
          margin = await finmind('TaiwanStockMarginPurchaseShortSale', e.code, addDays(e.start, -20));
        } catch (err) { if (err.quota) quotaHit = true; onLog(`[disposition] ${e.code} 籌碼失敗：${err.message}`); }
      }
      const f = computeFactors(e, bars, inst, margin, M, fAsOf, relThr, await getRs(e.code));
      if (decisionDate && decisionDate <= asOf) {
        f.frozen = true;
        if (entryDate) { const eb = bars.find((x) => x[0] === entryDate); const d1 = bars.find((x) => x[0] >= e.start); if (eb && d1) f.early = r4(eb[1] / d1[1] - 1); }
        if (!hist.relHist.some((x) => x[2] === e.id) && f.rel != null) hist.relHist.push([decisionDate, f.rel, e.id]);
      }
      e.f = f;
    } else if (status === 'upcoming') {
      e.f = { up20: M.st[e.market === 'TWSE' ? 'TAIEX' : 'TPEx'][asOf]?.up ?? null, rs: await getRs(e.code), asOf };
    }
    // 跌幅處置：處置前 10 個交易日內的注意公告只有跌幅類（研究：注意公告內容含「跌」且不含「漲」）；
    // 還沒累積到注意紀錄時，改用處置前 6 日報酬 < 0 判斷（研究資料中可抓到 324／326 筆，另多抓 179 筆）
    if (e.declineBy !== 'att' && bars.length) {
      const si = calPos[e.start];
      const win = si != null ? M.cal.slice(Math.max(0, si - 10), si) : [];
      const kinds = win.flatMap((d) => (hist.att[d] || []).filter((x) => x[1] === e.code).map((x) => x[2]));
      if (kinds.length) { e.decline = kinds.includes('dn') && !kinds.includes('up'); e.declineBy = 'att'; }
      else {
        const bi = bars.findIndex((x) => x[0] >= e.start);
        const pre6 = bi >= 7 ? bars[bi - 1][4] / bars[bi - 7][4] - 1 : null;
        e.decline = pre6 != null && pre6 < 0; e.declineBy = 'price'; e.pre6 = r4(pre6);
      }
    }
    const ev = evaluate(e.f || {}, e.round, !!e.decline);
    Object.assign(e, ev);
    // 價格與報酬
    const bm = Object.fromEntries(bars.map((x) => [x[0], x]));
    const eb = entryDate && bm[entryDate];
    e.lockUp = !!(eb && eb[2] === eb[3] && (() => { const i = bars.indexOf(eb); return i > 0 && eb[1] / bars[i - 1][4] - 1 > 0.094; })());
    e.entryPx = eb ? eb[1] : null;
    e.exitPx = exitDate && bm[exitDate] ? bm[exitDate][1] : null;
    const lastB = bars[bars.length - 1];
    e.last = lastB ? { d: lastB[0], c: lastB[4] } : null;
    e.ret = e.entryPx && !e.lockUp ? r4((e.exitPx || e.last?.c) / e.entryPx - 1 - (e.exitPx ? COST_RT : COST_RT / 2)) : null;
    // 進場日追蹤：每個進場日開盤買、出關日開盤賣（未出關者以最新收盤估）
    e.track = {};
    const si3 = calPos[e.start];
    if (si3 != null) {
      for (const k of TRACK_KEYS) {
        if (k > 0 && k > e.nd) continue;
        const d = M.cal[si3 + (k > 0 ? k - 1 : k)];
        if (!d || (k > 0 && d > e.end)) continue;
        const b = bm[d];
        if (!b) continue;
        const pc = bars[bars.indexOf(b) - 1]?.[4];
        if (b[2] === b[3] && pc && b[1] / pc - 1 > 0.094) { e.track[k] = { d, lock: true }; continue; }
        const px = e.exitPx || e.last?.c;
        e.track[k] = { d, px: b[1], ret: px ? r4(px / b[1] - 1 - (e.exitPx ? COST_RT : COST_RT / 2)) : null, done: !!e.exitPx };
      }
      if (e.exitPx && !hist.done.some((x) => x.id === e.id)) {
        hist.done.push({ id: e.id, code: e.code, name: e.name, start: e.start, exit: exitDate, round: e.round, decline: !!e.decline, score: e.score,
          flags: { s1: e.flags.s1, s1b: e.flags.s1b, s2: e.flags.s2, s3: e.flags.s3, A: e.flags.A, w: e.flags.w },
          track: Object.fromEntries(Object.entries(e.track).map(([k, v]) => [k, v.lock ? null : v.ret])) });
      }
    }
    // 頁面只需近 40 根（手動模擬成交與評價用）
    e.bars = bars.filter((x) => x[0] >= addDays(e.start, -45)).map((x) => [x[0], x[1], x[2], x[3], x[4]]);
  }
  hist.events = Object.values(histMap).filter((h) => h.start >= addDays(asOf, -120));

  // 5. 交易引導（下一個交易日）
  const nextDay = nextWeekday(asOf);
  const buys = events.filter((e) => e.status === 'active' && e.dayIdx === ENTRY_IDX && e.entryPossible);
  const sells = events.filter((e) => e.end === asOf && e.entryDate);
  const upcoming = events.filter((e) => (e.status === 'upcoming' || (e.status === 'active' && e.dayIdx < ENTRY_IDX)) && e.entryPossible)
    .map((e) => ({ id: e.id, planEntry: e.planEntry, planExit: e.planExit }));
  const guide = { asOf, nextDay, buys: buys.map((e) => e.id), sells: sells.map((e) => e.id), upcoming };

  // 6. 策略 A 自動模擬
  sim = runSim(sim, events, M, asOf, buys, onLog);

  for (const e of events) delete e.barsFull;
  const main = {
    schema: SCHEMA, asOf, updatedAt: Date.now(), relThr: r4(relThr), relN: hist.relHist.length,
    market: { TAIEX: M.st.TAIEX[asOf], TPEx: M.st.TPEx[asOf] },
    guide, events: events.sort((a, b) => b.start.localeCompare(a.start) || a.code.localeCompare(b.code)),
    finmindCount, quotaHit,
  };
  const out = { main, sim, hist };
  const bytes = { main: JSON.stringify(main).length, sim: JSON.stringify(sim).length, hist: JSON.stringify(hist).length };
  if (!dryRun) {
    const ts = Date.now();
    await setDoc(MAIN_REF(), { schema: SCHEMA, json: JSON.stringify(main), asOf, updatedAt: ts });
    await setDoc(SIM_REF(), { schema: SCHEMA, json: JSON.stringify(sim), asOf, updatedAt: ts });
    await setDoc(HIST_REF(), { schema: SCHEMA, json: JSON.stringify(hist), asOf, updatedAt: ts });
  }
  return { asOf, events: events.length, buys: buys.length, sells: sells.length, relThr, bytes, out, finmindCount, quotaHit };
}

const ENTRY_IDX = 3; // 第 4 個交易日（0 起算）

/**
 * 策略 A 自動模擬：逐交易日處理 開盤出場 → 開盤進場（前一晚的待買清單）→ 收盤評價。
 * 與研究的資金模擬同規則：每檔 權益×w÷K，總部位 ≤ 權益×CAP，單檔 ≤ 20 日均成交值 5%，成本進出各半。
 */
function runSim(sim, events, M, asOf, buys, onLog) {
  if (!sim) {
    sim = { schema: SCHEMA, startDate: asOf, startEquity: SIM_START_EQUITY, equity: SIM_START_EQUITY, positions: [], closed: [], curve: [[asOf, SIM_START_EQUITY]], pending: null, lastProcessed: asOf,
      bench: { TAIEX: M.st.TAIEX[asOf]?.c, TPEx: M.st.TPEx[asOf]?.c }, params: { K: SIM_K, cap: SIM_CAP, liq: SIM_LIQ, cost: COST_RT } };
    onLog(`[disposition] 策略 A 模擬從 ${asOf} 開始，起始資金 ${SIM_START_EQUITY.toLocaleString()}`);
  }
  const byId = Object.fromEntries(events.map((e) => [e.id, e]));
  const barOf = (id, d) => { const e = byId[id]; return e?.barsFull?.find((x) => x[0] === d) || e?.bars?.find((x) => x[0] === d) || null; };
  const days = M.cal.filter((d) => d > sim.lastProcessed && d <= asOf);
  for (const D of days) {
    let pnl = 0;
    // 開盤出場：事件出關日
    const keep = [];
    for (const p of sim.positions) {
      const e = byId[p.id];
      const b = barOf(p.id, D);
      if (e && e.exitDate === D && b) {
        const px = b[1];
        pnl += p.alloc * (px / p.last - 1) - p.alloc * COST_RT / 2;
        sim.closed.push({ id: p.id, code: p.code, name: p.name, w: p.w, entryDate: p.entryDate, entryPx: p.entryPx, exitDate: D, exitPx: px, alloc0: p.alloc0,
          ret: r4(px / p.entryPx - 1 - COST_RT), pnl: Math.round(p.alloc0 * (px / p.entryPx - 1) - p.alloc0 * COST_RT) });
      } else keep.push(p);
    }
    sim.positions = keep;
    // 開盤進場：前一晚的待買清單，只在其後第一個交易日執行
    if (sim.pending && sim.pending.asOf < D) {
      const eqNow = sim.equity + pnl;
      for (const c of sim.pending.buys) {
        if (sim.positions.length >= SIM_K) break;
        if (sim.positions.some((q) => q.code === c.code)) continue;
        const b = barOf(c.id, D);
        if (!b) continue;
        const e = byId[c.id];
        if (e?.lockUp) continue;
        const used = sim.positions.reduce((a, q) => a + q.alloc, 0);
        const alloc = Math.min((eqNow * c.w) / SIM_K, SIM_LIQ * (c.val20 || 0), Math.max(0, SIM_CAP * eqNow - used));
        if (alloc <= 0) continue;
        pnl -= alloc * COST_RT / 2;
        sim.positions.push({ id: c.id, code: c.code, name: c.name, w: c.w, entryDate: D, entryPx: b[1], alloc, alloc0: Math.round(alloc), last: b[1], exitPlan: e?.planExit || null });
      }
      sim.pending = null;
    }
    // 收盤評價
    for (const p of sim.positions) {
      const b = barOf(p.id, D);
      if (!b) continue;
      const d = p.alloc * (b[4] / p.last - 1);
      pnl += d; p.alloc *= b[4] / p.last; p.last = b[4];
    }
    sim.equity += pnl;
    sim.curve.push([D, Math.round(sim.equity)]);
    sim.lastProcessed = D;
  }
  // 今晚的待買清單（明天開盤執行）：策略 A 合格者，加碼者優先，其次第二次處置、相對成交值高者
  if (!sim.pending || sim.pending.asOf < asOf) {
    const cand = buys.filter((e) => e.flags?.A).sort((a, b) => (b.flags.w - a.flags.w) || (b.round - a.round) || ((b.f?.rel || 0) - (a.f?.rel || 0)));
    sim.pending = { asOf, buys: cand.map((e) => ({ id: e.id, code: e.code, name: e.name, w: e.flags.w, val20: e.f?.val20 || 0 })) };
  }
  for (const p of sim.positions) { p.exitPlan = byId[p.id]?.planExit || p.exitPlan; p.alloc = Math.round(p.alloc); }
  sim.bench.now = { d: asOf, TAIEX: M.st.TAIEX[asOf]?.c, TPEx: M.st.TPEx[asOf]?.c };
  if (sim.curve.length > 800) sim.curve = sim.curve.slice(-800);
  return sim;
}
