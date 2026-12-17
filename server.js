#!/usr/bin/env node
'use strict';
/**
 * rime-ice-settings —— 雾凇拼音本地设置工具（服务端）
 *
 * 设计原则：
 *  1. 常规设置只写 *.custom.yaml（补丁），绝不修改雾凇原配置文件。
 *  2. 词库挂载写在 *.dict.yaml 的 import_tables 里，Rime 的 patch 机制对词库文件
 *     无效，因此这一项必须改原文件 —— 改前必备份，并保留所有工具不认识的行。
 *  3. 每次写入前把将被修改的文件备份到 <RIME_DIR>/.backup/<时间戳>/。
 *  4. 只监听 127.0.0.1，且每次启动生成一次性 token，防止本机其他进程误触。
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');

const RIME_DIR = process.env.RIME_DIR || path.join(os.homedir(), 'Library', 'Rime');
const STATE_FILE = path.join(RIME_DIR, '.rime-ice-settings.json');
const BACKUP_DIR = path.join(RIME_DIR, '.backup');
const SQUIRREL = process.env.SQUIRREL_BIN || '/Library/Input Methods/Squirrel.app/Contents/MacOS/Squirrel';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MARK = '# 由 rime-ice-settings 生成，请勿手改（保存设置时会被覆盖）';
const TOKEN = process.env.RIME_TOKEN || crypto.randomBytes(16).toString('hex');
const STATE_VERSION = 1;

// ───────────── 生命周期 ─────────────
// busy > 0 表示正在写配置或部署，这时不允许退出，避免留下写了一半的文件。
const AUTO_EXIT = !process.argv.includes('--no-auto-exit');
// 兜底超时：页面崩溃或浏览器被强杀时收不到关闭通知，靠这个收尾。
// 取 10 分钟是为了避开 Chrome 对后台标签页的定时器节流（最长可到 5 分钟一次）。
const IDLE_MS = Number(process.env.RIME_IDLE_MS) || 600000;
// 页面关闭时会主动通知一次，之后只要 8 秒内没有别的页面活动就退出
const CLOSE_GRACE_MS = 8000;
let busy = 0;
let lastSeen = Date.now();
let closingSeen = false;
let shuttingDown = false;

function waitIdle(ms) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const t = setInterval(() => {
      if (!busy || Date.now() - t0 > ms) {
        clearInterval(t);
        resolve({ idle: !busy, waitedMs: Date.now() - t0 });
      }
    }, 200);
  });
}

function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n  ' + reason + '，服务已停止。');
  setTimeout(() => {
    try { server.close(); } catch (e) { /* 已关闭 */ }
    process.exit(0);
  }, 150);
}

// ───────────────────────────── 静态元数据 ─────────────────────────────

const SCHEMAS = [
  { id: 'rime_ice', name: '雾凇拼音（全拼）' },
  { id: 't9', name: '中文九键' },
  { id: 'double_pinyin', name: '自然码双拼' },
  { id: 'double_pinyin_abc', name: '智能 ABC 双拼' },
  { id: 'double_pinyin_mspy', name: '微软双拼' },
  { id: 'double_pinyin_sogou', name: '搜狗双拼' },
  { id: 'double_pinyin_flypy', name: '小鹤双拼' },
  { id: 'double_pinyin_ziguang', name: '紫光双拼' },
  { id: 'double_pinyin_jiajia', name: '拼音加加双拼' },
];

const SWITCH_KEY_OPTIONS = [
  { v: 'commit_code', label: '上屏原始编码后切英文' },
  { v: 'commit_text', label: '上屏已拼出的词句后切英文' },
  { v: 'clear', label: '清除未上屏内容后切英文' },
  { v: 'inline_ascii', label: '临时英文模式，回车上屏后回中文' },
  { v: 'noop', label: '不切换（屏蔽该键）' },
  { v: 'set_ascii_mode', label: '切到英文模式' },
  { v: 'unset_ascii_mode', label: '切到中文模式' },
];

const COLOR_SCHEMES = [
  'purity_of_form_custom', 'native', 'aqua', 'azure', 'luna',
  'ink', 'lost_temple', 'dark_temple',
];

// squirrel.yaml 里可能出现的颜色键（0xAARRGGBB 或 0xRRGGBB）
const COLOR_KEYS = [
  'back_color', 'border_color', 'text_color', 'hilited_text_color',
  'candidate_text_color', 'hilited_candidate_text_color',
  'candidate_back_color', 'hilited_candidate_back_color',
  'label_color', 'hilited_candidate_label_color',
  'comment_text_color', 'hilited_comment_text_color',
  'preedit_back_color', 'hilited_back_color',
];

/**
 * 从 squirrel.yaml 的 preset_color_schemes 读出每套配色的真实颜色，
 * 这样前端预览和色板用的就是鼠须管实际会渲染的值，而不是近似值。
 */
function parseColorSchemes() {
  const sq = readText(path.join(RIME_DIR, 'squirrel.yaml')) || '';
  const lines = sq.split('\n');
  const start = lines.findIndex((l) => /^preset_color_schemes:\s*$/.test(l));
  if (start < 0) return [];
  const out = [];
  let cur = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[A-Za-z_][\w-]*:/.test(line)) break; // 遇到下一个顶层键就结束
    const head = line.match(/^ {2}([A-Za-z0-9_]+):\s*(.*)$/);
    if (head) {
      cur = { id: head[1], name: head[1], colors: {} };
      out.push(cur);
      continue;
    }
    const kv = line.match(/^ {4}([A-Za-z0-9_]+):\s*(.+?)\s*(?:#.*)?$/);
    if (!kv || !cur) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (/^0x[0-9a-fA-F]+$/.test(val)) {
      if (COLOR_KEYS.includes(key)) cur.colors[key] = val;
    } else if (key === 'name') {
      cur.name = val.replace(/^["']|["']$/g, '');
    }
  }
  return out;
}

// 词库：id 必须与 *.dict.yaml 里 import_tables 的写法完全一致
const CN_DICTS = [
  { id: 'cn_dicts/8105', name: '8105 常用字表', note: '《通用规范汉字表》+ 基本扩充，建议保持启用', locked: true, size: 0 },
  { id: 'cn_dicts/41448', name: '41448 大字表', note: 'Unihan 大字库；启用后生僻字候选会变多，字体需支持', size: 0 },
  { id: 'cn_dicts/base', name: 'base 基础词库', note: '两字词 + 调频，决定日常手感，建议保持启用', locked: true, size: 0 },
  { id: 'cn_dicts/ext', name: 'ext 扩展词库（小）', note: '含多音字注音', size: 0 },
  { id: 'cn_dicts/tencent', name: 'tencent 扩展词库（大）', note: '腾讯词向量百万词条，部署明显变慢、内存占用更高', size: 0 },
  { id: 'cn_dicts/others', name: 'others 杂项词库', note: '', size: 0 },
];

const EN_DICTS = [
  { id: 'en_dicts/en_ext', name: 'en_ext 英文补充', note: '缩写与互联网词汇，权重需排在 en 之上', size: 0 },
  { id: 'en_dicts/en', name: 'en 英文主词库', note: '约 2 万常见单词', size: 0 },
];

const DICT_FILES = {
  cn: { file: 'rime_ice.dict.yaml', known: CN_DICTS },
  en: { file: 'melt_eng.dict.yaml', known: EN_DICTS },
};

// 模糊音：规则文本逐字取自 rime_ice.schema.yaml 中被注释的官方写法
const FUZZY_RULES = [
  { group: '声母', id: 'zcs_a', label: 'zh/ch/sh → z/c/s', rule: 'derive/^([zcs])h/$1/' },
  { group: '声母', id: 'zcs_b', label: 'z/c/s → zh/ch/sh', rule: 'derive/^([zcs])([^h])/$1h$2/' },
  { group: '声母', id: 'l2n', label: 'l → n', rule: 'derive/^l/n/' },
  { group: '声母', id: 'n2l', label: 'n → l', rule: 'derive/^n/l/' },
  { group: '声母', id: 'f2h', label: 'f → h', rule: 'derive/^f/h/' },
  { group: '声母', id: 'h2f', label: 'h → f', rule: 'derive/^h/f/' },
  { group: '声母', id: 'l2r', label: 'l → r', rule: 'derive/^l/r/' },
  { group: '声母', id: 'r2l', label: 'r → l', rule: 'derive/^r/l/' },
  { group: '声母', id: 'g2k', label: 'g → k', rule: 'derive/^g/k/' },
  { group: '声母', id: 'k2g', label: 'k → g', rule: 'derive/^k/g/' },
  { group: '韵母', id: 'ang2an', label: 'ang → an', rule: 'derive/ang$/an/' },
  { group: '韵母', id: 'an2ang', label: 'an → ang', rule: 'derive/an$/ang/' },
  { group: '韵母', id: 'eng2en', label: 'eng → en', rule: 'derive/eng$/en/' },
  { group: '韵母', id: 'en2eng', label: 'en → eng', rule: 'derive/en$/eng/' },
  { group: '韵母', id: 'in2ing', label: 'in → ing', rule: 'derive/in$/ing/' },
  { group: '韵母', id: 'ing2in', label: 'ing → in', rule: 'derive/ing$/in/' },
  { group: '韵母', id: 'ian2iang', label: 'ian → iang', rule: 'derive/ian$/iang/' },
  { group: '韵母', id: 'iang2ian', label: 'iang → ian', rule: 'derive/iang$/ian/' },
  { group: '韵母', id: 'uan2uang', label: 'uan → uang', rule: 'derive/uan$/uang/' },
  { group: '韵母', id: 'uang2uan', label: 'uang → uan', rule: 'derive/uang$/uan/' },
  { group: '韵母', id: 'ai2an', label: 'ai → an', rule: 'derive/ai$/an/' },
  { group: '韵母', id: 'an2ai', label: 'an → ai', rule: 'derive/an$/ai/' },
  { group: '韵母', id: 'ong2un', label: 'ong → un', rule: 'derive/ong$/un/' },
  { group: '韵母', id: 'un2ong', label: 'un → ong', rule: 'derive/un$/ong/' },
  { group: '韵母', id: 'ong2on', label: 'ong → on', rule: 'derive/ong$/on/' },
  { group: '韵母', id: 'iong2un', label: 'iong → un', rule: 'derive/iong$/un/' },
  { group: '韵母', id: 'un2iong', label: 'un → iong', rule: 'derive/un$/iong/' },
  { group: '韵母', id: 'ong2eng', label: 'ong → eng', rule: 'derive/ong$/eng/' },
  { group: '韵母', id: 'eng2ong', label: 'eng → ong', rule: 'derive/eng$/ong/' },
  { group: '音节', id: 'fei2hui', label: 'fei → hui', rule: 'derive/^fei$/hui/' },
  { group: '音节', id: 'hui2fei', label: 'hui → fei', rule: 'derive/^hui$/fei/' },
  { group: '音节', id: 'hu2fu', label: 'hu → fu', rule: 'derive/^hu$/fu/' },
  { group: '音节', id: 'fu2hu', label: 'fu → hu', rule: 'derive/^fu$/hu/' },
  { group: '音节', id: 'wang2huang', label: 'wang → huang', rule: 'derive/^wang$/huang/' },
  { group: '音节', id: 'huang2wang', label: 'huang → wang', rule: 'derive/^huang$/wang/' },
];

// ───────────────────────────── 小工具 ─────────────────────────────

function readText(f) {
  try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; }
}
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function exists(f) { try { fs.accessSync(f); return true; } catch (e) { return false; } }

/** 从形如 `  key: value` 的块里取标量 */
function pickScalar(text, key, indent) {
  if (!text) return null;
  const re = new RegExp('^' + ' '.repeat(indent) + key + ':\\s*(.+?)\\s*(#.*)?$', 'm');
  const m = text.match(re);
  if (!m) return null;
  let v = m[1].trim();
  if (/^(true|false)$/.test(v)) return v === 'true';
  if (/^-?\d+$/.test(v)) return Number(v);
  if (/^'(.*)'$/.test(v) || /^"(.*)"$/.test(v)) return v.slice(1, -1);
  return v;
}

/** 取顶层块（从 `key:` 到下一个顶层键之前） */
function topBlock(text, key) {
  if (!text) return '';
  const lines = text.split('\n');
  const start = lines.findIndex((l) => new RegExp('^' + key + ':\\s*$').test(l));
  if (start < 0) return '';
  let end = start + 1;
  while (end < lines.length && !/^[A-Za-z_][\w-]*:/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}

function parseImportTables(text) {
  if (!text) return { active: [], lines: [] };
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^import_tables:\s*$/.test(l));
  if (start < 0) return { active: [], lines: [] };
  let end = start + 1;
  while (end < lines.length && (/^\s/.test(lines[end]) || lines[end].trim() === '')) end++;
  const block = lines.slice(start + 1, end);
  const active = [];
  for (const l of block) {
    const m = l.match(/^\s*-\s*(\S+)/);
    if (m) active.push(m[1]);
  }
  return { active, lines: block };
}

/**
 * 重写 import_tables。
 * entries: [{ id, comment }]，按顺序写入，顺序即优先级
 * managedIds: 由工具接管的 id（内置词库 + 自定义词库），它们原来的行一律重写，
 *             这样「停用」才能真正把一行摘掉；其余行（注释等）原样保留在后面。
 */
function rewriteImportTables(text, entries, managedIds) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^import_tables:\s*$/.test(l));
  if (start < 0) throw new Error('未找到 import_tables 块');
  let end = start + 1;
  while (end < lines.length && (/^\s/.test(lines[end]) || lines[end].trim() === '')) end++;

  const managed = new Set(managedIds);
  const preserved = [];
  for (const l of lines.slice(start + 1, end)) {
    const m = l.match(/^\s*(#\s*)?-\s*(\S+)/);
    if (m && managed.has(m[2])) continue; // 接管项由工具重排
    if (l.trim() === '') continue;
    preserved.push(l);
  }

  const out = ['import_tables:'];
  for (const e of entries) out.push('  - ' + e.id + (e.comment || ''));
  if (preserved.length) out.push(...preserved);
  return lines.slice(0, start).concat(out, lines.slice(end)).join('\n');
}
const KNOWN_ALL = CN_DICTS.concat(EN_DICTS);

// ───────────────────────────── 自定义词库 ─────────────────────────────
//
// 自定义词库放在 <RIME_DIR>/imported/<目录>/ 下，catalog 记在 state.customDicts。
// 「是否启用」以 import_tables 里有没有这一行为准 —— 文件是唯一事实来源，
// 这样用户手动改过 import_tables 之后页面不会显示一个假状态。

const IMPORT_ROOT = 'imported';
const MAX_UPLOAD_CHARS = 96 * 1024 * 1024;
const MAX_ZIP_FILES = 5000;
const MAX_ZIP_BYTES = 400 * 1024 * 1024;

function slugify(name, fallback) {
  let s = String(name || '').trim().replace(/\.(dict\.yaml|yaml|txt|tsv|zip)$/i, '');
  s = s.replace(/[^\w.\-一-龥]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
  if (!s || s.includes('..')) s = fallback || 'dict';
  return s;
}

function uniqueImportDir(base) {
  let name = base, i = 2;
  while (exists(path.join(RIME_DIR, IMPORT_ROOT, name))) { name = base + '-' + i; i++; }
  return name;
}

function activeTables(k) {
  const t = readText(path.join(RIME_DIR, DICT_FILES[k].file));
  return new Set(parseImportTables(t).active);
}

function validCatalogEntry(c) {
  return c && typeof c === 'object' && typeof c.path === 'string' && /^[A-Za-z0-9_.\-/一-龥]+$/.test(c.path) &&
    !c.path.includes('..') && (c.target === 'cn' || c.target === 'en');
}

/** 把文件里存在、但目录里没有的未知挂载认领进来（用户手动加的词库） */
function reconcileCustomDicts(state) {
  const catalog = (Array.isArray(state.customDicts) ? state.customDicts : []).filter(validCatalogEntry)
    .map((c) => ({
      path: c.path,
      target: c.target,
      name: String(c.name || path.basename(c.path)),
      source: c.source || 'manual',
      addedAt: c.addedAt || null,
    }));
  const known = new Set(KNOWN_ALL.map((d) => d.id));
  for (const k of Object.keys(DICT_FILES)) {
    for (const id of activeTables(k)) {
      if (known.has(id)) continue;
      if (catalog.some((c) => c.path === id && c.target === k)) continue;
      catalog.push({ path: id, target: k, name: path.basename(id), source: 'manual', addedAt: null });
    }
  }
  state.customDicts = catalog;
  return state;
}

/** 某个目标词库文件里，工具接管的所有 id */
function managedIds(k, state) {
  return new Set([
    ...DICT_FILES[k].known.map((d) => d.id),
    ...state.customDicts.filter((c) => c.target === k).map((c) => c.path),
  ]);
}

/** 按「内置（state.dicts）→ 自定义（目录顺序）」算出应写入的 entries */
function dictEntries(k, state, activeSet) {
  const active = activeSet || activeTables(k);
  const entries = [];
  for (const id of state.dicts[k] || []) {
    const meta = DICT_FILES[k].known.find((d) => d.id === id);
    entries.push({ id, comment: meta && meta.note ? '  # ' + meta.name : '' });
  }
  for (const c of state.customDicts.filter((x) => x.target === k)) {
    if (!active.has(c.path)) continue;
    entries.push({ id: c.path, comment: '  # 自定义：' + c.name });
  }
  return entries;
}

/** 解析 txt 词表：词条<Tab>编码[<Tab>权重]，也兼容空格分隔 */
function parseTxtEntries(text) {
  const entries = [];
  let noCode = 0, bad = 0;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    if (/^(---|\.\.\.)\s*$/.test(raw.trim())) continue; // 容忍用户连 yaml 头一起贴进来
    let word, code, weight = '';
    if (raw.includes('\t')) {
      const parts = raw.split('\t').map((s) => s.trim());
      word = parts[0]; code = parts[1]; weight = parts[2] || '';
    } else {
      const toks = raw.trim().split(/\s+/);
      if (toks.length >= 3 && /^-?\d+$/.test(toks[toks.length - 1])) weight = toks.pop();
      word = toks.shift();
      code = toks.join(' ');
    }
    if (!word) { bad++; continue; }
    if (!code) { noCode++; continue; }
    if (weight && !/^-?\d+$/.test(weight)) { bad++; continue; }
    entries.push(word + '\t' + code + (weight ? '\t' + weight : ''));
  }
  return { entries, noCode, bad };
}

function buildDictYaml(name, entries) {
  const hasWeight = entries.some((e) => e.split('\t').length >= 3);
  const L = ['# Rime dictionary', '# encoding: utf-8', '', '---', 'name: ' + name,
    'version: "' + new Date().toISOString().slice(0, 10) + '"'];
  if (hasWeight) L.push('sort: by_weight');
  L.push('...', '');
  return L.join('\n') + '\n' + entries.join('\n') + '\n';
}

function parseDictHeader(text) {
  const head = String(text).split(/^\.\.\.\s*$/m)[0] || '';
  const m = head.match(/^name:\s*(.+?)\s*(?:#.*)?$/m);
  return {
    name: m ? m[1].replace(/^["']|["']$/g, '').trim() : null,
    hasImportTables: /^import_tables:\s*$/m.test(head),
  };
}

function persistState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify({ version: STATE_VERSION, savedAt: new Date().toISOString(), state }, null, 2));
}

/**
 * 在内存里读 zip（只用 central directory，不落临时文件）。
 * 只支持 stored / deflate，跳过目录、符号链接和路径穿越的条目。
 */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff) throw new Error('暂不支持 zip64 格式的压缩包');

  const out = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const extAttr = buf.readUInt32LE(p + 38);
    const lho = buf.readUInt32LE(p + 42);
    const nameBuf = buf.subarray(p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;

    if (flags & 1) throw new Error('压缩包已加密，无法导入');
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) {
      throw new Error('暂不支持 zip64 格式的压缩包');
    }
    let name;
    if (flags & 0x800) name = nameBuf.toString('utf8');
    else {
      // 国内打包工具常用 GBK 存文件名
      try { name = new TextDecoder('gbk').decode(nameBuf); } catch (e) { name = nameBuf.toString('utf8'); }
    }
    if (name.endsWith('/')) continue;
    if (name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) continue;
    if (name.startsWith('/') || name.split('/').includes('..')) continue; // 路径穿越
    const mode = (extAttr >>> 16) & 0xffff;
    if ((mode & 0xf000) === 0xa000) continue; // 符号链接

    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) continue;
    const dataStart = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(dataStart, dataStart + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ZIP_BYTES });
    else throw new Error('压缩包使用了不支持的压缩方式（method ' + method + '）');
    out.push({ name, data });
  }
  return out;
}

/**
 * 导入词库：文件放进 imported/<目录>/，登记到目录并挂载到目标词库文件。
 * 支持 txt/tsv 词表、.dict.yaml、zip 压缩包，以及直接粘贴文本。
 */
function importDict(body) {
  const target = body.target === 'en' ? 'en' : 'cn';
  const cfg = DICT_FILES[target];
  const warnings = [];
  const kind = body.kind === 'paste' ? 'paste' : 'file';
  let filename = String(body.filename || '').trim();
  let buf;
  if (kind === 'paste') {
    const text = String(body.text || '');
    if (!text.trim()) throw new Error('粘贴的内容是空的');
    buf = Buffer.from(text, 'utf8');
    if (!filename) filename = 'pasted.txt';
  } else {
    if (!body.data) throw new Error('缺少文件内容');
    buf = Buffer.from(String(body.data), 'base64');
    if (!buf.length) throw new Error('文件是空的');
  }

  const ext = path.extname(filename).toLowerCase();
  const files = [];  // { rel, buf }
  const mounts = []; // { path, name, source, entries }
  let dir;

  if (kind === 'paste' || ext === '.txt' || ext === '.tsv') {
    const parsed = parseTxtEntries(buf.toString('utf8'));
    if (!parsed.entries.length) {
      throw new Error('没有解析出任何词条。请确认每行是「词条<Tab>编码」，例如：你好\tni hao');
    }
    if (parsed.noCode) warnings.push('有 ' + parsed.noCode + ' 行只有词条、没有编码，已跳过');
    if (parsed.bad) warnings.push('有 ' + parsed.bad + ' 行格式无法识别，已跳过');
    const base = slugify(body.name || filename, 'pasted');
    dir = uniqueImportDir(base);
    files.push({ rel: base + '.dict.yaml', buf: Buffer.from(buildDictYaml(base, parsed.entries), 'utf8') });
    mounts.push({
      path: IMPORT_ROOT + '/' + dir + '/' + base,
      name: base,
      source: kind === 'paste' ? 'paste' : 'txt',
      entries: parsed.entries.length,
    });
  } else if (ext === '.yaml' || ext === '.yml') {
    const text = buf.toString('utf8');
    const head = parseDictHeader(text);
    if (!head.name) throw new Error('这不是 Rime 词库文件：缺少 name 字段');
    if (!/^\.\.\.\s*$/m.test(text)) throw new Error('这不是 Rime 词库文件：缺少 ... 分隔线和词条正文');
    const base = slugify(head.name, 'dict');
    dir = uniqueImportDir(base);
    files.push({ rel: base + '.dict.yaml', buf });
    mounts.push({ path: IMPORT_ROOT + '/' + dir + '/' + base, name: head.name, source: 'yaml', entries: null });
    if (head.hasImportTables) {
      warnings.push('这个词库引用了其他词库（import_tables），被引用的文件不在本次导入里，部署时可能报错');
    }
  } else if (ext === '.zip') {
    const entries = readZip(buf);
    if (!entries.length) throw new Error('压缩包里没有可用的文件');
    if (entries.length > MAX_ZIP_FILES) {
      throw new Error('压缩包里文件太多（' + entries.length + ' 个），超过上限 ' + MAX_ZIP_FILES);
    }
    const total = entries.reduce((s, e) => s + e.data.length, 0);
    if (total > MAX_ZIP_BYTES) {
      throw new Error('解压后体积过大（' + Math.round(total / 1048576) + ' MB），超过上限 ' + Math.round(MAX_ZIP_BYTES / 1048576) + ' MB');
    }
    dir = uniqueImportDir(slugify(body.name || filename, 'zip'));
    for (const e of entries) files.push({ rel: e.name, buf: e.data });
    const dicts = files.filter((f) => /\.dict\.yaml$/i.test(f.rel));
    if (!dicts.length) throw new Error('压缩包里没有找到 .dict.yaml 词库文件');
    const seen = new Set();
    for (const f of dicts) {
      const head = parseDictHeader(f.buf.toString('utf8'));
      const relNoExt = f.rel.replace(/\.dict\.yaml$/i, '');
      const mountPath = IMPORT_ROOT + '/' + dir + '/' + relNoExt;
      if (seen.has(mountPath)) continue;
      seen.add(mountPath);
      mounts.push({
        path: mountPath,
        name: head.name || path.basename(relNoExt),
        source: 'zip',
        entries: null,
      });
      if (head.hasImportTables) {
        warnings.push('「' + (head.name || relNoExt) + '」引用了其他词库（import_tables），路径按配置目录根解析，缺失时部署会报错');
      }
    }
  } else {
    throw new Error('不支持的文件类型：' + (ext || '（无扩展名）') + '。支持 .txt / .tsv / .dict.yaml / .zip');
  }

  // 先落盘，再改 import_tables —— 中途失败不会留下半改的挂载配置
  const dirAbs = path.join(RIME_DIR, IMPORT_ROOT, dir);
  fs.mkdirSync(dirAbs, { recursive: true });
  for (const f of files) {
    const dst = path.join(dirAbs, f.rel);
    if (!dst.startsWith(dirAbs + path.sep)) continue; // 再确认一次没跳出目标目录
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (exists(dst)) throw new Error('目标文件已存在：' + f.rel);
    fs.writeFileSync(dst, f.buf);
  }

  const { state } = loadState();
  const backup = makeBackup([cfg.file, '.rime-ice-settings.json'], 'dict-import');
  const now = new Date().toISOString();
  for (const m of mounts) {
    state.customDicts.push({ path: m.path, target, name: m.name, source: m.source, addedAt: now });
  }
  const p = path.join(RIME_DIR, cfg.file);
  const text = readText(p);
  if (text === null) throw new Error('找不到 ' + cfg.file);
  const active = activeTables(target);
  for (const m of mounts) active.add(m.path);
  const next = rewriteImportTables(text, dictEntries(target, state, active), managedIds(target, state));
  if (next !== text) fs.writeFileSync(p, next);
  persistState(state);

  const added = mounts.map((m) => {
    const abs = path.join(RIME_DIR, m.path + '.dict.yaml');
    let size = 0;
    try { size = fs.statSync(abs).size; } catch (e) {}
    return { path: m.path, name: m.name, target, source: m.source, entries: m.entries, size };
  });
  return { added, warnings, backup };
}

/** 给页面的自定义词库列表：带启用状态、文件是否存在和体积 */
function customDictMeta(state) {
  const active = { cn: activeTables('cn'), en: activeTables('en') };
  return state.customDicts.map((c) => {
    const abs = path.join(RIME_DIR, c.path + '.dict.yaml');
    let size = 0, fileExists = false;
    try { size = fs.statSync(abs).size; fileExists = true; } catch (e) {}
    return {
      path: c.path, target: c.target, name: c.name, source: c.source, addedAt: c.addedAt,
      enabled: active[c.target].has(c.path), exists: fileExists, size,
    };
  });
}

// ───────────────────────────── 默认值推断 ─────────────────────────────

function inferDefaults() {
  const def = readText(path.join(RIME_DIR, 'default.yaml')) || '';
  const sq = readText(path.join(RIME_DIR, 'squirrel.yaml')) || '';
  const styleBlock = topBlock(sq, 'style');

  const asciiBlock = topBlock(def, 'ascii_composer');
  const sk = {};
  for (const k of ['Caps_Lock', 'Shift_L', 'Shift_R', 'Control_L', 'Control_R']) {
    const v = pickScalar(asciiBlock, k, 4);
    if (v !== null) sk[k] = v;
  }

  const schemaIds = [];
  for (const l of topBlock(def, 'schema_list').split('\n')) {
    const m = l.match(/^\s*-\s*schema:\s*(\S+)/);
    if (m) schemaIds.push(m[1]);
  }

  const dicts = {};
  for (const [k, cfg] of Object.entries(DICT_FILES)) {
    const t = readText(path.join(RIME_DIR, cfg.file));
    dicts[k] = parseImportTables(t).active;
  }

  return {
    menu: { page_size: pickScalar(def, 'page_size', 2) || 5 },
    paging: { comma_period: false },
    ascii: Object.assign(
      { good_old_caps_lock: pickScalar(asciiBlock, 'good_old_caps_lock', 2) !== false },
      sk
    ),
    schemas: (schemaIds.length ? schemaIds : SCHEMAS.map((s) => s.id)),
    fuzzy: [],
    dicts,
    customDicts: [],
    grammar: readGrammarFromCustom(),
    style: {
      candidate_list_layout: pickScalar(styleBlock, 'candidate_list_layout', 2) || 'stacked',
      text_orientation: pickScalar(styleBlock, 'text_orientation', 2) || 'horizontal',
      inline_candidate: pickScalar(styleBlock, 'inline_candidate', 2) === true,
      font_face: pickScalar(styleBlock, 'font_face', 2) || 'Avenir',
      font_point: pickScalar(styleBlock, 'font_point', 2) || 16,
      color_scheme: pickScalar(styleBlock, 'color_scheme', 2) || 'purity_of_form_custom',
      color_scheme_dark: pickScalar(styleBlock, 'color_scheme_dark', 2) || 'purity_of_form_custom',
    },
  };
}

function normalizeState(s, defaults) {
  const out = JSON.parse(JSON.stringify(defaults));
  if (!s || typeof s !== 'object') return out;
  const merge = (dst, src) => {
    for (const k of Object.keys(src || {})) {
      if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && dst[k] && typeof dst[k] === 'object') {
        merge(dst[k], src[k]);
      } else if (src[k] !== undefined) {
        dst[k] = src[k];
      }
    }
  };
  merge(out, s);
  // 强约束：锁定词库必须启用
  for (const k of Object.keys(DICT_FILES)) {
    const locked = DICT_FILES[k].known.filter((d) => d.locked).map((d) => d.id);
    const cur = out.dicts[k] || [];
    out.dicts[k] = DICT_FILES[k].known.map((d) => d.id).filter((id) => locked.includes(id) || cur.includes(id));
  }
  out.fuzzy = (out.fuzzy || []).filter((id) => FUZZY_RULES.some((r) => r.id === id));
  out.grammar = normalizeGrammar(out.grammar);
  // 自定义词库目录：只做结构校验，是否启用以 import_tables 实际内容为准
  out.customDicts = (Array.isArray(out.customDicts) ? out.customDicts : []).filter(validCatalogEntry);
  return out;
}

function loadState() {
  const defaults = inferDefaults();
  const raw = readText(STATE_FILE);
  let saved = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      saved = parsed && parsed.state ? parsed.state : parsed;
    } catch (e) { saved = null; }
  }
  const state = reconcileCustomDicts(normalizeState(saved, defaults));
  return { defaults, state, hasSaved: !!saved };
}

// ───────────────────────────── YAML 生成 ─────────────────────────────

function q(v) {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return /^[\w.\-/]+$/.test(v) ? v : "'" + String(v).replace(/'/g, "''") + "'";
}

function genDefaultCustom(st) {
  const L = [MARK, 'patch:'];
  L.push('  menu/page_size: ' + Number(st.menu.page_size));
  L.push('  ascii_composer/good_old_caps_lock: ' + (st.ascii.good_old_caps_lock ? 'true' : 'false'));
  for (const k of ['Caps_Lock', 'Shift_L', 'Shift_R', 'Control_L', 'Control_R']) {
    if (st.ascii[k]) L.push('  ascii_composer/switch_key/' + k + ': ' + st.ascii[k]);
  }
  if (st.paging.comma_period) {
    L.push('  key_binder/bindings/+:');
    L.push('    - { when: has_menu, accept: comma, send: Page_Up }');
    L.push('    - { when: has_menu, accept: period, send: Page_Down }');
  }
  L.push('  schema_list:');
  for (const id of st.schemas) L.push('    - schema: ' + id);
  return L.join('\n') + '\n';
}

// ───────────────────────────── 语法模型（万象） ─────────────────────────────
//
// 语法模型由 librime-octagram 提供，配置写在 rime_ice.custom.yaml 的 patch 里。
// 这些键由本工具接管：启用时整段写出，停用时整段不写。

const GRAMMAR_DEFAULTS = {
  enabled: false,
  language: 'wanxiang-lts-zh-hans',
  collocation_max_length: 8,
  collocation_min_length: 2,
  collocation_penalty: -16,
  non_collocation_penalty: -8,
  weak_collocation_penalty: -100,
  rear_penalty: -20,
  contextual_suggestions: true,
  max_homophones: 7,
  max_homographs: 7,
};

const GRAMMAR_KEYS = [
  'grammar/language',
  'grammar/collocation_max_length',
  'grammar/collocation_min_length',
  'grammar/collocation_penalty',
  'grammar/non_collocation_penalty',
  'grammar/weak_collocation_penalty',
  'grammar/rear_penalty',
  'translator/contextual_suggestions',
  'translator/max_homophones',
  'translator/max_homographs',
];

const GRAMMAR_NUM_RANGES = {
  collocation_max_length: [1, 20],
  collocation_min_length: [1, 20],
  collocation_penalty: [-1000, 0],
  non_collocation_penalty: [-1000, 0],
  weak_collocation_penalty: [-1000, 0],
  rear_penalty: [-1000, 0],
  max_homophones: [0, 50],
  max_homographs: [0, 50],
};

/** RIME_DIR 下的 *.gram 模型文件（名字即 grammar/language 的取值） */
function grammarModels() {
  let names = [];
  try { names = fs.readdirSync(RIME_DIR).filter((f) => /\.gram$/.test(f)); } catch (e) { names = []; }
  return names.sort().map((f) => {
    let size = 0;
    try { size = fs.statSync(path.join(RIME_DIR, f)).size; } catch (e) {}
    return { name: f.replace(/\.gram$/, ''), file: f, size };
  });
}

/** 鼠须管是否自带 librime-octagram 插件 */
function octagramAvailable() {
  const contents = path.dirname(path.dirname(SQUIRREL));
  return exists(path.join(contents, 'Frameworks', 'rime-plugins', 'librime-octagram.dylib'));
}

/** 从 patch 文本里取一个标量，键可以带引号 */
function patchScalar(text, key) {
  if (!text) return null;
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('^ {2}"?' + esc + '"?:[ \\t]*(.+?)[ \\t]*$', 'm');
  const m = text.match(re);
  if (!m) return null;
  const v = m[1].replace(/[ \t]+#.*$/, '').trim();
  if (v === '') return null;
  if (/^(true|false)$/.test(v)) return v === 'true';
  if (/^-?\d+$/.test(v)) return Number(v);
  return v.replace(/^['"]|['"]$/g, '');
}

/** 读现有 rime_ice.custom.yaml，还原语法模型设置（没配就是关闭） */
function readGrammarFromCustom() {
  const g = Object.assign({}, GRAMMAR_DEFAULTS);
  const text = readText(path.join(RIME_DIR, 'rime_ice.custom.yaml'));
  const lang = patchScalar(text, 'grammar/language');
  if (typeof lang !== 'string' || !lang) return g;
  g.enabled = true;
  g.language = lang;
  for (const k of Object.keys(GRAMMAR_NUM_RANGES)) {
    const v = patchScalar(text, 'grammar/' + k);
    if (typeof v === 'number') g[k] = v;
  }
  for (const k of ['max_homophones', 'max_homographs']) {
    const v = patchScalar(text, 'translator/' + k);
    if (typeof v === 'number') g[k] = v;
  }
  const cs = patchScalar(text, 'translator/contextual_suggestions');
  if (typeof cs === 'boolean') g.contextual_suggestions = cs;
  return normalizeGrammar(g);
}

function normalizeGrammar(g) {
  const out = Object.assign({}, GRAMMAR_DEFAULTS, g && typeof g === 'object' ? g : {});
  out.enabled = out.enabled === true;
  if (typeof out.language !== 'string' || !/^[\w.-]+$/.test(out.language)) out.language = GRAMMAR_DEFAULTS.language;
  for (const [k, [lo, hi]] of Object.entries(GRAMMAR_NUM_RANGES)) {
    let v = Number(out[k]);
    if (!Number.isFinite(v)) v = GRAMMAR_DEFAULTS[k];
    out[k] = Math.min(hi, Math.max(lo, Math.round(v)));
  }
  // 最小长度不能大于最大长度，否则 octagram 的搭配判断区间为空，行为不可预期
  if (out.collocation_min_length > out.collocation_max_length) {
    out.collocation_min_length = out.collocation_max_length;
  }
  out.contextual_suggestions = out.contextual_suggestions !== false;
  return out;
}

// rime_ice.custom.yaml 里由本工具接管的顶层 patch 键。
// 其余顶层键（用户手写的其他补丁）在保存时原样保留，不被覆盖。
const RIME_ICE_MANAGED_KEYS = ['speller/algebra/+'].concat(GRAMMAR_KEYS);

/** 读出 rime_ice.custom.yaml 里不属于本工具的 patch 顶层键（含缩进子行与紧邻注释） */
function foreignRimeIceBlocks() {
  const text = readText(path.join(RIME_DIR, 'rime_ice.custom.yaml'));
  if (!text) return [];
  const blocks = [];
  let cur = null;
  let pending = [];
  let inPatch = false;
  for (const line of text.split('\n')) {
    if (/^patch:\s*$/.test(line)) { inPatch = true; continue; }
    if (!inPatch) continue;
    if (/^\S/.test(line)) { inPatch = false; cur = null; pending = []; continue; }
    const m = /^ {2}("(?:[^"]+)"|[^:\s][^:]*):/.exec(line);
    if (m) {
      const key = m[1].replace(/^"|"$/g, '');
      cur = { key, lines: pending.concat([line]) };
      blocks.push(cur);
      pending = [];
    } else if (line.trim().startsWith('#')) {
      pending.push(line); // 注释先攒着：它可能属于下一个键
    } else if (line.trim() === '') {
      pending = [];
    } else if (cur) {
      if (pending.length) { cur.lines.push(...pending); pending = []; }
      cur.lines.push(line);
    } else {
      pending.push(line);
    }
  }
  return blocks
    .filter((b) => !RIME_ICE_MANAGED_KEYS.includes(b.key))
    .map((b) => b.lines);
}

function grammarLines(g) {
  if (!g.enabled) return [];
  const v = (k) => Number(g[k]);
  return [
    '  # 语法模型（万象），由 rime-ice-settings 管理',
    '  "grammar/language": ' + g.language,
    '  "grammar/collocation_max_length": ' + v('collocation_max_length'),
    '  "grammar/collocation_min_length": ' + v('collocation_min_length'),
    '  "grammar/collocation_penalty": ' + v('collocation_penalty'),
    '  "grammar/non_collocation_penalty": ' + v('non_collocation_penalty'),
    '  "grammar/weak_collocation_penalty": ' + v('weak_collocation_penalty'),
    '  "grammar/rear_penalty": ' + v('rear_penalty'),
    '  "translator/contextual_suggestions": ' + (g.contextual_suggestions ? 'true' : 'false'),
    '  "translator/max_homophones": ' + v('max_homophones'),
    '  "translator/max_homographs": ' + v('max_homographs'),
  ];
}

function genRimeIceCustom(st, foreign) {
  const L = [MARK, 'patch:'];
  const rules = FUZZY_RULES.filter((r) => st.fuzzy.includes(r.id));
  if (rules.length) {
    L.push('  speller/algebra/+:');
    for (const r of rules) L.push('    - ' + r.rule);
  }
  for (const l of grammarLines(normalizeGrammar(st.grammar))) L.push(l);
  for (const blk of (foreign || [])) for (const l of blk) L.push(l);
  return L.join('\n') + '\n';
}

function genSquirrelCustom(st) {
  const L = [MARK, 'patch:'];
  L.push('  style/candidate_list_layout: ' + st.style.candidate_list_layout);
  L.push('  style/text_orientation: ' + st.style.text_orientation);
  L.push('  style/inline_candidate: ' + (st.style.inline_candidate ? 'true' : 'false'));
  L.push('  style/font_face: ' + q(st.style.font_face));
  L.push('  style/font_point: ' + Number(st.style.font_point));
  L.push('  style/color_scheme: ' + st.style.color_scheme);
  L.push('  style/color_scheme_dark: ' + st.style.color_scheme_dark);
  return L.join('\n') + '\n';
}

// ───────────────────────────── 写入 / 备份 ─────────────────────────────

const MANAGED = ['default.custom.yaml', 'rime_ice.custom.yaml', 'squirrel.custom.yaml'];

function ownership() {
  const res = {};
  for (const f of MANAGED) {
    const t = readText(path.join(RIME_DIR, f));
    res[f] = { exists: t !== null, owned: t !== null && t.split('\n')[0].includes('rime-ice-settings') };
  }
  return res;
}

// 备份最多保留 MAX_BACKUPS 份，超出时自动删掉最旧的，保证磁盘占用不随使用次数增长。
const MAX_BACKUPS = 10;

function backupDirs() {
  if (!exists(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter((d) => exists(path.join(BACKUP_DIR, d, 'manifest.json')))
    .sort(); // 时间戳目录名，字典序即时间序
}

function pruneBackups() {
  const dirs = backupDirs();
  const dropped = [];
  for (const d of dirs.slice(0, Math.max(0, dirs.length - MAX_BACKUPS))) {
    fs.rmSync(path.join(BACKUP_DIR, d), { recursive: true, force: true });
    dropped.push(d);
  }
  return dropped;
}

function makeBackup(files, trigger = 'apply') {
  const id = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(BACKUP_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { id, createdAt: new Date().toISOString(), trigger, files: [] };
  let bytes = 0;
  for (const f of files) {
    const src = path.join(RIME_DIR, f);
    if (!exists(src)) { manifest.files.push({ file: f, existed: false }); continue; }
    const buf = fs.readFileSync(src);
    fs.writeFileSync(path.join(dir, f), buf);
    manifest.files.push({ file: f, existed: true, size: buf.length, sha256: sha256(buf) });
    bytes += buf.length;
  }
  manifest.bytes = bytes;
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  manifest.pruned = pruneBackups();
  return manifest;
}

function listBackups() {
  return backupDirs()
    .reverse() // 最新的在前
    .map((d) => {
      try { return JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, d, 'manifest.json'), 'utf8')); }
      catch (e) { return null; }
    })
    .filter(Boolean);
}

// 备份里的内容预览：只读、只取开头一小段，避免把几十 MB 的词库文件整个读进内存
const PREVIEW_MAX_BYTES = 64 * 1024;

function backupFilePreview(id, file) {
  if (!/^[\w.-]+$/.test(String(id || ''))) throw new Error('备份 id 非法');
  if (!/^[\w.-]+$/.test(String(file || '')) || String(file).includes('..')) throw new Error('文件名非法');
  const dir = path.join(BACKUP_DIR, id);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const entry = (manifest.files || []).find((f) => f.file === file);
  if (!entry) throw new Error('这份备份里没有 ' + file);
  if (!entry.existed) return { file, existed: false };
  const src = path.join(dir, file);
  if (!exists(src)) throw new Error('备份不完整，缺少 ' + file);
  const size = fs.statSync(src).size;
  const len = Math.min(size, PREVIEW_MAX_BYTES);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(src, 'r');
  try { fs.readSync(fd, buf, 0, len, 0); } finally { fs.closeSync(fd); }
  let text = buf.toString('utf8');
  // 截断处可能落在多字节字符中间，丢掉末尾的不完整字节
  if (len < size) text = text.replace(/\uFFFD+$/, '');
  return { file, existed: true, size, sha256: entry.sha256 || '', truncated: len < size, text };
}

function restoreBackup(id) {
  if (!/^[\w.-]+$/.test(id)) throw new Error('备份 id 非法');
  const dir = path.join(BACKUP_DIR, id);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  // 回滚前逐个校验，备份被改动或损坏时拒绝写入，避免用一份不可信的快照覆盖当前配置
  for (const f of manifest.files) {
    if (!f.existed) continue;
    const src = path.join(dir, f.file);
    if (!exists(src)) throw new Error('备份不完整，缺少 ' + f.file);
    if (f.sha256 && sha256(fs.readFileSync(src)) !== f.sha256) throw new Error('备份已损坏：' + f.file);
  }
  for (const f of manifest.files) {
    const dst = path.join(RIME_DIR, f.file);
    if (f.existed) fs.copyFileSync(path.join(dir, f.file), dst);
    else if (exists(dst)) fs.unlinkSync(dst);
  }
  return manifest;
}

function applyState(st) {
  const { defaults } = loadState();
  const state = normalizeState(st, defaults);

  const files = MANAGED.slice();
  for (const cfg of Object.values(DICT_FILES)) files.push(cfg.file);
  files.push('.rime-ice-settings.json');
  const backup = makeBackup(files, 'apply');

  const written = [];
  fs.writeFileSync(path.join(RIME_DIR, 'default.custom.yaml'), genDefaultCustom(state));
  written.push('default.custom.yaml');
  fs.writeFileSync(path.join(RIME_DIR, 'rime_ice.custom.yaml'), genRimeIceCustom(state, foreignRimeIceBlocks()));
  written.push('rime_ice.custom.yaml');
  fs.writeFileSync(path.join(RIME_DIR, 'squirrel.custom.yaml'), genSquirrelCustom(state));
  written.push('squirrel.custom.yaml');

  for (const [k, cfg] of Object.entries(DICT_FILES)) {
    const p = path.join(RIME_DIR, cfg.file);
    const text = readText(p);
    if (text === null) continue;
    const managed = managedIds(k, state);
    const active = new Set(parseImportTables(text).active);
    const entries = dictEntries(k, state, active);
    // 挂载项与顺序都没变就不碰原文件，避免无谓触发词库重新编译
    const current = parseImportTables(text).active.filter((id) => managed.has(id));
    if (JSON.stringify(current) === JSON.stringify(entries.map((e) => e.id))) continue;
    const next = rewriteImportTables(text, entries, managed);
    if (next !== text) { fs.writeFileSync(p, next); written.push(cfg.file); }
  }

  persistState(state);
  return { backup, written, state };
}

/** 启用或停用一个自定义词库：只增删 import_tables 里的一行，文件本身不动 */
function setCustomEnabled(target, dictPath, enabled) {
  if (!DICT_FILES[target]) throw new Error('未知的词库目标');
  const { state } = loadState();
  if (!state.customDicts.some((c) => c.path === dictPath && c.target === target)) {
    throw new Error('这个词库不在已导入的列表里');
  }
  const cfg = DICT_FILES[target];
  const p = path.join(RIME_DIR, cfg.file);
  const text = readText(p);
  if (text === null) throw new Error('找不到 ' + cfg.file);
  const active = activeTables(target);
  if (enabled) active.add(dictPath); else active.delete(dictPath);

  const backup = makeBackup([cfg.file, '.rime-ice-settings.json'], 'dict-toggle');
  const entries = dictEntries(target, state, active);
  const next = rewriteImportTables(text, entries, managedIds(target, state));
  const changed = next !== text;
  if (changed) fs.writeFileSync(p, next);
  persistState(state);
  return { backup, changed, enabled };
}

// ───────────────────────────── 部署 ─────────────────────────────

function buildMtime() {
  const dir = path.join(RIME_DIR, 'build');
  if (!exists(dir)) return 0;
  let latest = 0;
  for (const f of fs.readdirSync(dir)) {
    try { const m = fs.statSync(path.join(dir, f)).mtimeMs; if (m > latest) latest = m; } catch (e) {}
  }
  return latest;
}

function deploy() {
  return new Promise((resolve) => {
    if (!exists(SQUIRREL)) {
      return resolve({ ok: false, message: '未找到鼠须管：' + SQUIRREL });
    }
    const before = buildMtime();
    const t0 = Date.now();
    execFile(SQUIRREL, ['--reload'], { timeout: 20000 }, (err, stdout, stderr) => {
      const code = err ? (err.code === undefined ? 1 : err.code) : 0;
      // --reload 是异步触发，这里轮询 build 目录是否重新编译
      let tries = 0;
      const timer = setInterval(() => {
        tries++;
        const after = buildMtime();
        if (after > before) {
          clearInterval(timer);
          resolve({ ok: true, code, stdout, stderr, rebuilt: true, seconds: ((Date.now() - t0) / 1000).toFixed(1) });
        } else if (tries >= 60) {
          clearInterval(timer);
          resolve({
            ok: code === 0, code, stdout, stderr, rebuilt: false, seconds: ((Date.now() - t0) / 1000).toFixed(1),
            message: code === 0
              ? '已触发部署，但 60 秒内未检测到 build/ 重新编译。可能是鼠须管未在运行，或部署失败（建议查看日志）。'
              : '触发部署失败，退出码 ' + code,
          });
        }
      }, 1000);
    });
  });
}

// ───────────────────────────── HTTP ─────────────────────────────

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, maxChars) {
  const limit = maxChars || 2e6;
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > limit) { reject(new Error('请求体过大')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(new Error('JSON 解析失败')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const token = url.searchParams.get('t') || req.headers['x-token'];
  if (token !== TOKEN) { res.writeHead(403); return res.end('forbidden'); }

  lastSeen = Date.now();
  const mutating = req.method === 'POST' && (url.pathname === '/api/apply' || url.pathname === '/api/deploy');
  if (mutating) busy++;

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      closingSeen = false; // 有页面重新打开，取消「页面已关闭」的判定
      const html = readText(path.join(PUBLIC_DIR, 'index.html'));
      if (html === null) { res.writeHead(500); return res.end('index.html 缺失'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html.replace(/__TOKEN__/g, TOKEN));
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      const { defaults, state, hasSaved } = loadState();
      const dictsMeta = {};
      for (const [k, cfg] of Object.entries(DICT_FILES)) {
        dictsMeta[k] = cfg.known.map((d) => {
          const p = path.join(RIME_DIR, d.id + '.dict.yaml');
          let size = 0;
          try { size = fs.statSync(p).size; } catch (e) {}
          return Object.assign({}, d, { size });
        });
      }
      return send(res, 200, {
        rimeDir: RIME_DIR,
        hasSaved, defaults, state,
        ownership: ownership(),
        backups: listBackups(),
        meta: {
          schemas: SCHEMAS, switchKeyOptions: SWITCH_KEY_OPTIONS,
          colorSchemes: COLOR_SCHEMES, colorSchemesDetail: parseColorSchemes(),
          fuzzyRules: FUZZY_RULES, dicts: dictsMeta,
          customDicts: customDictMeta(state),
          dictFiles: { cn: DICT_FILES.cn.file, en: DICT_FILES.en.file },
          importRoot: IMPORT_ROOT,
          grammarModels: grammarModels(),
          octagram: octagramAvailable(),
          maxBackups: MAX_BACKUPS,
        },
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/export') {
      const { state } = loadState();
      const payload = { app: 'rime-ice-settings', version: STATE_VERSION, exportedAt: new Date().toISOString(), state };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="rime-ice-settings.json"',
      });
      return res.end(JSON.stringify(payload, null, 2));
    }

    if (req.method === 'GET' && url.pathname === '/api/backup/file') {
      return send(res, 200, backupFilePreview(url.searchParams.get('id'), url.searchParams.get('file')));
    }

    if (req.method === 'POST' && url.pathname === '/api/apply') {
      const body = await readBody(req);
      if (body.adopt !== true) {
        const own = ownership();
        const foreign = Object.keys(own).filter((f) => own[f].exists && !own[f].owned);
        if (foreign.length) {
          return send(res, 409, {
            error: '以下补丁文件不是本工具生成的，继续保存会覆盖它们：' + foreign.join('、'),
            foreign, needAdopt: true,
          });
        }
      }
      const r = applyState(body.state);
      return send(res, 200, { ok: true, backup: r.backup, written: r.written });
    }

    if (req.method === 'POST' && url.pathname === '/api/deploy') {
      const r = await deploy();
      return send(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/api/restore') {
      const body = await readBody(req);
      // 回滚本身也是一次写入，先给「回滚前」留一份快照，这样回滚也能再被回滚
      const before = makeBackup(MANAGED.concat(
        Object.values(DICT_FILES).map((c) => c.file), '.rime-ice-settings.json'), 'pre-restore');
      const m = restoreBackup(body.id);
      return send(res, 200, { ok: true, manifest: m, backup: before });
    }

    // 导入自定义词库（文件走 base64，体积上限比普通接口大）
    if (req.method === 'POST' && url.pathname === '/api/dict/import') {
      const body = await readBody(req, MAX_UPLOAD_CHARS);
      const r = importDict(body);
      return send(res, 200, { ok: true, added: r.added, warnings: r.warnings, backup: r.backup });
    }

    // 启用 / 停用自定义词库（只增删 import_tables 里的一行，文件保留）
    if (req.method === 'POST' && url.pathname === '/api/dict/toggle') {
      const body = await readBody(req);
      const r = setCustomEnabled(body.target, String(body.path || ''), body.enabled === true);
      return send(res, 200, { ok: true, enabled: r.enabled, changed: r.changed, backup: r.backup });
    }

    // 页面心跳：用来判断页面是否还开着
    if (req.method === 'POST' && url.pathname === '/api/ping') {
      closingSeen = false;
      return send(res, 200, { ok: true, busy: busy > 0 });
    }

    // 页面关闭时用 sendBeacon 发来的通知（另一个标签页还在用时不会退出）
    if (req.method === 'POST' && url.pathname === '/api/closing') {
      closingSeen = true;
      lastSeen = Date.now();
      return send(res, 200, { ok: true });
    }

    // 页面上的「停止服务」：正在写入或部署时先等它做完，再退出
    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      if (busy > 0) console.log('\n  收到停止请求，但正在写入配置或部署，等它完成后退出…');
      const r = await waitIdle(180000);
      send(res, 200, { ok: true, waited: r.waitedMs > 500, waitedMs: r.waitedMs, message: '服务已停止' });
      shutdown('已在页面点击「停止服务」');
      return;
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: String(e && e.message || e) });
  } finally {
    if (mutating) busy--;
  }
});

function listen(port, attempt) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && attempt < 20) listen(port + 1, attempt + 1);
    else { console.error('启动失败：', e.message); process.exit(1); }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + port + '/?t=' + TOKEN;
    console.log('\n  雾凇拼音设置工具已启动');
    console.log('  配置目录：' + RIME_DIR);
    console.log('  打开：' + url);
    console.log('  停止：在页面左下角点「停止服务」，或直接 Ctrl+C（正在写入/部署时会等它做完）');
    console.log(AUTO_EXIT
      ? '  关闭页面后会自动停止（加 --no-auto-exit 可关闭）\n'
      : '  自动停止已关闭\n');
    if (!process.argv.includes('--no-open') && process.platform === 'darwin') {
      execFile('open', [url], () => {});
    }
  });
}

// 页面关掉后自动停掉服务，避免留一个没人用的后台进程
if (AUTO_EXIT) {
  setInterval(() => {
    if (shuttingDown || busy > 0) return;
    const idle = Date.now() - lastSeen;
    if (closingSeen && idle > CLOSE_GRACE_MS) return shutdown('页面已关闭');
    if (idle > IDLE_MS) shutdown('页面已关闭超过 ' + Math.round(IDLE_MS / 1000) + ' 秒');
  }, 2000);
}

// Ctrl+C / kill 时如果有写入或部署在跑，先等它完成，避免留下写了一半的配置
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    if (busy > 0) {
      console.log('\n  正在写入配置或部署，等它完成后退出…');
      const r = await waitIdle(180000);
      if (!r.idle) console.log('  等待超时（仍有操作在进行），强制退出。');
    }
    shutdown('收到 ' + sig);
  });
}

if (!exists(RIME_DIR)) {
  console.error('未找到 Rime 配置目录：' + RIME_DIR + '（可用环境变量 RIME_DIR 指定）');
  process.exit(1);
}
listen(Number(process.env.PORT) || 8973, 0);
