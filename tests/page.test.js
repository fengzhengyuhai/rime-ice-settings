'use strict';
/**
 * 页面静态检查：不启动服务，只读 public/index.html 和 server.js。
 * 目的是拦住那些「改了不会报错、但页面会悄悄坏掉」的问题：
 *   JS 里 $('xxx') 引用的 id 被删掉、图标名写错、字体回退写法退化、
 *   前端档位参数越出服务端允许范围、前后端默认值漂移。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

// 运行时才创建的元素，静态 HTML 里当然没有
const DYNAMIC_IDS = new Set(['btnDeployAfter', 'btnApplyImport', 'btnRetry', 'btnReconnect']);

test('脚本里 $() 引用的每个 id 都能在 HTML 里找到', () => {
  const ids = new Set();
  for (const m of script.matchAll(/\$\('([\w-]+)'\)/g)) ids.add(m[1]);
  assert.ok(ids.size > 40, '应能扫到大量 id 引用');
  const missing = [...ids].filter((id) => !DYNAMIC_IDS.has(id) && !html.includes('id="' + id + '"'));
  assert.deepEqual(missing, [], '这些 id 在 HTML 里不存在：' + missing.join(', '));
});

test('HTML 里用到的图标名都在 ICONS 表里', () => {
  const iconBlock = script.match(/const ICONS = \{([\s\S]*?)\n\};/)[1];
  const known = new Set([...iconBlock.matchAll(/^\s{2}([\w]+):\s*S\(/gm)].map((m) => m[1]));
  const used = new Set([...html.matchAll(/data-icon="([\w]+)"/g)].map((m) => m[1]));
  const missing = [...used].filter((n) => !known.has(n));
  assert.deepEqual(missing, [], '这些图标没定义：' + missing.join(', '));
});

test('十个设置分区都在，侧栏导航与分区一一对应', () => {
  const sections = ['s-style', 's-basic', 's-ascii', 's-fuzzy', 's-grammar', 's-schema', 's-dict', 's-import', 's-io', 's-backup'];
  for (const id of sections) {
    assert.ok(html.includes('id="' + id + '"'), '缺少分区 ' + id);
    assert.ok(html.includes('href="#' + id + '"'), '侧栏缺少指向 ' + id + ' 的链接');
  }
});

test('字体预览不再使用会让整条声明失效的 inherit 回退', () => {
  assert.ok(!/fontFamily\s*=[^;]*inherit/.test(script), 'font-family 列表里不能出现 inherit');
});

test('语法模型三个预设 + 恢复默认都在页面上', () => {
  for (const tier of ['wanxiang', 'frost', 'wanxiang_dict']) {
    assert.ok(html.includes('data-tier="' + tier + '"'), '缺少预设按钮 ' + tier);
  }
  assert.ok(html.includes('id="btnGramDefault"'), '缺少「恢复默认」按钮');
  assert.ok(script.includes('const GRAM_TIERS'), '缺少预设定义');
});

test('恢复默认不会擅自关掉语法模型', () => {
  assert.ok(!/Object\.assign\(STATE\.grammar, GRAM_PRESET, \{ enabled: false \}\)/.test(script),
    '恢复默认不应把启用开关改成关闭');
});

/** 从一段 JS 源码里粗略取出 `key: 数字或布尔` 形式的键值 */
function scalars(src) {
  const out = {};
  for (const m of src.matchAll(/([a-z_]+):\s*(-?\d+|true|false)/g)) {
    out[m[1]] = m[2] === 'true' ? true : m[2] === 'false' ? false : Number(m[2]);
  }
  return out;
}

test('前端三个预设的参数都在服务端允许的范围内（越界会被悄悄夹紧）', () => {
  const rangesBlock = server.match(/const GRAMMAR_NUM_RANGES = \{([\s\S]*?)\n\};/)[1];
  const ranges = {};
  for (const m of rangesBlock.matchAll(/(\w+):\s*\[(-?\d+),\s*(-?\d+)\]/g)) {
    ranges[m[1]] = [Number(m[2]), Number(m[3])];
  }
  assert.ok(Object.keys(ranges).length >= 8, '应能解析出服务端的取值范围');

  const tiersBlock = script.match(/const GRAM_TIERS = \{([\s\S]*?)\n\};\n/)[1];
  for (const tier of ['frost', 'wanxiang_dict']) {
    const seg = tiersBlock.match(new RegExp(tier + ':\\s*\\{[\\s\\S]*?v:\\s*\\{([\\s\\S]*?)\\n\\s*\\},'));
    assert.ok(seg, '应能解析出 ' + tier + ' 预设的参数');
    const vals = scalars(seg[1]);
    for (const [k, v] of Object.entries(vals)) {
      if (typeof v !== 'number' || !ranges[k]) continue;
      assert.ok(v >= ranges[k][0] && v <= ranges[k][1],
        tier + ' 预设的 ' + k + '=' + v + ' 超出服务端范围 ' + JSON.stringify(ranges[k]));
    }
    assert.equal(vals.collocation_min_length <= vals.collocation_max_length, true,
      tier + ' 预设的最小长度不应大于最大长度');
  }
});

test('前端的推荐值与服务端默认值一致（避免两边漂移）', () => {
  const presetBlock = script.match(/const GRAM_PRESET = \{([\s\S]*?)\n\};/)[1];
  const defaultsBlock = server.match(/const GRAMMAR_DEFAULTS = \{([\s\S]*?)\n\};/)[1];
  const preset = scalars(presetBlock);
  const defaults = scalars(defaultsBlock);
  for (const [k, v] of Object.entries(preset)) {
    assert.equal(v, defaults[k], k + ' 前后端默认值不一致');
  }
});
