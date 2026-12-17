'use strict';
/**
 * 测试辅助：每个用例起一个独立的临时 Rime 配置目录 + 独立的 server.js 进程。
 *
 * 这样测的是真实的 HTTP 接口和真实的文件读写，但绝不会碰到用户真正的 ~/Library/Rime。
 * server.js 启动时把 RIME_DIR 固定成常量，所以只能靠「换目录 + 换进程」来隔离。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const TOKEN = 'test-token';

const DEFAULT_YAML = `menu:
  page_size: 5
ascii_composer:
  good_old_caps_lock: true
  switch_key:
    Caps_Lock: commit_code
    Shift_L: commit_code
schema_list:
  - schema: rime_ice
  - schema: double_pinyin
`;

const SQUIRREL_YAML = `style:
  candidate_list_layout: stacked
  text_orientation: horizontal
  inline_candidate: false
  font_face: Avenir
  font_point: 16
  color_scheme: demo_light
  color_scheme_dark: demo_dark
preset_color_schemes:
  demo_light:
    name: 演示浅色
    back_color: 0xffffff
    candidate_text_color: 0x111111
    label_color: 0x666666
    text_color: 0x666666
    hilited_candidate_back_color: 0xe3e3e3
    hilited_candidate_text_color: 0x000000
    hilited_candidate_label_color: 0x333333
  demo_dark:
    name: 演示深色
    back_color: 0x101010
    candidate_text_color: 0xeeeeee
    label_color: 0x999999
    text_color: 0x999999
    hilited_candidate_back_color: 0x333333
    hilited_candidate_text_color: 0xffffff
    hilited_candidate_label_color: 0xcccccc
`;

const CN_DICT_YAML = `# 雾凇拼音词库（测试用最小文件）
name: rime_ice
import_tables:
  - cn_dicts/8105
  - cn_dicts/base
  - cn_dicts/ext
  # 用户自己加的注释行，必须原样保留
  - my_own_table

columns:
  - text
  - code
`;

function enDictYaml(padBytes) {
  const pad = padBytes ? '# ' + 'x'.repeat(padBytes) + '\n' : '';
  return `# 英文词库（测试用）
name: melt_eng
import_tables:
  - en_dicts/en

columns:
  - text
  - code
${pad}`;
}

/** 建一个临时 Rime 目录；extra 可以再塞一些自定义文件 */
function makeRimeDir(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rime-ice-test-'));
  fs.writeFileSync(path.join(dir, 'default.yaml'), DEFAULT_YAML);
  fs.writeFileSync(path.join(dir, 'squirrel.yaml'), SQUIRREL_YAML);
  fs.writeFileSync(path.join(dir, 'rime_ice.dict.yaml'), CN_DICT_YAML);
  fs.writeFileSync(path.join(dir, 'melt_eng.dict.yaml'), enDictYaml(0));
  for (const [name, content] of Object.entries(extra || {})) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

/** 找一个空闲端口，避免和用户自己跑着的 rime-ice-set（默认 8973）抢端口 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = require('net').createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

/** 起服务并等到它打印出监听地址；带 token 探一下，确认连上的确实是这个进程 */
async function startServer(rimeDir) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    try {
      const srv = await spawnServer(rimeDir, port);
      const probe = await fetch(srv.base + '/api/state', { headers: { 'x-token': TOKEN } });
      if (probe.status === 200) return srv;
      await stopServer(srv);
      lastErr = new Error('端口 ' + port + ' 上连到的不是本次启动的服务（HTTP ' + probe.status + '）');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('服务启动失败');
}

function spawnServer(rimeDir, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, '--no-open', '--no-auto-exit'], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        RIME_DIR: rimeDir,
        RIME_TOKEN: TOKEN,
        PORT: String(port),
        // 部署相关用例不跑；给一个不存在的鼠须管路径，避免误触发真实部署
        SQUIRREL_BIN: path.join(rimeDir, 'no-squirrel'),
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // 测试进程意外退出时，别把服务留在后台
    const killOnExit = () => { try { child.kill('SIGKILL'); } catch (e) { /* 已退出 */ } };
    process.on('exit', killOnExit);
    child.once('exit', () => process.removeListener('exit', killOnExit));

    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('服务启动超时：\n' + out)); }, 15000);
    child.stdout.on('data', (c) => {
      out += c;
      const m = out.match(/打开：http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve({ child, base: 'http://127.0.0.1:' + m[1], rimeDir });
      }
    });
    child.stderr.on('data', (c) => { out += c; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!out.includes('打开：http')) reject(new Error('服务提前退出（' + code + '）：\n' + out));
    });
  });
}

function stopServer(srv) {
  return new Promise((resolve) => {
    if (!srv || !srv.child || srv.child.exitCode !== null) return resolve();
    srv.child.once('exit', () => resolve());
    srv.child.kill('SIGTERM');
    setTimeout(() => { try { srv.child.kill('SIGKILL'); } catch (e) { /* 已退出 */ } resolve(); }, 5000);
  });
}

/** 简易 HTTP 客户端：默认带 token，返回 { status, json, text } */
async function req(srv, pathname, opts) {
  const o = opts || {};
  const headers = Object.assign({ 'x-token': TOKEN }, o.headers || {});
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(srv.base + pathname, {
    method: o.method || 'GET',
    headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 非 JSON（首页、报错文本） */ }
  return { status: r.status, json, text };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const exists = (dir, f) => fs.existsSync(path.join(dir, f));

module.exports = {
  ROOT, TOKEN, DEFAULT_YAML, SQUIRREL_YAML, CN_DICT_YAML, enDictYaml,
  makeRimeDir, startServer, stopServer, req, sleep, read, exists, freePort,
};
