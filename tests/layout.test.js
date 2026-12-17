'use strict';
/**
 * 真实渲染的排版体检：把页面在无头 Chrome 里跑起来，量每个文字元素的真实盒模型，
 * 抓「文字被压扁 / 被裁切 / 上下两行叠在一起」这类静态检查抓不到的问题。
 *
 * 没有 Chrome 或当前环境起不了无头浏览器时会自动跳过（不算失败），
 * 所以在 CI-less 的机器上也能安全地跑 npm test。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const { launchChrome } = require('./cdp');

// 页面里所有「一行文字」的关键位置：任何一个被压到比行高还矮都算问题
const TEXT_SELECTORS = [
  '.swopt .chipmini .l1', '.swopt .chipmini .l2', '.swopt .nm .tx',
  '.field .fl b', '.field .fl > span',
  '.keyrow .kh b', '.keyrow .kh .kn', '.keyrow .kh .cur', '.keyopts span',
  '.chip label span', '.fz-head b', '.fz-head .cnt', '.fzbar .fzsum',
  '.dict .t b', '.dict .d', '.dictsum b', '.dictsum .tot',
  '.crow .ct b', '.crow .cp',
  '.schema .nm', '.schema .sid',
  '.changes li .ck', '.changes li .cv',
  '.bk .bid', '.bk .tag', '.bk .meta',
  '.card h2', '.card .sub', '.navlist a', '.sidefoot .v', '.statusline',
];

const AUDIT = `(() => {
  const selectors = ${JSON.stringify(TEXT_SELECTORS)};
  const squashed = [];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      const cs = getComputedStyle(el);
      // 行内元素量到的是字形高度而不是行高，不能拿来判断是否被压扁
      if (cs.display === 'inline') continue;
      const lh = parseFloat(cs.lineHeight);
      if (!Number.isFinite(lh)) continue;
      const h = el.getBoundingClientRect().height;
      if (h < lh - 1) {
        squashed.push({ sel, text: (el.textContent || '').trim().slice(0, 20), height: +h.toFixed(1), lineHeight: +lh.toFixed(1) });
      }
    }
  }
  // 任何「内容比可视区域高、又被 overflow 裁掉」的文字元素都算被裁切
  const clipped = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.overflowY !== 'hidden' && cs.overflowY !== 'clip') continue;
    if (!el.textContent.trim()) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (el.scrollHeight > el.clientHeight + 1) {
      clipped.push({ cls: String(el.className).slice(0, 40), text: el.textContent.trim().slice(0, 20), client: el.clientHeight, scroll: el.scrollHeight });
    }
  }
  // 出现横向滚动条基本都意味着内容被挤宽了，应当换行而不是横向滚
  const hscroll = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (el.scrollWidth > el.clientWidth + 1) {
      hscroll.push({ cls: String(el.className).slice(0, 40), text: el.textContent.trim().slice(0, 20), client: el.clientWidth, scroll: el.scrollWidth });
    }
  }
  const overlapped = [];
  for (const box of document.querySelectorAll('.swopt .chipmini')) {
    const a = box.querySelector('.l1'), b = box.querySelector('.l2');
    if (!a || !b) continue;
    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
    if (ra.bottom > rb.top + 0.5) {
      overlapped.push({ text: a.textContent + ' / ' + b.textContent, gap: +(rb.top - ra.bottom).toFixed(1) });
    }
  }
  return JSON.stringify({ squashed, clipped, hscroll, overlapped, swatches: document.querySelectorAll('.swopt').length, changes: document.querySelectorAll('.changes li').length });
})()`;

test('页面渲染后没有文字被压扁或上下叠在一起', async (t) => {
  const dir = H.makeRimeDir();
  const srv = await H.startServer(dir);
  let chrome = null;
  t.after(async () => { if (chrome) chrome.close(); await H.stopServer(srv); });

  try {
    chrome = await launchChrome();
  } catch (e) {
    t.skip('跳过：' + e.message);
    return;
  }

  await chrome.goto(srv.base + '/?t=' + H.TOKEN, '.swopt .chipmini');
  // 先制造一条「旧值 → 新值」都很长的待保存改动，否则改动列表是空的，量不到它
  await chrome.evaluate(`(() => {
    STATE.schemas = (STATE.schemas || []).concat(['rime_ice', 'double_pinyin_abc', 'double_pinyin_flypy']);
    STATE.style.font_face = 'LXGW WenKai';
    markDirty();
    return true;
  })()`);
  const audit = JSON.parse(await chrome.evaluate(AUDIT));
  assert.ok(audit.swatches > 0, '应渲染出配色卡片');
  assert.ok(audit.changes > 0, '应渲染出待保存改动条目');
  assert.deepEqual(audit.squashed, [], '这些文字被压扁了（高度小于行高）：' + JSON.stringify(audit.squashed));
  assert.deepEqual(audit.clipped, [], '这些文字被 overflow 裁掉了：' + JSON.stringify(audit.clipped));
  assert.deepEqual(audit.hscroll, [], '这些容器出现了横向滚动条：' + JSON.stringify(audit.hscroll));
  assert.deepEqual(audit.overlapped, [], '色板缩略图里上下两行叠在一起了：' + JSON.stringify(audit.overlapped));
});
