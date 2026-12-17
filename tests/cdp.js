'use strict';
/**
 * 极简 DevTools 协议客户端（只用 Node 自带的 fetch / WebSocket，零依赖）。
 * 供 tests/layout.test.js 用：真正把页面渲染出来，量每个文字元素的真实盒模型。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const CANDIDATES = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

function findChrome() {
  return CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } }) || null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个无头 Chrome，返回 { evaluate(expr), close() }；起不来就抛错，交给调用方跳过用例 */
async function launchChrome() {
  const bin = findChrome();
  if (!bin) throw new Error('本机没有找到 Chrome/Chromium（可用 CHROME_BIN 指定）');
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rime-ice-chrome-'));
  const child = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profile, '--remote-debugging-port=' + port,
    '--window-size=1440,1800', 'about:blank',
  ], { stdio: 'ignore' });

  let page = null;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(250);
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      page = list.find((t) => t.type === 'page') || null;
    } catch (e) { /* 还没起来 */ }
  }
  if (!page) { child.kill('SIGKILL'); throw new Error('无头 Chrome 没能启动（可能被当前环境限制）'); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('连不上 DevTools')); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params) => new Promise((res) => {
    const myId = ++id;
    pending.set(myId, res);
    ws.send(JSON.stringify({ id: myId, method, params: params || {} }));
  });

  return {
    async goto(url, readySelector) {
      await send('Page.enable');
      await send('Page.navigate', { url });
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        const r = await send('Runtime.evaluate', {
          expression: '!!document.querySelector(' + JSON.stringify(readySelector) + ')',
          returnByValue: true,
        });
        if (r.result && r.result.result && r.result.result.value === true) return;
      }
      throw new Error('页面没有渲染出 ' + readySelector);
    },
    async evaluate(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
      if (r.result && r.result.exceptionDetails) {
        throw new Error('页面内执行出错：' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
      }
      return r.result && r.result.result ? r.result.result.value : undefined;
    },
    close() {
      try { ws.close(); } catch (e) { /* 已关 */ }
      try { child.kill('SIGKILL'); } catch (e) { /* 已退出 */ }
    },
  };
}

module.exports = { findChrome, launchChrome, sleep };
