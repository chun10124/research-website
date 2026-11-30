/* src/components/DispositionPage.jsx
 * 處置股交易頁：交易引導、追蹤表（策略篩選＋5 項條件）、進場日比較、四個策略的自動模擬。
 * 資料：每日同步預算好的 ibdRsMeta/disposition、ibdRsMeta/dispositionSim（公開讀取）。
 */
import React, { useEffect, useMemo, useState } from 'react';
import { doc, getDoc } from 'firebase/firestore';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts';
import useBaseUrl from '@docusaurus/useBaseUrl';
import { db } from '../utils/firebaseConfig';
import { CONDS, STRATEGIES, RULE_TEXT, COST_RT, TRACK_KEYS, ENTRY_DAY, trackLabel } from '../features/Disposition/dispositionRules';
import s from './DispositionPage.module.css';

const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}%`);
const money = (v) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}${Math.abs(Math.round(v)).toLocaleString()}`);
const cls = (v) => (v == null ? '' : v > 0 ? s.up : v < 0 ? s.down : '');
const md = (d) => (d ? d.slice(5).replace('-', '/') : '—');
const flagOf = (e, k) => !!e.flags?.[k];

/* ── 小元件 ─────────────────────────────────────────────── */
// 四個策略：同一加碼方式同色（標準藍、加權橘），槓桿版用虛線
const SIM_STYLE = { S1: { hue: 0, dash: '' }, S2: { hue: 0, dash: '6 4' }, S3: { hue: 1, dash: '' }, S4: { hue: 1, dash: '6 4' } };
function useDark() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const read = () => setDark(document.documentElement.getAttribute('data-theme') === 'dark');
    read();
    const ob = new MutationObserver(read);
    ob.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => ob.disconnect();
  }, []);
  return dark;
}
const hueColor = (hue, dark) => (hue === 0 ? (dark ? '#3987e5' : '#2a78d6') : (dark ? '#d95926' : '#eb6834'));

function MultiEqChart({ sims, dark }) {
  const keys = STRATEGIES.map((x) => x.key).filter((k) => sims?.[k]?.curve?.length);
  const longest = Math.max(0, ...keys.map((k) => sims[k].curve.length));
  if (longest < 2) return <div className={s.empty}>模擬剛開始，累積兩個交易日以上才會畫出淨值曲線。</div>;
  const byDate = {};
  for (const k of keys) { const c = sims[k].curve; const base = c[0][1]; for (const [d, v] of c) (byDate[d] ||= { d })[k] = v / base; }
  const rows = Object.values(byDate).sort((a, b) => a.d.localeCompare(b.d));
  return (
    <div style={{ width: '100%', height: 240 }}>
      <ResponsiveContainer>
        <LineChart data={rows} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--app-border)" vertical={false} />
          <XAxis dataKey="d" tickFormatter={md} tick={{ fontSize: 11, fill: 'var(--app-text-soft)' }} minTickGap={24} />
          <YAxis tickFormatter={(v) => `${((v - 1) * 100).toFixed(0)}%`} tick={{ fontSize: 11, fill: 'var(--app-text-soft)' }} width={44} domain={['auto', 'auto']} />
          <Tooltip formatter={(v, n) => [pct(v - 1), STRATEGIES.find((x) => x.key === n)?.label || n]} labelFormatter={(l) => l} contentStyle={{ background: 'var(--app-surface)', border: '1px solid var(--app-border)', color: 'var(--app-text)' }} />
          {keys.map((k) => <Line key={k} type="monotone" dataKey={k} stroke={hueColor(SIM_STYLE[k].hue, dark)} strokeDasharray={SIM_STYLE[k].dash} strokeWidth={2} dot={false} isAnimationActive={false} />)}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function statsOf(sim) {
  if (!sim) return null;
  let peak = -Infinity, mdd = 0;
  for (const [, v] of sim.curve || []) { peak = Math.max(peak, v); mdd = Math.min(mdd, v / peak - 1); }
  const cl = sim.closed || [];
  const tw = sim.bench?.TAIEX && sim.bench?.now?.TAIEX ? sim.bench.now.TAIEX / sim.bench.TAIEX - 1 : null;
  const tp = sim.bench?.TPEx && sim.bench?.now?.TPEx ? sim.bench.now.TPEx / sim.bench.TPEx - 1 : null;
  return { ret: sim.equity / sim.startEquity - 1, mdd, n: cl.length, win: cl.length ? cl.filter((t) => t.ret > 0).length / cl.length : null,
    avg: cl.length ? cl.reduce((a, t) => a + t.ret, 0) / cl.length : null, tw, tp };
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
  const [ruleOpen, setRuleOpen] = useState(false);
  const [sortKey, setSortKey] = useState('boost');
  const dark = useDark();
  const devUrl = useBaseUrl('/dev/disposition_dry.json');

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


  if (err) return <div className={s.root}><h1 className={s.title}>處置股</h1><div className={s.notice}>{err}</div></div>;
  if (!main) return <div className={s.root}><h1 className={s.title}>處置股</h1><div className={s.empty}>載入中…</div></div>;

  const g = main.guide || {};
  const vis = (e) => e && (showDecl || !e.decline);
  const buys = (g.buys || []).map((id) => evMap[id]).filter(vis);
  const sells = (g.sells || []).map((id) => evMap[id]).filter(vis);
  const buyHit = buys.filter((e) => flagOf(e, strat));
  const upcoming = (g.upcoming || []).map((u) => evMap[u.id]).filter(vis).sort((a, b) => a.planEntry.localeCompare(b.planEntry));
  const mk = main.market || {};

  const sim = sims?.[strat] || null;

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

      <div className={s.stratRow}>
        <div className={s.seg} role="tablist" aria-label="選擇策略">
          {STRATEGIES.map((x) => <button key={x.key} type="button" className={strat === x.key ? s.on : ''} onClick={() => setStrat(x.key)} title={x.rule}>{x.label}<span className={s.segSub}>{x.short}</span></button>)}
        </div>
        <button type="button" className={s.ruleBtn} aria-expanded={ruleOpen} onClick={() => setRuleOpen((o) => !o)}>規則與回測 {ruleOpen ? '▴' : '▾'}</button>
      </div>
      {ruleOpen && (
        <p className={s.rule}>{stratInfo.rule}。<br /><span className={s.soft}>回測（排除跌幅處置，{stratInfo.bt.note}）：IS 年化／回檔 {stratInfo.bt.is}，OOS {stratInfo.bt.oos}，實際成交勝率 {stratInfo.bt.win}；8/10–10/6 {stratInfo.bt.n1}，10/7 起 {stratInfo.bt.n2}</span><br /><span className={s.soft}>{RULE_TEXT}</span></p>
      )}
      {!(mk.TAIEX?.up || mk.TPEx?.up) && <div className={s.notice}>上市、上櫃都在月線下，四個策略都暫停開新倉（已持有的照原規則出關賣出）。</div>}

      {/* 交易引導 */}
      <section className={s.card}>
        <h2 className={s.cardTitle}>交易引導 <span className={s.sub}>下一個交易日開盤</span></h2>
        <div className={s.grid2}>
          <div className={s.guideBox}>
            <div className={`${s.guideHead} ${s.buy}`}>買進・{stratInfo.label}</div>
            {buyHit.length ? (
              <ol className={s.list}>{buyHit.map((e) => <li key={e.id}><b>{e.code} {e.name}</b>　部位 {e.flags[`w_${strat}`]} 倍（加碼條件 {e.nBoost}/3）　<span className={s.soft}>預計 {md(e.planExit)} 開盤賣</span></li>)}</ol>
            ) : <div className={s.empty}>無。{buys.length ? `共 ${buys.length} 檔明天進入第 ${ENTRY_DAY} 日，但不符合所選策略。` : `明天沒有進入處置第 ${ENTRY_DAY} 日的股票。`}</div>}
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
            <summary>接下來的預計買進日（{upcoming.length} 檔，第 {ENTRY_DAY - 1} 日收盤後才確定是否符合策略與部位倍數）</summary>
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
                <th>判斷（{stratInfo.label}）</th><th className={s.num}>報酬</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const f = e.f || {};
                const hit = flagOf(e, strat);
                const pre = e.status === 'upcoming';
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
                    <td>{pre ? <span className={s.soft}>第 {ENTRY_DAY - 1} 日收盤後判定</span> : <StratBadges e={e} strat={strat} />}{e.lockUp && <span className={s.badgeWarn}>一字漲停</span>}</td>
                    <td className={`${s.num} ${cls(e.ret)}`} title={e.entryPx ? `進場 ${e.entryPx}${e.exitPx ? `，出場 ${e.exitPx}` : `，最新 ${e.last?.c}，尚未出關`}（已扣成本）` : ''}>{e.ret != null ? pct(e.ret) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className={s.legend}>✓ 符合條件、✗ 不符合。因子以處置第 {ENTRY_DAY - 1} 日收盤為準。報酬為第 {ENTRY_DAY} 日開盤買、出關日開盤賣（已扣成本，未出關者以最新收盤估）。點欄位標題可排序。</div>
      </section>

      {/* 自動模擬：四個策略 */}
      <section className={s.card}>
        <h2 className={s.cardTitle}>自動模擬 <span className={s.sub}>{sims?.S1 ? `${sims.S1.startDate} 起，四個帳戶各 ${money(sims.S1.startEquity)} 元，每日收盤後依規則自動買賣（成本與借款利息已扣）` : '尚未開始'}</span></h2>
        {sims?.S1 && (
          <>
            <div className={s.tableWrap}>
              <table className={s.table}>
                <thead><tr><th>策略</th><th className={s.num}>權益</th><th className={s.num}>總報酬</th><th className={s.num}>最大回檔</th><th className={s.num}>已平倉</th><th className={s.num}>勝率</th><th className={s.num}>平均每筆</th><th className={s.num}>持股</th><th>明日開盤待買</th></tr></thead>
                <tbody>
                  {STRATEGIES.map((x) => {
                    const sm = sims[x.key]; const st = statsOf(sm);
                    if (!sm) return null;
                    return (
                      <tr key={x.key} className={strat === x.key ? s.rowHit : ''} onClick={() => setStrat(x.key)} style={{ cursor: 'pointer' }}>
                        <td><span className={s.lineKey} style={{ borderTopColor: hueColor(SIM_STYLE[x.key].hue, dark), borderTopStyle: SIM_STYLE[x.key].dash ? 'dashed' : 'solid' }} />{x.label}</td>
                        <td className={s.num}>{money(sm.equity)}</td>
                        <td className={`${s.num} ${cls(st.ret)}`}>{pct(st.ret)}</td>
                        <td className={s.num}>{pct(st.mdd)}</td>
                        <td className={s.num}>{st.n}</td>
                        <td className={s.num}>{st.win != null ? `${Math.round(st.win * 100)}%` : '—'}</td>
                        <td className={`${s.num} ${cls(st.avg)}`}>{pct(st.avg)}</td>
                        <td className={s.num}>{sm.positions.length}</td>
                        <td>{sm.pending?.buys?.length ? sm.pending.buys.map((b) => `${b.code}${b.w > 1 ? `×${b.w}` : ''}`).join('、') : <span className={s.soft}>無</span>}</td>
                      </tr>
                    );
                  })}
                  {(() => { const st = statsOf(sims.S1); return <tr className={s.soft}><td>對照：上市／上櫃指數</td><td /><td className={s.num}><span className={cls(st.tw)}>{pct(st.tw)}</span>／<span className={cls(st.tp)}>{pct(st.tp)}</span></td><td colSpan={6} /></tr>; })()}
                </tbody>
              </table>
            </div>
            <MultiEqChart sims={sims} dark={dark} />
            {sim && (
              <details style={{ marginTop: 10 }}>
                <summary>{stratInfo.label} 的持股與成交紀錄（點上表切換策略）</summary>
                <div className={s.grid2} style={{ marginTop: 8 }}>
                  <div>
                    <div className={s.guideHead}>持股（{sim.positions.length}）</div>
                    {sim.positions.length ? (
                      <div className={s.tableWrap}><table className={s.table}><thead><tr><th>股票</th><th>買進</th><th className={s.num}>買價</th><th className={s.num}>現價</th><th className={s.num}>報酬</th><th className={s.num}>部位</th><th>預計賣出</th></tr></thead>
                        <tbody>{sim.positions.map((p) => { const r = p.last / p.entryPx - 1 - COST_RT / 2; return <tr key={p.id}><td>{p.code} {p.name}{p.w > 1 && <span className={s.badge}>×{p.w}</span>}</td><td>{md(p.entryDate)}</td><td className={s.num}>{p.entryPx}</td><td className={s.num}>{p.last}</td><td className={`${s.num} ${cls(r)}`}>{pct(r)}</td><td className={s.num}>{money(p.alloc)}</td><td>{md(p.exitPlan)}</td></tr>; })}</tbody></table></div>
                    ) : <div className={s.empty}>目前空手。</div>}
                  </div>
                  <div>
                    <div className={s.guideHead}>已平倉（{(sim.closed || []).length}）</div>
                    {(sim.closed || []).length ? (
                      <div className={s.tableWrap}><table className={s.table}><thead><tr><th>股票</th><th>買進</th><th>賣出</th><th className={s.num}>報酬</th><th className={s.num}>損益</th></tr></thead>
                        <tbody>{[...sim.closed].reverse().slice(0, 40).map((t) => <tr key={t.id + t.exitDate}><td>{t.code} {t.name}{t.w > 1 && <span className={s.badge}>×{t.w}</span>}</td><td>{md(t.entryDate)} {t.entryPx}</td><td>{md(t.exitDate)} {t.exitPx}</td><td className={`${s.num} ${cls(t.ret)}`}>{pct(t.ret)}</td><td className={`${s.num} ${cls(t.pnl)}`}>{money(t.pnl)}</td></tr>)}</tbody></table></div>
                    ) : <div className={s.empty}>尚無平倉紀錄。</div>}
                  </div>
                </div>
              </details>
            )}
          </>
        )}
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
                      <td>{trackLabel(r.k)}{r.k === ENTRY_DAY && <span className={s.soft}>（目前規則）</span>}{r.k === 4 && ENTRY_DAY !== 4 && <span className={s.soft}>（研究回測）</span>}</td>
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

    </div>
  );
}
