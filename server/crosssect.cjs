// ─────────────────────────────────────────────────────────────
// 多标的横截面回测引擎（评审 P2-5）：消费 Baostock 本地归档
//   · 流程：每个调仓日，按动量因子对全池排名（T 日收盘），T+1 开盘等权调入调出
//   · 口径与单标的回测一致：fees.cjs 分项费率 + 100 股整手 + 滑点（默认 0.1%）
//   · 已知简化（诚实声明）：
//     - 已持有且仍在目标内的标的不再调平衡（减少换手）
//     - 等权目标值按上一交易日净值计算
//     - 期末按最后收盘价强平（计价惯例，不加滑点）
//   · 数据：data/history/kline/*.json（不复权价 + 复权因子 factors），ENV LOCAL_HISTORY_DIR 可覆盖（测试）
//
//   ── 价格口径（2026-09-14 修正 · S5）────────────────────────────────
//   · **动量、成交、估值三者统一使用【归一化前复权价】**：
//       adj(t) = raw(t) × fore(t) / fore(该股票首行日期)
//     为何必须统一：除权（如 10 送 10）会让不复权价腰斩。若只用复权价算动量、却用不复权价估值，
//     持仓市值会在除权日「假腰斩」——那是账本本身出错，不只是信号出错。
//     为何要归一化：原始 fore 以「最新交易日」为 1，会随每日同步整体重算；
//     除以首行因子后基准固定，既不随最新日滚动，又与原始价同量级（整手/资金约束才有意义）。
//   · 因子字段用 fore 而非 back：实测 3 标的 × 2842 交易日，fore 平均偏差全部为 0.0000；
//     back 在 sz000001 2020-12-31 有 16.94 的致命异常（back 由 119.96 骤降至 99.79，而 fore 不变、当日亦无除权）。
//   · 因子应用规则：取「最后一个 date ≤ t 的因子」——实测该规则偏差 0.0000，而「date < t」为 0.0571。
//   · 涨跌停守卫用【不复权真实价】：交易所规则按真实价计算，且 limitPrices 的「四舍五入到分」只对真实价有意义。
//     实现复用 paper/matcher.cjs 的 limitPrices（单一实现，禁止另写）。
// ─────────────────────────────────────────────────────────────
const fs = require('fs');
const path = require('path');
const { calcFees, marketOf } = require('./paper/fees.cjs');
const { limitPrices } = require('./paper/matcher.cjs');
const { spearman, summarizeIC } = require('./statstest.cjs');

//   因子族：
//     mom*  动量——买过去 N 日涨幅**最大**的（追涨）
//     rev*  反转——买过去 N 日跌幅**最大**的（抄底）
//   提供反转口径是为了能在同一引擎内对照「A 股短期到底是动量有效还是反转有效」，
//   而不是只凭一个方向的失败就断定因子族不可用。
const FACTOR_WINDOWS = { mom20: 20, mom60: 60, mom120: 120, rev20: 20, rev60: 60, rev120: 120 };
const REVERSAL_FACTORS = new Set(['rev20', 'rev60', 'rev120']);

/**
 * 为每行预计算【归一化前复权】的开盘/收盘价（动量、成交与估值共用同一口径）
 *   规则：factorAt = 最后一个 date ≤ t 的因子（实测口径，见文件头「价格口径」）
 *   归一化：ratio = fore(t) / fore(该股票首行日期)
 *     —— 使复权价与原始价同量级（整手/资金约束才有意义），
 *        且不随「最新交易日」滚动（原始 fore 以最新日为 1，会随时间整体重算）。
 *   字段：用 fore 而非 back —— back 在 sz000001 2020-12-31 有 16.94 的致命异常。
 *   复杂度：O(n + m) 游标推进，不做逐行全量查找（守热路径铁律）。
 */
function withAdjustedPrices(rows, factors, baseDate) {
  const list = Array.isArray(factors)
    ? [...factors].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    : [];
  const foreAt = (date) => {
    let f = null;
    for (const it of list) if (it.date <= date) f = it;
    return f;
  };
  // 🔴 2026-11-04（窗口加载前置）：baseDate 允许显式锚定「归一化基准日」。
  //   默认仍取 rows[0].date（行为不变）。按窗口裁剪 rows 时必须传入**裁窗前**的首行日期，
  //   否则归一化基准随裁剪起点漂移 ⇒ 该票所有 adjClose/adjOpen 被整体缩放 k 倍
  //   ⇒ 整手取整与资金约束产生非线性差异 ⇒ 净值不可能逐位一致（实测口径会悄悄变）。
  const first = rows.length ? foreAt(baseDate || rows[0].date) : null;
  const base = first && Number.isFinite(first.fore) && first.fore > 0 ? first.fore : null;

  let k = 0;
  let cur = null;
  for (const r of rows) {
    while (k < list.length && list[k].date <= r.date) {
      cur = list[k];
      k += 1;
    }
    if (cur && Number.isFinite(cur.fore) && cur.fore > 0) {
      const ratio = base ? cur.fore / base : cur.fore;
      r.adjClose = +(r.close * ratio).toFixed(6);
      r.adjOpen = +(r.open * ratio).toFixed(6);
    } else {
      r.adjClose = r.close;
      r.adjOpen = r.open;
      r.adjFallback = true;
    }
  }
  return rows;
}

function loadUniverse(dir, minRows, window) {
  const universe = new Map();
  // 窗口模式下额外登记：合格票总数 + 每票真实末日日期。
  // 目的：窗口裁剪只影响「行是否驻留内存」，绝不能影响**对外披露的池子规模与陈旧度**。
  //      被裁掉的票恰恰是最陈旧的（末日早于窗口起点），若不登记，freshness 会少报陈旧 ——
  //      那等于让披露在有窗口时悄悄变宽松，属于静默的口径退化。
  const obs = window ? new Map() : null;
  let total = 0;
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return universe;
  }
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const rows = (doc.rows || []).filter(
        (r) => r.date && Number.isFinite(r.close) && Number.isFinite(r.open) && r.close > 0 && r.open > 0,
      );
      if (rows.length >= minRows) {
        // 🔴 2026-11-04 窗口加载（内存优化）：
        //   ① 入池判定必须仍用**裁剪前**的 rows.length —— 否则池子构成会随窗口变化，
        //      而「全期行数 ≥ minRows」是写死的口径（含 as-of 偏差），改它=改历史结论。
        //   ② 归一化基准必须锚定裁剪前的首行日期（见 withAdjustedPrices 的 baseDate 说明）。
        //   ③ 区间内无任何行的票不驻留（对窗口内每一天都无贡献），但**仍计入池子规模与陈旧度**。
        const code = doc.code || f.replace('.json', '');
        total += 1;
        if (window) {
          obs.set(code, { lastDate: rows[rows.length - 1].date, firstDate: rows[0].date });
          const kept = rows.filter(
            (r) => (!window.from || r.date >= window.from) && (!window.to || r.date <= window.to),
          );
          if (kept.length < 2) continue;
          universe.set(code, withAdjustedPrices(kept, doc.factors, rows[0].date));
        } else {
          universe.set(code, withAdjustedPrices(rows, doc.factors));
        }
      }
    } catch { /* 坏文件跳过 */ }
  }
  universe.__total = total;
  if (obs) universe.__obs = obs;
  return universe;
}

/** 对外报告的池子规模：窗口模式下 loaded 的只是子集，口径必须用合格票总数 */
function universeSizeOf(universe) {
  return Number.isFinite(universe.__total) ? universe.__total : universe.size;
}

// ── 归档内存缓存（S3 · 因子评估的性能前提）──
//   多因子 × 多年份评估需连续调用 runCrossBacktest 数十次，
//   若每次重读 209 个 JSON（约 41MB），接口会慢到不可用（实测单次约 1.15s，72 次即 80s+）。
//   归档由计划任务每日 06:00 同步一次，故进程内缓存是安全的；
//   10 分钟 TTL 兜底，另可用 env CROSSSECT_RELOAD=1 强制重载。
const CACHE_TTL_MS = 10 * 60 * 1000;
let _universeCache = null; // { dir, at, universe }

/**
 * 归档目录的**唯一来源**（`LOCAL_HISTORY_DIR` 可覆盖，测试/因果性检验靠它切换数据源）。
 * 任何需要读写归档的地方都从这里取，不要在别处重写这段路径拼接。
 */
function resolveArchiveDir() {
  return process.env.LOCAL_HISTORY_DIR || path.join(__dirname, '..', 'data', 'history', 'kline');
}

/**
 * 入池门槛：标的需在归档中至少有这么多行才被载入核心池。
 *
 * ⚠️ 这个门槛按**全期行数**判定 ⇒ 池子构成含未来信息：一只在 t 之后才上市的标的，
 *    只要最终行数够，从回测起点起就已在池中。这就是"事后选池"带来的轻微 as-of 偏差
 *    （因果性检验里体现为"as-of 池子比全集小"，见 validation.computePoolStableFrom）。
 *    改它会改变全部历史回测结果与指纹，属重大口径变更 —— 故具名、单一源、不随手动。
 */
const UNIVERSE_MIN_ROWS = 80;

function loadUniverseCached(dir, minRows, window) {
  const now = Date.now();
  // 缓存键必须包含窗口：同一 dir 的不同窗口是不同的 universe，
  // 若只按 dir 缓存，先跑全量再跑窗口会拿到错误的池子（静默错）。
  const winKey = window ? `${window.from || ''}~${window.to || ''}` : 'FULL';
  if (
    _universeCache &&
    _universeCache.dir === dir &&
    _universeCache.winKey === winKey &&
    now - _universeCache.at < CACHE_TTL_MS &&
    process.env.CROSSSECT_RELOAD !== '1'
  ) {
    return _universeCache.universe;
  }
  const universe = loadUniverse(dir, minRows, window);
  _universeCache = { dir, winKey, at: now, universe };
  return universe;
}

function stdMetrics(equity, capital, bars) {
  const finalValue = equity.length ? equity[equity.length - 1].value : capital;
  const totalReturn = (finalValue / capital - 1) * 100;
  const years = Math.max(bars / 252, 0.25);
  const annualized = (Math.pow(Math.max(finalValue / capital, 1e-9), 1 / years) - 1) * 100;
  const rets = [];
  for (let i = 1; i < equity.length; i++) rets.push(equity[i].value / equity[i - 1].value - 1);
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const std = rets.length ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) : 0;
  const annualVol = std * Math.sqrt(252) * 100;
  const sharpe = annualVol > 0 ? +((annualized - 2) / annualVol).toFixed(2) : null;
  let peak = capital;
  let maxDD = 0;
  for (const e of equity) {
    peak = Math.max(peak, e.value);
    maxDD = Math.max(maxDD, (peak - e.value) / peak);
  }
  return { finalValue: +finalValue.toFixed(2), totalReturn: +totalReturn.toFixed(2), annualized: +annualized.toFixed(2), maxDrawdownPct: +(maxDD * 100).toFixed(2), sharpe };
}

/** 取价：adj=true 取归一化前复权价（动量/成交/估值共用）；adj=false 取不复权真实价（涨跌停判定） */
function makePriceAt(universe, rowIndex) {
  return (code, date, key, adj = false) => {
    const i = rowIndex.get(code)?.get(date);
    if (i === undefined) return null;
    const row = universe.get(code)[i];
    const field = adj ? (key === 'close' ? 'adjClose' : key === 'open' ? 'adjOpen' : key) : key;
    const v = row[field];
    return Number.isFinite(v) && v > 0 ? v : null;
  };
}

/**
 * 空截面守卫工厂：包一层 crossSection，记录「曾非空 / 全空」的事实。
 * 仅在**全程为空**时报错——个别股票算不出属正常（数据不足），不该打断。
 * 用于把「表达式恒除零/恒无解」与「因子真的没效果」区分开。
 */
function makeEmptyCrossSectionGuard(factor) {
  const seen = { anyNonEmpty: false, nonEmptyPeriods: 0 };
  const wrap = (fn) => (universe, rowIndex, prevDate) => {
    const out = fn(universe, rowIndex, prevDate);
    if (out.length > 0) {
      seen.anyNonEmpty = true;
      seen.nonEmptyPeriods += 1;
    }
    return out;
  };
  const check = () =>
    seen.anyNonEmpty
      ? null
      : {
          error:
            `因子「${factor}」在所有调仓期的截面**全为空**——没有任何股票可算出该值。` +
            `常见原因：①表达式含恒零分母（如 mom60 + rev60 ≡ 0，因 rev 即 −mom）；` +
            `②所有算子窗口都超出归档长度；③表达式把所有取值都算成了非有限数。` +
            `请检查表达式而非视作"因子无效"。`,
        };
  return { wrap, check };
}

/**
 * 构建横截面公共上下文：交易日轴、日期索引、取价器、区间端点。
 * 抽出原因：分层回测（layerAnalysis）与净值回测（runCrossBacktest）必须共享**完全同一套**
 * 日期轴与取价口径，否则两者给出的「因子有效性」结论不可比——这正是 method-single-source 要防的口径分裂。
 */
function buildContext(universe, factorWin, opts = {}) {
  // 统一交易日轴（归档日期并集，升序）与 per-stock 日期索引
  const dateSet = new Set();
  for (const rows of universe.values()) for (const r of rows) dateSet.add(r.date);
  // 可选区间裁剪（样本外验证用）：归档日期为 YYYY-MM-DD，字典序即时序
  const allDates = [...dateSet].sort();
  const dates =
    opts.startDate || opts.endDate
      ? allDates.filter(
          (d) => (!opts.startDate || d >= opts.startDate) && (!opts.endDate || d <= opts.endDate),
        )
      : allDates;
  if (dates.length < factorWin + 2) {
    return {
      error: `区间内交易日不足（${dates.length} 天，至少需 ${factorWin + 2} 天）——请放宽 startDate / endDate`,
    };
  }
  const rowIndex = new Map();
  for (const [code, rows] of universe) {
    const m = new Map();
    rows.forEach((r, i) => m.set(r.date, i));
    rowIndex.set(code, m);
  }
  return {
    dates,
    rowIndex,
    priceAt: makePriceAt(universe, rowIndex),
    startDate: dates[factorWin + 1],
    lastDate: dates[dates.length - 1],
  };
}

/**
 * 单期因子截面：对 prevDate 计算动量，返回 [{ code, mom }]（未排序）。
 * 动量口径 = adjClose(prevDate) / adjClose(prevDate − factorWin) − 1（前复权，避免除权假跳空）。
 */
function factorCrossSection(universe, rowIndex, prevDate, factorWin) {
  const out = [];
  for (const [code, rows] of universe) {
    const i = rowIndex.get(code)?.get(prevDate);
    if (i === undefined || i < factorWin) continue;
    const c0 = rows[i - factorWin].adjClose;
    const c1 = rows[i].adjClose;
    if (Number.isFinite(c0) && Number.isFinite(c1) && c0 > 0 && c1 > 0) {
      out.push({ code, mom: c1 / c0 - 1 });
    }
  }
  return out;
}

/**
 * 因子解析器（M3.2）——把「预置因子名」或「自定义表达式」统一成一个截面函数。
 *
 * 为什么需要它：预置因子走 `factorCrossSection`（硬编码动量），表达式走 `factorexpr`。
 * 若两处各写一套"如何取截面"，就会产出两套口径——项目曾因 5 套 RSI 吃亏。
 * 故此处是**唯一分流点**：两条路都被规约成
 *   `(prevDate) => [{ code, value }]`
 * 之后回测/分层/IC/稳健性全部消费同一个数组，口径不可能分叉。
 *
 * @returns {{ ok:true, kind:'preset'|'expr', factor:string, factorWin:number, isReversal:boolean,
 *             crossSection:Function, meta?:object } | { ok:false, error:string }}
 */
function resolveFactor(spec) {
  const fe = require('./factorexpr.cjs');
  const raw = String(spec ?? '').trim();

  // ── 路 1：预置因子（mom20 / rev60 / ...）──
  if (FACTOR_WINDOWS[raw]) {
    const factorWin = FACTOR_WINDOWS[raw];
    return {
      ok: true,
      kind: 'preset',
      factor: raw,
      factorWin,
      isReversal: REVERSAL_FACTORS.has(raw),
      crossSection: (universe, rowIndex, prevDate) =>
        factorCrossSection(universe, rowIndex, prevDate, factorWin),
    };
  }

  // ── 路 2：自定义表达式 ──
  //   识别条件：含四则运算符或算子调用形式（即非纯预置名）。
  //   空串与纯预置名之外的一切都尝试按表达式解析，失败即回显原因（不静默回退到 mom20）。
  if (!raw) {
    return { ok: false, error: '因子为空——请传预置因子名（如 mom20）或表达式（如 mom60 - mom20）' };
  }
  const parsed = fe.parseExpression(raw);
  if (!parsed.ok) return { ok: false, error: `表达式解析失败：${parsed.error}` };

  const factorWin = parsed.meta.maxWindow;
  const dir = fe.inferDirection(parsed.meta, parsed.ast);
  const isReversal = dir === 'reversal';
  return {
    ok: true,
    kind: 'expr',
    factor: raw,
    factorWin,
    isReversal,
    // dir===null 表方向不定（mom 与 rev 混用），由上层按实际 IC 判方向，不强行归类
    directionUncertain: dir === null,
    exprMeta: { ops: parsed.meta.ops, maxWindow: factorWin, direction: dir },
    crossSection: (universe, rowIndex, prevDate) => {
      const out = [];
      for (const [code, rows] of universe) {
        const i = rowIndex.get(code)?.get(prevDate);
        if (i === undefined || i < factorWin) continue;
        const v = fe.evalOnStock(parsed.ast, rows, i);
        // 字段名统一为 mom —— 下游（回测/分层/IC）一律读 .mom，两条路因此完全同构。
        // 「mom」在此是「因子值」的占位名，对表达式而言不再特指动量；改名会牵动
        // 三处消费点且无实质收益，故保留并在接口层以 factor 字段标识真实口径。
        if (v !== null) out.push({ code, mom: v });
      }
      return out;
    },
  };
}

/** 归档不足的错误文案：公网（Vercel）用户拿不到本地归档，给环境得体的提示而非开发者命令
 *  （GUI 检查 P2#6：'python scripts/sync_baostock.py' 对公网用户是噪音且暴露内部流程） */
function archiveError(universeSize) {
  if (process.env.VERCEL) {
    return '该功能依赖本地数据归档，公网演示版暂未内置——请在本地版本中使用，或查看「因子分析 / 策略回测」等在线功能';
  }
  return `本地归档不足（${universeSize} 只，至少 2 只）——先运行 Baostock 同步：python scripts/sync_baostock.py`;
}

/**
 * 横截面回测
 * @param opts { factor='mom20', topN=5, rebalanceEvery=20, capital=1000000, slippage=0.001 }
 */
/** 日期字符串偏移（UTC，避免本地时区把 00:00 推到前一天） */
function shiftDateDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * 按回测窗口加载（内存优化，2026-11-04）
 *
 * 目的：全量加载时内存随归档规模线性增长（实测 3610 只 → 验证套件峰值 11.2GB）。
 *      交互式回测通常只关心最近一段区间，没必要把 2015 年起的全部行常驻内存。
 *
 * 为什么不是"简单切片"——三个必须同时满足的等价条件（缺一即静默改口径）：
 *   ① 入池判定仍按**全期行数** ≥ UNIVERSE_MIN_ROWS：否则池子构成随窗口变化，
 *      而那是写死的口径（含 as-of 偏差），一改历史结论全部作废。
 *   ② 复权归一化基准仍锚定**裁剪前首行**：否则整票价格被缩放 k 倍，
 *      整手取整 + 资金约束产生非线性差异，净值不可能逐位一致。
 *   ③ 预热期必须真正覆盖因子窗口：因子取 factorWin 个交易日，
 *      故窗口起点按 factorWin 的 3 倍日历日再留 10 天余量（交易日 ≤ 日历日，偏保守）。
 *
 * 何时不生效：未传 startDate（全区间回测 / 验证套件）⇒ 无可裁剪起点 ⇒ 返回 null 走全量，
 * 此时**没有任何内存收益**，这是能力边界，不是缺陷。
 */
function computeWindow(opts, factorWin) {
  if (opts.windowLoad !== true) return null;
  if (!opts.startDate) return null;
  return {
    from: shiftDateDays(opts.startDate, -(factorWin * 3 + 10)),
    to: opts.endDate || null,
  };
}

function runCrossBacktest(opts = {}) {
  const dirAbs = resolveArchiveDir();
  // M3.2：预置因子与自定义表达式在此分派，之后全链路消费同一个 crossSection
  // ⚠️ 必须先解析因子：窗口预热长度依赖 factorWin，故因子解析要早于池子加载。
  const resolved = resolveFactor(opts.factor ?? 'mom20');
  if (!resolved.ok) return { error: resolved.error };
  const factor = resolved.factor;
  const factorWin = resolved.factorWin;
  const window = computeWindow(opts, factorWin);
  const universe = loadUniverseCached(dirAbs, UNIVERSE_MIN_ROWS, window);
  if (universe.size < 2) {
    return { error: archiveError(universe.size) };
  }
  const isRevFactor = resolved.isReversal;
  const emptyGuard = makeEmptyCrossSectionGuard(factor);
  const crossSection = emptyGuard.wrap(resolved.crossSection);
  const topN = Math.max(1, Math.min(Number(opts.topN) || 5, 20));
  const rebalanceEvery = Math.max(1, Math.min(Number(opts.rebalanceEvery) || 20, 250));
  const capital = Math.max(Number(opts.capital) || 1_000_000, 10_000);
  const slippage = Math.min(Math.max(Number(opts.slippage ?? 0.001), 0), 0.05);
  const slippageModel = opts.slippageModel === 'buyOnly' ? 'buyOnly' : 'both';
  const ctx = buildContext(universe, factorWin, opts);
  if (ctx.error) return ctx;

  return simulateWithCrossSection({
    ctx,
    universe,
    crossSection,
    isRevFactor,
    factorWin,
    topN,
    rebalanceEvery,
    capital,
    slippage,
    slippageModel,
    finalSlippage: opts.finalSlippage === true,
    /** 与 runWithCrossSection 同形：单因子入口同样要能按需索取未抽稀序列。
     *  ⚠️ 2026-10-23 修：此前本入口根本没有透传 rawEquity ⇒ rawEquity=true 时
     *     equityFull 恒为 undefined（静默丢字段，不是"返回了抽稀版"）。
     *     依赖完整净值做逐点比对的调用方若走单因子入口，会拿到 undefined 而误判。
     *     口径未变（同一账本），故不升 ENGINE_VERSION。 */
    rawEquity: opts.rawEquity === true,
    factorLabel: factor,
    factorKind: resolved.kind,
    factorExprMeta: resolved.exprMeta ?? null,
    emptyGuard,
  });
}

/**
 * 核心模拟（唯一账本实现）：以「截面函数」作为因子的唯一入口。
 *
 *   为什么抽出来：Phase 1 模型工坊要跑**多因子加权 + 截面预处理 + 过滤**的复合模型，
 *   但账本（调仓/涨跌停守卫/手续费/估值/IC）绝不能因此出现第二份实现。
 *   `runCrossBacktest`（单因子）与 `runWithCrossSection`（复合截面）共用本函数，
 *   口径分叉在结构上被排除。
 *
 *   @param {object} cfg
 *   @param {object} cfg.ctx         buildContext 产出（dates/rowIndex/priceAt/startDate/lastDate）
 *   @param {Function} cfg.crossSection (universe, rowIndex, prevDate) => [{code, mom}]
 *   @param {object} cfg.emptyGuard  makeEmptyCrossSectionGuard 实例（空截面必须显式报错）
 */
/**
 * 归档新鲜度披露（2026-10-30 新增）
 *
 * 为什么必须有这个字段：
 *   归档是**增量同步**的，各票最新交易日并不一致。实测曾有 771 只落后 4 个交易日、
 *   14 只停在 2023-03-23，而回测照常出数 —— 结论里完全看不出这个污点。
 *   这是「静默」的口径风险：净值、IC、分层都照常算出来，读者无从判断结论的时效边界。
 *
 * 设计约束（刻意）：
 *   · **只披露，不剔除**。剔除陈旧票会改变选股集合 ⇒ 净值与历史结论失去可比性；
 *     时效判断应交给读者，而不是替读者改口径。
 *   · lag 用**交易日**计，不用自然日：周五到周一只隔 1 个交易日，用自然日会夸大陈旧度。
 *   · 只读内存里已加载的 universe，不额外读盘。
 */
function computeFreshness(universe, dates, lastDate) {
  const idxOf = new Map();
  dates.forEach((d, i) => idxOf.set(d, i));
  const endIdx = idxOf.has(lastDate) ? idxOf.get(lastDate) : dates.length - 1;
  // 阈值依据（2026-11-01 两轮实证，不再是猜测）：
  //   实验口径（两轮相同）：只删除「回测终点之前最近的 L 个交易日」，回测区间不变。
  //   若连终点一起截短，测到的是"历史变短"而非"数据陈旧"，两者不能混为一谈。
  //
  //   第 1 轮：mom20、4 个终点、60 只、100% 陈旧 —— 看净值漂移的绝对值区间
  //     L=5   −4.28 ~ +3.84pp    L=20  −3.67 ~ +8.84pp
  //     L=60  −5.09 ~ +11.93pp   L=200 −20.72 ~ +10.12pp
  //
  //   第 2 轮（本轮）：mom20 + rev60、6 个终点（每半年）、120 只、100% 陈旧
  //     —— 看 |净值漂移| 的 p90（比区间更能反映典型幅度）
  //       mom20：L=5 → 0.39pp，L=20 → 2.26pp，L=120 → 5.20pp
  //       rev60：L=5 → 7.45pp，L=20 → 14.87pp，L=120 → 27.03pp
  //
  //   结论：
  //     ① **不同因子族对陈旧的敏感度差一个量级**：动量在 L=5 时几乎无影响（0.39pp），
  //        反转却已达 7.45pp。⇒ 阈值必须按**最敏感的因子族**定，
  //        不能因为"mom20 看起来宽容"就放宽 —— 否则反转类结论会静默失真。
  //     ② 20 天定 severe 合理（rev60 p90 已 14.87pp）。
  //     ③ IC 稳健得多：L≤20 时漂移 < 0.0017。机制：IC 的最后一期本就因缺少前瞻收益
  //        被剔除，末端陈旧几乎不进 IC；而净值在最后几天仍参与估值与期末强平 ⇒ 敏感。
  //        ⇒ 陈旧主要破坏**净值与选股**，不是"因子相关系数"。
  //     ④ 漂移**方向不定**（同一 L 下可正可负，因为陈旧改变的是选股集合）
  //        ⇒ 本字段只能披露，绝不能据此推断"陈旧会让收益更好或更差"。
  //
  //   局限（写在此处，免得后人把它当普适标定）：
  //     · 每格仅 6 个终点样本，p90 估计不稳；仅覆盖 2 个因子族。
  //     · 100% 陈旧是最坏情况；实际"部分票陈旧"的效应更小，但未必随比例线性。
  //     · 未分离"陈旧改变选股"与"陈旧令估值停在过去"两种机制。
  const STALE = 5;   // 落后 >5 个交易日视为陈旧
  const SEVERE = 20; // 落后 >20 个交易日视为严重陈旧

  let staleCount = 0;
  let severeCount = 0;
  let latestBar = '';
  const worst = [];

  // 🔴 2026-11-04：窗口加载时 universe 只驻留了区间内的票，
  //   但 __obs 登记了**全部合格票**的末日日期 —— 陈旧度必须按全池统计，
  //   否则窗口模式下会漏掉"末日早于窗口起点"的那批最陈旧票（披露变宽松）。
  const obs = universe.__obs;
  const eachLast = obs
    ? (fn) => {
        for (const [code, o] of obs) fn(code, String(o.lastDate || ''));
      }
    : (fn) => {
        for (const [code, rows] of universe) {
          if (!Array.isArray(rows) || !rows.length) continue;
          fn(code, String(rows[rows.length - 1].date || ''));
        }
      };

  eachLast((code, last) => {
    if (!last) return;
    if (last > latestBar) latestBar = last;
    const i = idxOf.get(last);
    // 该票最后日期不在轴上时，两种情形必须分开处理（2026-11-04 修）：
    //   · 早于回测起点 ⇒ 该票在整个区间内无行情，按整段轴长计为严重陈旧（原行为）
    //   · **晚于回测终点** ⇒ 数据比窗口更新，陈旧度为 0（原实现一律记为"整段轴长"，
    //     导致回测历史区间时 100% 票被报成严重陈旧 —— 那是误报，会让披露失去可信度）
    const lag = i === undefined ? (last > lastDate ? 0 : dates.length) : Math.max(0, endIdx - i);
    if (lag > STALE) {
      staleCount += 1;
      if (lag > SEVERE) severeCount += 1;
      worst.push({ code, last, lagDays: lag });
    }
  });

  worst.sort((a, b) => b.lagDays - a.lagDays);
  const top = worst.slice(0, 3);
  const poolSize = universeSizeOf(universe);
  const ratio = poolSize ? +(staleCount / poolSize).toFixed(4) : 0;
  const warning =
    staleCount === 0
      ? null
      : `数据陈旧提示：universe 中 ${staleCount} 只（${(ratio * 100).toFixed(1)}%）最新交易日落后回测终点超过 ${STALE} 个交易日` +
        `，其中 ${severeCount} 只超过 ${SEVERE} 个交易日。最旧：${top[0].code}（${top[0].last}，落后 ${top[0].lagDays} 个交易日）。` +
        ' 本次回测**未剔除**这些票，结论请结合该时效边界解读。';

  return {
    asOf: lastDate,
    latestBar,
    universeSize: universeSizeOf(universe),
    staleCount,
    severeCount,
    staleRatio: ratio,
    staleThresholdDays: STALE,
    severeThresholdDays: SEVERE,
    worst: top,
    warning,
  };
}

function simulateWithCrossSection(cfg) {
  const {
    ctx, universe, crossSection, isRevFactor, factorWin, topN, rebalanceEvery, capital, slippage,
    slippageModel = 'both',
    factorLabel, factorKind, factorExprMeta, emptyGuard,
    /** 额外返回**未抽稀**的完整净值序列（`equityFull`）。
     *  ⚠️ 默认 false：抽稀是给前端的，完整序列点数约 5 倍，只该被「需要逐点比对」的场景按需索取
     *  （因果性检验必须逐点可比，抽稀网格会随截断点错位，造成"看起来缺了点"的假象）。 */
    rawEquity,
  } = cfg;
  const { dates, rowIndex, priceAt, startDate, lastDate } = ctx;

  // ── IC 序列（Rank IC，逐调仓期）──
  //   定义：每个调仓期，对 T-1 日因子暴露与「T-1 → 下一调仓期 T-1」的复权收益求 Spearman 秩相关。
  //   为何用 Rank IC 而非 Pearson：动量因子存在极端值（连续涨停股），秩相关更稳健；
  //     且 Grinold & Kahn 的因子有效性框架默认以 IC 序列的均值与波动衡量。
  //   为何复用 statstest.spearman 而不自写：它是单一实现（含并列取平均秩），另写即口径分裂。
  const icSeries = []; // [{ date, ic, n }]
  const rebalIdx = [];
  for (let di = factorWin + 1; di < dates.length; di += rebalanceEvery) rebalIdx.push(di);
  for (let ri = 0; ri + 1 < rebalIdx.length; ri++) {
    const prevDate = dates[rebalIdx[ri] - 1];
    const nextDate = dates[rebalIdx[ri + 1] - 1];
    const xs = [];
    const ys = [];
    for (const c of crossSection(universe, rowIndex, prevDate)) {
      const p0 = priceAt(c.code, prevDate, 'close', true);
      const p1 = priceAt(c.code, nextDate, 'close', true);
      if (p0 === null || p1 === null) continue;
      xs.push(c.mom);
      ys.push(p1 / p0 - 1);
    }
    if (xs.length < 5) continue; // 截面样本过少，IC 无统计意义
    const r = spearman(xs, ys);
    if (Number.isFinite(r)) icSeries.push({ date: dates[rebalIdx[ri]], ic: +r.toFixed(6), n: xs.length });
  }
  const icSummary = summarizeIC(icSeries.map((x) => x.ic));

  const benchState = new Map(); // code → { base, last }
  for (const [code, rows] of universe) {
    const bi = rowIndex.get(code)?.get(startDate);
    if (bi === undefined) continue;
    const bp = rows[bi].adjClose;
    if (Number.isFinite(bp) && bp > 0) benchState.set(code, { base: bp, last: bp });
  }
  const benchmark = [];

  let cash = capital;
  const holdings = new Map(); // code → {qty, avgCost}
  const equity = [];
  let totalFees = 0;
  let turnover = 0;
  let fills = 0;
  let rebalances = 0;
  let peak = capital;
  let maxDD = 0;
  let blockedLimitUp = 0; // 开盘涨停无法买入的次数
  let blockedLimitDown = 0; // 开盘跌停无法卖出的次数
  let adjFallbackCodes = 0; // 无复权因子覆盖的标的数（动量退化为不复权口径）
  for (const rows of universe.values()) if (rows.some((r) => r.adjFallback)) adjFallbackCodes += 1;

  for (let di = factorWin + 1; di < dates.length; di++) {
    const date = dates[di];

    if ((di - factorWin - 1) % rebalanceEvery === 0) {
      rebalances += 1;
      // 因子排名：T-1 日收盘（无前视），T 日开盘执行
      const prevDate = dates[di - 1];
      // 动量用【前复权收盘价】：不复权价在除权日会出现假跳空（见文件头「价格口径」）
      const cands = crossSection(universe, rowIndex, prevDate);
      // 动量买最强（降序）；反转买最弱（升序）
      cands.sort((a, b) => (isRevFactor ? a.mom - b.mom : b.mom - a.mom));
      const target = cands.slice(0, topN).map((c) => c.code);
      const targetSet = new Set(target);

      // 1) 调出：卖出不在目标内的持仓（T 日开盘 ×(1−滑点)）
      //    涨跌停守卫复用 matcher.limitPrices（单一实现，禁止另写）；触板不做假成交
      const prevCloseOf = (code) => priceAt(code, prevDate, 'close');
      for (const code of [...holdings.keys()]) {
        if (targetSet.has(code)) continue;
        const rawOpen = priceAt(code, date, 'open'); // 涨跌停判定用不复权真实价（交易所规则；分位舍入仅对真实价有意义）
        if (rawOpen === null) continue;
        if (marketOf(code) === 'CN') {
          const lp = limitPrices(code, null, prevCloseOf(code));
          if (lp && rawOpen <= lp.lower) {
            blockedLimitDown += 1; // 开盘跌停卖不出，持仓保留至下一调仓日
            continue;
          }
        }
        const px = priceAt(code, date, 'open', true); // 成交价用复权口径（与估值同源）
        if (px === null) continue;
        const h = holdings.get(code);
        // 🔴 卖出侧滑点（2026-10-20 修）：旧实现此处从不乘 (1−slippage)，与上方注释矛盾，
        //    导致收益被系统性高估（少扣一半滑点）。slippageModel='buyOnly' 可复刻旧口径。
        const execPx = slippageModel === 'buyOnly' ? px : px * (1 - slippage);
        const value = h.qty * execPx;
        const fee = calcFees('CN', 'sell', value).total;
        cash += value - fee;
        totalFees += fee;
        turnover += value;
        fills += 1;
        holdings.delete(code);
      }

      // 2) 调入：等权买入空缺（目标值 = 上一交易日净值 / topN）
      const baseEquity = equity.length ? equity[equity.length - 1].value : capital;
      const perName = baseEquity / Math.max(1, target.length); // target 是数组（.size 是 undefined 的经典笔误）
      for (const code of target) {
        if (holdings.has(code)) continue; // 已持有的不调平衡（简化，减少换手）
        const rawOpen = priceAt(code, date, 'open'); // 涨跌停判定用不复权真实价
        if (rawOpen === null) continue;
        if (marketOf(code) === 'CN') {
          const lp = limitPrices(code, null, prevCloseOf(code));
          if (lp && rawOpen >= lp.upper) {
            blockedLimitUp += 1; // 开盘涨停买不进，本次跳过
            continue;
          }
        }
        const px = priceAt(code, date, 'open', true); // 成交价用复权口径（与估值同源）
        if (px === null) continue;
        let qty = Math.floor(perName / (px * 100)) * 100;
        while (qty > 0) {
          const cost = qty * px * (1 + slippage) + calcFees('CN', 'buy', qty * px * (1 + slippage)).total;
          if (cash >= cost) break;
          qty -= 100;
        }
        if (qty <= 0) continue;
        const execPx = +(px * (1 + slippage)).toFixed(4);
        const value = qty * execPx;
        const fee = calcFees('CN', 'buy', value).total;
        cash = +(cash - value - fee).toFixed(2);
        totalFees += fee;
        turnover += value;
        fills += 1;
        holdings.set(code, { qty, avgCost: execPx });
      }
    }

    // 逐日估值
    let mv = 0;
    for (const [code, h] of holdings) {
      const px = priceAt(code, date, 'close', true); // 估值用复权价，避免除权日持仓市值「假腰斩」
      mv += h.qty * (px === null ? h.avgCost : px);
    }
    const total = +(cash + mv).toFixed(2);
    equity.push({ date, value: total });
    peak = Math.max(peak, total);
    maxDD = Math.max(maxDD, (peak - total) / peak);

    // 等权基准逐日估值（停牌日以前一可得复权价代入）
    let bSum = 0;
    let bCnt = 0;
    for (const [code, st] of benchState) {
      const bi = rowIndex.get(code)?.get(date);
      if (bi !== undefined) {
        const bp = universe.get(code)[bi].adjClose;
        if (Number.isFinite(bp) && bp > 0) st.last = bp;
      }
      if (st.last > 0) {
        bSum += st.last / st.base;
        bCnt += 1;
      }
    }
    benchmark.push({ date, value: bCnt ? +(capital * (bSum / bCnt)).toFixed(2) : capital });
  }

  // 期末强平（最后收盘价）
  //   默认按**计价惯例不加滑点**（mark-to-market 不计交易冲击；历史结果不受影响）；
  //   finalSlippage=true 时按真实卖出计滑点 —— 与 replay 引擎的 finalSlippage 开关对齐，
  //   使两引擎可在同一口径下精确对照（否则「复刻」永远差一点）。
  //   ⚠️ 若将来把本参数暴露到 modelrun，**必须同时纳入指纹**（它影响数值）。
  const finalSlipMul = cfg.finalSlippage === true ? 1 - slippage : 1;
  for (const [code, h] of holdings) {
    const rawPx = priceAt(code, lastDate, 'close', true);
    if (rawPx === null) continue;
    const px = rawPx * finalSlipMul;
    const v = h.qty * px;
    const fee = calcFees('CN', 'sell', v).total;
    cash += v - fee;
    totalFees += fee;
    turnover += v;
  }
  const finalEquity = [...equity, { date: lastDate, value: +cash.toFixed(2) }];

  // 🔴 空截面守卫：全程无任何股票可算 → 这是「表达式算不出」而非「因子无效」，
  //   必须显式报错。否则返回 totalReturn=0 / ic.n=0，调用方会误读为"该因子没效果"。
  const emptyErr = emptyGuard.check();
  if (emptyErr) return emptyErr;

  return {
    engine: 'crosssect',
    factor: factorLabel,
    factorKind,
    factorExprMeta,
    factorWindow: factorWin,
    topN,
    rebalanceEvery,
    universeSize: universeSizeOf(universe),
    dataFreshness: computeFreshness(universe, dates, lastDate),
    capital,
    slippage,
    slippageModel,
    finalSlippage: cfg.finalSlippage === true,
    range: { start: startDate, end: lastDate, bars: equity.length },
    rebalances,
    fills,
    blockedLimitUp,
    blockedLimitDown,
    // 口径自述（诚实标注，便于核查与复现）
    priceBasis: {
      momentum: 'qfq(fore)', // 动量：归一化前复权收盘价
      execution: 'qfq(fore)', // 成交与估值：同口径（三者统一后账本才自洽）
      limitGuard: 'raw', // 涨跌停判定：不复权真实价（交易所规则）
      universeWithAdjFallback: adjFallbackCodes, // 含无因子覆盖行的标的数（动量在这些行退化为不复权）
      stLimitNote: '归档未含股票名，ST 股 5% 限幅无法识别，守卫按 10% 判定（偏松）',
    },
    totalFees: +totalFees.toFixed(2),
    turnover: +turnover.toFixed(2),
    feeRatePct: turnover > 0 ? +((totalFees / turnover) * 100).toFixed(3) : 0,
    ...stdMetrics(finalEquity, capital, equity.length),
    // 等权买入持有基准（全池、同区间、同复权口径）：用于判断策略是否跑赢「什么都不选」
    benchmarkReturn: benchmark.length
      ? +((benchmark[benchmark.length - 1].value / capital - 1) * 100).toFixed(2)
      : null,
    benchmarkUniverse: benchState.size,
    benchmark: benchmark.filter((_, i) => i % 5 === 0 || i === benchmark.length - 1),
    equity: finalEquity.filter((_, i) => i % 5 === 0 || i === finalEquity.length - 1), // 抽稀返回
    // 完整（未抽稀）序列：仅按需返回。用途见 cfg.rawEquity 注释（因果性检验的逐点比对）。
    ...(rawEquity ? { equityFull: finalEquity } : {}),
    // ── 因子有效性（Rank IC 序列 + Newey-West 显著性）──
    //   说明：IC 衡量「因子排序」与「下期收益排序」的一致性，与上面的净值表现互为印证。
    //        净值好但 IC 不显著 = 收益可能来自少数标的的运气；IC 显著但净值差 = 执行/成本拖累。
    //   显著性用 Newey-West（HAC）而非普通 t 检验：IC 序列存在自相关（因子暴露有持续性），
    //        普通 t 检验会高估显著性。statstest 已按 L=floor(4(T/100)^(2/9)) 自动选滞后阶。
    ic: {
      series: icSeries,
      ...icSummary,
      factor: factorLabel,
      factorWindow: factorWin,
      basis: 'Rank IC（Spearman），T-1 因子暴露 vs 下一调仓期收益；口径与 statstest.spearman 同源',
    },
  };
}

/**
 * 分层回测（5 分层）：检验因子单调性——把全池按因子排序等分为 5 层，
 * 逐层计算等权持有收益，观察「第 1 层 → 第 5 层」是否单调。
 *
 * 为什么需要它：单看 topN 组合的净值无法区分「因子有效」与「因子只在极值端有效」。
 *   分层能看出有效性是贯穿全截面，还是只集中在头部/尾部（后者往往是数据噪声或市值效应）。
 *
 * 口径（与 runCrossBacktest 严格同源，便于交叉核对）：
 *   · 因子暴露取 T-1 收盘（前复权归一化），分层后 T 开盘等权买入，持有到下一调仓期 T-1 收盘
 *   · **不计手续费与滑点**——本函数度量的是「因子的原始预测力」，成本影响应在净值回测里体现；
 *     若此处也扣成本，会让因子本身的强弱被成本口径掩盖（两者目的不同，故口径有意分离）。
 *   · 层号约定：layer 1 = 因子值**最高**（动量口径的「最强」），layer 5 = 最低。
 *     这样 mom* 因子下 layer1 应跑赢 layer5；rev* 用同一约定则相反，便于统一阅读。
 *
 * @param opts { factor='mom20', layers=5, rebalanceEvery=20, startDate, endDate }
 */
function layerAnalysis(opts = {}) {
  const dirAbs = resolveArchiveDir();
  const universe = loadUniverseCached(dirAbs, UNIVERSE_MIN_ROWS);
  if (universe.size < 2) {
    return { error: archiveError(universe.size) };
  }
  // M3.2：与 runCrossBacktest 同一分派点（口径单一来源）
  const resolved = resolveFactor(opts.factor ?? 'mom20');
  if (!resolved.ok) return { error: resolved.error };
  const factor = resolved.factor;
  const factorWin = resolved.factorWin;
  const isRev = resolved.isReversal;
  const directionUncertain = !!resolved.directionUncertain;
  const emptyGuard = makeEmptyCrossSectionGuard(factor);
  const crossSection = emptyGuard.wrap(resolved.crossSection);
  const layers = Math.max(2, Math.min(Number(opts.layers) || 5, 10));
  const rebalanceEvery = Math.max(1, Math.min(Number(opts.rebalanceEvery) || 20, 250));

  const ctx = buildContext(universe, factorWin, opts);
  if (ctx.error) return ctx;
  const { dates, rowIndex, priceAt, startDate, lastDate } = ctx;

  // 每层累积「乘法收益链」（等价于每期等权再平衡的几何链接）
  const chain = Array.from({ length: layers }, () => 1);
  const layerPeriodRets = Array.from({ length: layers }, () => []);
  const rebalIdx = [];
  for (let di = factorWin + 1; di < dates.length; di += rebalanceEvery) rebalIdx.push(di);

  let periods = 0;
  const monoSeries = []; // 每期的「层号 rank vs 层收益 rank」样本，用于整体单调性
  for (let ri = 0; ri + 1 < rebalIdx.length; ri++) {
    const prevDate = dates[rebalIdx[ri] - 1];
    const nextDate = dates[rebalIdx[ri + 1] - 1];
    const cs = crossSection(universe, rowIndex, prevDate);
    if (cs.length < layers) continue;
    // 统一按动量**降序**（最强在前）——与 runCrossBacktest 的反转分支相反，
    // 但层号语义固定为「1=最强」；反转因子的单调性会自然呈现为反向，这是要观察的信息本身。
    cs.sort((a, b) => b.mom - a.mom);
    const size = Math.floor(cs.length / layers);
    if (size < 1) continue;

    const periodRets = [];
    for (let L = 0; L < layers; L++) {
      const from = L * size;
      const to = L === layers - 1 ? cs.length : (L + 1) * size; // 余数并入最后一层
      let sum = 0;
      let cnt = 0;
      for (let k = from; k < to; k++) {
        const p0 = priceAt(cs[k].code, prevDate, 'close', true);
        const p1 = priceAt(cs[k].code, nextDate, 'close', true);
        if (p0 === null || p1 === null) continue;
        sum += p1 / p0 - 1;
        cnt += 1;
      }
      const r = cnt ? sum / cnt : 0; // 等权
      periodRets.push(r);
      chain[L] *= 1 + r;
      layerPeriodRets[L].push(r);
    }
    periods += 1;
    monoSeries.push({ layers: periodRets.map((_, i) => i + 1), rets: periodRets });
  }

  if (!periods) {
    return { error: `区间内无有效调仓期（交易日 ${dates.length} 天，调仓间隔 ${rebalanceEvery}）` };
  }

  const years = Math.max((periods * rebalanceEvery) / 252, 0.25);
  const result = [];
  for (let L = 0; L < layers; L++) {
    const totalRet = chain[L] - 1;
    const annualized = (Math.pow(Math.max(chain[L], 1e-9), 1 / years) - 1) * 100;
    const rs = layerPeriodRets[L];
    const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
    // 用样本方差（n−1）而非总体方差：与 statstest.seIid 的无偏口径一致（口径单一来源）
    const sd = rs.length > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (rs.length - 1)) : 0;
    result.push({
      layer: L + 1,
      label: L === 0 ? `第1层（因子值最高）` : L === layers - 1 ? `第${layers}层（因子值最低）` : `第${L + 1}层`,
      totalReturnPct: +(totalRet * 100).toFixed(2),
      annualizedPct: +annualized.toFixed(2),
      // 期均收益与波动（去量纲，便于跨期数比较）
      meanPeriodRetPct: +(mean * 100).toFixed(4),
      stdPeriodRetPct: +(sd * 100).toFixed(4),
      periods: rs.length,
    });
  }

  const emptyErr = emptyGuard.check();
  if (emptyErr) return emptyErr;

  // 单调性：各层收益（期均）与层号的 Spearman —— 完全单调时 |ρ| = 1
  const layerNos = result.map((r) => r.layer);
  const layerRets = result.map((r) => r.meanPeriodRetPct);
  const rho = spearman(layerNos, layerRets);
  // 单调方向：rho<0 表示层号越大收益越低 —— 「因子最强层」跑赢「因子最弱层」
  const monotonic = Number.isFinite(rho) && Math.abs(rho) >= 0.9;
  const longShortSpread = +(result[0].meanPeriodRetPct - result[layers - 1].meanPeriodRetPct).toFixed(4);
  // 因子方向与策略方向是否一致：
  //   mom* 策略买「最强」，期望强层收益高（rho<0 才对）
  //   rev* 策略买「最弱」，期望弱层收益高（rho>0 才对）
  //   两层含义必须分开说，否则 rev* 时会给出与策略相反的误导性结论。
  const strongWins = Number.isFinite(rho) && rho < 0;
  // 方向分判：表达式可能**方向不定**（如 `mom60 - mom20` 或 mom/rev 混用），
  //   此时没有"策略方向"可言，强行给 aligned=true/false 都是编造。
  //   故 strategyAligned = null（而非 false），并给出 reason —— 见响应字段。
  const alignedWithStrategy = Number.isFinite(rho)
    ? (directionUncertain ? null : (isRev ? rho > 0 : rho < 0))
    : null;

  return {
    engine: 'crosssect-layer',
    factor,
    factorWindow: factorWin,
    isReversal: isRev,
    factorKind: resolved.kind,
    directionUncertain,
    exprMeta: resolved.exprMeta ?? null,
    layers,
    rebalanceEvery,
    range: { start: startDate, end: lastDate, bars: dates.length, periods },
    universeSize: universeSizeOf(universe),
    dataFreshness: computeFreshness(universe, dates, lastDate),
    layerBasis: '不计费不计滑点（度量因子原始预测力）；层内等权，每调仓期再平衡',
    note: '层号 1 = 因子值最高。层号固定不变，故 mom* 与 rev* 的 strat 方向相反：mom* 买第1层，rev* 买第N层。',
    layers: result,
    mono: {
      spearman: Number.isFinite(rho) ? +rho.toFixed(6) : null,
      monotonic,
      threshold: 0.9,
      // 因子层面的描述（与策略无关）
      factorDirection: Number.isFinite(rho)
        ? (strongWins ? '因子值越高、下期收益越高' : '因子值越高、下期收益越低')
        : null,
      // 策略层面的描述；方向不定时为 null —— 不猜、不编造
      strategyAligned: alignedWithStrategy,
      strategyNote: !Number.isFinite(rho)
        ? null
        : directionUncertain
          ? `表达式 ${factor} 混合了动量与反转类算子，**方向不定**——无法判定"是否与策略方向一致"。` +
            `本次样本中因子值越高、下期收益${strongWins ? '越高' : '越低'}，请据此外部判断是否要取负号。`
          : (alignedWithStrategy
              ? `因子方向与 ${factor} 策略方向一致（${isRev ? '买最弱层' : '买最强层'}），该因子在本次样本中对策略是有利的`
              : `因子方向与 ${factor} 策略方向**相反**（${isRev ? '买最弱层' : '买最强层'}），继续按此方向选股将系统性亏损`),
      longShortSpreadPct: longShortSpread, // 第1层 − 第N层（期均收益差）
      interpretation: monotonic
        ? '分层收益呈单调分布，因子在全截面有效'
        : '分层收益非单调，因子有效性可能集中在极值端或为噪声',
    },
  };
}

/**
 * 以「外部提供的截面函数」驱动**同一套账本**（Phase 1 模型工坊入口）。
 *
 *   与 runCrossBacktest 的唯一差别：因子不再由 factor 字符串解析而来，而是调用方传入的
 *   截面函数（典型：多因子加权 + 截面预处理 + 过滤的复合截面）。账本、涨跌停守卫、
 *   手续费、估值、IC 全部复用 simulateWithCrossSection——不存在第二份实现。
 *
 * @param {(universe:Map, rowIndex:Map, prevDate:string) => {code:string, mom:number}[]} crossSection
 * @param {object} [opts] topN / rebalanceEvery / capital / slippage / startDate / endDate /
 *                        factorWin / factorLabel / isRevFactor / factorExprMeta
 */
function runWithCrossSection(crossSection, opts = {}) {
  if (typeof crossSection !== 'function') return { error: 'runWithCrossSection 需要截面函数' };
  const dirAbs = resolveArchiveDir();
  const universe = loadUniverseCached(dirAbs, UNIVERSE_MIN_ROWS);
  if (universe.size < 2) return { error: archiveError(universe.size) };

  const factorWin = Math.max(1, Math.min(Number(opts.factorWin) || 1, 250));
  const topN = Math.max(1, Math.min(Number(opts.topN) || 5, 20));
  const rebalanceEvery = Math.max(1, Math.min(Number(opts.rebalanceEvery) || 20, 250));
  const capital = Math.max(Number(opts.capital) || 1_000_000, 10_000);
  const slippage = Math.min(Math.max(Number(opts.slippage ?? 0.001), 0), 0.05);
  const slippageModel = opts.slippageModel === 'buyOnly' ? 'buyOnly' : 'both';

  const emptyGuard = makeEmptyCrossSectionGuard(opts.factorLabel || 'composite');
  const crossSectionGuarded = emptyGuard.wrap(crossSection);
  const ctx = buildContext(universe, factorWin, opts);
  if (ctx.error) return ctx;

  return simulateWithCrossSection({
    ctx,
    universe,
    crossSection: crossSectionGuarded,
    isRevFactor: opts.isRevFactor === true,
    factorWin,
    topN,
    rebalanceEvery,
    capital,
    slippage,
    slippageModel,
    finalSlippage: opts.finalSlippage === true,
    factorLabel: opts.factorLabel || 'composite',
    factorKind: 'composite',
    factorExprMeta: opts.factorExprMeta ?? null,
    emptyGuard,
    rawEquity: opts.rawEquity === true,
  });
}

module.exports = {
  runCrossBacktest,
  runWithCrossSection,
  layerAnalysis,
  resolveFactor,
  resolveArchiveDir,
  UNIVERSE_MIN_ROWS,
  /** 复权口径的**单一实现**：归档体检（server/archiveindex.cjs）也要用它统计 adjFallback，
   *  另写一份必然与引擎口径分叉。⚠️ 它会**原地**给 rows 补 adjClose/adjOpen 并可能置 adjFallback。 */
  withAdjustedPrices,
  FACTOR_WINDOWS,
  REVERSAL_FACTORS,
  // P5：供逐根回放引擎（server/replay.cjs）复用 —— 保持"归档加载/日期对齐/价格取数"单源，
  //     回放引擎只新写执行层（这正是要对照的东西），选股与前置口径零分叉。
  loadUniverseCached,
  computeFreshness,
  buildContext,
};
