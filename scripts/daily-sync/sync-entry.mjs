/* 每日自動同步 — entry（給 esbuild 打包成 Node 可執行，於 GitHub Actions 排程跑）
   重用前端既有同步邏輯，不改任何核心程式碼。

   環境變數：
     SYNC_MODE  = DRY | priceVolume | holdingsRevenue   （預設 DRY）
     FINMIND_TOKEN = repo secret（DRY 會檢查它是否有效）
     SYNC_LIMIT = N                                       （>0 時只同步前 N 檔，測試用）

   DRY            ：只抓一檔 Yahoo 價量驗證 Node 抓取能力，不寫入任何資料。
   priceVolume    ：抓股價/成交量（Yahoo）→ 更新追蹤表（對應網頁「更新價量」按鈕）。
   holdingsRevenue：抓籌碼/外資/營收 → 更新追蹤表（對應「更新外資/營收」按鈕）。 */

// ── localStorage 記憶體 polyfill（stockApi 內部快取會用；Node 無 localStorage）──
const _ls = new Map();
globalThis.localStorage = {
  getItem: (k) => (_ls.has(k) ? _ls.get(k) : null),
  setItem: (k, v) => { _ls.set(k, String(v)); },
  removeItem: (k) => { _ls.delete(k); },
  clear: () => { _ls.clear(); },
  key: (i) => [..._ls.keys()][i] ?? null,   // 籌碼頁同步要列舉快取鍵
  get length() { return _ls.size; },
};

const MODE = process.env.SYNC_MODE || 'DRY';
const LIMIT = Number(process.env.SYNC_LIMIT) || 0;

if (MODE === 'DRY') {
  // FinMind token（repo secret FINMIND_TOKEN）檢查：只印有沒有、長度，不印內容；無效就讓 job 標紅
  const fmToken = process.env.FINMIND_TOKEN || '';
  if (!fmToken) {
    console.log('[DRY] ❌ 環境變數 FINMIND_TOKEN 沒有值（GitHub repo secret 未設定或名稱不符）');
    process.exit(1);
  }
  const fmStart = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
  const fmUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=2330&start_date=${fmStart}&token=${encodeURIComponent(fmToken)}`;
  const fm = await fetch(fmUrl).then((r) => r.json()).catch((e) => ({ msg: e.message }));
  if (fm?.msg !== 'success') {
    console.log(`[DRY] ❌ FinMind token（長度 ${fmToken.length}）呼叫失敗：${fm?.msg}`);
    process.exit(1);
  }
  console.log(`[DRY] ✅ FinMind token 有效（長度 ${fmToken.length}），取得 ${fm.data?.length ?? 0} 筆 2330 股價`);

  const { fetchYahooHistoricalPriceVolumeMaps } = await import('../../src/features/StockAnalysis/api/stockApi.js');
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
  const start = new Date(Date.now() - 30 * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
  console.log(`[DRY] 用 Node 抓 2330 台積電 Yahoo 價量 ${start} ~ ${today} …`);
  const r = await fetchYahooHistoricalPriceVolumeMaps('2330', start, today);
  const dates = Object.keys(r.priceMap || {}).sort();
  if (dates.length > 0) {
    const last = dates[dates.length - 1];
    console.log(`[DRY] 取得 ${dates.length} 天；最新 ${last} 收盤 ${r.priceMap[last]}，量 ${r.volumeMap?.[last]}`);
    console.log('[DRY] ✅ Node 環境抓 Yahoo 成功 — 整套自動化可行。');
    process.exit(0);
  }
  console.log('[DRY] ❌ 抓不到資料（可能 Yahoo 限流或代碼問題）。');
  process.exit(1);
}

// ── 籌碼頁（期貨籌碼表）預算：抓期交所一年份、算好寫入 ibdRsMeta/futuresChips ──
if (MODE === 'futuresChips') {
  const { buildAndStoreFuturesChips } = await import('../../src/features/FuturesChips/futuresChipsStore.js');
  console.log('[futuresChips] 開始…');
  const dryRun = process.env.FUTURES_DRY === '1'; // 本機測試：只算不寫
  const force = process.env.FUTURES_FORCE === '1'; // 今天已有完整資料也照樣重抓
  const r = await buildAndStoreFuturesChips({ dryRun, force });
  if (r.skipped) { console.log(`[futuresChips] ⏭️ 今天（${r.through}）已有完整資料，略過`); process.exit(0); }
  if (dryRun) { console.log('[futuresChips] DRY 最新一列', JSON.stringify(r.sample)); }
  console.log(`[futuresChips] ✅ ${dryRun ? '(DRY 未寫入) ' : ''}寫入 ${r.count} 列，最新 ${r.through}，${Math.round(r.bytes / 1024)} KB；原始資料 ${Math.round(r.rawBytes / 1024)} KB、新存 ${r.newChunks} 段`);
  process.exit(0);
}

// ── 處置股交易頁：處置名單、因子、交易引導、策略 A 自動模擬 → ibdRsMeta/disposition* ──
if (MODE === 'disposition') {
  const { buildAndStoreDisposition } = await import('../../src/features/Disposition/dispositionStore.js');
  const dryRun = process.env.DISPOSITION_DRY === '1'; // 本機測試：只算不寫，結果存 DISPOSITION_OUT 指定的檔案
  console.log('[disposition] 開始…');
  const r = await buildAndStoreDisposition({ dryRun });
  if (dryRun && process.env.DISPOSITION_OUT) {
    const fs = await import('node:fs');
    fs.writeFileSync(process.env.DISPOSITION_OUT, JSON.stringify(r.out));
  }
  console.log(`[disposition] ✅ ${dryRun ? '(DRY 未寫入) ' : ''}資料日 ${r.asOf}，事件 ${r.events} 筆，明日買 ${r.buys}／賣 ${r.sells}，相對成交值門檻 萬分之${r.relThr?.toFixed(2)}，FinMind ${r.finmindCount} 次${r.quotaHit ? '（遇 402，部分籌碼缺）' : ''}；大小 ${JSON.stringify(r.bytes)}`);
  process.exit(0);
}

// ── RS 全市場同步（抓全市場價量 + 算 RS 排名，寫入 ibdRsRatings）──
if (MODE === 'rs') {
  const rsApi = await import('../../src/features/StockAnalysis/api/rsApi.js');
  const { SYNC_STATUS_DOC_REF } = await import('../../src/utils/firebaseConfig.js');
  const { setDoc } = await import('firebase/firestore');
  console.log('[rs] 全市場 RS 同步開始…');
  let lastRs = 0;
  const rsResult = await rsApi.syncAllRsRatings({
    onProgress: (s) => {
      const p = s.done || 0;
      if (s.phase === 'done' || p - lastRs >= 50) { console.log(`[rs] ${s.msg || ''}`); lastRs = p; }
    },
    concurrency: rsApi.RS_SYNC_DEFAULT_CONCURRENCY,
    delayMs: rsApi.RS_SYNC_INTRA_DELAY_MS,
    superBatchSize: rsApi.RS_SYNC_SUPER_BATCH_SIZE,
    interBatchRestMs: rsApi.RS_SYNC_INTER_BATCH_REST_MS,
  });
  const src = rsApi.getRsPriceSourceCount();
  console.log(`[rs] 價量來源：富邦 ${src.fubon} 檔、Yahoo ${src.yahoo} 檔${src.fubonCloseBars ? '' : '（無當日富邦收盤 K 棒）'}`);
  // 非交易日（國定假日／週末）同步本身已略過寫入；同步日期也不更新，保持為最後一個交易日
  if (rsResult?.skippedNonTradingDay) {
    console.log('[rs] 非交易日，不更新 rsLastSyncDate');
  } else {
    const ymd = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
    const ts = Date.now();
    await setDoc(SYNC_STATUS_DOC_REF, { rsLastSyncDate: ymd, rsLastSyncAt: ts, updatedAt: ts }, { merge: true });
  }
  console.log('[rs] 補算近 10 交易日漏點…');
  try {
    await rsApi.quickPatchMissingRsDays({ onProgress: () => {}, daysBack: 10 });
  } catch (e) { console.warn('[rs] 補點略過:', e?.message || e); }
  console.log('[rs] ✅ RS 同步完成');
  process.exit(0);
}

// ── 追蹤表同步（priceVolume：沿用 RS 價量 / holdingsRevenue：抓 FinMind 籌碼）──
const { fetchWatchlist } = await import('../../src/features/StockAnalysis/api/watchlist.js');
const { startAnalysisBackgroundSync } = await import('../../src/features/StockAnalysis/services/analysisSyncService.js');

let stocks = await fetchWatchlist();
if (LIMIT > 0) stocks = stocks.slice(0, LIMIT);
console.log(`[${MODE}] 追蹤表清單 ${stocks.length} 檔，開始同步…`);

let lastLogged = 0;
const result = await startAnalysisBackgroundSync({
  stocks,
  syncMode: MODE,
  onProgress: (s) => {
    const p = s.processed || 0;
    if (s.phase === 'done' || p - lastLogged >= 20) {
      console.log(`[${MODE}] ${s.msg}`);
      lastLogged = p;
    }
  },
});

console.log(`[${MODE}] ✅ 完成：${result?.msg || ''}`);
process.exit(result?.phase === 'error' ? 1 : 0);
