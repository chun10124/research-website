/* src/components/DispositionPage.jsx
 * 處置股交易頁：交易引導、追蹤表（策略篩選＋9 項因子）、策略 A 自動模擬、手動模擬。
 * 資料：每日同步預算好的 ibdRsMeta/disposition、ibdRsMeta/dispositionSim（公開讀取）。
 * 手動模擬存 disposition_paper/main（只有擁有者可讀寫）；未登入或規則未發布時改存在這台裝置（localStorage）。
 */
import React, { useEffect, useMemo, useState, useCallback } from 'react';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts';
import useBaseUrl from '@docusaurus/useBaseUrl';
import { db } from '../utils/firebaseConfig';
import { useAuth } from '../utils/useAuth';
import { CONDS, STRATEGIES, RULE_TEXT, COST_RT, TRACK_KEYS, trackLabel, nextWeekday } from '../features/Disposition/dispositionRules';
import s from './DispositionPage.module.css';

const PAPER_REF = () => doc(db, 'disposition_paper', 'main');
const LS_KEY = 'dispositionPaper.v1';
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}%`);
const money = (v) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}${Math.abs(Math.round(v)).toLocaleString()}`);
const cls = (v) => (v == null ? '' : v > 0 ? s.up : v < 0 ? s.down : '');
const md = (d) => (d ? d.slice(5).replace('-', '/') : '—');
const STATUS = { upcoming: '即將開始', active: '處置中', released: '已出關' };
const flagOf = (e, k) => !!e.flags?.[k];

function useCssVar(name, fallback) {
  const [v, setV] = useState(fallback);
  useEffect(() => {
    const read = () => setV(getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback);
    read();
    const ob = new MutationObserver(read);
    ob.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => ob.disconnect();
  }, [name, fallback]);
  return v;
}

/* ── 手動模擬：存取 ─────────────────────────────────────────── */
function usePaper(user) {
  const [paper, setPaper] = useState(null);
  const [where, setWhere] = useState('local'); // 'cloud' | 'local'
  const [note, setNote] = useState('');
  useEffect(() => {
    let alive = true;
    const local = () => { try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch { return null; } };
    (async () => {
      const blank = { capital: 10_000_000, perTrade: 2_000_000, orders: [] };
      if (user) {
        try {
          const snap = await getDoc(PAPER_REF());
          if (!alive) return;
          setPaper(snap.exists() ? JSON.parse(snap.data().json || 'null') || blank : local() || blank);
          setWhere('cloud'); setNote('');
          return;
        } catch (e) {
          if (!alive) return;
          setNote('雲端儲存未開放（Firestore 規則尚未加入 disposition_paper），目前存在這台裝置。');
        }
      } else {
        setNote('未登入：手動模擬存在這台裝置的瀏覽器。登入後可存到雲端。');
      }
      setPaper(local() || blank); setWhere('local');
    })();
    return () => { alive = false; };
  }, [user]);
  const save = useCallback(async (next) => {
    setPaper(next);
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch { /* 空間不足時略過 */ }
    if (where === 'cloud') {
      try { await setDoc(PAPER_REF(), { json: JSON.stringify(next), updatedAt: Date.now() }); }
      catch (e) { setWhere('local'); setNote('雲端寫入失敗，改存在這台裝置：' + (e?.message || e)); }
    }
  }, [where]);
  return { paper, save, where, note };
}

/** 手動單：用事件日 K 補上成交價（開盤）；已成交的價格存回單子，之後不再依賴日 K */
function resolveOrders(orders, evMap) {
  let changed = false;
  const out = orders.map((o) => {
    const e = evMap[o.eventId];
    const bar = (d) => e?.bars?.find((x) => x[0] === d);
    const n = { ...o };
    if (!n.entryPx && n.buyDate) { const b = bar(n.buyDate); if (b) { n.entryPx = b[1]; changed = true; } }
    if (n.entryPx && !n.exitPx && n.sellDate) { const b = bar(n.sellDate); if (b) { n.exitPx = b[1]; changed = true; } }
    const lb = e?.bars?.[e.bars.length - 1];
    n.lastPx = lb ? lb[4] : n.lastPx; n.lastDate = lb ? lb[0] : n.lastDate;
    return n;
  });
  return { out, changed };
}

function paperStats(orders) {
  const closed = orders.filter((o) => o.entryPx && o.exitPx);
  const open = orders.filter((o) => o.entryPx && !o.exitPx);
  const pend = orders.filter((o) => !o.entryPx);
  const r = (o, px) => px / o.entryPx - 1 - (o.exitPx ? COST_RT : COST_RT / 2);
  const realized = closed.reduce((a, o) => a + o.amount * r(o, o.exitPx), 0);
  const unreal = open.reduce((a, o) => a + (o.lastPx ? o.amount * r(o, o.lastPx) : 0), 0);
  const wins = closed.filter((o) => r(o, o.exitPx) > 0).length;
  const avg = closed.length ? closed.reduce((a, o) => a + r(o, o.exitPx), 0) / closed.length : null;
  return { closed, open, pend, realized, unreal, wins, avg, r };
}

/* ── 小元件 ────────────────────────────────────────────────── */
function EqChart({ data, color }) {
  if (!data || data.length < 2) return <div className={s.empty}>模擬剛開始，累積兩個交易日以上才會畫出淨值曲線。</div>;
  const rows = data.map(([d, v]) => ({ d, v: v / data[0][1] }));
  return (
    <div style={{ width: '100%', height: 220 }}>
      <ResponsiveContainer>
        <LineChart data={rows} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--app-border)" vertical={false} />
          <XAxis dataKey="d" tickFormatter={md} tick={{ fontSize: 11, fill: 'var(--app-text-soft)' }} minTickGap={24} />
          <YAxis tickFormatter={(v) => `${((v - 1) * 100).toFixed(0)}%`} tick={{ fontSize: 11, fill: 'var(--app-text-soft)' }} width={44} domain={['auto', 'auto']} />
          <Tooltip formatter={(v) => pct(v - 1)} labelFormatter={(l) => l} contentStyle={{ background: 'var(--app-surface)', border: '1px solid var(--app-border)', color: 'var(--app-text)' }} />
          <Line type="monotone" dataKey="v" stroke={color} strokeWidth={2} dot={false} isAnimationActive={false} name="淨值" />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function SortTh({ k, cur, set, cls: c = '', title, children }) {
  return <th className={`${c} ${s.sortTh}`} title={title} onClick={() => set(k)}>{children}{cur === k ? ' ▾' : ''}</th>;
}

function ValCell({ show, ok, txt, center }) {
  if (!show) return <td className={`${center ? s.c : s.num} ${s.soft}`}>—</td>;
  return <td className={center ? s.c : s.num}>{txt != null && <span className={s.valTxt}>{txt}</span>}<span className={ok ? s.yes : s.no}>{ok ? '✓' : '✗'}</span></td>;
}

/** 進場日比較：每個進場日的筆數、勝率、平均、中位數 */
function trackTable(items) {
  return TRACK_KEYS.map((k) => {
    // 已完成事件存數字；處置中事件存 { ret, done, ... }
    const rows = items.map((x) => { const t = x.track?.[k]; return { r: t != null && typeof t === 'object' ? t.ret : t, f: x.flags || {} }; })
      .filter((o) => o.r != null && Number.isFinite(o.r));
    const v = rows.map((o) => o.r);
    const sorted = [...v].sort((a, b) => a - b);
    const mean = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    const sd = v.length > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1)) : null;
    const wmean = (key) => { const ws = rows.map((o) => o.f[key] || 1); const W = ws.reduce((a, b) => a + b, 0); return W ? rows.reduce((a, o, i) => a + o.r * ws[i], 0) / W : null; };
    return { k, n: v.length, win: v.length ? v.filter((r) => r > 0).length / v.length : null, mean,
      med: v.length ? sorted[Math.floor((v.length - 1) / 2)] : null, t: sd ? mean / (sd / Math.sqrt(v.length)) : null,
      wStd: wmean('w_S1'), wTier: wmean('w_S3') };
  });
}

function StratBadges({ e, strat }) {
  if (e.decline) return <span className={s.badgeWarn} title={e.declineBy === 'att' ? '處置前的注意公告只有跌幅類' : '尚無注意紀錄，依處置前 6 日下跌判斷'}>跌幅處置・不列入</span>;
  if (!e.flags?.pick) return <span className={s.soft}>{!e.conds?.relHigh ? '成交值不足' : '大盤月線下'}</span>;
  const w = e.flags[`w_${strat}`] || 1;
  return <span className={s.badge}>符合・部位 {w} 倍</span>;
}

/* ── 主頁 ──────────────────────────────────────────────────── */
export default function DispositionPage() {
  const { user } = useAuth();
  const [main, setMain] = useState(null);
  const [sims, setSim] = useState(null);
  const [hist, setHist] = useState(null);
  const [trkScope, setTrkScope] = useState('strat');
  const [trkOpen, setTrkOpen] = useState(true);
  const [err, setErr] = useState('');
  const [strat, setStrat] = useState('S1');
  const [statusF, setStatusF] = useState('live');
  const [onlyHit, setOnlyHit] = useState(false);
  const [showDecl, setShowDecl] = useState(false); // 跌幅處置預設隱藏
  const [sortKey, setSortKey] = useState('boost');
  const accent = useCssVar('--app-accent', '#1f6feb');
  const devUrl = useBaseUrl('/dev/disposition_dry.json');
  const { paper, save, where, note } = usePaper(user);

  useEffect(() => {
    (async () => {
      try {
        const [a, b, c] = await Promise.all(['disposition', 'dispositionSim', 'dispositionHist'].map((id) => getDoc(doc(db, 'ibdRsMeta', id))));
        if (!a.exists()) {
          // 本機開發：每日同步尚未寫入時，讀本機乾跑結果（DISPOSITION_DRY=1 產生，放 static/dev/，不進版控）
          if (window.location.hostname === 'localhost') {
            const r = await fetch(devUrl, { cache: 'no-store' }).catch(() => null);
            if (r?.ok) { const j = await r.json(); setMain(j.main); setSim(j.sim); setHist(j.hist); return; }
          }
          setErr('尚無資料：每日同步（21:37 場之後）第一次執行後才會出現。');
          return;
        }
        setMain(JSON.parse(a.data().json));
        if (b.exists()) setSim(JSON.parse(b.data().json));
        if (c.exists()) setHist(JSON.parse(c.data().json));
      } catch (e) { setErr('讀取失敗：' + (e?.message || e)); }
    })();
  }, []);

  const evMap = useMemo(() => Object.fromEntries((main?.events || []).map((e) => [e.id, e])), [main]);

  // 手動單補成交價
  useEffect(() => {
    if (!paper || !main) return;
    const { out, changed } = resolveOrders(paper.orders || [], evMap);
    if (changed) save({ ...paper, orders: out });
  }, [paper, main, evMap, save]);

  const stratInfo = STRATEGIES.find((x) => x.key === strat) || STRATEGIES[0];
  const rows = useMemo(() => {
    let r = main?.events || [];
    if (statusF === 'live') r = r.filter((e) => e.status !== 'released');
    else if (statusF !== 'all') r = r.filter((e) => e.status === statusF);
    if (!showDecl) r = r.filter((e) => !e.decline);
    if (onlyHit) r = r.filter((e) => flagOf(e, strat));
    const key = {
      boost: (a, b) => (Number(!!b.flags?.pick) - Number(!!a.flags?.pick)) || ((b.nBoost || 0) - (a.nBoost || 0)) || ((b.f?.rel || 0) - (a.f?.rel || 0)),
      start: (a, b) => b.start.localeCompare(a.start),
      entry: (a, b) => (a.entryDate || a.planEntry).localeCompare(b.entryDate || b.planEntry),
      rel: (a, b) => (b.f?.rel || 0) - (a.f?.rel || 0),
    }[sortKey];
    return [...r].sort(key);
  }, [main, statusF, onlyHit, showDecl, strat, sortKey]);

  const addOrder = (e) => {
    if (!paper) return;
    if ((paper.orders || []).some((o) => o.eventId === e.id && !o.exitPx)) return;
    const o = { id: `${e.id}_${Date.now()}`, eventId: e.id, code: e.code, name: e.name, buyDate: e.entryDate || e.planEntry, sellDate: e.exitDate || e.planExit, amount: paper.perTrade, createdAt: Date.now() };
    const { out } = resolveOrders([...(paper.orders || []), o], evMap);
    save({ ...paper, orders: out });
  };
  const updOrder = (id, patch) => save({ ...paper, orders: paper.orders.map((o) => (o.id === id ? { ...o, ...patch } : o)) });
  const delOrder = (id) => save({ ...paper, orders: paper.orders.filter((o) => o.id !== id) });

  if (err) return <div className={s.root}><h1 className={s.title}>處置股</h1><div className={s.notice}>{err}</div></div>;
  if (!main) return <div className={s.root}><h1 className={s.title}>處置股</h1><div className={s.empty}>載入中…</div></div>;

  const g = main.guide || {};
  const vis = (e) => e && (showDecl || !e.decline);
  const buys = (g.buys || []).map((id) => evMap[id]).filter(vis);
  const sells = (g.sells || []).map((id) => evMap[id]).filter(vis);
  const buyHit = buys.filter((e) => flagOf(e, strat));
  const upcoming = (g.upcoming || []).map((u) => evMap[u.id]).filter(vis).sort((a, b) => a.planEntry.localeCompare(b.planEntry));
  const mk = main.market || {};
  const ps = paper ? paperStats(paper.orders || []) : null;

  // 自動模擬統計（所選策略的帳戶）
  const sim = sims?.[strat] || null;
  const simStats = (() => {
    if (!sim) return null;
    const c = sim.curve || [];
    let peak = -Infinity, mdd = 0;
    for (const [, v] of c) { peak = Math.max(peak, v); mdd = Math.min(mdd, v / peak - 1); }
    const cl = sim.closed || [];
    const wins = cl.filter((t) => t.ret > 0).length;
    const tw = sim.bench?.TAIEX && sim.bench?.now?.TAIEX ? sim.bench.now.TAIEX / sim.bench.TAIEX - 1 : null;
    const tp = sim.bench?.TPEx && sim.bench?.now?.TPEx ? sim.bench.now.TPEx / sim.bench.TPEx - 1 : null;
    return { ret: sim.equity / sim.startEquity - 1, mdd, n: cl.length, win: cl.length ? wins / cl.length : null, avg: cl.length ? cl.reduce((a, t) => a + t.ret, 0) / cl.length : null, tw, tp };
  })();

  return (
    <div className={s.root}>
      <div className={s.head}>
        <h1 className={s.title}>處置股</h1>
        <span className={s.meta}>資料日 {main.asOf}</span>
        {['TAIEX', 'TPEx'].map((k) => {
          const m = mk[k];
          if (!m) return null;
          return <span key={k} className={`${s.meta} ${m.up ? s.up : s.down}`} title={`20 日線 ${Math.round(m.ma20).toLocaleString()}`}>{k === 'TAIEX' ? '上市' : '上櫃'} {m.up ? '月線上' : '月線下'}</span>;
        })}
        <span className={s.meta} title={`過去一年 ${main.relN} 筆處置事件的中位數`}>相對成交值門檻 萬分之 {main.relThr?.toFixed(2)}</span>
      </div>

      <div className={s.seg} role="tablist" aria-label="選擇策略">
        {STRATEGIES.map((x) => <button key={x.key} type="button" className={strat === x.key ? s.on : ''} onClick={() => setStrat(x.key)} title={x.rule}>{x.label}<span className={s.segSub}>{x.short}</span></button>)}
      </div>
      <details className={s.ruleBox}>
        <summary>規則與回測</summary>
        <p className={s.rule}>{stratInfo.rule}。<br /><span className={s.soft}>回測（排除跌幅處置）：IS 年化／回檔 {stratInfo.bt.is}，OOS {stratInfo.bt.oos}，實際成交勝率 {stratInfo.bt.win}；8/10–10/6 {stratInfo.bt.n1}，10/7 起 {stratInfo.bt.n2}</span><br /><span className={s.soft}>{RULE_TEXT}</span></p>
      </details>
      {strat === 'A' && !(mk.TAIEX?.up || mk.TPEx?.up) && <div className={s.notice}>目前加權與櫃買都低於 20 日均線，策略 A 暫停開新倉（已持有的照原規則出關賣出）。</div>}

      {/* 交易引導 */}
      <section className={s.card}>
        <h2 className={s.cardTitle}>交易引導 <span className={s.sub}>下一個交易日開盤</span></h2>
        <div className={s.grid2}>
          <div className={s.guideBox}>
            <div className={`${s.guideHead} ${s.buy}`}>買進・{stratInfo.label}</div>
            {buyHit.length ? (
              <ol className={s.list}>{buyHit.map((e) => <li key={e.id}><b>{e.code} {e.name}</b>　部位 {e.flags[`w_${strat}`]} 倍（加碼條件 {e.nBoost}/3）　<span className={s.soft}>預計 {md(e.planExit)} 開盤賣</span></li>)}</ol>
            ) : <div className={s.empty}>無。{buys.length ? `共 ${buys.length} 檔明天進入第 4 日，但不符合所選策略。` : '明天沒有進入處置第 4 日的股票。'}</div>}
          </div>
          <div className={s.guideBox}>
            <div className={`${s.guideHead} ${s.sell}`}>賣出（出關日）</div>
            {sells.length ? (
              <ol className={s.list}>{sells.map((e) => <li key={e.id}><b>{e.code} {e.name}</b>　{md(e.entryDate)} 進場價 {e.entryPx ?? '—'}・目前 <span className={cls(e.ret)}>{pct(e.ret)}</span>{flagOf(e, strat) ? '' : <span className={s.soft}>（不屬所選策略）</span>}</li>)}</ol>
            ) : <div className={s.empty}>明天沒有出關的處置股。</div>}
          </div>
        </div>
        {upcoming.length > 0 && (
          <details style={{ marginTop: 10 }}>
            <summary>接下來的預計買進日（{upcoming.length} 檔，第 3 日收盤後才確定是否符合策略與部位倍數）</summary>
            <div className={s.tableWrap}>
              <table className={s.table}>
                <thead><tr><th>預計買進</th><th>預計賣出</th><th>股票</th><th>次數</th><th>目前進度</th><th>目前符合</th></tr></thead>
                <tbody>{upcoming.map((e) => <tr key={e.id}><td>{md(e.planEntry)}</td><td>{md(e.planExit)}</td><td>{e.code} {e.name}</td><td>{e.round === 2 ? '第二次' : '第一次'}</td><td>{e.status === 'upcoming' ? '尚未開始' : `第 ${e.dayIdx}/${e.nd} 日`}</td><td><StratBadges e={e} strat={strat} /></td></tr>)}</tbody>
              </table>
            </div>
          </details>
        )}
      </section>

      {/* 追蹤表 */}
      <section className={s.card}>
        <h2 className={s.cardTitle}>處置股追蹤表 <span className={s.sub}>{rows.length} 筆</span></h2>
        <div className={s.filters}>
          <div className={s.seg}>
            {[['live', '進行中'], ['released', '已出關'], ['all', '全部']].map(([k, l]) => <button key={k} type="button" className={statusF === k ? s.on : ''} onClick={() => setStatusF(k)}>{l}</button>)}
          </div>
          <label><input type="checkbox" checked={onlyHit} onChange={(e) => setOnlyHit(e.target.checked)} /> 只看符合「{stratInfo.label}」</label>
          <label><input type="checkbox" checked={showDecl} onChange={(e) => setShowDecl(e.target.checked)} /> 顯示跌幅處置</label>
        </div>
        <div className={s.tableWrap}>
          <table className={s.table}>
            <thead>
              <tr>
                <th>股票</th><th>處置期間</th><th>進度</th>
                <SortTh k="entry" cur={sortKey} set={setSortKey}>買進／賣出</SortTh>
                <SortTh k="rel" cur={sortKey} set={setSortKey} cls={s.num} title="20 日均成交值占全市場（萬分之），✓ 為高於門檻">量大</SortTh>
                <th className={s.c} title="所屬指數前一日收盤在 20 日均線之上">月線</th>
                <th className={s.c} title="最近 30 個營業日內第二次以上遭處置">二次</th>
                <th className={s.num} title="進場前 5 日投信淨買超占成交量，✓ 為買超">投信</th>
                <th className={s.num} title="處置前一日至進場前一日融資餘額變化，✓ 為減少 5–20%">融資</th>
                <SortTh k="boost" cur={sortKey} set={setSortKey} cls={s.num} title="二次、投信、融資三項符合幾項">加碼</SortTh>
                <th>判斷（{stratInfo.label}）</th><th className={s.num}>報酬</th><th />
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const f = e.f || {};
                const hit = flagOf(e, strat);
                const held = paper?.orders?.some((o) => o.eventId === e.id && !o.exitPx);
                const pre = e.status === 'upcoming';
                const canBuy = e.entryPossible && (pre || (e.status === 'active' && e.dayIdx < 4));
                return (
                  <tr key={e.id} className={hit && e.status !== 'released' ? s.rowHit : ''}>
                    <td title={`${e.market === 'TWSE' ? '上市' : '上櫃'}・${e.reason || ''}`}><b>{e.code}</b> {e.name}{e.round === 2 && <span className={s.soft}>・二次</span>}</td>
                    <td>{md(e.start)}～{md(e.end)}</td>
                    <td>{e.status === 'released' ? '已出關' : pre ? '未開始' : `${e.dayIdx}/${e.nd}`}</td>
                    <td>{e.entryDate ? md(e.entryDate) : <span className={s.soft}>{md(e.planEntry)}</span>}→{e.exitDate ? md(e.exitDate) : <span className={s.soft}>{md(e.planExit)}</span>}</td>
                    <ValCell show={!pre} ok={e.conds?.relHigh} txt={f.rel != null ? f.rel.toFixed(1) : null} />
                    <ValCell show ok={e.conds?.up20} center />
                    <ValCell show ok={e.conds?.round2} center />
                    <ValCell show={!pre} ok={e.conds?.trustBuy} txt={f.t5 != null ? pct(f.t5) : null} />
                    <ValCell show={!pre} ok={e.conds?.mgDown} txt={f.disMg != null ? pct(f.disMg) : null} />
                    <td className={s.num}>{pre ? '—' : e.nBoost}</td>
                    <td>{pre ? <span className={s.soft}>第 3 日收盤後判定</span> : <StratBadges e={e} strat={strat} />}{e.lockUp && <span className={s.badgeWarn}>一字漲停</span>}</td>
                    <td className={`${s.num} ${cls(e.ret)}`} title={e.entryPx ? `進場 ${e.entryPx}${e.exitPx ? `，出場 ${e.exitPx}` : `，最新 ${e.last?.c}，尚未出關`}（已扣成本）` : ''}>{e.ret != null ? pct(e.ret) : '—'}</td>
                    <td>{canBuy ? <button type="button" className={held ? s.btn : s.btnPrimary} disabled={held || !paper} onClick={() => addOrder(e)}>{held ? '已下單' : '模擬買進'}</button> : null}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className={s.legend}>✓ 符合條件、✗ 不符合。因子以處置第 3 日收盤為準。報酬為第 4 日開盤買、出關日開盤賣（已扣成本，未出關者以最新收盤估）。點欄位標題可排序。</div>
      </section>

      {/* 進場日比較（預設收合） */}
      {(() => {
        const done = hist?.done || [];
        const live = (main.events || []).filter((e) => !e.exitPx && e.track && Object.keys(e.track).length);
        const pick = (x) => (trkScope === 'decline' ? x.decline : trkScope === 'all' ? !x.decline : !!x.flags?.pick);
        const items = [...done.filter(pick), ...(trkOpen ? live.filter(pick) : [])];
        const tb = trackTable(items);
        const isStrat = trkScope === 'strat';
        const keyOf = (r) => (isStrat ? r.wStd : r.mean);
        const best = tb.filter((r) => r.n >= 5).reduce((a, r) => (a == null || keyOf(r) > keyOf(a) ? r : a), null);
        return (
          <section className={s.card}>
            <details>
              <summary className={s.cardTitle}>進場日比較 <span className={s.sub}>每一檔都記錄「哪天開盤買、出關日開盤賣」，逐日累積（已完成 {done.length} 檔）</span></summary>
              <div className={s.filters} style={{ marginTop: 8 }}>
                <div className={s.seg}>
                  {[['strat', '符合四個策略'], ['all', '全部處置股（不含跌幅）'], ['decline', '只看跌幅處置']].map(([k, l]) => <button key={k} type="button" className={trkScope === k ? s.on : ''} onClick={() => setTrkScope(k)}>{l}</button>)}
                </div>
                <label><input type="checkbox" checked={trkOpen} onChange={(e) => setTrkOpen(e.target.checked)} /> 含尚未出關（以最新收盤估）</label>
              </div>
              <div className={s.tableWrap}>
                <table className={s.table}>
                  <thead><tr><th>進場</th><th className={s.num}>筆數</th><th className={s.num}>勝率</th>
                    {isStrat ? <><th className={s.num} title="依「標準」的部位倍數加權">標準／標準_槓 每筆</th><th className={s.num} title="依「加權」的部位倍數加權">加權／加權_槓 每筆</th><th className={s.num}>等權每筆</th></>
                      : <><th className={s.num}>平均每筆</th><th className={s.num}>中位數</th></>}
                    <th className={s.num}>t 值</th></tr></thead>
                  <tbody>{tb.map((r) => (
                    <tr key={r.k} className={best && best.k === r.k ? s.rowHit : ''}>
                      <td>{trackLabel(r.k)}{r.k === 4 && <span className={s.soft}>（目前規則）</span>}</td>
                      <td className={s.num}>{r.n}</td>
                      <td className={s.num}>{r.win != null ? `${Math.round(r.win * 100)}%` : '—'}</td>
                      {isStrat ? <><td className={`${s.num} ${cls(r.wStd)}`}>{pct(r.wStd, 2)}</td><td className={`${s.num} ${cls(r.wTier)}`}>{pct(r.wTier, 2)}</td><td className={`${s.num} ${cls(r.mean)}`}>{pct(r.mean, 2)}</td></>
                        : <><td className={`${s.num} ${cls(r.mean)}`}>{pct(r.mean, 2)}</td><td className={`${s.num} ${cls(r.med)}`}>{pct(r.med, 2)}</td></>}
                      <td className={s.num}>{r.t != null ? r.t.toFixed(1).replace('-', '−') : '—'}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <div className={s.legend}>
                出場一律為出關日開盤，已扣成本；藍底為目前平均最高（筆數 ≥ 5）。四個策略選的股票相同，只差部位倍數與資金上限，所以每筆報酬依部位倍數加權；槓桿版的每筆報酬與不借錢版相同，差在資金規模。<br />
                「處置前 1–3 日」是事後已知會被處置才回頭算的，有選樣偏誤，只能參考。
              </div>
            </details>
          </section>
        );
      })()}

      {/* 自動模擬 */}
      <section className={s.card}>
        <h2 className={s.cardTitle}>自動模擬：{stratInfo.label} <span className={s.sub}>{sim ? `${sim.startDate} 起，每日收盤後依規則自動買賣（同時最多 ${sim.params?.K} 檔、${sim.params?.cap > 1 ? `總部位上限 ${sim.params.cap} 倍、借款利息已扣` : '不借錢'}、成本已扣）` : '尚未開始'}</span></h2>
        {sim && simStats && (
          <>
            <div className={s.stats}>
              <div className={s.stat}><div className={s.statLabel}>權益</div><div className={s.statVal}>{money(sim.equity)}</div></div>
              <div className={s.stat}><div className={s.statLabel}>總報酬</div><div className={`${s.statVal} ${cls(simStats.ret)}`}>{pct(simStats.ret)}</div></div>
              <div className={s.stat}><div className={s.statLabel}>同期上市／上櫃指數</div><div className={s.statVal}><span className={cls(simStats.tw)}>{pct(simStats.tw)}</span>／<span className={cls(simStats.tp)}>{pct(simStats.tp)}</span></div></div>
              <div className={s.stat}><div className={s.statLabel}>最大回檔</div><div className={s.statVal}>{pct(simStats.mdd)}</div></div>
              <div className={s.stat}><div className={s.statLabel}>已平倉筆數／勝率</div><div className={s.statVal}>{simStats.n}／{simStats.win != null ? `${Math.round(simStats.win * 100)}%` : '—'}</div></div>
              <div className={s.stat}><div className={s.statLabel}>平均每筆</div><div className={`${s.statVal} ${cls(simStats.avg)}`}>{pct(simStats.avg)}</div></div>
            </div>
            <EqChart data={sim.curve} color={accent} />
            <div className={s.grid2} style={{ marginTop: 10 }}>
              <div>
                <div className={s.guideHead}>持股（{sim.positions.length}）</div>
                {sim.positions.length ? (
                  <div className={s.tableWrap}><table className={s.table}><thead><tr><th>股票</th><th>買進</th><th className={s.num}>買價</th><th className={s.num}>現價</th><th className={s.num}>報酬</th><th className={s.num}>部位</th><th>預計賣出</th></tr></thead>
                    <tbody>{sim.positions.map((p) => { const r = p.last / p.entryPx - 1 - COST_RT / 2; return <tr key={p.id}><td>{p.code} {p.name}{p.w > 1 && <span className={s.badge}>×{p.w}</span>}</td><td>{md(p.entryDate)}</td><td className={s.num}>{p.entryPx}</td><td className={s.num}>{p.last}</td><td className={`${s.num} ${cls(r)}`}>{pct(r)}</td><td className={s.num}>{money(p.alloc)}</td><td>{md(p.exitPlan)}</td></tr>; })}</tbody></table></div>
                ) : <div className={s.empty}>目前空手。</div>}
                <div className={s.legend}>明日開盤待買：{sim.pending?.buys?.length ? sim.pending.buys.map((b) => `${b.code} ${b.name}${b.w > 1 ? `（${b.w} 倍）` : ''}`).join('、') : '無'}</div>
              </div>
              <div>
                <div className={s.guideHead}>已平倉（{(sim.closed || []).length}）</div>
                {(sim.closed || []).length ? (
                  <div className={s.tableWrap}><table className={s.table}><thead><tr><th>股票</th><th>買進</th><th>賣出</th><th className={s.num}>報酬</th><th className={s.num}>損益</th></tr></thead>
                    <tbody>{[...sim.closed].reverse().slice(0, 40).map((t) => <tr key={t.id + t.exitDate}><td>{t.code} {t.name}</td><td>{md(t.entryDate)} {t.entryPx}</td><td>{md(t.exitDate)} {t.exitPx}</td><td className={`${s.num} ${cls(t.ret)}`}>{pct(t.ret)}</td><td className={`${s.num} ${cls(t.pnl)}`}>{money(t.pnl)}</td></tr>)}</tbody></table></div>
                ) : <div className={s.empty}>尚無平倉紀錄。</div>}
              </div>
            </div>
          </>
        )}
      </section>

      {/* 手動模擬 */}
      <section className={s.card}>
        <h2 className={s.cardTitle}>手動模擬 <span className={s.sub}>在追蹤表按「模擬買進」：以預計買進日開盤成交、預計出關日開盤賣出，可改日期或刪除</span></h2>
        {note && <div className={s.notice}>{note}</div>}
        {paper && ps && (
          <>
            <div className={s.filters}>
              <label>每筆金額 <input className={s.input} type="number" step="100000" min="0" value={paper.perTrade} onChange={(e) => save({ ...paper, perTrade: Number(e.target.value) || 0 })} /></label>
              <label>起始資金 <input className={s.input} type="number" step="1000000" min="0" value={paper.capital} onChange={(e) => save({ ...paper, capital: Number(e.target.value) || 0 })} /></label>
              <span className={s.soft}>儲存位置：{where === 'cloud' ? '雲端（Firestore）' : '這台裝置'}</span>
            </div>
            <div className={s.stats}>
              <div className={s.stat}><div className={s.statLabel}>已實現損益</div><div className={`${s.statVal} ${cls(ps.realized)}`}>{money(ps.realized)}</div></div>
              <div className={s.stat}><div className={s.statLabel}>未實現損益</div><div className={`${s.statVal} ${cls(ps.unreal)}`}>{money(ps.unreal)}</div></div>
              <div className={s.stat}><div className={s.statLabel}>總報酬（對起始資金）</div><div className={`${s.statVal} ${cls(ps.realized + ps.unreal)}`}>{paper.capital ? pct((ps.realized + ps.unreal) / paper.capital) : '—'}</div></div>
              <div className={s.stat}><div className={s.statLabel}>已平倉／勝率</div><div className={s.statVal}>{ps.closed.length}／{ps.closed.length ? `${Math.round((ps.wins / ps.closed.length) * 100)}%` : '—'}</div></div>
              <div className={s.stat}><div className={s.statLabel}>平均每筆</div><div className={`${s.statVal} ${cls(ps.avg)}`}>{pct(ps.avg)}</div></div>
            </div>
            {(paper.orders || []).length ? (
              <div className={s.tableWrap}>
                <table className={s.table}>
                  <thead><tr><th>股票</th><th>狀態</th><th>買進日</th><th className={s.num}>買價</th><th>賣出日</th><th className={s.num}>賣價／現價</th><th className={s.num}>金額</th><th className={s.num}>報酬</th><th className={s.num}>損益</th><th /></tr></thead>
                  <tbody>
                    {[...paper.orders].reverse().map((o) => {
                      const px = o.exitPx || o.lastPx;
                      const r = o.entryPx && px ? ps.r(o, px) : null;
                      const st = !o.entryPx ? '待成交' : o.exitPx ? '已平倉' : '持有中';
                      return (
                        <tr key={o.id}>
                          <td>{o.code} {o.name}</td>
                          <td>{st}</td>
                          <td>{o.entryPx ? md(o.buyDate) : <input className={s.input} type="date" value={o.buyDate} onChange={(e) => updOrder(o.id, { buyDate: e.target.value })} />}</td>
                          <td className={s.num}>{o.entryPx ?? '—'}</td>
                          <td>{o.exitPx ? md(o.sellDate) : <input className={s.input} type="date" value={o.sellDate || ''} onChange={(e) => updOrder(o.id, { sellDate: e.target.value })} />}</td>
                          <td className={s.num}>{px ?? '—'}{!o.exitPx && o.lastPx ? <span className={s.soft}>（{md(o.lastDate)}）</span> : null}</td>
                          <td className={s.num}>{money(o.amount)}</td>
                          <td className={`${s.num} ${cls(r)}`}>{pct(r)}</td>
                          <td className={`${s.num} ${cls(r)}`}>{r != null ? money(o.amount * r) : '—'}</td>
                          <td>
                            {o.entryPx && !o.exitPx && <button type="button" className={s.btn} onClick={() => updOrder(o.id, { sellDate: nextWeekday(main.asOf) })}>改下一交易日賣</button>}{' '}
                            <button type="button" className={s.btn} onClick={() => delOrder(o.id)}>刪除</button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : <div className={s.empty}>尚無模擬單。</div>}
            <div className={s.legend}>成交價取該日開盤價（資料每日收盤後更新）；尚未到的日期會顯示「待成交」。報酬已扣處置期間交易成本（買賣合計約 {(COST_RT * 100).toFixed(2)}%）。</div>
          </>
        )}
      </section>
    </div>
  );
}
