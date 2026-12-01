"""大盤摘要：加權／櫃買指數漲跌、上市上櫃漲跌家數與漲跌停家數，以及最近交易日判定。
   來源皆為交易所官方：
     最近交易日    TWSE rwd      FMTQIK（當月每日成交量值）——不用 OpenAPI，理由見 latest_trading_day
     加權指數      TWSE rwd      FMTQIK 的收盤指數與漲跌點數——不用 OpenAPI，理由見 fetch
     上市漲跌家數  TWSE rwd      MI_INDEX?type=MS  的「漲跌證券數合計」（取『股票』欄，排除權證/ETF）
     櫃買指數+家數 TPEX OpenAPI  /openapi/v1/tpex_mainborad_highlight（端點名稱官方拼錯，非筆誤）
"""
import json, os, ssl, urllib.request, re
from pathlib import Path
try:
    import certifi; CTX = ssl.create_default_context(cafile=certifi.where())
except ImportError:
    CTX = None

# 如實標示是程式請求，不偽裝成瀏覽器（2026-09-27 實測證交所 rwd／OpenAPI、櫃買、期交所皆正常回應）
UA = {'User-Agent': 'research-website-daily-report (personal research)'}

def get(url):
    """urllib 優先；SSL 驗證失敗改用 curl（TPEX 憑證鏈缺 Subject Key Identifier，
       certifi 會拒絕但系統信任庫接受）。兩種環境都能跑。"""
    try:
        return json.load(urllib.request.urlopen(
            urllib.request.Request(url, headers=UA), timeout=25, context=CTX))
    except (ssl.SSLError, urllib.error.URLError) as e:
        if 'CERTIFICATE_VERIFY_FAILED' not in str(e): raise
        import subprocess
        r = subprocess.run(['curl', '-sL', '--max-time', '25',
                            '-H', f"User-Agent: {UA['User-Agent']}", url],
                           capture_output=True, text=True, check=True)
        return json.loads(r.stdout)

def roc_to_ymd(s):
    """民國日期轉西元。'1150904' 與 '115/09/01' 兩種格式都吃。"""
    s = str(s).strip().replace('/', '')
    return f"{int(s[:-4])+1911:04d}-{s[-4:-2]}-{s[-2:]}" if len(s) >= 6 else None

def parse_pair(txt):
    """'762(15)' → (762, 15)；'102' → (102, None)"""
    m = re.match(r'^([\d,]+)(?:\((\d+)\))?$', str(txt).strip())
    if not m: return None, None
    return int(m.group(1).replace(',', '')), (int(m.group(2)) if m.group(2) else None)

def fetch_intraday(data_date):
    """當日加權指數分時（5 分鐘）。Yahoo ^TWII；TWSE OpenAPI 無盤中指數。
       回傳 [{'t':'HH:MM','v':float}, ...]，抓不到回 []。"""
    import datetime, zoneinfo
    tz = zoneinfo.ZoneInfo('Asia/Taipei')
    y, m, d = (int(x) for x in data_date.split('-'))
    p1 = int(datetime.datetime(y, m, d, 8, 0, tzinfo=tz).timestamp())
    p2 = int(datetime.datetime(y, m, d, 15, 0, tzinfo=tz).timestamp())
    try:
        r = get(f'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII'
                f'?period1={p1}&period2={p2}&interval=5m')['chart']['result'][0]
        ts = r.get('timestamp') or []
        cl = r['indicators']['quote'][0]['close']
        return [{'t': datetime.datetime.fromtimestamp(t, tz).strftime('%H:%M'), 'v': v}
                for t, v in zip(ts, cl) if v is not None]
    except Exception:
        return []

def _get_retry(url, waits=(10, 30)):
    """交易所端點偶發的暫時性錯誤退讓重試：3xx 轉址失敗、429、5xx、逾時／連線錯誤。
       2026-12-01 價格報告 16:30 打 TWSE rwd MI_INDEX?type=MS 收到 307，整份報告中斷且未寄信；
       同一端點事後重打為 200。重試用完仍失敗照常拋出，由呼叫端決定留白。"""
    import time
    for i, w in enumerate((0,) + tuple(waits)):
        if w:
            print(f'[market] ⚠️ {url[:70]}… 失敗（{err}），{w} 秒後第 {i} 次重試', flush=True)
            time.sleep(w)
        try:
            return get(url)
        except urllib.error.HTTPError as e:
            err = f'HTTP {e.code}'
            if not (300 <= e.code < 400 or e.code == 429 or e.code >= 500) or i == len(waits): raise
        except (urllib.error.URLError, TimeoutError, ValueError) as e:   # ValueError：回應非 JSON
            err = type(e).__name__
            if i == len(waits): raise


_TAIEX_CACHE = {}   # {抓取年數: 日線清單}；同一次執行只打一次 Yahoo


def _yahoo_get(url, waits=(10, 30, 60)):
    """Yahoo 遇 429（限流）或 5xx 時退讓重試。2026-11-17 籌碼報告因 ^TWII 回 429 整份中斷、未寄信；
       Actions runner 的 IP 是共用的，Yahoo 偶發限流。其他錯誤（或重試用完）照常拋出。"""
    import time
    for i, w in enumerate((0,) + tuple(waits)):
        if w:
            print(f'[market] ⚠️ Yahoo 回 {code}，{w} 秒後第 {i} 次重試', flush=True)
            time.sleep(w)
        try:
            return get(url)
        except urllib.error.HTTPError as e:
            code = e.code
            if code != 429 and code < 500: raise
            if i == len(waits): raise


def fetch_taiex_daily(years=2):
    """加權指數日線 OHLCV。close 供個股卡片的 RS 面板疊圖，OHLC 供封面大盤 K 線。
       一次執行內快取：交易日判定（years=1）與 run.py（years=2）共用同一份，
       一律抓 max(years, 2) 年再依需要截短，Yahoo 只打一次。失敗不快取，下一次呼叫會再試。"""
    import datetime, zoneinfo
    tz = zoneinfo.ZoneInfo('Asia/Taipei')
    span = max(years, 2)
    got = next((k for k in sorted(_TAIEX_CACHE) if k >= span), None)
    if got is None:
        got = span
        _TAIEX_CACHE[span] = _fetch_taiex_daily(span, tz)
    hit = _TAIEX_CACHE[got]
    if years >= got:
        return list(hit)
    cut = (datetime.datetime.now(tz).date() - datetime.timedelta(days=round(365.25 * years))).isoformat()
    return [r for r in hit if r['date'] >= cut]


def _fetch_taiex_daily(years, tz):
    import datetime
    r = _yahoo_get(f'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII'
                   f'?range={years}y&interval=1d')['chart']['result'][0]
    q = r['indicators']['quote'][0]
    out = []
    for i, t in enumerate(r['timestamp']):
        d = datetime.datetime.fromtimestamp(t, tz)
        # 只認開盤時刻（09:00）的 bar。2026-09-20（週日）Yahoo 多回一根時間戳 12:01:15
        # ＝meta.regularMarketTime 的殘根，不是日 K：open 抄 9/18、high 49366(+4.6%) 是假的、
        # volume=0。它讓 latest_trading_day() 誤判週日有開盤，兩份報告各寄了一封假的資料過期警告信。
        # 近兩年 489 根裡 488 根都是 09:00:00；補行交易日（週六）也是 09:00，不會被誤殺。
        if d.strftime('%H:%M:%S') != '09:00:00': continue
        c = q['close'][i]
        if c is None: continue
        out.append({'date': d.strftime('%Y-%m-%d'),
                    'open': q['open'][i], 'high': q['high'][i],
                    'low': q['low'][i], 'close': c, 'volume': q['volume'][i]})
    return out


def _num(x):
    """'46,551.13' → 46551.13；空值或非數字回 None。"""
    try:
        return float(str(x).replace(',', '').strip())
    except (TypeError, ValueError):
        return None


_FMTQIK_CACHE = {}

def _fmtqik(ym, need=None):
    """ym: 'YYYYMM'。該月已公布的交易日 → {'YYYY-MM-DD': {'close': 收盤指數, 'chg': 漲跌點數, 'amount': 成交金額(元)}}。
       欄位為 日期/成交股數/成交金額/成交筆數/發行量加權股價指數/漲跌點數。查無資料回 {}。
       同一次執行內同一個月只抓一次（判斷交易日、指數、成交金額共用）；
       need 指定的日子不在快取裡才重抓——防開跑時官方尚未更新、幾分鐘後才有。"""
    hit = _FMTQIK_CACHE.get(ym)
    if hit is not None and (need is None or need in hit):
        return hit
    d = get(f'https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK?date={ym}01&response=json')
    out = {}
    if d.get('stat') == 'OK':
        for r in d.get('data') or []:
            if not r: continue
            day = roc_to_ymd(r[0])
            if day: out[day] = {'close': _num(r[4]), 'chg': _num(r[5]), 'amount': _num(r[2])}
    _FMTQIK_CACHE[ym] = out
    return out


def taiex_amount_series(days):
    """days: 交易日清單（YYYY-MM-DD）。回傳 [{'date', 'amount'(元)}]。
       上市成交金額，與加權指數同一母體。不用 Yahoo ^TWII 的 volume：
       收盤後當日那根 volume 是 0（9/14 實測），報告出刊時最新一天必缺。
       過去月份走 FinMind TAIEX 的 Trading_money（一次請求）；當月（含報告當天）仍走 FMTQIK——
       FinMind 17:30 才更新，16:30 的價格報告拿不到當天。2026-03~09 共 144 個交易日實測
       兩者成交金額、收盤、漲跌點數完全一致。FinMind 失敗或缺日時，缺的月份退回 FMTQIK 逐月補。"""
    import time
    want, got = set(days), {}
    cur = max(days)[:7]
    past = sorted(d for d in want if d[:7] < cur)
    if past:
        try:
            for r in _finmind('TaiwanStockPrice', past[0], past[-1], data_id='TAIEX'):
                if r['date'] in want and ok_num(r.get('Trading_money')):
                    got[r['date']] = float(r['Trading_money'])
        except Exception as e:
            print(f'[market] ⚠️ FinMind TAIEX 成交金額失敗，改走 FMTQIK：{e}', flush=True)
    months = sorted({d[:7] for d in want if d not in got})
    for i, m in enumerate(months):
        if i: time.sleep(2)                  # 證交所 rwd 有頻率限制（社群經驗值：每 5 秒不超過 3 次）
        need = max(d for d in want if d[:7] == m)
        for day, v in _fmtqik(m.replace('-', ''), need=need).items():
            if day in want and day not in got and ok_num(v.get('amount')):
                got[day] = v['amount']
    return [{'date': d, 'amount': got[d]} for d in sorted(got)]


def ok_num(x):
    return isinstance(x, (int, float))


def _fmtqik_days(ym):
    """ym: 'YYYYMM'。該月已公布的交易日（YYYY-MM-DD，遞增）。查無資料回 []。"""
    return sorted(_fmtqik(ym))


def _fmtqik_latest(today):
    """FMTQIK 認定的最近交易日；查不到回 None。"""
    import datetime
    # 月初當月可能還沒有任何交易日（1 號逢假日），往前補查上個月。
    months = (today.strftime('%Y%m'),
              (today.replace(day=1) - datetime.timedelta(days=1)).strftime('%Y%m'))
    for ym in months:
        # 只認今天（含）以前——FMTQIK 不會有未來日期，純粹防呆。
        days = [d for d in _fmtqik_days(ym) if d <= today.isoformat()]
        if days:
            return days[-1]
    return None


def _finmind_taiex_latest(today):
    """FinMind TAIEX 日線的最近交易日（17:30 更新，供 23:00 的籌碼報告用）；查不到回 None。
       2026-03~09 實測交易日集合與 FMTQIK 完全一致（含清明、端午、中秋等假日，無幽靈日）。"""
    import datetime
    start = (today - datetime.timedelta(days=20)).isoformat()
    days = [r['date'] for r in _finmind('TaiwanStockPrice', start, today.isoformat(), data_id='TAIEX')
            if r['date'] <= today.isoformat()]
    return max(days) if days else None


def _taiex_latest(today):
    """Yahoo ^TWII 最後一根 K 線的日期；抓不到回 None。
       只有真的開盤那天才會有 K 線，所以這根 K 就是「今天有沒有交易」的證人。
       注意不能改用 volume > 0 判斷——收盤後成交量會晚一步才補上（9/7 實測當日 K 的 volume=0）。"""
    try:
        days = [r['date'] for r in fetch_taiex_daily(years=1) if r['date'] <= today.isoformat()]
    except Exception:
        return None
    return days[-1] if days else None


def latest_trading_day(kind='price'):
    """最近一個交易日（YYYY-MM-DD）。
       不自行推算國定假日／颱風假——以官方資料的日期為唯一真實來源。

       兩個獨立來源取「較新者」：TWSE rwd 的 FMTQIK（當月每日成交量值）與 Yahoo ^TWII 的最後一根 K。
       籌碼報告（kind='chip'，23:00）以 FinMind TAIEX 取代 FMTQIK，少打證交所；FinMind 失敗才退回 FMTQIK。
       價格報告（16:30）不能換：FinMind 17:30 才更新。
       不用 OpenAPI 的 MI_INDEX：2026-09-07（交易日）實測它到收盤後 3.5 小時仍停在前一交易日 9/4，
       16:30 的價格報告因此誤判「今日非交易日」，安靜跳過、不產出也不寄信，
       而 Actions 那個 run 還是綠燈（見 run.py 的交易日關卡）。同一時刻 FMTQIK 與 Yahoo 都已有 9/7。

       取較新者而非取交集，是因為要防的失敗是「單邊落後 → 靜默跳過」；
       資料本身對不對另有 run.py 的 data_date 關卡把關，不靠這裡。
       （實測 2026-08~09 兩來源的交易日集合完全一致。）

       兩邊都查不到就拋錯，不回 None——回 None 會讓上游當成「今天非交易日」再次靜默跳過，
       那正是這支函式要修掉的失敗模式。寧可讓 run 紅燈。"""
    import datetime, zoneinfo
    today = datetime.datetime.now(zoneinfo.ZoneInfo('Asia/Taipei')).date()
    src, fm = 'FMTQIK', None
    if kind == 'chip':
        try:
            src, fm = 'FinMind TAIEX', _finmind_taiex_latest(today)
        except Exception as e:
            print(f'[market] ⚠️ FinMind TAIEX 查交易日失敗，改走 FMTQIK：{e}', flush=True)
            src = 'FMTQIK'
    if src == 'FMTQIK':
        fm = _fmtqik_latest(today)
    yh = _taiex_latest(today)
    if fm != yh:
        print(f'[market] ⚠️ 交易日兩來源不一致：{src}={fm} Yahoo^TWII={yh}，取較新者', flush=True)
    if not fm and not yh:
        raise RuntimeError(f'{src} 與 Yahoo ^TWII 都查不到交易日，無法判定最近交易日')
    return max(d for d in (fm, yh) if d)


def fetch(data_date):
    """data_date: 'YYYY-MM-DD'，用來核對官方資料是否為同一天。"""
    out = {'date': data_date, 'warnings': []}

    # ── 加權指數 ──
    # 主來源是 rwd 的 FMTQIK：官方收盤指數與漲跌點數，收盤後就有。
    # openapi 的 MI_INDEX 只留作備援——2026-09-07 收盤後 6.5 小時實測，openapi 整站
    # （MI_INDEX / MI_INDEX20 / STOCK_DAY_ALL / BWIBBU_d / FMTQIK）都還停在前一交易日 9/4，
    # 同一時刻 rwd 已有 9/7。回應帶 no-cache 且無 Last-Modified，是上游產製落後而非快取。
    # 漲跌百分比 FMTQIK 沒有，用「漲跌點數 ÷ 前一交易日收盤」自己算——
    # 以 9/4 回推 693.47/45857.66 = 1.512%，與官方公告的 1.51 對得起來。
    try:
        q = _fmtqik(data_date[:7].replace('-', ''), need=data_date).get(data_date)
    except Exception as e:
        print(f'[market] ⚠️ FMTQIK 抓取失敗：{e}', flush=True)
        q = None
    if q and q['close'] is not None and q['chg'] is not None:
        prev = q['close'] - q['chg']
        out['taiex'] = {'close': q['close'], 'chg': q['chg'],
                        'pct': (q['chg'] / prev * 100) if prev else 0.0}
    else:
        out['warnings'].append(f'FMTQIK 查無 {data_date} 加權指數，改用 openapi MI_INDEX')
        try:
            twse_idx = _get_retry('https://openapi.twse.com.tw/v1/exchangeReport/MI_INDEX')
            row = next((r for r in twse_idx if r.get('指數') == '發行量加權股價指數'), None)
            if row:
                sign = -1 if row.get('漲跌', '+').strip() == '-' else 1
                out['taiex'] = {'close': float(row['收盤指數'].replace(',', '')),
                                'chg': sign * float(row['漲跌點數'].replace(',', '')),
                                'pct': sign * float(row['漲跌百分比'])}
                d = roc_to_ymd(row['日期'])
                if d != data_date: out['warnings'].append(f'加權指數日期 {d} 與報告資料日 {data_date} 不符')
        except Exception as e:
            out['warnings'].append(f'加權指數無法取得（{type(e).__name__}: {str(e)[:60]}）')

    # 以下各來源各自防呆：單一來源失效（重試用完）只讓該格顯示「無法取得」，報告照常產出寄出。
    # 缺的欄位不寫入 out（不要寫 0），報告與信件端以「鍵不存在」判斷無法取得。

    # ── 上市漲跌家數（取「股票」欄）──
    y = data_date.replace('-', '')
    try:
        ms = _get_retry(f'https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date={y}&type=MS&response=json')
        tbl = next((t for t in ms.get('tables', []) if t.get('title') == '漲跌證券數合計'), None)
        if not tbl: raise ValueError('回應中沒有「漲跌證券數合計」表')
        col = tbl['fields'].index('股票')
        m = {r[0]: r[col] for r in tbl['data']}
        up,  ulim = parse_pair(m.get('上漲(漲停)', '0'))
        dn,  dlim = parse_pair(m.get('下跌(跌停)', '0'))
        flat, _   = parse_pair(m.get('持平', '0'))
        out['twse'] = {'up': up, 'limit_up': ulim, 'down': dn, 'limit_down': dlim, 'flat': flat}
    except Exception as e:
        out['warnings'].append(f'上市漲跌家數無法取得（{type(e).__name__}: {str(e)[:60]}）')

    # ── 櫃買指數 + 漲跌家數 ──
    try:
        tp = _get_retry('https://www.tpex.org.tw/openapi/v1/tpex_mainborad_highlight')
        r = tp[0] if isinstance(tp, list) else tp
        idx = {'close': float(r['CloseIndex']), 'chg': float(r['IndexChange'])}
        prev = idx['close'] - idx['chg']
        idx['pct'] = idx['chg'] / prev * 100 if prev else None
        cnt = {'up': int(r['PriceRiseCompanyNumbers']), 'limit_up': int(r['LimitUpCompanyNumbers']),
               'down': int(r['PriceDeclineCompanyNumbers']), 'limit_down': int(r['LimitDownCompanyNumbers']),
               'flat': int(r['PriceFlatCompanyNumbers'])}
        out['tpex_index'], out['tpex'] = idx, cnt
        d = roc_to_ymd(r['Date'])
        if d != data_date: out['warnings'].append(f'櫃買資料日期 {d} 與報告資料日 {data_date} 不符')
    except Exception as e:
        out['warnings'].append(f'櫃買指數與漲跌家數無法取得（{type(e).__name__}: {str(e)[:60]}）')

    out['intraday'] = fetch_intraday(data_date)
    if not out['intraday']:
        out['warnings'].append('當日分時走勢抓取失敗，封面走勢圖將留白')

    # 合計只在上市、上櫃都有時才算——缺一邊的「合計」會被誤讀成全市場
    a, b = out.get('twse'), out.get('tpex')
    if a and b:
        out['total'] = {k: (a.get(k) or 0) + (b.get(k) or 0)
                        for k in ('up', 'limit_up', 'down', 'limit_down', 'flat')}
    return out

if __name__ == '__main__':
    import sys
    date = sys.argv[1] if len(sys.argv) > 1 else latest_trading_day()
    out  = sys.argv[2] if len(sys.argv) > 2 else 'data/market.json'
    m = fetch(date)
    json.dump(m, open(out, 'w'), ensure_ascii=False, indent=1)
    tx = fetch_taiex_daily()
    json.dump(tx, open(str(Path(out).parent / 'taiex.json'), 'w'))
    print(f'加權日線 {len(tx)} 筆　最近交易日（交易所回報）{latest_trading_day()}')
    t, p = m['taiex'], m['tpex_index']
    print(f"加權 {t['close']:,.2f}  {t['chg']:+.2f} ({t['pct']:+.2f}%)")
    print(f"櫃買 {p['close']:,.2f}  {p['chg']:+.2f} ({p['pct']:+.2f}%)")
    for k, lbl in (('twse','上市'), ('tpex','上櫃'), ('total','合計')):
        d = m[k]
        print(f"{lbl}　漲 {d['up']:>4}（漲停 {d['limit_up']:>2}）　"
              f"跌 {d['down']:>4}（跌停 {d['limit_down']:>2}）　平 {d['flat']:>3}")
    for w in m['warnings']: print('⚠️', w)


# ── 三大法人（大盤層級）─────────────────────────────────────────────────
def _num(x):
    return float(str(x).replace(',', '')) if x not in (None, '') else 0.0

def institutional(date):
    """單日三大法人買賣超（元）。上市 FinMind（15:00 更新）、上櫃 TPEX 3insti_summary。
       自營商合併「自行買賣 + 避險」。上市原走證交所 BFI82U，因網站使用條款第 6 條禁止
       程式下載而改用 FinMind；2026-09-23、09-24 兩日實測數字與 BFI82U 完全一致。"""
    # 任一邊抓取失敗（FinMind 402 每小時配額、TPEX 連線異常）該邊寫 None、合計也寫 None，
    # 報告端顯示「無法取得」，不以 0 充數、也不讓整份報告崩潰（2026-09-30 22:06 FinMind 402 實例）。
    out = {'date': date}
    try:
        tw = next((r for r in foreign_net_series(date, date) if r['date'] == date), None)
        if tw is None:
            print(f'[market] ⚠️ FinMind 查無 {date} 上市三大法人，以 0 計', flush=True)
            tw = {}
        out['twse'] = {k: tw.get(k, 0) for k in ('foreign', 'trust', 'dealer')}
    except Exception as e:
        print(f'[market] ⚠️ 上市三大法人抓取失敗，報告顯示無法取得：{e}', flush=True)
        out['twse'] = None
    try:
        tp = get('https://www.tpex.org.tw/openapi/v1/tpex_3insti_summary')
        latest = max(r['Date'] for r in tp)
        mm = {r['Investor'].strip(): _num(r['Net']) for r in tp if r['Date'] == latest}
        out['tpex'] = {'foreign': mm.get('外資及陸資合計', 0),
                       'trust':   mm.get('投信', 0),
                       'dealer':  mm.get('自營商合計', 0)}
        d = roc_to_ymd(latest)
        if d != date:
            out['tpex_date_mismatch'] = d
    except Exception as e:
        print(f'[market] ⚠️ 上櫃三大法人抓取失敗，報告顯示無法取得：{e}', flush=True)
        out['tpex'] = None
    out['total'] = ({k: out['twse'][k] + out['tpex'][k] for k in ('foreign', 'trust', 'dealer')}
                    if out['twse'] and out['tpex'] else None)
    return out


# ── 台指期三大法人未平倉 ────────────────────────────────────────────────
def futures_oi(contract='臺股期貨'):
    """臺股期貨三大法人的交易口數淨額與未平倉淨額。
       端點清單在 https://openapi.taifex.com.tw/v1/swagger.json（在 /v1/ 底下，非根目錄）。
       注意欄位是 ContractCode 而非 ContractName。"""
    d = get('https://openapi.taifex.com.tw/v1/'
            'MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate')
    rows = [r for r in d if r.get('ContractCode', '').strip() == contract]
    if not rows: return None
    out = {'date': roc_to_ymd_ad(rows[0]['Date']), 'contract': contract, 'items': {}}
    for r in rows:
        out['items'][r['Item'].strip()] = {
            'net_volume': int(_num(r['TradingVolume(Net)'])),
            'net_oi': int(_num(r['OpenInterest(Net)'])),
        }
    return out

def roc_to_ymd_ad(s):
    """期交所用西元 YYYYMMDD（與證交所的民國格式不同）。"""
    s = str(s).strip()
    return f'{s[:4]}-{s[4:6]}-{s[6:8]}' if len(s) == 8 else None


# ── 歷史序列（半年）＋ 融資融券 ─────────────────────────────────────────
# 大盤三大法人、融資融券一律走 FinMind：大盤級 dataset 支援區間查詢，一次就好；
# 且證交所網站使用條款第 6 條禁止以程式下載（BFI82U / MI_MARGN 已移除）。期貨那張 FinMind 需付費等級，
# 改走期交所的區間 CSV（同樣一次請求）。
FINMIND = 'https://api.finmindtrade.com/api/v4/data'
# token 來自環境變數（GitHub secret FINMIND_TOKEN），不寫在程式裡；沒設就用 FinMind 匿名額度
FINMIND_TOKEN = os.environ.get('FINMIND_TOKEN', '')

def _finmind(dataset, start, end, data_id=None):
    import urllib.parse
    p = {'dataset': dataset, 'start_date': start, 'end_date': end}
    if FINMIND_TOKEN: p['token'] = FINMIND_TOKEN
    if data_id: p['data_id'] = data_id
    q = urllib.parse.urlencode(p)
    r = get(f'{FINMIND}?{q}')
    if r.get('msg') != 'success':
        raise RuntimeError(f"FinMind {dataset}: {r.get('msg')}")
    return r.get('data') or []

def foreign_net_series(start, end):
    """大盤三大法人買賣超（元）。FinMind 只給 buy/sell，淨額自算。
       外資 = 外資及陸資(不含自營) + 外資自營商，與證交所 BFI82U 的分類一致。"""
    rows = _finmind('TaiwanStockTotalInstitutionalInvestors', start, end)
    by_date = {}
    for r in rows:
        d = by_date.setdefault(r['date'], {'date': r['date'], 'foreign': 0.0,
                                           'trust': 0.0, 'dealer': 0.0})
        net = (r.get('buy') or 0) - (r.get('sell') or 0)
        n = r.get('name')
        if n in ('Foreign_Investor', 'Foreign_Dealer_Self'): d['foreign'] += net
        elif n == 'Investment_Trust':                        d['trust'] += net
        elif n in ('Dealer_self', 'Dealer_Hedging'):         d['dealer'] += net
    return [by_date[d] for d in sorted(by_date)]

def margin_series(start, end):
    """大盤融資融券餘額（張）。TodayBalance 即當日餘額。"""
    rows = _finmind('TaiwanStockTotalMarginPurchaseShortSale', start, end)
    by_date = {}
    for r in rows:
        d = by_date.setdefault(r['date'], {'date': r['date']})
        if r['name'] == 'MarginPurchase':
            d['margin_bal'] = r['TodayBalance']; d['margin_prev'] = r['YesBalance']
        elif r['name'] == 'MarginPurchaseMoney':          # 元；融資通常以金額（億元）表示
            d['margin_amt'] = r['TodayBalance']; d['margin_amt_prev'] = r['YesBalance']
        elif r['name'] == 'ShortSale':
            d['short_bal'] = r['TodayBalance']; d['short_prev'] = r['YesBalance']
    out = [by_date[d] for d in sorted(by_date) if 'margin_bal' in by_date[d]]
    for r in out:
        r['margin_chg'] = r['margin_bal'] - r.get('margin_prev', r['margin_bal'])
        r['short_chg'] = r.get('short_bal', 0) - r.get('short_prev', 0)
        r['margin_amt_chg'] = r.get('margin_amt', 0) - r.get('margin_amt_prev', 0)
    return out

def futures_oi_series(start, end, contract='臺股期貨'):
    """臺股期貨三大法人未平倉淨額（口）。FinMind 的期貨法人表需付費等級，
       改用期交所區間 CSV（Big5），一次請求拿整段。"""
    import csv, io, urllib.parse
    body = urllib.parse.urlencode({
        'firstDate': start.replace('-', '/'), 'lastDate': end.replace('-', '/'),
        'queryStartDate': start.replace('-', '/'), 'queryEndDate': end.replace('-', '/'),
        'commodityId': 'TXF',
    }).encode()
    req = urllib.request.Request(
        'https://www.taifex.com.tw/cht/3/futContractsDateDown', data=body,
        headers={'User-Agent': 'Mozilla/5.0',
                 'Referer': 'https://www.taifex.com.tw/cht/3/futContractsDate'})
    raw = urllib.request.urlopen(req, timeout=60, context=CTX).read().decode('big5', 'ignore')
    key = {'外資及陸資': 'foreign', '投信': 'trust', '自營商': 'dealer'}
    acc = {}
    for row in csv.reader(io.StringIO(raw)):
        if len(row) < 14 or not row[0][:4].isdigit(): continue
        if row[1].strip() != contract: continue
        k = key.get(row[2].strip())
        if not k: continue
        d = row[0].strip().replace('/', '-')
        acc.setdefault(d, {'date': d})[k] = int(_num(row[13]))   # 多空未平倉口數淨額
    return [acc[d] for d in sorted(acc)]


def tpex_foreign_series(trading_days, workers=4):
    """上櫃三大法人買賣超歷史（元）。TPEX 只提供單日查詢，故逐日抓；
       用少量併行縮短時間。失敗的日子略過，不中斷整體流程。"""
    from concurrent.futures import ThreadPoolExecutor
    def one(d):
        try:
            r = get(f'https://www.tpex.org.tw/www/zh-tw/insti/summary'
                    f'?type=Daily&date={d.replace("-", "/")}&response=json')
            tbl = next((t for t in r.get('tables', []) if t.get('data')), None)
            if not tbl: return None
            m = {row[0].strip(): _num(row[3]) for row in tbl['data'] if len(row) >= 4}
            return {'date': d,
                    'foreign': m.get('外資及陸資合計', 0),
                    'trust': m.get('投信', 0),
                    'dealer': m.get('自營商合計', 0)}
        except Exception:
            return None
    with ThreadPoolExecutor(max_workers=workers) as ex:
        rows = [r for r in ex.map(one, trading_days) if r]
    return sorted(rows, key=lambda r: r['date'])

def foreign_net_series_all(start, end, trading_days):
    """上市＋上櫃合計的三大法人買賣超。上市走 FinMind（一次請求），
       上櫃走 TPEX 逐日（無區間端點）。上櫃抓不到時退回只有上市，並標記。"""
    tw = {r['date']: r for r in foreign_net_series(start, end)}
    days = [d for d in trading_days if start <= d <= end]
    tp = {r['date']: r for r in tpex_foreign_series(days)}
    out = []
    for d in sorted(tw):
        a, b = tw[d], tp.get(d)
        out.append({'date': d,
                    'foreign': a['foreign'] + (b['foreign'] if b else 0),
                    'trust':   a['trust'] + (b['trust'] if b else 0),
                    'dealer':  a['dealer'] + (b['dealer'] if b else 0),
                    'twse_only': b is None})
    return out
