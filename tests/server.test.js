'use strict';
/**
 * 服务端集成测试：真实起进程、真实读写临时 Rime 目录。
 * 覆盖的是这个工具最核心的几条不变量：
 *   只写 *.custom.yaml 补丁、原文件不动；手写补丁键要保留；写入前必备份；
 *   备份可预览、可回滚、损坏要拒；词库挂载只增删 import_tables 那一行。
 *
 * 跑法：node --test tests/
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./helpers');

const MANAGED = ['default.custom.yaml', 'rime_ice.custom.yaml', 'squirrel.custom.yaml'];

async function boot(t, extra) {
  const dir = H.makeRimeDir(extra);
  const srv = await H.startServer(dir);
  t.after(() => H.stopServer(srv));
  return { dir, srv };
}

async function getState(srv) {
  const r = await H.req(srv, '/api/state');
  assert.equal(r.status, 200);
  return r.json;
}

function apply(srv, state, extra) {
  return H.req(srv, '/api/apply', { method: 'POST', body: Object.assign({ state }, extra || {}) });
}

const mark = '# 由 rime-ice-settings 生成';

test('首页注入 token；没带 token 一律 403', async (t) => {
  const { srv } = await boot(t);
  const page = await H.req(srv, '/');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes("const TOKEN = '" + H.TOKEN + "'"), '首页应注入一次性 token');
  const noToken = await fetch(srv.base + '/api/state');
  assert.equal(noToken.status, 403);
});

test('/api/state 返回完整的状态与元数据', async (t) => {
  const { srv } = await boot(t);
  const s = await getState(srv);
  assert.equal(s.hasSaved, false);
  assert.equal(s.state.menu.page_size, 5);
  assert.deepEqual(s.state.schemas, ['rime_ice', 'double_pinyin']);
  assert.equal(s.meta.switchKeyOptions.length, 7);
  assert.ok(s.meta.fuzzyRules.length >= 30, '模糊音规则应齐全');
  assert.ok(s.meta.dicts.cn.some((d) => d.id === 'cn_dicts/8105' && d.locked));
  assert.ok(s.meta.colorSchemesDetail.some((d) => d.id === 'demo_dark'));
  assert.deepEqual(s.backups, []);
  assert.equal(s.meta.maxBackups, 10);
  assert.equal(s.meta.octagram, false, '测试环境没有鼠须管，octagram 应为 false');
});

test('保存只写 *.custom.yaml 补丁，原文件一个字节都不动', async (t) => {
  const { dir, srv } = await boot(t);
  const originals = ['default.yaml', 'squirrel.yaml', 'rime_ice.dict.yaml', 'melt_eng.dict.yaml'];
  const before = originals.map((f) => ({ f, text: H.read(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }));

  const s = await getState(srv);
  s.state.menu.page_size = 7;
  const r = await apply(srv, s.state);
  assert.equal(r.status, 200);
  for (const f of MANAGED) assert.ok(r.json.written.includes(f), f + ' 应被写入');
  for (const o of before) {
    assert.equal(H.read(dir, o.f), o.text, o.f + ' 内容不应变化');
    assert.equal(fs.statSync(path.join(dir, o.f)).mtimeMs, o.mtime, o.f + ' 不应被重写');
  }
  assert.ok(H.read(dir, 'default.custom.yaml').startsWith(mark));
  assert.ok(H.read(dir, 'default.custom.yaml').includes('menu/page_size: 7'));
  assert.ok(H.exists(dir, '.rime-ice-settings.json'));

  const after = await getState(srv);
  assert.equal(after.hasSaved, true);
  assert.equal(after.state.menu.page_size, 7);
  assert.equal(after.backups.length, 1);
  assert.equal(after.backups[0].trigger, 'apply');
});

test('保存会保留 rime_ice.custom.yaml 里用户手写的补丁键和紧邻注释', async (t) => {
  const handWritten = `patch:
  my_custom_key: 1
  # 这行注释属于下一个键
  another_key: hello
`;
  const { dir, srv } = await boot(t, { 'rime_ice.custom.yaml': handWritten });
  const s = await getState(srv);
  s.state.fuzzy = ['zcs_a'];

  const blocked = await apply(srv, s.state);
  assert.equal(blocked.status, 409, '外来补丁文件应先拦一下');
  assert.equal(blocked.json.needAdopt, true);

  const r = await apply(srv, s.state, { adopt: true });
  assert.equal(r.status, 200);
  const out = H.read(dir, 'rime_ice.custom.yaml');
  assert.ok(out.includes('my_custom_key: 1'));
  assert.ok(out.includes('another_key: hello'));
  assert.ok(out.includes('# 这行注释属于下一个键'));
  assert.ok(out.includes('speller/algebra/+:'));
});

test('外来补丁文件：先 409 提示，确认接管后备份里要有它', async (t) => {
  const { dir, srv } = await boot(t, { 'default.custom.yaml': '# 我自己写的\npatch:\n  menu/page_size: 9\n' });
  const s = await getState(srv);
  const blocked = await apply(srv, s.state);
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.json.foreign, ['default.custom.yaml']);
  assert.equal(H.read(dir, 'default.custom.yaml'), '# 我自己写的\npatch:\n  menu/page_size: 9\n', '未确认前不能覆盖');

  const r = await apply(srv, s.state, { adopt: true });
  assert.equal(r.status, 200);
  assert.ok(H.read(dir, 'default.custom.yaml').startsWith(mark));
  const b = r.json.backup;
  assert.ok(b.files.some((f) => f.file === 'default.custom.yaml' && f.existed));
  assert.ok(fs.existsSync(path.join(dir, '.backup', b.id, 'default.custom.yaml')));
});

test('模糊音只按选中的规则写进 speller/algebra，全关时不写这一段', async (t) => {
  const { dir, srv } = await boot(t);
  const s = await getState(srv);
  s.state.fuzzy = ['zcs_a', 'ang2an'];
  await apply(srv, s.state);
  let out = H.read(dir, 'rime_ice.custom.yaml');
  assert.ok(out.includes('speller/algebra/+:'));
  assert.ok(out.includes('derive/^([zcs])h/$1/'));
  assert.ok(out.includes('derive/ang$/an/'));

  const s2 = await getState(srv);
  s2.state.fuzzy = [];
  await apply(srv, s2.state);
  out = H.read(dir, 'rime_ice.custom.yaml');
  assert.ok(!out.includes('speller/algebra'), '全关后不应残留 algebra 段');
});

test('语法模型：启用才写；最小长度大于最大长度会被收拢', async (t) => {
  const { dir, srv } = await boot(t);
  const s = await getState(srv);
  Object.assign(s.state.grammar, {
    enabled: true, language: 'demo-model',
    collocation_min_length: 15, collocation_max_length: 2,
  });
  const r = await apply(srv, s.state);
  assert.equal(r.status, 200);
  const out = H.read(dir, 'rime_ice.custom.yaml');
  assert.ok(out.includes('"grammar/language": demo-model'));
  const back = await getState(srv);
  assert.ok(back.state.grammar.collocation_min_length <= back.state.grammar.collocation_max_length,
    'min 不应大于 max');

  const s2 = await getState(srv);
  s2.state.grammar.enabled = false;
  await apply(srv, s2.state);
  assert.ok(!H.read(dir, 'rime_ice.custom.yaml').includes('grammar/language'), '停用后不应写 grammar 段');
});

test('词库：停用只摘掉那一行，必需词库强制保留，用户注释和自挂词库原样留着', async (t) => {
  const { dir, srv } = await boot(t);
  const s = await getState(srv);
  s.state.dicts.cn = ['cn_dicts/8105']; // 试图把 base（必需）和 ext 都关掉
  const r = await apply(srv, s.state);
  assert.equal(r.status, 200);
  const out = H.read(dir, 'rime_ice.dict.yaml');
  assert.ok(out.includes('- cn_dicts/8105'));
  assert.ok(out.includes('- cn_dicts/base'), '必需词库必须保留');
  assert.ok(!out.includes('- cn_dicts/ext'), '被停用的词库应摘掉');
  assert.ok(out.includes('# 用户自己加的注释行'), '用户注释行要保留');
  assert.ok(out.includes('- my_own_table'), '工具不认识的挂载项要保留');

  const again = await apply(srv, (await getState(srv)).state);
  assert.ok(!again.json.written.includes('rime_ice.dict.yaml'), '挂载没变化时不该重写词库文件');
});

test('自定义词库：粘贴导入 → 挂载；停用只摘挂载行，文件还在；再启用能回来', async (t) => {
  const { dir, srv } = await boot(t);
  const imp = await H.req(srv, '/api/dict/import', {
    method: 'POST',
    body: { kind: 'paste', text: '你好\tni hao\t100\n雾凇\twu song', target: 'cn', name: '测试词库' },
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.added.length, 1);
  const p = imp.json.added[0].path;
  assert.ok(p.startsWith('imported/'));
  assert.ok(H.exists(dir, p + '.dict.yaml'), '词库文件应落盘');

  let s = await getState(srv);
  const mine = s.meta.customDicts.find((c) => c.path === p);
  assert.ok(mine, '导入的词库应出现在已导入列表里');
  assert.equal(mine.enabled, true);
  assert.ok(s.meta.customDicts.some((c) => c.path === 'my_own_table' && c.source === 'manual'),
    '工具不认识的自挂词库应被识别成「手动挂载」');
  assert.ok(H.read(dir, 'rime_ice.dict.yaml').includes('- ' + p));

  const off = await H.req(srv, '/api/dict/toggle', { method: 'POST', body: { target: 'cn', path: p, enabled: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.enabled, false);
  assert.ok(!H.read(dir, 'rime_ice.dict.yaml').includes('- ' + p));
  assert.ok(H.exists(dir, p + '.dict.yaml'), '停用不应删文件');

  const on = await H.req(srv, '/api/dict/toggle', { method: 'POST', body: { target: 'cn', path: p, enabled: true } });
  assert.equal(on.status, 200);
  assert.ok(H.read(dir, 'rime_ice.dict.yaml').includes('- ' + p));

  const bad = await H.req(srv, '/api/dict/toggle', { method: 'POST', body: { target: 'cn', path: 'imported/nope', enabled: true } });
  assert.equal(bad.status, 500);
});

test('备份：最多保留 10 份；快照内容可预览，超大文件截断，非法路径一律拒绝', async (t) => {
  const { dir, srv } = await boot(t, { 'melt_eng.dict.yaml': H.enDictYaml(80 * 1024) });
  for (let i = 0; i < 12; i++) {
    const s = await getState(srv);
    s.state.menu.page_size = 5 + (i % 4);
    const r = await apply(srv, s.state);
    assert.equal(r.status, 200);
    await H.sleep(12); // 备份 id 精确到毫秒，隔一下避免撞目录
  }
  const s = await getState(srv);
  assert.equal(s.backups.length, 10, '超出上限应自动删最旧的');

  const b = s.backups[0];
  const prev = await H.req(srv, '/api/backup/file?id=' + encodeURIComponent(b.id) + '&file=default.custom.yaml');
  assert.equal(prev.status, 200);
  assert.equal(prev.json.existed, true);
  assert.equal(prev.json.truncated, false);
  assert.equal(prev.json.text, H.read(path.join(dir, '.backup', b.id), 'default.custom.yaml'));
  assert.equal(prev.json.sha256, b.files.find((f) => f.file === 'default.custom.yaml').sha256);

  const big = await H.req(srv, '/api/backup/file?id=' + encodeURIComponent(b.id) + '&file=melt_eng.dict.yaml');
  assert.equal(big.status, 200);
  assert.equal(big.json.truncated, true, '超过 64KB 应截断');
  assert.ok(big.json.size > 64 * 1024);
  assert.ok(big.json.text.length <= 64 * 1024);

  const trav = await H.req(srv, '/api/backup/file?id=' + encodeURIComponent(b.id) + '&file=../../etc/passwd');
  assert.equal(trav.status, 500);
  assert.ok(trav.json.error.includes('非法'));
  const unknown = await H.req(srv, '/api/backup/file?id=' + encodeURIComponent(b.id) + '&file=nope.yaml');
  assert.equal(unknown.status, 500);
  const badId = await H.req(srv, '/api/backup/file?id=..&file=default.custom.yaml');
  assert.equal(badId.status, 500);
  const noToken = await fetch(srv.base + '/api/backup/file?id=' + b.id + '&file=default.custom.yaml');
  assert.equal(noToken.status, 403);
});

test('回滚：还原到备份时的内容，并先留一份 pre-restore 快照；备份损坏要拒绝', async (t) => {
  const { dir, srv } = await boot(t);
  const s1 = await getState(srv);
  s1.state.menu.page_size = 7;
  await apply(srv, s1.state);
  const s2 = await getState(srv);
  s2.state.menu.page_size = 9;
  const second = await apply(srv, s2.state);
  const id = second.json.backup.id; // 这份快照里是 page_size: 7 的版本
  assert.ok(H.read(dir, 'default.custom.yaml').includes('menu/page_size: 9'));

  const r = await H.req(srv, '/api/restore', { method: 'POST', body: { id } });
  assert.equal(r.status, 200);
  assert.ok(H.read(dir, 'default.custom.yaml').includes('menu/page_size: 7'), '应还原成备份时的内容');
  const s3 = await getState(srv);
  assert.ok(s3.backups.some((b) => b.trigger === 'pre-restore'), '回滚前应自动留快照');
  assert.equal(s3.state.menu.page_size, 7);

  // 把一份备份里的文件改坏，sha256 对不上时必须拒绝，不能拿不可信的快照覆盖配置
  const victim = path.join(dir, '.backup', id, 'default.custom.yaml');
  fs.appendFileSync(victim, '\n# 被人改过\n');
  const cur = H.read(dir, 'default.custom.yaml');
  const bad = await H.req(srv, '/api/restore', { method: 'POST', body: { id } });
  assert.equal(bad.status, 500);
  assert.ok(bad.json.error.includes('损坏'));
  assert.equal(H.read(dir, 'default.custom.yaml'), cur, '拒绝回滚时不能动现有配置');
});

test('导出 / 导入闭环：导出的 state 与当前一致，导回去不变', async (t) => {
  const { srv } = await boot(t);
  const s = await getState(srv);
  s.state.menu.page_size = 8;
  s.state.fuzzy = ['l2n'];
  await apply(srv, s.state);

  const exp = await H.req(srv, '/api/export');
  assert.equal(exp.status, 200);
  assert.equal(exp.json.app, 'rime-ice-settings');
  const cur = await getState(srv);
  assert.deepEqual(exp.json.state, cur.state);

  const r = await apply(srv, exp.json.state);
  assert.equal(r.status, 200);
  assert.deepEqual((await getState(srv)).state, cur.state);
});

test('词库接口拒绝未知 target，导入空内容报错而不是写坏文件', async (t) => {
  const { dir, srv } = await boot(t);
  const before = H.read(dir, 'rime_ice.dict.yaml');
  const empty = await H.req(srv, '/api/dict/import', { method: 'POST', body: { kind: 'paste', text: '   ', target: 'cn' } });
  assert.equal(empty.status, 500);
  const badTarget = await H.req(srv, '/api/dict/toggle', { method: 'POST', body: { target: 'xx', path: 'imported/a', enabled: true } });
  assert.equal(badTarget.status, 500);
  assert.equal(H.read(dir, 'rime_ice.dict.yaml'), before);
});
