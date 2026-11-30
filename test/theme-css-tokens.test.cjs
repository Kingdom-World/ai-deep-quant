// ─────────────────────────────────────────────────────────────
// 设计令牌「单一源」契约
//
//   由来：全站语义色的权威源是 src/lib/theme.ts 的 theme.color（内联样式直接取值）。
//   全局 CSS（src/index.css）需要同一批色值，但它读不了 TS，只能手写一份镜像——
//   手写镜像迟早分叉。这个文件把两份钉在一起：任何一侧改了色值而另一侧没跟 → 立刻变红。
//
//   同时锁住 2026-11-30 的可读性修复：次级文字色对深色卡片底的对比度必须 ≥ 4.5:1
//   （WCAG AA 正文阈值），并禁止历史上那几个低对比灰（约 2.3~3.6:1）作为文字色回流。
// ─────────────────────────────────────────────────────────────
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');

const camelToKebab = (k) => k.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
const kebabToCamel = (k) => k.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());

function readThemeColors() {
  const src = fs.readFileSync(path.join(SRC, 'lib', 'theme.ts'), 'utf8');
  const block = /color:\s*\{([\s\S]*?)\}/.exec(src);
  assert.ok(block, 'theme.ts 里找不到 theme.color 块');
  const out = {};
  for (const m of block[1].matchAll(/(\w+)\s*:\s*'(#[0-9a-fA-F]{6})'/g)) out[m[1]] = m[2].toLowerCase();
  return out;
}

function readCssVars() {
  const css = fs.readFileSync(path.join(SRC, 'index.css'), 'utf8');
  const out = {};
  for (const m of css.matchAll(/--dsh-([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) out[m[1]] = m[2].toLowerCase();
  return out;
}

/** 返回分叉清单；空数组 = 两份逐项对齐 */
function tokenDiff(themeColors, cssVars) {
  const issues = [];
  for (const [name, value] of Object.entries(themeColors)) {
    const kebab = camelToKebab(name);
    if (!(kebab in cssVars)) issues.push(`theme.color.${name} 没有 CSS 镜像 --dsh-${kebab}`);
    else if (cssVars[kebab] !== value) issues.push(`--dsh-${kebab}=${cssVars[kebab]} ≠ theme.color.${name}=${value}`);
  }
  for (const [kebab, value] of Object.entries(cssVars)) {
    if (!(kebabToCamel(kebab) in themeColors)) issues.push(`--dsh-${kebab}=${value} 在 theme.color 里没有对应项`);
  }
  return issues;
}

/** WCAG 相对亮度对比度（1~21） */
function contrast(hexA, hexB) {
  const lum = (hex) => {
    const ch = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const [a, b] = [lum(hexA), lum(hexB)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

function walkSources(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkSources(p, out);
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(p);
  }
  return out;
}

test('前置条件：两份令牌都读到了东西（否则下面的断言是空的）', () => {
  const themeColors = readThemeColors();
  const cssVars = readCssVars();
  assert.ok(Object.keys(themeColors).length >= 10, 'theme.color 解析异常');
  assert.ok(Object.keys(cssVars).length >= 10, 'index.css 的 --dsh-* 解析异常');
});

test('契约：index.css 的 --dsh-* 与 theme.color 逐项一致（双向，缺一不可）', () => {
  const issues = tokenDiff(readThemeColors(), readCssVars());
  assert.deepStrictEqual(issues, [], issues.join('\n'));
});

test('破坏验证锚点：比对函数必须能抓到「值漂移」「缺镜像」「孤儿变量」三种分叉', () => {
  assert.deepStrictEqual(tokenDiff({ bg: '#080b12' }, { bg: '#080b12' }), [], '对齐时必须是空');
  assert.ok(tokenDiff({ bg: '#080b12' }, { bg: '#000000' }).some((s) => s.includes('#000000')), '值漂移必须被抓到');
  assert.ok(tokenDiff({ bg: '#080b12' }, {}).some((s) => s.includes('没有 CSS 镜像')), '缺镜像必须被抓到');
  assert.ok(tokenDiff({}, { ghost: '#ffffff' }).some((s) => s.includes('ghost')), '孤儿变量必须被抓到');
});

test('可读性：三档文字色在三种深色底上的对比度都 ≥ 4.5:1（WCAG AA 正文）', () => {
  const c = readThemeColors();
  for (const fg of ['text', 'textMuted', 'textFaint']) {
    for (const bg of ['bg', 'bgRaised', 'bgSunken']) {
      const ratio = contrast(c[fg], c[bg]);
      assert.ok(ratio >= 4.5, `theme.color.${fg}(${c[fg]}) 在 ${bg}(${c[bg]}) 上只有 ${ratio.toFixed(2)}:1`);
    }
  }
});

test('破坏验证锚点：对比度函数必须把被淘汰的低对比灰判为不达标', () => {
  const c = readThemeColors();
  assert.ok(contrast('#475569', c.bgRaised) < 4.5, '#475569 约 2.3:1，必须不达标');
  assert.ok(contrast('#64748b', c.bgRaised) < 4.5, '#64748b 约 3.6:1，必须不达标');
});

// 低对比灰作为「文字色」出现：color: 后面（含同一行的三元分支）。
// 边界：只看同一行——跨行三元（color: 在上一行）抓不到；backgroundColor: 不受影响。
const BANNED_TEXT_COLOR = /\bcolor:\s*[^,}\n]*['"]#(?:475569|64748b|94a3b8)['"]/;

/** 返回违规位置；空数组 = 干净 */
function findBannedTextColors(lines, rel) {
  const hits = [];
  lines.forEach((line, i) => {
    if (BANNED_TEXT_COLOR.test(line)) hits.push(`${rel}:${i + 1}`);
  });
  return hits;
}

test('回归锁：全站源码不得再出现被淘汰的低对比文字色', () => {
  const hits = [];
  for (const file of walkSources(SRC, [])) {
    hits.push(...findBannedTextColors(fs.readFileSync(file, 'utf8').split('\n'), path.relative(SRC, file)));
  }
  assert.deepStrictEqual(hits, [], `低对比文字色回流（应改用 theme.color.textMuted / textFaint）：\n${hits.join('\n')}`);
});

test('破坏验证锚点：回归锁必须抓到文字色用法，且放过非文字用法', () => {
  assert.deepStrictEqual(findBannedTextColors(["color: '#475569',"], 'a.tsx'), ['a.tsx:1']);
  assert.deepStrictEqual(findBannedTextColors(["color: ok ? '#ffffff' : '#64748b',"], 'b.tsx'), ['b.tsx:1']);
  // 非文字用途是允许的：按钮底色、SVG 线条/填充
  assert.deepStrictEqual(findBannedTextColors(["backgroundColor: loading ? '#475569' : '#2563eb',", '<line stroke="#475569" />'], 'c.tsx'), []);
});
