// ─────────────────────────────────────────────────────────────
// 窗口加载（windowLoad）等价性 —— 2026-11-04
//
//   背景：全量加载时内存随归档规模线性增长（实测 3610 只，验证套件峰值 11.2GB）。
//         windowLoad 只驻留「回测区间 + 因子预热」的行，实测堆增量 3355MB → 322MB。
//
//   本文件存在的唯一目的：**证明 windowLoad 没有偷偷改口径**。
//   优化内存是好事，但只要结果差一位，所有历史结论就都作废了，而这种事测试以外抓不住。
//
//   三条必须等价的东西（缺一不可）：
//     ① 结果：净值曲线逐点、totalReturn、fills、bars、rebalances
//     ② 池子规模：universeSize（入池判定必须仍按**全期行数**，不能随窗口变）
//     ③ 陈旧度披露：dataFreshness（被裁掉的票恰是最陈旧的，绝不能因此少报）
//
//   ⚠️ 另外锁一个曾经的真实缺陷：回测历史区间时，数据"晚于终点"曾被误判为严重陈旧，
//      导致 100% 票被报陈旧 —— 那是误报，会让披露失去可信度。
// ─────────────────────────────────────────────────────────────
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const cs = require('../server/crosssect.cjs');

const REAL_DIR = path.join(__dirname, '..', 'data', 'history', 'kline');
const hasArchive = fs.existsSync(REAL_DIR) && fs.readdirSync(REAL_DIR).filter((f) => f.endsWith('.json')).length >= 20;

const run = (opts) => {
  process.env.CROSSSECT_RELOAD = '1';
  return cs.runCrossBacktest(opts);
};

const CASES = [
  {
    name: 'mom20 · 2024-2025',
    opts: { factor: 'mom20', topN: 20, rebalanceEvery: 20, capital: 100000, startDate: '2024-01-01', endDate: '2025-12-31', rawEquity: true },
  },
  {
    name: 'rev60 · 2023-2025',
    opts: { factor: 'rev60', topN: 10, rebalanceEvery: 20, capital: 500000, startDate: '2023-06-01', endDate: '2025-12-31', rawEquity: true },
  },
];

for (const c of CASES) {
  test(`🔴 窗口加载与全量加载逐位一致（${c.name}）`, { skip: !hasArchive && '无真实归档' }, () => {
    const full = run({ ...c.opts });
    assert.ok(!full.error, '全量加载不应报错：' + full.error);
    const win = run({ ...c.opts, windowLoad: true });
    assert.ok(!win.error, '窗口加载不应报错：' + win.error);

    // ① 结果
    assert.equal(win.totalReturn, full.totalReturn, '净值必须逐位相同（整手取整对价格尺度敏感）');
    assert.equal(win.fills, full.fills, '成交笔数必须相同');
    assert.equal(win.bars, full.bars, '交易日数必须相同');
    assert.equal(win.rebalances, full.rebalances, '调仓次数必须相同');

    const ea = full.equityFull || full.equity || [];
    const eb = win.equityFull || win.equity || [];
    assert.equal(eb.length, ea.length, '净值点数必须相同');
    for (let i = 0; i < ea.length; i++) {
      assert.equal(eb[i].date, ea[i].date, `第 ${i} 个净值日期不一致`);
      assert.equal(eb[i].value, ea[i].value, `第 ${i} 个净值不一致（date=${ea[i].date}）`);
    }

    // ② 池子规模：入池判定按全期行数，不随窗口变
    assert.equal(win.universeSize, full.universeSize, 'universeSize 必须相同（否则池子构成变了）');

    // ③ 陈旧度披露：不能因为裁剪而少报
    const fa = full.dataFreshness;
    const fb = win.dataFreshness;
    assert.ok(fa && fb, '两侧都必须带 dataFreshness');
    assert.equal(fb.staleCount, fa.staleCount, 'staleCount 必须相同（裁剪不能少报陈旧）');
    assert.equal(fb.severeCount, fa.severeCount, 'severeCount 必须相同');
    assert.equal(fb.universeSize, fa.universeSize, '披露里的池子规模必须相同');
    assert.deepEqual(fb.worst, fa.worst, '最旧清单必须相同');
  });
}

test('未传 startDate 时 windowLoad 自动退回全量（无可裁剪起点）', { skip: !hasArchive && '无真实归档' }, () => {
  const base = { factor: 'mom20', topN: 10, rebalanceEvery: 20, capital: 100000 };
  const a = run({ ...base });
  const b = run({ ...base, windowLoad: true });
  assert.ok(!a.error && !b.error, '两侧都不应报错');
  assert.equal(b.totalReturn, a.totalReturn);
  assert.equal(b.universeSize, a.universeSize);
});

test('🔴 回测历史区间时，数据晚于终点不得被报成陈旧（曾经的误报）', { skip: !hasArchive && '无真实归档' }, () => {
  // 终点取一个较早的日期：归档里绝大多数票的数据都晚于它
  const r = run({ factor: 'mom20', topN: 10, rebalanceEvery: 20, capital: 100000, startDate: '2022-01-01', endDate: '2022-12-30' });
  assert.ok(!r.error, '不应报错：' + r.error);
  const f = r.dataFreshness;
  assert.ok(f, '必须带 dataFreshness');
  assert.equal(f.staleCount, 0, '数据比窗口更新不算陈旧；若报陈旧说明误判了方向');
  assert.equal(f.warning, null, '无陈旧时不应产出告警文案');
});
