import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { setDoc, onSnapshot } from 'firebase/firestore'; // 只需要 setDoc 和 onSnapshot
import { PieChart, Pie, Cell, Tooltip as RechartsTooltip, ResponsiveContainer, Legend } from 'recharts';

// 1. 引入 Firebase 配置
import { JOURNAL_DOC_REF } from '../utils/firebaseConfig'; 

// 2. 引入格式化工具
import { PNL_COLOR, GOLDEN_BORDER_COLOR, formatQuantity, formatAvgCost, formatPnl } from '../utils/formatting';

// 3. 引入核心計算邏輯
import { calculatePnlSummary, calcUnrealizedPnl, getStartDate, MARGIN_LONG_LOAN_RATIO, MARGIN_LONG_ANNUAL_RATE, MARGIN_SHORT_DEPOSIT_RATIO } from '../utils/pnlCalculator';
import { computeCashLedger, getCumulativeCFUpTo } from '../utils/periodReturns';
import { fetchCurrentPrice } from '../features/StockAnalysis/api/stockApi';
import { useRealtimeQuotes } from '../features/StockAnalysis/api/realtimeQuotes';
import useJournalDividends from './useJournalDividends';
import {
  buildJournalNameMismatchReport,
  fetchTaiwanStockListFromDb,
  getTaiwanStockDisplayName,
  invalidateTaiwanStockListFromDbCache,
  isJournalLookupCode,
  normalizeTaiwanStockCode,
} from '../features/StockAnalysis/api/rsStockList';

import styles from './TradeJournal.module.css';

// Local Storage Key (已不再使用，但保留定義)
// const LOCAL_STORAGE_KEY = 'tradeJournalData';


const PIE_STOCK_COLORS = ['#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#10b981', '#f97316', '#ec4899', '#6366f1', '#84cc16', '#14b8a6'];

/** 融資一批的實際借款：買進成本 × 六成，千元以下捨去（借款於買進時固定，不隨現價變動） */
const marginLotLoan = (lot) => Math.floor((lot.price * lot.qty * MARGIN_LONG_LOAN_RATIO) / 1000) * 1000;

/** 台北時區今日 YYYY-MM-DD（toISOString 是 UTC，台北 00:00–08:00 會得到前一天） */
const taipeiToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });

// ========== III. 主組件 (TradeJournal) ==========
function TradeJournal() {
  const [journalEntries, setJournalEntries] = useState([]);
  /** 現金對帳校正點 [{ id, date, balance }]（存於同一份 journal 文件） */
  const [cashAdjustments, setCashAdjustments] = useState([]);
  const [cashAdjOpen, setCashAdjOpen] = useState(false);
  const [cashAdjForm, setCashAdjForm] = useState(() => ({ date: taipeiToday(), balance: '' }));
  /**
   * 雲端資料是否已載入。未載入前清單是空陣列，此時若存檔會用「新的一筆＋空清單」
   * 覆寫整份 entries（所有歷史交易消失），所以載入完成前一律禁止寫入。
   */
  const [journalLoaded, setJournalLoaded] = useState(false);
  const [journalLoadError, setJournalLoadError] = useState(null);
  const journalLoadedRef = useRef(false);
  const [formData, setFormData] = useState({
    id: '',
    code: '',
    name: '',
    direction: 'BUY',
    tradeType: 'STOCK',
    quantity: '',
    price: '',
    date: taipeiToday(),
    reason: '',
  });
  const [editingId, setEditingId] = useState(null); 
  
  const [pnlFilterRange, setPnlFilterRange] = useState('ALL'); 
  const [historyFilterRange, setHistoryFilterRange] = useState('ALL'); 
  const [historyFilterStock, setHistoryFilterStock] = useState('');
  const [pnlFilterStock, setPnlFilterStock] = useState(''); // 新增：損益區搜尋狀態
  const [fetchedPrices, setFetchedPrices] = useState({}); // code -> 收盤價（Yahoo），即時價不可得時的備援
  const [fetchedPricesLoading, setFetchedPricesLoading] = useState(false);
  /** 四位數代碼：API 成功帶入名稱後鎖定；失敗或非四位數則允許手動輸入名稱 */
  const [allowManualName, setAllowManualName] = useState(false);
  const [stockNameLoading, setStockNameLoading] = useState(false);
  /** 歷史紀錄名稱 vs Firestore 股票清單比對結果 */
  const [nameDbCheck, setNameDbCheck] = useState({
    loading: false,
    error: null,
    noDbList: false,
    mismatches: [],
    notInDb: [],
    skippedNonFour: [],
  });
  const [nameDbCheckOpen, setNameDbCheckOpen] = useState(false);
  const [positionLevelDetailOpen, setPositionLevelDetailOpen] = useState(false);
  const [timeIdFixOpen, setTimeIdFixOpen] = useState(false);
  const [timeIdFixGroups, setTimeIdFixGroups] = useState(null); // null = 未初始化
  const [stockTableOpen, setStockTableOpen] = useState(false);
  const [historyPage, setHistoryPage] = useState(0);
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.innerWidth <= 768);

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // 1. 數據加載與即時同步 (useEffect 區塊)
  useEffect(() => {
    const unsubscribe = onSnapshot(JOURNAL_DOC_REF, (docSnapshot) => {
        if (docSnapshot.exists()) {
            const cloudData = docSnapshot.data();
            const entries = cloudData.entries || []; 
            
            setJournalEntries(entries.sort((a, b) => (b.timeId || 0) - (a.timeId || 0)));
            setCashAdjustments(Array.isArray(cloudData.cashAdjustments) ? cloudData.cashAdjustments : []);
            console.log("數據已從 Firestore 加載並即時同步。");
            
        } else {
            console.log("Firestore 文件不存在，從空日誌開始。");
            setJournalEntries([]);
            setCashAdjustments([]);
        }
        // 只採用伺服器確認過的快照：離線快取的「文件不存在」不能當成真的空日誌
        if (!docSnapshot.metadata.fromCache || docSnapshot.exists()) {
            journalLoadedRef.current = true;
            setJournalLoaded(true);
            setJournalLoadError(null);
        }
    }, (error) => {
        console.error("Firestore 監聽失敗:", error);
        setJournalLoadError(error?.message || String(error));
    });

    return () => unsubscribe();
    
}, []);

  // 2. 數據儲存 (saveJournalToCloud 函數)
  const saveJournalToCloud = useCallback(async (entries) => {
    if (!journalLoadedRef.current) {
        alert("交易紀錄尚未從雲端載入完成，為避免覆蓋既有資料，這次不存檔。請稍候再試。");
        return false;
    }
    try {
        // 1. 先在本地更新 UI (確保響應快速)，複製再排序避免 mutate 傳入的陣列
        const sorted = [...entries].sort((a, b) => {
            const dateA = new Date(a.date);
            const dateB = new Date(b.date);
            const dateDiff = dateB - dateA; 

            if (dateDiff !== 0) {
              return dateDiff; 
            }
            return (b.timeId || 0) - (a.timeId || 0); 
        });
        setJournalEntries(sorted);
        
        // 2. 存儲到 Firestore（merge 保留 cashFlows 等欄位）
        await setDoc(JOURNAL_DOC_REF, { entries: sorted }, { merge: true });
        
        console.log("數據已成功寫入 Firestore。");
        return true;
        
    } catch (error) {
        console.error("寫入 Firestore 失敗:", error);
        alert("警告：數據寫入雲端失敗，請檢查網路連線。");
        return false;
    }
  }, []);

  const emptyNameDbCheck = useCallback(
    () => ({
      loading: false,
      error: null,
      noDbList: false,
      mismatches: [],
      notInDb: [],
      skippedNonFour: [],
    }),
    []
  );

  /** 比對 Firestore 股票清單、更新面板；若有四位數代碼與資料庫不一致則寫回修正 */
  const syncJournalNamesWithDb = useCallback(
    async ({ forceRefresh = false, cancelledRef } = {}) => {
      const aborted = () => cancelledRef?.current;
      if (journalEntries.length === 0) {
        if (!aborted()) setNameDbCheck(emptyNameDbCheck());
        return;
      }
      if (forceRefresh) invalidateTaiwanStockListFromDbCache();
      if (!aborted()) setNameDbCheck((prev) => ({ ...prev, loading: true, error: null }));
      try {
        const list = await fetchTaiwanStockListFromDb();
        if (aborted()) return;
        if (!list) {
          setNameDbCheck({
            loading: false,
            error: null,
            noDbList: true,
            mismatches: [],
            notInDb: [],
            skippedNonFour: [],
          });
          return;
        }
        const report = buildJournalNameMismatchReport(journalEntries, list);
        if (aborted()) return;
        setNameDbCheck({
          loading: false,
          error: null,
          noDbList: false,
          ...report,
        });

        const idToName = new Map(list.map((s) => [s.id, String(s.name || '').trim()]));
        const fixed = journalEntries.map((e) => {
          const code = normalizeTaiwanStockCode(e.code);
          if (!/^\d{4}$/.test(code)) return e;
          const apiName = idToName.get(code);
          if (!apiName) return e;
          if ((e.name || '').trim() === apiName) return e;
          return { ...e, name: apiName };
        });
        const changed = fixed.some((e, i) => e.name !== journalEntries[i].name);
        if (!changed || aborted()) return;
        await saveJournalToCloud(fixed);
      } catch (e) {
        console.warn('交易日誌：與上市櫃名稱同步失敗', e?.message);
        if (!aborted()) {
          setNameDbCheck((prev) => ({
            ...prev,
            loading: false,
            error: e?.message || String(e),
          }));
        }
      }
    },
    [journalEntries, saveJournalToCloud, emptyNameDbCheck]
  );

  // 2b. 載入／紀錄變更時：比對並自動修正名稱
  useEffect(() => {
    const cancelledRef = { current: false };
    syncJournalNamesWithDb({ forceRefresh: false, cancelledRef });
    return () => {
      cancelledRef.current = true;
    };
  }, [journalEntries, syncJournalNamesWithDb]);

  // 2c. 輸入代號後自動帶入名稱（四位數上市櫃／ETF）
  useEffect(() => {
    const raw = String(formData.code ?? '').trim();
    if (!raw) {
      setStockNameLoading(false);
      setAllowManualName(true);
      setFormData((prev) => {
        if (!prev.name) return prev;
        return { ...prev, name: '' };
      });
      return;
    }
    const code = normalizeTaiwanStockCode(formData.code);
    if (!isJournalLookupCode(code)) {
      setStockNameLoading(false);
      setAllowManualName(true);
      return;
    }
    setAllowManualName(false);
    setStockNameLoading(true);
    const t = setTimeout(async () => {
      try {
        const n = await getTaiwanStockDisplayName(code);
        setFormData((prev) => {
          if (normalizeTaiwanStockCode(prev.code) !== code) return prev;
          if (n) return { ...prev, name: n };
          return { ...prev, name: '' };
        });
        setAllowManualName(!n);
      } finally {
        setStockNameLoading(false);
      }
    }, 400);
    return () => clearTimeout(t);
  }, [formData.code]);

  // 3. 歷史記錄列表的過濾數據 (保持不變)
  const historyFilteredEntries = useMemo(() => {
    // 建立副本以進行排序，避免影響原始資料
    let filtered = [...journalEntries]; 

    // A. 依時間範圍過濾
    const startDate = getStartDate(historyFilterRange);
    if (startDate) {
        const startTime = startDate.getTime(); 
        filtered = filtered.filter(entry => {
            const entryDate = new Date(entry.date);
            return entryDate.getTime() >= startTime;
        });
    }
    
    // B. 依股票代號或名稱搜尋
    const searchTerm = historyFilterStock.trim().toLowerCase();
    if (searchTerm) {
        filtered = filtered.filter(entry => 
            entry.code.toLowerCase().includes(searchTerm) ||
            entry.name.toLowerCase().includes(searchTerm)
        );
    }

    // C. 核心修正：強制按照日期排序 (由新到舊)
    filtered.sort((a, b) => {
        const dateA = new Date(a.date);
        const dateB = new Date(b.date);
        if (dateB - dateA !== 0) {
            return dateB - dateA; // 日期新的在前
        }
        // 如果日期相同，則按 timeId (存檔時間) 排序
        return (b.timeId || 0) - (a.timeId || 0); 
    });

    return filtered;
  }, [journalEntries, historyFilterRange, historyFilterStock]);


  // 除權息事件（現金股利扣減持有成本、配股併入現股）
  const { dividends, dividendsLoading, failedSources: dividendFailedSources } = useJournalDividends(journalEntries);

  // 4. P&L 摘要的計算核心
  const pnlSummary = useMemo(
    () => calculatePnlSummary(journalEntries, pnlFilterRange, { dividends }),
    [journalEntries, pnlFilterRange, dividends]
  );

  // 持倉代碼（有淨部位者）用於拉現價
  const positionCodes = useMemo(
    () => [...new Set(pnlSummary.byStock.filter((s) => s.netQuantity !== 0).map((s) => s.code))],
    [pnlSummary.byStock]
  );

  useEffect(() => {
    if (positionCodes.length === 0) {
      setFetchedPrices({});
      setFetchedPricesLoading(false);
      return;
    }
    setFetchedPricesLoading(true);
    Promise.all(positionCodes.map((code) => fetchCurrentPrice(code)))
      .then((results) => {
        const next = {};
        positionCodes.forEach((code, i) => {
          const res = results[i];
          if (res?.currentPrice != null) next[code] = res.currentPrice;
        });
        setFetchedPrices(next);
      })
      .finally(() => setFetchedPricesLoading(false));
  }, [positionCodes.join(',')]);

  // 盤中即時價（富邦，經 Worker；僅白名單登入者）優先於收盤價，與績效頁同一來源
  const realtime = useRealtimeQuotes(positionCodes);
  const positionPrices = useMemo(() => {
    const m = { ...fetchedPrices };
    positionCodes.forEach((code) => {
      const p = realtime.prices[String(code).replace(/\.(TW|TWO)$/i, '')];
      if (p > 0) m[code] = p;
    });
    return m;
  }, [fetchedPrices, realtime.prices, positionCodes]);
  // 開頁等第一筆即時價時視同載入中：不先秀收盤價，拿到即時價或逾時才顯示（同績效頁）
  const positionPricesLoading = fetchedPricesLoading || (positionCodes.length > 0 && !realtime.ready);

  // 總未實現損益（淨額：已扣預估平倉手續費、證交稅與融資應計利息）
  const totalUnrealizedPnl = useMemo(() => {
    const nowMs = Date.now();
    return pnlSummary.byStock.reduce((sum, s) => {
      if (s.netQuantity === 0) return sum;
      const price = positionPrices[s.code];
      if (price == null) return sum;
      return sum + calcUnrealizedPnl(s, price, nowMs);
    }, 0);
  }, [pnlSummary.byStock, positionPrices]);

  const todayStr = useMemo(() => taipeiToday(), []);
  const cashLedger = useMemo(
    () => computeCashLedger(journalEntries, { dividends, cashAdjustments }),
    [journalEntries, dividends, cashAdjustments]
  );
  const autoCashFlows = cashLedger.flows;
  /** 交易明細自動識別之累計入金 */
  const totalDeposits = useMemo(
    () => getCumulativeCFUpTo(autoCashFlows, todayStr),
    [autoCashFlows, todayStr]
  );

  /** 全時段已實現損益（淨額） */
  const allTimePnlSummary = useMemo(
    () => calculatePnlSummary(journalEntries, 'ALL', { dividends }),
    [journalEntries, dividends]
  );

  /** 總持倉市值：有現價用現價，否則用平均成本估算 */
  const totalHoldingMarketValue = useMemo(() => {
    return pnlSummary.byStock.reduce((sum, s) => {
      if (s.netQuantity === 0) return sum;
      const px = positionPrices[s.code];
      const usePx = px != null && px > 0 ? px : s.avgCost;
      return sum + Math.abs(s.netQuantity * usePx);
    }, 0);
  }, [pnlSummary.byStock, positionPrices]);

  /** 融資部位權益：市值 − 實際借款（借款按各批買進成本計） */
  const marginLongEquity = useMemo(() => {
    return pnlSummary.byStock.reduce((sum, s) => {
      if (s.mlQty <= 0) return sum;
      const px = positionPrices[s.code];
      const usePx = px != null && px > 0 ? px : s.mlAvgCost;
      const loan = s.mlLots.reduce((acc, lot) => acc + marginLotLoan(lot), 0);
      return sum + s.mlQty * usePx - loan;
    }, 0);
  }, [pnlSummary.byStock, positionPrices]);

  /** 總自付持倉金額：現股用市值全額，融資用市值扣借款，融券用保證金估值 */
  const totalSelfPaidValue = useMemo(() => {
    return pnlSummary.byStock.reduce((sum, s) => {
      const px = positionPrices[s.code];
      // 現股多頭
      if (s.stockQty > 0) {
        const usePx = px != null && px > 0 ? px : s.stockAvgCost;
        sum += s.stockQty * usePx;
      }
      // 融券空頭：保證金視為鎖定資金
      if (s.msQty > 0) {
        sum += s.msQty * s.msAvgDeposit;
      }
      return sum;
    }, marginLongEquity);
  }, [pnlSummary.byStock, positionPrices, marginLongEquity]);

  /** 總融資借款金額（各批買進成本 × 六成） */
  const totalMarginLoan = useMemo(() => {
    return pnlSummary.byStock.reduce((sum, s) => {
      if (s.mlQty <= 0) return sum;
      return sum + s.mlLots.reduce((acc, lot) => acc + marginLotLoan(lot), 0);
    }, 0);
  }, [pnlSummary.byStock]);

  /** 融資利息估算：各批借款 × 年利率 × 該批持有天數 / 365 */
  const totalMarginInterest = useMemo(() => {
    const todayMs = Date.now();
    return pnlSummary.byStock.reduce((sum, s) => {
      if (s.mlQty <= 0) return sum;
      return sum + s.mlLots.reduce((acc, lot) => {
        const daysHeld = Math.max(0, (todayMs - lot.time) / (1000 * 60 * 60 * 24));
        return acc + marginLotLoan(lot) * MARGIN_LONG_ANNUAL_RATE * daysHeld / 365;
      }, 0);
    }, 0);
  }, [pnlSummary.byStock]);

  /**
   * 可用於投資（買股）的總資產（與績效頁一致）：
   * 累計入金 + 已實現損益 + 未實現損益 ≈ 現金 + 持倉市值
   */
  const totalTradingAssets = useMemo(
    () =>
      totalDeposits +
      allTimePnlSummary.totalRealizedPnl +
      totalUnrealizedPnl,
    [totalDeposits, allTimePnlSummary.totalRealizedPnl, totalUnrealizedPnl]
  );

  /** 市場曝險水位：全額持倉市值 ÷ 總資產（反映真實風險敞口） */
  const positionLevelPct =
    totalTradingAssets > 0
      ? (totalHoldingMarketValue / totalTradingAssets) * 100
      : null;

  /** 資金使用水位：自付持倉金額 ÷ 總資產（反映實際資金佔用） */
  const selfPaidLevelPct =
    totalTradingAssets > 0
      ? (totalSelfPaidValue / totalTradingAssets) * 100
      : null;

  /** 圓餅圖資料：各持倉市值 + 現金（持倉含融資全額，現金須加回融資借款） */
  const portfolioPieData = useMemo(() => {
    const items = pnlSummary.byStock
      .filter(s => s.netQuantity > 0)
      .map(s => {
        const px = positionPrices[s.code];
        const usePx = px != null && px > 0 ? px : s.avgCost;
        return { name: `${s.name}(${s.code})`, value: Math.round(s.netQuantity * usePx) };
      })
      .filter(d => d.value > 0)
      .sort((a, b) => b.value - a.value);
    // 現金：交易明細推算（含對帳校正），與券商交割戶餘額同一口徑
    const cashValue = Math.round(cashLedger.cashBalance);
    if (cashValue > 0) items.push({ name: '現金', value: cashValue, isCash: true });
    return items;
  }, [pnlSummary.byStock, positionPrices, cashLedger.cashBalance]);

  /** 儲存對帳校正點（只寫 cashAdjustments 欄位，不動 entries） */
  const saveCashAdjustments = useCallback(async (next) => {
    if (!journalLoadedRef.current) {
      alert('交易紀錄尚未從雲端載入完成，請稍候再試。');
      return false;
    }
    try {
      setCashAdjustments(next);
      await setDoc(JOURNAL_DOC_REF, { cashAdjustments: next }, { merge: true });
      return true;
    } catch (error) {
      console.error('儲存現金對帳失敗:', error);
      alert(`儲存失敗：${error?.message || error}`);
      return false;
    }
  }, []);

  const handleAddCashAdjustment = async () => {
    const date = String(cashAdjForm.date || '').slice(0, 10);
    const balance = Number(String(cashAdjForm.balance).replace(/,/g, ''));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(balance) || balance < 0) {
      alert('請填日期與券商現金餘額（≥ 0）');
      return;
    }
    // 同一天只留一筆：新的覆蓋舊的
    const next = [
      ...cashAdjustments.filter((a) => String(a.date).slice(0, 10) !== date),
      { id: uuidv4(), date, balance: Math.round(balance) },
    ].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (await saveCashAdjustments(next)) setCashAdjForm((f) => ({ ...f, balance: '' }));
  };

  const handleDeleteCashAdjustment = async (date) => {
    if (!window.confirm(`刪除 ${date} 的現金對帳？`)) return;
    await saveCashAdjustments(cashAdjustments.filter((a) => String(a.date).slice(0, 10) !== date));
  };

  const sortedByStock = useMemo(() => {
    const { byStock } = pnlSummary;
    const filtered = byStock.filter(item =>
      item.code.toLowerCase().includes(pnlFilterStock.toLowerCase()) ||
      item.name.toLowerCase().includes(pnlFilterStock.toLowerCase())
    );
    return [...filtered].sort((a, b) => {
      const tA = Math.abs(a.netQuantity * a.avgCost);
      const tB = Math.abs(b.netQuantity * b.avgCost);
      return tB !== tA ? tB - tA : a.code.localeCompare(b.code);
    });
  }, [pnlSummary, pnlFilterStock]);

  // 5. 表單處理 (保持不變)
  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setFormData(prevData => ({ ...prevData, [name]: value }));
  };

  const handleDirectionChange = (direction) => {
      setFormData(prevData => ({ ...prevData, direction }));
  };

  const handleTradeTypeChange = (tradeType) => {
      setFormData(prevData => ({ ...prevData, tradeType }));
  };

  const emptyForm = () => ({
    id: '',
    code: '',
    name: '',
    direction: 'BUY',
    tradeType: 'STOCK',
    quantity: '',
    price: '',
    date: taipeiToday(),
    reason: '',
  });

  const handleFormSubmit = async (e) => {
    e.preventDefault();
    if (!journalLoaded) {
        alert("交易紀錄尚未從雲端載入完成，請稍候再存檔。");
        return;
    }

    const quantity = Number(formData.quantity);
    const price = Number(formData.price);
    const codeNorm = normalizeTaiwanStockCode(formData.code).toUpperCase();
    let nameToSave = (formData.name || '').trim();

    if (!codeNorm || quantity < 1 || price < 0.1) {
        alert("請填寫股票代號，並確保數量 >= 1 且價格 >= 0.1！");
        return;
    }

    if (!nameToSave && isJournalLookupCode(codeNorm)) {
      nameToSave = (await getTaiwanStockDisplayName(codeNorm)) || '';
    }
    if (!nameToSave) {
        alert("請填寫股票名稱，或確認代號（股票／ETF）於上市櫃清單內可查得簡稱！");
        return;
    }

    const entryToSave = {
      ...formData,
      code: codeNorm,
      name: nameToSave,
      quantity: quantity,
      price: price,
    };

    let updatedEntries;
    if (editingId) {
      updatedEntries = journalEntries.map(entry => 
        entry.id === editingId ? { ...entryToSave, id: editingId } : entry
      );
      setEditingId(null);
    } else {
      const newEntry = { 
        ...entryToSave, 
        id: uuidv4(),
        timeId: Date.now() 
      };
      updatedEntries = [newEntry, ...journalEntries];
    }

    const ok = await saveJournalToCloud(updatedEntries);
    // 存檔失敗就保留表單內容，不讓使用者輸入的資料消失
    if (ok) setFormData(emptyForm());
  };
  
  // 6. 刪除與編輯功能 (保持不變)
  const handleDelete = (id) => {
      if (window.confirm("確定要刪除這筆交易記錄嗎？")) {
          const updatedEntries = journalEntries.filter(entry => entry.id !== id);
          saveJournalToCloud(updatedEntries); // <<< 替換點 >>>
      }
  };

  const handleEdit = (entry) => {
      setFormData({
          ...emptyForm(),
          ...entry,
          tradeType: entry.tradeType || 'STOCK',
          quantity: String(entry.quantity),
          price: String(entry.price),
      });
      setEditingId(entry.id);
  };
  
  // 7. 渲染 P&L 摘要 (保持不變)
 const renderPnlSummary = () => {
    const { byStock, totalRealizedPnl } = pnlSummary;

    // 圓餅圖標籤渲染（定義在 render 函數內，避免 recharts 時序問題）
    const RADIAN = Math.PI / 180;
    const pieTotalValue = portfolioPieData.reduce((s, d) => s + d.value, 0);
    const renderPieLabel = ({ cx, cy, midAngle, outerRadius, percent, name, index }) => {
      if (percent < 0.04) return null; // 太小的切片不顯示標籤
      const labelOffset = isMobile ? 20 : 28;
      const radius = outerRadius + labelOffset;
      const x = cx + radius * Math.cos(-midAngle * RADIAN);
      const y = cy + radius * Math.sin(-midAngle * RADIAN);
      const fullName = name.replace(/\(.*\)$/, '').trim();
      const shortName = isMobile && fullName.length > 4 ? fullName.slice(0, 4) : fullName;
      const color = portfolioPieData[index]?.isCash ? '#64748b' : PIE_STOCK_COLORS[index % PIE_STOCK_COLORS.length];
      return (
        <text x={x} y={y} textAnchor={x > cx ? 'start' : 'end'} dominantBaseline="central"
          fontSize={isMobile ? 10 : 12} fill={color} fontWeight="600">
          {shortName} {(percent * 100).toFixed(1)}%
        </text>
      );
    };

    const pnlColorStyle = { color: PNL_COLOR(totalRealizedPnl), fontWeight: 'bold' };
    const unrealizedColorStyle = { color: PNL_COLOR(totalUnrealizedPnl), fontWeight: 'bold' };
    const period = pnlFilterRange === 'ALL' ? '全部記錄' : '篩選期間';

    return (
      <div style={{ marginTop: '15px', marginBottom: '15px', border: `1px solid ${GOLDEN_BORDER_COLOR}`, borderRadius: '5px', padding: '15px' }}>
        <div className={styles.pnlHeaderRow} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '15px' }}>
            <h3 style={{ marginRight: '20px' }}>追蹤表與損益摘要 ({period})</h3>
            
            {/*  3. 加入搜尋框與下拉選單 */}
            <div className={styles.pnlSelectContainer} style={{ display: 'flex', gap: '10px' }}>
                <input
                    type="text"
                    placeholder="搜尋股票代號/名稱"
                    value={pnlFilterStock}
                    onChange={(e) => setPnlFilterStock(e.target.value)}
                    className={styles.pnlSearchInput}
                />
                <select 
                    value={pnlFilterRange} 
                    onChange={(e) => setPnlFilterRange(e.target.value)}
                    style={{ padding: '8px', border: '1px solid #eee', backgroundColor: 'transparent', color: 'inherit' }}
                >
                    <option value="ALL">全部</option>
                    <option value="WEEK">當週</option>
                    <option value="MONTH">當月</option>
                    <option value="QUARTER">近一季</option>
                    <option value="HALFYEAR">近半年</option>
                    <option value="YEAR">近一年</option>
                </select>
            </div>
        </div>
        
        {/* 摘要卡片 */}
        <div
          className={styles.responsiveFlexRow}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '15px',
            marginBottom: '15px',
          }}
        >
            <div className={styles.pnlSummaryCard} style={{ flex: '1 1 160px', minWidth: '140px', padding: '12px', border: '1px solid #ccc', borderRadius: '5px'}}> 
                <h4 style={{ margin: '0 0 5px 0' }}>總已實現損益</h4>
                <p style={{ margin: 0, fontSize: '1.5em', ...pnlColorStyle }}>
                    {formatPnl(totalRealizedPnl)}
                </p>
                {dividendsLoading && (
                    <p style={{ margin: '4px 0 0 0', fontSize: '0.78em', color: 'var(--ifm-color-emphasis-600)' }}>
                        股利載入中…（目前數字尚未含股利）
                    </p>
                )}
                {!dividendsLoading && dividendFailedSources.length > 0 && (
                    <p style={{ margin: '4px 0 0 0', fontSize: '0.78em', color: 'var(--ifm-color-warning-darkest)' }}>
                        ⚠ {dividendFailedSources.join('、')}股利未取得，未計入
                    </p>
                )}
            </div>
            <div className={styles.pnlSummaryCard} style={{ flex: '1 1 160px', minWidth: '140px', padding: '15px', border: '1px solid #ccc', borderRadius: '5px'}}> 
                <h4 style={{ margin: '0 0 5px 0' }}>未實現損益</h4>
                <p style={{ margin: 0, fontSize: '1.5em', ...(positionPricesLoading ? {} : unrealizedColorStyle) }}>
                    {positionPricesLoading ? '—' : formatPnl(Math.round(totalUnrealizedPnl))}
                </p>
            </div>
            <div className={styles.pnlSummaryCard} style={{ flex: '1 1 160px', minWidth: '140px', padding: '15px', border: '1px solid #ccc', borderRadius: '5px'}}> 
                <h4 style={{ margin: '0 0 5px 0', fontSize: '0.95rem' }}>總持倉金額</h4>
                <p style={{ margin: 0, fontSize: '1.5em', fontWeight: 'bold' }}>
                    {Math.round(totalHoldingMarketValue).toLocaleString()}
                </p>
            </div>
            <div
              className={styles.pnlSummaryCard}
              style={{
                flex: positionLevelDetailOpen ? '1 1 100%' : '1 1 200px',
                minWidth: '140px',
                padding: '15px',
                border: '1px solid #ccc',
                borderRadius: '5px',
              }}
            >
              <button
                type="button"
                onClick={() => setPositionLevelDetailOpen((o) => !o)}
                aria-expanded={positionLevelDetailOpen}
                aria-label={positionLevelDetailOpen ? '收合持倉水位細項' : '展開持倉水位細項'}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  width: '100%',
                  margin: '0 0 8px 0',
                  padding: 0,
                  border: 'none',
                  background: 'none',
                  cursor: 'pointer',
                  color: 'inherit',
                  textAlign: 'left',
                }}
              >
                <span style={{ margin: 0, fontSize: '0.95rem', fontWeight: 'bold' }}>持倉水位</span>
                <span style={{ fontSize: '0.65rem', color: '#94a3b8', flexShrink: 0 }}>
                  {positionLevelDetailOpen ? '▼' : '▶'}
                </span>
              </button>

              {/* 雙水位顯示：單行並排 */}
              <p style={{ margin: 0, fontSize: '1.4em', fontWeight: 'bold', whiteSpace: 'nowrap' }}>
                {positionLevelPct != null ? `${Math.round(positionLevelPct)}%` : '—'}
                <span style={{ fontSize: '0.5em', color: '#64748b', fontWeight: 'normal', margin: '0 8px 0 2px' }}>曝險</span>
                <span style={{ color: '#0ea5e9' }}>
                  {selfPaidLevelPct != null ? `${Math.round(selfPaidLevelPct)}%` : '—'}
                </span>
                <span style={{ fontSize: '0.5em', color: '#64748b', fontWeight: 'normal', marginLeft: '2px' }}>自付</span>
              </p>

              {positionLevelDetailOpen && (
                <div
                  style={{
                    marginTop: '12px',
                    paddingTop: '12px',
                    borderTop: '1px solid #e2e8f0',
                    fontSize: '0.82rem',
                    lineHeight: 1.65,
                    color: '#334155',
                  }}
                >
                  <p style={{ margin: '0 0 8px 0', fontWeight: 'bold', color: '#0f172a' }}>分母 · 總可投資資產</p>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 12px', alignItems: 'baseline' }}>
                    <span>累計淨入金（自動識別＋對帳）</span>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                      {Math.round(totalDeposits).toLocaleString()}
                    </span>
                    <span>已實現損益（全時段）</span>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: PNL_COLOR(allTimePnlSummary.totalRealizedPnl) }}>
                      {formatPnl(allTimePnlSummary.totalRealizedPnl)}
                    </span>
                    <span>未實現損益</span>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: positionPricesLoading ? '#94a3b8' : PNL_COLOR(totalUnrealizedPnl) }}>
                      {positionPricesLoading ? '—' : formatPnl(Math.round(totalUnrealizedPnl))}
                    </span>
                    <span style={{ fontWeight: 'bold', paddingTop: '6px', borderTop: '1px dashed #cbd5e1' }}>合計（分母）</span>
                    <span style={{ textAlign: 'right', fontWeight: 'bold', paddingTop: '6px', borderTop: '1px dashed #cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                      {Math.round(totalTradingAssets).toLocaleString()}
                    </span>
                  </div>

                  <p style={{ margin: '12px 0 8px 0', fontWeight: 'bold', color: '#0f172a' }}>市場曝險水位（分子 = 持倉市值全額）</p>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 12px' }}>
                    <span>持倉市值（含融資全額）</span>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 'bold' }}>
                      {Math.round(totalHoldingMarketValue).toLocaleString()}
                    </span>
                  </div>

                  <p style={{ margin: '12px 0 8px 0', fontWeight: 'bold', color: '#0f172a' }}>資金使用水位（分子 = 自付金額）</p>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 12px' }}>
                    <span>現股持倉市值</span>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                      {Math.round(pnlSummary.byStock.reduce((s, st) => {
                        if (st.stockQty <= 0) return s;
                        const px = positionPrices[st.code];
                        const usePx = px != null && px > 0 ? px : st.stockAvgCost;
                        return s + st.stockQty * usePx;
                      }, 0)).toLocaleString()}
                    </span>
                    <span>融資自付部分（市值 − 借款）</span>
                    <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                      {Math.round(marginLongEquity).toLocaleString()}
                    </span>
                    {pnlSummary.byStock.some(st => st.msQty > 0) && (
                      <>
                        <span>融券保證金</span>
                        <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                          {Math.round(pnlSummary.byStock.reduce((s, st) => s + st.msQty * st.msAvgDeposit, 0)).toLocaleString()}
                        </span>
                      </>
                    )}
                    <span style={{ fontWeight: 'bold', paddingTop: '6px', borderTop: '1px dashed #cbd5e1' }}>合計（自付）</span>
                    <span style={{ textAlign: 'right', fontWeight: 'bold', paddingTop: '6px', borderTop: '1px dashed #cbd5e1', fontVariantNumeric: 'tabular-nums' }}>
                      {Math.round(totalSelfPaidValue).toLocaleString()}
                    </span>
                  </div>

                  {totalMarginLoan > 0 && (
                    <>
                      <p style={{ margin: '12px 0 8px 0', fontWeight: 'bold', color: '#0f172a' }}>融資借款概況</p>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 12px' }}>
                        <span>未結清借款（買進成本 × 六成）</span>
                        <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                          {Math.round(totalMarginLoan).toLocaleString()}
                        </span>
                        <span>利息估算（年利率 {(MARGIN_LONG_ANNUAL_RATE * 100).toFixed(2)}%）</span>
                        <span style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: '#92400e' }}>
                          -{Math.round(totalMarginInterest).toLocaleString()}
                        </span>
                      </div>
                    </>
                  )}

                  <p style={{ margin: '10px 0 0 0', fontSize: '0.78rem', color: '#64748b' }}>
                    市場曝險 ＝ 持倉全額 ÷ 總資產；資金使用 ＝ 自付金額 ÷ 總資產。融資利息依各批開倉日估算，僅供參考。
                  </p>
                </div>
              )}
            </div>
        </div>

        {/* 持倉圓餅圖 */}
        {portfolioPieData.length > 0 && (
          <div style={{ marginTop: '20px', marginBottom: '10px' }}>
            <h4 style={{ marginBottom: '4px' }}>持倉分佈</h4>
            {/* 勿設 overflow：overflowX:auto 會連帶讓 overflowY 變 auto，提示框超出底部時冒出捲軸、把圓餅往左推 */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'center' }}>
                <div style={isMobile ? { width: '100%', height: 200 } : { flex: '0 0 440px', height: 230 }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={portfolioPieData}
                        cx="50%"
                        cy="50%"
                        innerRadius={isMobile ? 40 : 52}
                        outerRadius={isMobile ? 65 : 82}
                        paddingAngle={2}
                        dataKey="value"
                        isAnimationActive={false}
                        label={renderPieLabel}
                        labelLine={{ stroke: '#94a3b8', strokeWidth: 1 }}
                      >
                        {portfolioPieData.map((entry, index) => (
                          <Cell
                            key={entry.name}
                            fill={entry.isCash ? '#64748b' : PIE_STOCK_COLORS[index % PIE_STOCK_COLORS.length]}
                          />
                        ))}
                      </Pie>
                      <RechartsTooltip
                        formatter={(value, name) => {
                          const pct = pieTotalValue > 0 ? ((value / pieTotalValue) * 100).toFixed(1) : '0.0';
                          return [`${value.toLocaleString()} (${pct}%)`, name];
                        }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          </div>
        )}

      </div>

    );
  };

  // 同日同股排序修正工具
  const initTimeIdFixGroups = () => {
    const grouped = {};
    journalEntries.forEach((e) => {
      const key = `${e.date}__${e.code}`;
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push({ ...e });
    });
    const conflicts = Object.entries(grouped)
      .filter(([, arr]) => arr.length >= 2)
      .map(([key, arr]) => ({
        key,
        date: key.split('__')[0],
        code: arr[0].code,
        name: arr[0].name,
        entries: [...arr].sort((a, b) => (a.timeId || 0) - (b.timeId || 0)),
      }));
    setTimeIdFixGroups(conflicts);
  };

  const moveEntry = (groupKey, idx, dir) => {
    setTimeIdFixGroups((prev) =>
      prev.map((g) => {
        if (g.key !== groupKey) return g;
        const arr = [...g.entries];
        const swapIdx = idx + dir;
        if (swapIdx < 0 || swapIdx >= arr.length) return g;
        [arr[idx], arr[swapIdx]] = [arr[swapIdx], arr[idx]];
        return { ...g, entries: arr };
      })
    );
  };

  const applyTimeIdFix = async (groupKey) => {
    const group = timeIdFixGroups.find((g) => g.key === groupKey);
    if (!group) return;
    const baseTime = new Date(group.date).getTime();
    const updatedIds = group.entries.map((e, i) => ({ id: e.id, timeId: baseTime + i }));
    const newEntries = journalEntries.map((e) => {
      const match = updatedIds.find((u) => u.id === e.id);
      return match ? { ...e, timeId: match.timeId } : e;
    });
    await saveJournalToCloud(newEntries);
    setTimeIdFixGroups((prev) =>
      prev.map((g) => {
        if (g.key !== groupKey) return g;
        return {
          ...g,
          entries: g.entries.map((e, i) => ({ ...e, timeId: baseTime + i })),
        };
      })
    );
  };

  const renderTimeIdFix = () => (
    <div style={{ marginTop: '15px', marginBottom: '15px', border: `1px solid ${GOLDEN_BORDER_COLOR}`, borderRadius: '5px', padding: '12px 15px' }}>
      <button
        type="button"
        onClick={() => {
          if (!timeIdFixOpen) initTimeIdFixGroups();
          setTimeIdFixOpen((o) => !o);
        }}
        style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', padding: 0, border: 'none', background: 'none', cursor: 'pointer', color: 'inherit', textAlign: 'left' }}
      >
        <span style={{ fontSize: '0.7rem', color: '#64748b', width: '1em', flexShrink: 0 }}>{timeIdFixOpen ? '▼' : '▶'}</span>
        <h3 style={{ margin: 0, fontSize: '1.1rem' }}>同日交易順序修正</h3>
      </button>
      {timeIdFixOpen && timeIdFixGroups !== null && (
        <div style={{ marginTop: '12px' }}>
          <p style={{ margin: '0 0 12px 0', fontSize: '0.9rem', color: '#666' }}>
            同一天同一支股票有多筆交易時，順序會影響均價計算。用上下箭頭調整後點「套用」寫入。
          </p>
          {timeIdFixGroups.length === 0 ? (
            <p style={{ margin: 0, color: '#15803d' }}>沒有需要處理的同日同股交易。</p>
          ) : (
            timeIdFixGroups.map((g) => (
              <div key={g.key} style={{ marginBottom: '16px', border: '1px solid #e2e8f0', borderRadius: '4px', padding: '10px 12px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <strong style={{ fontSize: '0.95rem' }}>{g.date}　{g.name}（{g.code}）</strong>
                  <button
                    type="button"
                    onClick={() => applyTimeIdFix(g.key)}
                    style={{ padding: '4px 12px', fontSize: '0.85rem', cursor: 'pointer', borderRadius: '3px', border: '1px solid var(--ifm-color-primary)', background: 'white', color: 'var(--ifm-color-primary)', fontWeight: 'bold' }}
                  >
                    套用
                  </button>
                </div>
                {g.entries.map((e, idx) => (
                  <div key={e.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', borderBottom: idx < g.entries.length - 1 ? '1px solid #f1f5f9' : 'none' }}>
                    <span style={{ fontSize: '0.8rem', color: '#94a3b8', width: '1.5em', textAlign: 'center' }}>{idx + 1}</span>
                    <span style={{ flex: 1, fontSize: '0.9rem' }}>
                      <span style={{ fontWeight: 'bold', color: e.direction === 'BUY' ? '#15803d' : '#dc2626' }}>{e.direction}</span>
                      　{Number(e.quantity).toLocaleString()} 股 @ {Number(e.price).toLocaleString()}
                    </span>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                      <button type="button" onClick={() => moveEntry(g.key, idx, -1)} disabled={idx === 0} style={{ padding: '1px 6px', fontSize: '0.75rem', cursor: idx === 0 ? 'default' : 'pointer', border: '1px solid #cbd5e1', borderRadius: '2px', background: 'white', opacity: idx === 0 ? 0.3 : 1 }}>▲</button>
                      <button type="button" onClick={() => moveEntry(g.key, idx, 1)} disabled={idx === g.entries.length - 1} style={{ padding: '1px 6px', fontSize: '0.75rem', cursor: idx === g.entries.length - 1 ? 'default' : 'pointer', border: '1px solid #cbd5e1', borderRadius: '2px', background: 'white', opacity: idx === g.entries.length - 1 ? 0.3 : 1 }}>▼</button>
                    </div>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );

  /** 現金對帳：填券商現金餘額，差額記為入金／出金 */
  const renderCashAdjCard = () => (
    <div
      style={{
        marginTop: '15px',
        marginBottom: '15px',
        border: `1px solid ${GOLDEN_BORDER_COLOR}`,
        borderRadius: '5px',
        padding: '12px 15px',
      }}
    >
      <button
        type="button"
        onClick={() => setCashAdjOpen((o) => !o)}
        aria-expanded={cashAdjOpen}
        style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', padding: 0, border: 'none', background: 'none', cursor: 'pointer', color: 'inherit', textAlign: 'left' }}
      >
        <span style={{ fontSize: '0.7rem', color: 'var(--app-text-soft)', width: '1em', flexShrink: 0 }}>
          {cashAdjOpen ? '▼' : '▶'}
        </span>
        <h3 style={{ margin: 0, fontSize: '1.1rem' }}>現金對帳</h3>
        <span style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' }}>
          <span style={{ fontSize: '0.8rem', color: 'var(--app-text-soft)', marginRight: '6px' }}>現金</span>
          {Math.round(cashLedger.cashBalance).toLocaleString()}
        </span>
      </button>

      {cashAdjOpen && (
        <div style={{ marginTop: '10px' }}>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              type="date"
              value={cashAdjForm.date}
              max={todayStr}
              onChange={(e) => setCashAdjForm((f) => ({ ...f, date: e.target.value }))}
              style={{ flex: '1 1 140px', minWidth: 0, padding: '6px 8px', border: '1px solid var(--app-border)', fontSize: '0.9rem' }}
            />
            <input
              type="text"
              inputMode="numeric"
              value={cashAdjForm.balance}
              onChange={(e) => setCashAdjForm((f) => ({ ...f, balance: e.target.value }))}
              onKeyDown={(e) => { if (e.key === 'Enter') handleAddCashAdjustment(); }}
              placeholder="券商現金餘額"
              style={{ flex: '1 1 140px', minWidth: 0, padding: '6px 8px', border: '1px solid var(--app-border)', fontSize: '0.9rem' }}
            />
            <button type="button" className="button button--primary button--sm" onClick={handleAddCashAdjustment}>
              校正
            </button>
          </div>
          <p style={{ margin: '6px 0 0 0', fontSize: '0.78rem', color: 'var(--app-text-soft)' }}>
            該日收盤、含當天所有交易後的現金。
          </p>

          {cashLedger.calibrations.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr 1fr auto', gap: '4px 12px', marginTop: '10px', fontSize: '0.9rem', fontVariantNumeric: 'tabular-nums', alignItems: 'center' }}>
              <span style={{ color: 'var(--app-text-soft)' }}>日期</span>
              <span style={{ color: 'var(--app-text-soft)', textAlign: 'right' }}>餘額</span>
              <span style={{ color: 'var(--app-text-soft)', textAlign: 'right' }}>差額</span>
              <span />
              {[...cashLedger.calibrations].reverse().map((c) => (
                <React.Fragment key={c.date}>
                  <span>{c.date}</span>
                  <span style={{ textAlign: 'right' }}>{Math.round(c.balance).toLocaleString()}</span>
                  <span style={{ textAlign: 'right' }}>
                    {Math.abs(c.diff) <= 0.5
                      ? '—'
                      : `${c.diff > 0 ? '入金' : '出金'} ${Math.round(Math.abs(c.diff)).toLocaleString()}`}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleDeleteCashAdjustment(c.date)}
                    aria-label={`刪除 ${c.date} 對帳`}
                    style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--app-text-soft)', padding: '0 4px' }}
                  >
                    ×
                  </button>
                </React.Fragment>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderStockTableCard = () => (
    <div
      style={{
        marginTop: '15px',
        marginBottom: '15px',
        border: `1px solid ${GOLDEN_BORDER_COLOR}`,
        borderRadius: '5px',
        padding: '12px 15px',
      }}
    >
      <button
        type="button"
        onClick={() => setStockTableOpen(o => !o)}
        aria-expanded={stockTableOpen}
        style={{
          display: 'flex', alignItems: 'center', gap: '6px',
          width: '100%', padding: 0, border: 'none', background: 'none',
          cursor: 'pointer', color: 'inherit', textAlign: 'left',
        }}
      >
        <span style={{ fontSize: '0.7rem', color: '#64748b', width: '1em', flexShrink: 0 }}>
          {stockTableOpen ? '▼' : '▶'}
        </span>
        <h3 style={{ margin: 0, fontSize: '1.1rem' }}>個股損益與持倉</h3>
      </button>
      {stockTableOpen && (
        <div style={{ overflowX: 'auto', marginTop: '12px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.9rem', minWidth: '400px' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid #333' }}>
                <th style={{ padding: '8px' }}>股票名稱/代號</th>
                <th style={{ padding: '8px' }}>持倉股數</th>
                <th style={{ padding: '8px' }}>平均成本</th>
                <th style={{ padding: '8px' }}>持倉金額</th>
                <th style={{ padding: '8px' }}>已實現損益</th>
              </tr>
            </thead>
            <tbody>
              {sortedByStock.length === 0 ? (
                <tr><td colSpan="5" style={{ padding: '10px', textAlign: 'center' }}>無匹配數據</td></tr>
              ) : (
                sortedByStock.map(data => {
                  const avgCostDisplay = data.netQuantity !== 0 ? data.avgCost : 0;
                  const positionAmount = Math.round(data.netQuantity * data.avgCost);
                  const hasMl = data.mlQty > 0;
                  const hasMs = data.msQty > 0;
                  return (
                    <tr key={data.code} style={{ borderBottom: '1px solid #eee' }}>
                      <td style={{ padding: '8px', fontWeight: 'bold' }}>
                        {data.name} ({data.code})
                        {hasMl && <span style={{ marginLeft: '6px', padding: '1px 5px', fontSize: '0.72rem', borderRadius: '3px', background: '#dbeafe', color: '#1d4ed8', fontWeight: 'bold' }}>融資{data.mlQty}</span>}
                        {hasMs && <span style={{ marginLeft: '4px', padding: '1px 5px', fontSize: '0.72rem', borderRadius: '3px', background: '#fce7f3', color: '#9d174d', fontWeight: 'bold' }}>融券{data.msQty}</span>}
                      </td>
                      <td style={{ padding: '8px', fontVariantNumeric: 'tabular-nums' }}>
                        {data.netQuantity !== 0 ? formatQuantity(data.netQuantity) : '--'}
                      </td>
                      <td style={{ padding: '8px' }}>{formatAvgCost(avgCostDisplay)}</td>
                      <td className={styles.pnlAmountCell} style={{ padding: '8px', fontWeight: 'bold' }}>
                        {positionAmount !== 0 ? `${Math.abs(positionAmount).toLocaleString()}` : '--'}
                      </td>
                      <td style={{ padding: '8px', color: PNL_COLOR(data.realizedPnl) }}>
                        {formatPnl(data.realizedPnl)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  // 8. 渲染歷史記錄列表 (保持不變)
  const renderHistory = () => {
    const entriesToRender = historyFilteredEntries;
    const PAGE_SIZE = 15;
    const totalPages = Math.max(1, Math.ceil(entriesToRender.length / PAGE_SIZE));
    const safePage = Math.min(historyPage, totalPages - 1);
    const pageEntries = entriesToRender.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

    const BUTTON_STYLE = {
        padding: '5px 10px', 
        backgroundColor: 'white', 
        color: 'var(--ifm-color-primary)',
        border: '1px solid var(--ifm-color-primary)', 
        cursor: 'pointer', 
        borderRadius: '3px'
    };
    const DELETE_STYLE = { 
        ...BUTTON_STYLE, 
        color: 'red', 
        borderColor: 'red', 
    };
    const EDIT_STYLE = {
        ...BUTTON_STYLE,
        color:'orange',
        borderColor:'orange'
    };
    
    return (
    <div style={{ 
        marginTop: '15px',
        marginBottom: '15px',
        border: `1px solid ${GOLDEN_BORDER_COLOR}`,
        borderRadius: '5px',
        padding: '15px',
        /* 核心組合拳：強制撐開且不准收縮 */
        width: '100%',
        minWidth: '100%', 
        flex: '1 0 auto', 
        boxSizing: 'border-box',
        minHeight: '450px'  //加入最小高度，防止沒資料時下方內容直接衝上來
    }}>
            
            <div className={styles.responsiveFilterRow} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '15px' }}>
                <h3 style={{ minWidth: '220px', margin: 0 }}>歷史交易記錄 ({entriesToRender.length} 筆)</h3>
                <div className={styles.responsiveFilterRowControls} style={{ display: 'flex', gap: '10px' }}>
                    {/* 搜尋輸入框 */}
                    <input
                        type="text"
                        placeholder="搜尋股票代號/名稱"
                        value={historyFilterStock}
                        onChange={(e) => { setHistoryFilterStock(e.target.value); setHistoryPage(0); }}
                        className={styles.pnlSearchInput}
                    />

                    {/* 時間篩選器 */}
                    <select 
                        value={historyFilterRange} 
                        onChange={(e) => { setHistoryFilterRange(e.target.value); setHistoryPage(0); }}
                        style={{ padding: '8px', border: '1px solid #ccc' }}
                    >
                        <option value="ALL">全部時間</option>
                        <option value="WEEK">當週</option>
                        <option value="MONTH">當月</option>
                        <option value="QUARTER">近一季</option>
                        <option value="HALFYEAR">近半年</option>
                        <option value="YEAR">近一年</option>
                    </select>
                </div>
            </div>

            {entriesToRender.length === 0 ? (
            <div style={{ 
                display: 'flex', 
                justifyContent: 'center', 
                alignItems: 'center', 
                width: '100%', 
                padding: '80px 0',
                flex: '1 1 100%' // 🚀 告訴瀏覽器：佔滿剩餘寬度，但不准超過父容器
            }}>
            <p style={{ margin: 0, color: '#888', fontSize: '1.1rem' }}>
            在選定的篩選條件下沒有交易記錄。
                    </p>
                </div>
            ) : (
            <>
            <ul style={{ listStyleType: 'none', padding: 0 }}>
    {pageEntries.map(entry => (
        // VVVV 修正點：將 li 設為主要的容器，並應用類名 VVVV
        <li key={entry.id} className={styles.historyListItem} style={{ border: '1px solid #ccc', padding: '10px', marginBottom: '10px', borderRadius: '5px' }}>

            {/* 左側內容：包含第一行、第二行資訊 */}
        <div className={styles.historyDetailsContainer}>
            <div className={styles.historyInfoRow}>
                <strong>[{entry.date}] {entry.name} ({entry.code})</strong>
            </div>

            <div className={styles.historyTradeRow}>
                <span className={styles.tradeAction}>
                    <span style={{ color: entry.direction === 'BUY' ? 'red' : 'green', fontWeight: 'bold' }}>{entry.direction}</span>:
                    {formatQuantity(entry.quantity)} 股 @ {formatAvgCost(entry.price)}
                </span>
                {entry.tradeType && entry.tradeType !== 'STOCK' && (
                  <span style={{
                    marginLeft: '8px',
                    padding: '1px 6px',
                    fontSize: '0.75rem',
                    borderRadius: '3px',
                    fontWeight: 'bold',
                    background: entry.tradeType === 'MARGIN_LONG' ? '#dbeafe' : '#fce7f3',
                    color: entry.tradeType === 'MARGIN_LONG' ? '#1d4ed8' : '#9d174d',
                  }}>
                    {entry.tradeType === 'MARGIN_LONG' ? '融資' : '融券'}
                  </span>
                )}
            </div>
        </div>

            {/* 3. 交易理由區塊 (第三行) */}
            <p className={styles.tradeReason} style={{
                paddingLeft: '10px',
                borderLeft: '3px solid #ccc',
                fontSize: '0.9em',
            }}>
                交易理由: {entry.reason || '無備註'}
            </p>

            {/* 4. 按鈕區塊 (右側) */}
            <div className={styles.historyActions}>
                <button onClick={() => handleEdit(entry)} style={EDIT_STYLE}>
                    編輯
                </button>
                <button onClick={() => handleDelete(entry.id)} style={DELETE_STYLE}>
                    刪除
                </button>
            </div>

        </li>
    ))}
</ul>
            {totalPages > 1 && (
              <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '12px', marginTop: '12px', paddingTop: '10px', borderTop: '1px solid #e2e8f0' }}>
                <button
                  onClick={() => setHistoryPage(p => Math.max(0, p - 1))}
                  disabled={safePage === 0}
                  style={{ ...BUTTON_STYLE, opacity: safePage === 0 ? 0.4 : 1 }}
                >
                  ‹ 上一頁
                </button>
                <span style={{ fontSize: '0.9rem', color: '#64748b' }}>
                  第 {safePage + 1} / {totalPages} 頁
                </span>
                <button
                  onClick={() => setHistoryPage(p => Math.min(totalPages - 1, p + 1))}
                  disabled={safePage === totalPages - 1}
                  style={{ ...BUTTON_STYLE, opacity: safePage === totalPages - 1 ? 0.4 : 1 }}
                >
                  下一頁 ›
                </button>
              </div>
            )}
            </>
            )}
        </div>
    );
  };
  
  // 9. 最終渲染 (保持不變)
  return (
    <div className={styles.responsiveContainer} style={{ maxWidth: '800px', margin: '20px auto', padding: '20px' }}>
      
      <h2>{editingId ? '編輯交易記錄' : '交易日誌記錄'}</h2>

      {/* 交易記錄表單區塊 (保持不變) */}
      <form onSubmit={handleFormSubmit} 
        className={styles.tradeFormContainer}
      
        style={{ marginBottom: '15px', border: `1px solid ${GOLDEN_BORDER_COLOR}`, 
          borderRadius: '5px',
          padding: '15px', }}>
         <div className={styles.formInputRow} style={{ display: 'flex', gap: '10px', marginBottom: '15px', flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            name="code"
            value={formData.code}
            onChange={handleInputChange}
            placeholder="代號"
            required
            autoComplete="off"
            style={{ flex: '1 1 120px', minWidth:'0', padding: '8px', border: '1px solid #a4a4a4ff' }}
          />
          <input
            name="name"
            value={formData.name}
            onChange={handleInputChange}
            placeholder={
              stockNameLoading
                ? '名稱載入中…'
                : allowManualName &&
                    isJournalLookupCode(normalizeTaiwanStockCode(formData.code))
                  ? '名稱（請手動輸入）'
                  : '名稱'
            }
            readOnly={
              !allowManualName &&
              isJournalLookupCode(normalizeTaiwanStockCode(formData.code)) &&
              !!formData.name.trim()
            }
            required
            style={{
              flex: '1 1 160px',
              minWidth: '0',
              padding: '8px',
              border: '1px solid #a4a4a4ff',
              backgroundColor:
                !allowManualName &&
                isJournalLookupCode(normalizeTaiwanStockCode(formData.code)) &&
                !!formData.name.trim()
                  ? 'rgba(0,0,0,0.04)'
                  : undefined,
            }}
          />
          
          <input
            name="quantity"
            type="number"
            value={formData.quantity}
            onChange={handleInputChange}
            placeholder="數量 (股)"
            required
            min="1" 
            step="1"
            style={{ flex: '1 1 auto', minWidth:'0', padding: '8px', border: '1px solid #a4a4a4ff' }} 
          />
          
          <input
            name="price"
            type="number"
            step="0.1" 
            value={formData.price}
            onChange={handleInputChange}
            placeholder="價格"
            required
            min="0.1" 
            style={{ flex: '0 1 auto', padding: '8px', border: '1px solid #a4a4a4ff' }} 
          />
          <input
            name="date"
            type="date"
            value={formData.date}
            onChange={handleInputChange}
            required
            style={{ flex:'3 0 auto', padding: '8px', border: '1px solid #a4a4a4ff' }}
          />
        </div>
        
        {isMobile ? (
          /* ── 手機版：按鈕橫排一列，textarea 獨佔下一行 ── */
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                onClick={() => handleDirectionChange('BUY')}
                className={`${styles.directionBtn} ${formData.direction === 'BUY' ? styles.activeBuy : ''}`}
                style={{
                  flex: 1, padding: '10px 0', fontWeight: 'bold', fontSize: '13px', cursor: 'pointer', borderRadius: '3px', whiteSpace: 'nowrap',
                  color: formData.direction === 'BUY' ? 'white' : 'var(--ifm-color-primary)',
                  border: '1px solid var(--ifm-color-primary)',
                }}
              >買入</button>
              <button
                type="button"
                onClick={() => handleDirectionChange('SELL')}
                className={`${styles.directionBtn} ${formData.direction === 'SELL' ? styles.activeSell : ''}`}
                style={{
                  flex: 1, padding: '10px 0', fontWeight: 'bold', fontSize: '13px', cursor: 'pointer', borderRadius: '3px', whiteSpace: 'nowrap',
                  color: formData.direction === 'SELL' ? 'white' : 'var(--ifm-color-primary)',
                  border: '1px solid var(--ifm-color-primary)',
                }}
              >賣出</button>
              {[
                { value: 'STOCK',        label: '現股' },
                { value: 'MARGIN_LONG',  label: '融資' },
                { value: 'MARGIN_SHORT', label: '融券' },
              ].map(({ value, label }) => {
                const active = formData.tradeType === value;
                return (
                  <button
                    key={value}
                    type="button"
                    onClick={() => handleTradeTypeChange(value)}
                    style={{
                      flex: 1, padding: '10px 0', fontWeight: 'bold', fontSize: '13px', cursor: 'pointer', borderRadius: '3px',
                      border: '1px solid var(--ifm-color-primary)',
                      background: active ? 'var(--ifm-color-primary)' : 'transparent',
                      color: active ? '#ffffff' : 'var(--ifm-color-primary)',
                    }}
                  >{label}</button>
                );
              })}
            </div>
            <textarea
              name="reason"
              value={formData.reason}
              onChange={handleInputChange}
              placeholder="輸入交易理由或策略"
              rows="4"
              style={{ width: '100%', resize: 'vertical', padding: '8px', border: '1px solid #a4a4a4ff', minHeight: '80px', boxSizing: 'border-box' }}
            />
          </div>
        ) : (
          /* ── 桌面版：左欄按鈕 + 右側 textarea ── */
          <div style={{ display: 'flex', gap: '10px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
              <button
                type="button"
                onClick={() => handleDirectionChange('BUY')}
                className={`${styles.directionBtn} ${formData.direction === 'BUY' ? styles.activeBuy : ''}`}
                style={{
                  padding: '10px',
                  color: formData.direction === 'BUY' ? 'white' : 'var(--ifm-color-primary)',
                  border: '1px solid var(--ifm-color-primary)', cursor: 'pointer', borderRadius: '3px',
                  width: '120px', fontWeight: 'bold', fontSize: '13px',
                }}
              >
                買入 (BUY)
              </button>
              <button
                type="button"
                onClick={() => handleDirectionChange('SELL')}
                className={`${styles.directionBtn} ${formData.direction === 'SELL' ? styles.activeSell : ''}`}
                style={{
                  padding: '10px',
                  color: formData.direction === 'SELL' ? 'white' : 'var(--ifm-color-primary)',
                  border: '1px solid var(--ifm-color-primary)', cursor: 'pointer', borderRadius: '3px',
                  width: '120px', fontWeight: 'bold', fontSize: '13px',
                }}
              >
                賣出 (SELL)
              </button>
              <div style={{ display: 'flex', gap: '4px', marginTop: '4px' }}>
                {[
                  { value: 'STOCK',        label: '現股' },
                  { value: 'MARGIN_LONG',  label: '融資' },
                  { value: 'MARGIN_SHORT', label: '融券' },
                ].map(({ value, label }) => {
                  const active = formData.tradeType === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      onClick={() => handleTradeTypeChange(value)}
                      style={{
                        flex: 1,
                        padding: '5px 0',
                        fontSize: '12px',
                        fontWeight: 'bold',
                        cursor: 'pointer',
                        borderRadius: '3px',
                        border: '1px solid var(--ifm-color-primary)',
                        background: active ? 'var(--ifm-color-primary)' : 'transparent',
                        color: active ? '#ffffff' : 'var(--ifm-color-primary)',
                        transition: 'all 0.15s',
                      }}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            <textarea
              name="reason"
              value={formData.reason}
              onChange={handleInputChange}
              placeholder="輸入交易理由或策略"
              rows="6"
              style={{ flexGrow: 1, resize: 'vertical', padding: '8px', border: '1px solid #a4a4a4ff', minHeight: '100px' }}
            />
          </div>
        )}
        
        <div style={{ marginTop: '15px', display: 'flex', alignItems: 'center', gap: '10px' }}>
            <button 
                type="submit" 
                disabled={!journalLoaded}
                title={journalLoaded ? undefined : (journalLoadError ? `雲端載入失敗：${journalLoadError}` : '交易紀錄載入中…')}
                style={{ 
                    padding: '10px 20px', 
                    backgroundColor: 'var(--ifm-color-primary)', 
                    color: 'white', 
                    border: '1px solid var(--ifm-color-primary)', 
                    cursor: journalLoaded ? 'pointer' : 'not-allowed',
                    opacity: journalLoaded ? 1 : 0.5, 
                    borderRadius: '3px',
                    width: '120px' ,fontWeight: 'bold', fontSize: '13px'
                }}
            >
              {!journalLoaded ? (journalLoadError ? '載入失敗' : '載入中…') : editingId ? '更新記錄' : '儲存交易記錄'}
            </button>
            {editingId && (
                <button type="button" 
                onClick={() => {
                    setEditingId(null);
                    setFormData(emptyForm());
                }}
                
                style={{ padding: '10px 20px', backgroundColor: '#6c757d', 
                color: 'white', border: '1px solid #6c757d', cursor: 'pointer', 
                borderRadius: '3px' ,width: '120px' ,fontWeight: 'bold', fontSize: '13px'}}>
                    取消編輯
                </button>
            )}
        </div>
      </form>

      {/* II. 追蹤表/摘要區塊 */}
      {renderPnlSummary()}

      {renderCashAdjCard()}

      {renderStockTableCard()}

      {/* III. 歷史記錄列表區塊 */}
      {renderHistory()}

      {/* 同日交易順序修正工具 */}
      {renderTimeIdFix()}

      {/* 歷史紀錄名稱 vs Firestore 股票清單（折疊） */}
      <div
        style={{
          marginTop: '15px',
          marginBottom: '15px',
          border: `1px solid ${GOLDEN_BORDER_COLOR}`,
          borderRadius: '5px',
          padding: '12px 15px',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '10px',
            marginBottom: nameDbCheckOpen ? '10px' : 0,
          }}
        >
          <button
            type="button"
            onClick={() => setNameDbCheckOpen((o) => !o)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              flex: '1 1 auto',
              minWidth: 0,
              margin: 0,
              padding: 0,
              border: 'none',
              background: 'none',
              cursor: 'pointer',
              color: 'inherit',
              textAlign: 'left',
            }}
            aria-expanded={nameDbCheckOpen}
          >
            <span style={{ fontSize: '0.7rem', color: '#64748b', width: '1em', flexShrink: 0 }}>
              {nameDbCheckOpen ? '▼' : '▶'}
            </span>
            <h3 style={{ margin: 0, fontSize: '1.1rem' }}>名稱與資料庫比對</h3>
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              syncJournalNamesWithDb({ forceRefresh: true });
            }}
            disabled={nameDbCheck.loading || journalEntries.length === 0}
            style={{
              padding: '8px 14px',
              cursor: journalEntries.length === 0 ? 'not-allowed' : 'pointer',
              borderRadius: '3px',
              border: '1px solid var(--ifm-color-primary)',
              background: 'white',
              color: 'var(--ifm-color-primary)',
              fontWeight: 'bold',
              flexShrink: 0,
            }}
          >
            重新檢查
          </button>
        </div>
        {nameDbCheckOpen && (
          <>
        <p style={{ margin: '0 0 12px 0', fontSize: '0.9rem', color: '#666', lineHeight: 1.55 }}>
          比對來源為 Firestore <code style={{ fontSize: '0.85em' }}>ibdRsMeta/stockList</code>（與代號自動帶入相同）。
          <strong>不會</strong>因紀錄名稱與清單不同而產生程式錯誤；若不一致，載入時會改寫為清單簡稱。此區供你確認是否仍有差異、或代碼不在清單內。
        </p>
        {nameDbCheck.loading && <p style={{ margin: 0, color: '#888' }}>檢查中…</p>}
        {nameDbCheck.error && (
          <p style={{ margin: '8px 0 0 0', color: 'crimson' }}>{nameDbCheck.error}</p>
        )}
        {nameDbCheck.noDbList && (
          <p style={{ margin: '8px 0 0 0', color: '#b45309' }}>
            尚無股票清單文件，請先至分析／RS 相關流程同步全台股清單後再比對。
          </p>
        )}
        {!nameDbCheck.loading && !nameDbCheck.noDbList && journalEntries.length > 0 && (
          <>
            {nameDbCheck.mismatches.length === 0 && nameDbCheck.notInDb.length === 0 ? (
              <p style={{ margin: 0, color: '#15803d', fontWeight: 'bold' }}>
                所有可比對之四位數代碼，名稱皆與資料庫一致。
              </p>
            ) : null}
            {nameDbCheck.mismatches.length > 0 && (
              <div style={{ marginTop: '12px' }}>
                <p style={{ margin: '0 0 8px 0', fontWeight: 'bold', color: '#b45309' }}>
                  名稱與資料庫不同（{nameDbCheck.mismatches.length} 筆）
                </p>
                <div style={{ overflowX: 'auto' }}>
                  <table
                    style={{
                      width: '100%',
                      borderCollapse: 'collapse',
                      fontSize: '0.88rem',
                      minWidth: '420px',
                    }}
                  >
                    <thead>
                      <tr style={{ borderBottom: '1px solid #ccc', textAlign: 'left' }}>
                        <th style={{ padding: '6px 8px' }}>日期</th>
                        <th style={{ padding: '6px 8px' }}>代號</th>
                        <th style={{ padding: '6px 8px' }}>紀錄中的名稱</th>
                        <th style={{ padding: '6px 8px' }}>資料庫簡稱</th>
                      </tr>
                    </thead>
                    <tbody>
                      {nameDbCheck.mismatches.map((row) => (
                        <tr key={row.id} style={{ borderBottom: '1px solid #eee' }}>
                          <td style={{ padding: '6px 8px' }}>{row.date}</td>
                          <td style={{ padding: '6px 8px' }}>{row.code}</td>
                          <td style={{ padding: '6px 8px' }}>{row.nameInRecord || '—'}</td>
                          <td style={{ padding: '6px 8px', fontWeight: 'bold' }}>{row.nameInDb}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {nameDbCheck.notInDb.length > 0 && (
              <div style={{ marginTop: '14px' }}>
                <p style={{ margin: '0 0 8px 0', fontWeight: 'bold', color: '#b45309' }}>
                  四位數代碼在清單中查無（{nameDbCheck.notInDb.length} 筆）
                </p>
                <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.88rem', lineHeight: 1.6 }}>
                  {nameDbCheck.notInDb.map((row) => (
                    <li key={row.id}>
                      [{row.date}] {row.code} — 紀錄名稱：{row.nameInRecord || '—'}（清單無此代碼，無法自動對名）
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {nameDbCheck.skippedNonFour.length > 0 && (
              <p style={{ margin: '14px 0 0 0', fontSize: '0.88rem', color: '#64748b' }}>
                另有 {nameDbCheck.skippedNonFour.length}{' '}
                筆為非四位數代碼（權證等），未與上市櫃清單比對，屬正常。
              </p>
            )}
          </>
        )}
          </>
        )}
      </div>
    </div>
  );
}


export default TradeJournal;