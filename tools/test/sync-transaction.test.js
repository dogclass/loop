'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 两个内存管理口和一个虚拟 Windows 盘。所有平台跑同一组断线，不安装或启动同步程序。
function fixture() {
  const file = require.resolve('../../local/sync-folders.js');
  const load = require('node:module').createRequire(file);
  const links = new Set(), dirs = new Set(), writes = [], snapshots = [];
  const disk = { promises: {
    lstat: async p => ({ isSymbolicLink: () => links.has(p), isDirectory: () => true }),
    stat: async () => ({ isDirectory: () => true }), mkdir: async p => dirs.add(p), realpath: async p => p,
  } };
  const mod = {};
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['module', 'require', 'process'], { filename: file })(
    mod, name => name === 'path' ? path.win32 : name === 'fs' ? disk : load(name), { platform: 'virtual' });
  const cfg = { sync: { on: true, unrelated: 42 } };
  const pair = { local: 'pc', remote: 'vps', home: '/home/test' };
  const machines = ['local', 'remote'].map(() => ({ folders: new Map(), rules: new Map() }));
  const hooks = {};
  function api(index) {
    const { folders, rules } = machines[index];
    return async (method, url, body) => {
      const id = url.split('?folder=')[1] || url.split('/').at(-1);
      const call = { index, method, url, id, body };
      if (url === '/rest/config/folders') return structuredClone([...folders.values()]);
      if (url === '/rest/config/options') return {};
      if (url === '/rest/system/connections') return { connections: {} };
      if (url.startsWith('/rest/db/status?')) return { state: 'idle' };
      if (method !== 'GET') {
        writes.push(structuredClone(call));
        snapshots.push(structuredClone(cfg.sync.pending));
      }
      await hooks.before?.(call);
      if (/^\/rest\/(?:db\/(?:scan|revert|override)|folder\/versions)\?folder=/.test(url)) return {};
      if (url.startsWith('/rest/db/ignores?')) {
        if (method === 'GET') return hooks.readRules?.(call) || { ignore: structuredClone(rules.get(id) || []), error: '' };
        assert.equal(method, 'POST');
        assert.equal(folders.get(id).paused, true, '写规则时必须暂停');
        rules.set(id, structuredClone(body.ignore));
      } else {
        assert.equal(url, '/rest/config/folders/' + id);
        const f = folders.get(id);
        if (method === 'GET') {
          if (!f && !index) throw Object.assign(Error('missing'), { status: 404 });
          return f ? structuredClone(f) : null;
        }
        if (method === 'PUT') {
          assert.equal(body.paused, true);
          assert.equal(f, undefined, '已有配置必须按键修改');
          folders.set(id, structuredClone(body));
        } else if (method === 'PATCH') {
          if ('type' in body || 'label' in body) assert.ok(machines.every(m => m.folders.get(id)?.paused), '修改前两端都要暂停');
          Object.assign(f, structuredClone(body));
        } else if (method === 'DELETE') {
          assert.equal(f.paused, true);
          folders.delete(id);
        } else throw Error(method);
      }
      await hooks.after?.(call);
      return {};
    };
  }
  const open = () => mod.exports({
    getCfg: () => { hooks.load?.(); return cfg; },
    saveConfig: patch => { hooks.save?.(patch); Object.assign(cfg, structuredClone(patch)); },
    lrest: api(0), rrest: hooks.remote || api(1), ids: () => ({ ...pair }), log() {},
    agentReq: async () => ({ folders: Object.fromEntries(machines[1].folders) }),
  });
  const opts = { localPath: 'D:\\project', remotePath: '~/project', label: '源码', mode: 'up', exclude: ['.git'] };
  const state = () => open().summary({ localId: 'pc', remoteId: pair.remote, connected: true });
  const pending = () => Object.values(cfg.sync.pending || {});
  return { open, opts, cfg, pair, machines, writes, snapshots, links, hooks, pending, state, service: api(1) };
}

test('创建及成品目录共用一份持久目标，每个写点断线后均可重开补齐，恢复前整组已核对', async () => {
  const baseline = fixture();
  await baseline.open().create({ ...baseline.opts, outputs: ['dist'] });
  assert.ok(baseline.writes.length >= 12);
  for (let at = 1; at <= baseline.writes.length; at++) {
    const f = fixture();
    f.hooks.after = () => { if (f.writes.length === at) throw Error('连接断开'); };
    await assert.rejects(f.open().create({ ...f.opts, outputs: ['dist'] }), /连接断开/);
    const [op] = f.pending();
    assert.ok(op?.op, '保留操作号');
    assert.equal(op.items.length, 2);
    assert.ok(f.snapshots.every(s => Object.values(s)[0].op === op.op), '第一次写之前已持久化');
    for (const m of f.machines) for (const folder of m.folders.values()) assert.equal(folder.paused, true);
    assert.equal((await f.state()).pending.length, 1);
    delete f.hooks.after;
    const ready = new Set();
    f.hooks.before = ({ method, url, body, index, id }) => {
      if (method === 'GET' && url.includes('/db/ignores?')) ready.add(index + id);
      if (body?.paused === false) assert.equal(ready.size, 4, '两端和子目录均已读回规则才恢复');
    };
    await f.open().resumePending();
    assert.deepEqual(f.pending(), []);
    const [parent, child] = op.items;
    assert.deepEqual(f.cfg.sync.folders[parent.id].children, [child.id]);
    assert.equal(f.cfg.sync.folders[child.id].parent, parent.id);
    assert.equal(f.cfg.sync.unrelated, 42);
    for (const m of f.machines) {
      assert.equal(m.folders.size, 2);
      assert.ok(m.rules.get(parent.id).includes('/dist'));
      for (const item of m.folders.values()) assert.equal(item.paused, false);
    }
    assert.equal(f.machines[0].folders.get(child.id).type, 'receiveonly');
    assert.equal(f.machines[1].folders.get(child.id).type, 'sendonly');
    const count = f.writes.length;
    await f.open().resumePending();
    assert.equal(f.writes.length, count);
  }
});

test('两端有同 ID 也要修方向、标签、暂停和规则，改动失败不会误报成功或忘掉用户暂停', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create(f.opts);
  await api.update(id, { paused: true });
  const remote = f.machines[1].folders.get(id);
  Object.assign(remote, { paused: false, label: '错误', type: 'sendreceive', keep: '原有扩展字段' });
  f.machines[1].rules.set(id, ['*.ignored']);
  assert.equal((await f.state()).folders[0].mismatch, true);
  await api.repair(id);
  assert.equal(remote.label, '源码');
  assert.equal(remote.type, 'receiveonly');
  assert.equal(remote.paused, true);
  assert.equal(remote.keep, '原有扩展字段');
  assert.deepEqual(f.machines[1].rules.get(id), f.machines[0].rules.get(id));
  f.hooks.readRules = ({ index }) => index && { ignore: ['错的规则'] };
  await assert.rejects(api.update(id, { mode: 'two', label: '改名', include: ['src'] }), /忽略规则/);
  assert.equal(f.pending().length, 1);
  assert.equal(f.cfg.sync.folders[id].mode, 'up', '核验完成前不更新已生效的元数据');
  assert.ok(f.machines.every(m => m.folders.get(id).paused));
  delete f.hooks.readRules;
  await f.open().repair(id);
  for (const m of f.machines) {
    assert.equal(m.folders.get(id).paused, true);
    assert.equal(m.folders.get(id).type, 'sendreceive');
    assert.equal(m.folders.get(id).label, '改名');
    assert.ok(m.rules.get(id).includes('!/src'));
  }
  assert.equal(f.pending().length, 0);
});

test('填写新建和编辑表单期间换了设备，旧表单不能在新配对上创建或改向', async () => {
  const f = fixture(), api = f.open(), calls = [], ACTS = {};
  const src = fs.readFileSync(require.resolve('../../local/public/sync.js'), 'utf8');
  const ui = vm.runInNewContext(src + '\nrenderSyForm = loadSync = () => {}; ({ SY, syOpenNew, syOpenEdit })', {
    ACTS, document: { addEventListener() {} }, $$: () => [], toast() {}, ask: async () => true,
    api: async (_url, opts) => calls.push(opts.body),
  });
  ui.SY.sum = await f.state();
  ui.syOpenNew('custom');
  Object.assign(ui.SY.form, f.opts, { exclude: '', outputs: '' });
  ui.SY.sum.engine.remoteId = f.pair.remote = 'another';
  ui.syOpenNew('custom'); // 切换预设不能把旧输入归到新设备
  await ACTS['sy-save']();
  await assert.rejects(api.create(calls[0]), /设备/);
  assert.equal(f.writes.length, 0);
  f.pair.remote = 'vps';
  const { id } = await api.create(calls[0]);
  ui.SY.sum = await f.state();
  ui.syOpenEdit(id);
  ui.SY.form.mode = 'up';
  ui.SY.sum.engine.remoteId = f.pair.remote = 'another';
  await ACTS['sy-save']();
  assert.equal(calls[1].remoteDevice, 'vps');
  assert.equal(calls[1].localDevice, 'pc');
  const count = f.writes.length;
  await assert.rejects(api.update(id, calls[1]), /设备/);
  assert.equal(f.writes.length, count);
});

test('创建时先拒绝经过联接的成品路径，未访问配置和管理口', async () => {
  const f = fixture();
  f.links.add('D:\\project\\linked');
  f.hooks.load = f.hooks.before = () => assert.fail('路径检查前不访问配置或管理口');
  await assert.rejects(f.open().create({ ...f.opts, outputs: ['linked/new'] }), /链接/);
  assert.equal(f.writes.length, 0);
});

test('部分更新绑定原设备，切到另一台不会重放，保存失败、异路径、链接和异常 ID 均不写', async () => {
  const f = fixture(), api = f.open();
  f.hooks.save = () => { throw Error('写盘失败'); };
  await assert.rejects(api.create(f.opts), /写盘失败/);
  assert.equal(f.writes.length, 0);
  delete f.hooks.save;
  const { id } = await api.create(f.opts);
  f.writes.length = 0;
  const remote = f.machines[1].folders.get(id);
  const original = remote.path;
  remote.path = '/home/test/unrelated';
  await assert.rejects(api.repair(id), /路径/);
  await assert.rejects(api.remove(id), /路径/);
  remote.path = original;
  f.links.add('D:\\project\\.stignore');
  await assert.rejects(api.update(id, { exclude: ['x'] }), /链接/);
  f.links.clear();
  for (const bad of ['../options', 'x?folder=x', 'x/y', '__proto__']) {
    await assert.rejects(api.update(bad, { paused: true }), /ID/);
    await assert.rejects(api.act(bad, 'scan'), /ID/);
  }
  assert.equal(f.writes.length, 0);
  f.hooks.before = c => { if (c.index && c.body?.type) throw Error('连接断开'); };
  await assert.rejects(api.update(id, { mode: 'down' }), /连接断开/);
  const count = f.writes.length;
  delete f.hooks.before;
  f.pair.remote = 'other';
  await f.open().resumePending();
  assert.equal((await f.state()).pending.length, 0);
  assert.equal(f.writes.length, count);
  f.pair.remote = 'vps';
  await f.open().resumePending();
  assert.equal(f.pending().length, 0);
  assert.equal(remote.type, 'sendonly');
});

test('删除仅移除两端配置，确认丢失后按原组继续，重复执行不碰已删项', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create({ ...f.opts, outputs: ['out'] });
  let interrupted = false;
  f.hooks.after = c => {
    if (!interrupted && c.method === 'DELETE') { interrupted = true; throw Error('服务返回 no such file'); }
  };
  await assert.rejects(api.remove(id), /no such file/);
  assert.equal(f.pending().length, 1);
  assert.equal(Object.keys(f.cfg.sync.folders).length, 2);
  await f.open().resumePending();
  assert.equal(Object.keys(f.cfg.sync.folders).length, 0);
  assert.ok(f.machines.every(m => m.folders.size === 0));
  assert.equal(f.writes.filter(c => c.method === 'DELETE').length, 4);
});

test('第一次写入前丢线时界面仍有重试入口，旧配置按本机路径和暂停意图补齐两端', async () => {
  const f = fixture(), api = f.open();
  f.hooks.before = c => { if (c.method === 'PUT') throw Error('离线'); };
  await assert.rejects(api.create(f.opts), /离线/);
  const state = await f.state();
  assert.equal(state.folders.length, 0);
  const id = state.pending[0].id;
  const view = {}, top = {}, src = fs.readFileSync(require.resolve('../../local/public/sync.js'), 'utf8');
  vm.runInNewContext(src.slice(0, src.indexOf('function syOpenNew')) + '\nSY.sum = state; renderSyTop(); renderSyList();',
    { state: { ...state, engine: { ...state.engine, on: true } }, $: s => s === '#sy-top' ? top : view, esc: String });
  assert.match(view.innerHTML, /源码.*尚未完成/s);
  assert.match(view.innerHTML, /data-act="sy-fix"/);
  assert.doesNotMatch(view.innerHTML, /还没有同步文件夹|已同步/);
  assert.match(top.innerHTML, /1 项设置尚未完成/);
  assert.doesNotMatch(top.innerHTML, /都已同步/);
  await assert.rejects(api.create(f.opts), /重叠/);
  delete f.hooks.before;
  await api.repair(id);
  f.cfg.sync.folders[id] = { mode: 'up', remotePath: '/home/test/project', exclude: ['.git'] };
  f.machines[0].folders.get(id).paused = true;
  f.machines[1].folders.delete(id);
  await api.repair(id);
  assert.equal(f.machines[1].folders.get(id).paused, true);
  assert.equal(f.cfg.sync.folders[id].localPath, f.opts.localPath);
  assert.equal(f.cfg.sync.folders[id].label, f.opts.label);
});

test('待办恢复前重查两端路径，新登记的重叠目录不会被覆盖，原操作被替换时停止', async () => {
  const f = fixture();
  f.hooks.before = c => { if (c.method === 'PUT') throw Error('离线'); };
  await assert.rejects(f.open().create(f.opts), /离线/);
  const [plan] = f.pending(), count = f.writes.length;
  delete f.hooks.before;
  for (const [index, path] of [[0, 'D:\\PROJECT\\new'], [1, '/home/test/project/new']]) {
    const registered = f.machines[index].folders;
    registered.set('unrelated', { id: 'unrelated', path });
    await assert.rejects(f.open().repair(plan.id), /重叠/);
    assert.equal(f.writes.length, count);
    assert.equal(registered.get('unrelated').path, path);
    registered.delete('unrelated');
  }
  f.hooks.before = () => { f.cfg.sync.pending[plan.id] = { ...plan, op: 'new-op' }; };
  await assert.rejects(f.open().repair(plan.id), /操作已变化/);
  assert.equal(f.writes.length, count);
  assert.equal(f.pending()[0].op, 'new-op');
});

test('两边仍有原 ID 时，恢复改向也要排除断线后新占用的路径', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create(f.opts);
  f.hooks.before = c => { if (c.index && c.body?.type) throw Error('离线'); };
  await assert.rejects(api.update(id, { mode: 'down' }), /离线/);
  delete f.hooks.before;
  const n = f.writes.length, remote = f.machines[1].folders;
  remote.set('overlap', { id: 'overlap', path: '/home/test/project/sub' });
  await assert.rejects(f.open().repair(id), /重叠/);
  assert.equal(f.writes.length, n);
  assert.equal(f.pending().length, 1);
  assert.ok(f.machines.every(m => m.folders.get(id).paused));
  remote.delete('overlap');
  await f.open().resumePending();
  assert.equal(f.pending().length, 0);
  assert.equal(remote.get(id).type, 'sendonly');
});

test('核对方向和规则途中本机目录被换掉，不能先写入新位置再报告不一致', async () => {
  for (const change of ['path', 'devices', 'link']) {
    const f = fixture(), api = f.open();
    const { id } = await api.create(f.opts);
    const local = f.machines[0], rules = local.rules.get(id);
    f.writes.length = 0;
    f.hooks.before = c => {
      if (c.index || c.method !== 'GET' || !c.url.includes('db/ignores')) return;
      if (change === 'link') f.links.add('D:\\project');
      if (change === 'path') local.folders.get(id).path = 'D:\\different';
      if (change === 'devices') local.folders.get(id).devices = [{ deviceID: 'other' }];
    };
    await assert.rejects(api.update(id, { exclude: ['new'] }), /路径|链接|配对/);
    assert.deepEqual(local.rules.get(id), rules);
    assert.ok(!f.writes.some(c => c.method === 'POST'));
    assert.equal(f.pending().length, 1);
  }
});

test('扫描、回收站和覆盖也要核对设备及目标目录，未完成的设置不能并行改文件', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create(f.opts);
  const files = [{ path: 'file.txt', time: '2026-01-02T01:02:03Z' }];
  await api.act(id, 'scan');
  await api.act(id, 'override-local');
  await api.act(id, 'revert-remote');
  await api.restore(id, 'remote', files);
  assert.deepEqual(f.writes.slice(-3).map(c => [c.index, c.url]), [
    [0, '/rest/db/override?folder=' + id], [1, '/rest/db/revert?folder=' + id], [1, '/rest/folder/versions?folder=' + id],
  ]);
  assert.deepEqual(await api.versions(id, 'remote'), { list: [], total: 0 });
  f.writes.length = 0;
  await assert.rejects(api.restore(id, 'typo', files), /本机|VPS/);
  await assert.rejects(api.act(id, 'revert-local'), /方向/);
  await assert.rejects(api.act(id, 'override-remote'), /方向/);
  const remote = f.machines[1].folders.get(id);
  remote.path = '/home/test/other';
  await assert.rejects(api.act(id, 'scan'), /路径/);
  await assert.rejects(api.act(id, 'revert-remote'), /路径/);
  await assert.rejects(api.versions(id, 'remote'), /路径/);
  await assert.rejects(api.restore(id, 'remote', files), /路径/);
  remote.path = '/home/test/project';
  f.pair.remote = 'other';
  await assert.rejects(api.act(id, 'override-local'), /设备/);
  await assert.rejects(api.restore(id, 'local', files), /设备/);
  assert.equal(f.writes.length, 0);
  f.pair.remote = 'vps';
  f.hooks.before = c => { if (c.index && c.body?.type) throw Error('离线'); };
  await assert.rejects(api.update(id, { mode: 'down' }), /离线/);
  f.writes.length = 0;
  await assert.rejects(api.restore(id, 'local', files), /未完成/);
  await assert.rejects(api.act(id, 'revert-local'), /未完成/);
  assert.equal(f.writes.length, 0);
});

test('暂停外部文件夹不能夹带改规则，规则单独漂移时界面仍可核对', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create(f.opts);
  f.machines[1].rules.set(id, ['*.ignored']);
  const state = await f.state(), view = {};
  const src = fs.readFileSync(require.resolve('../../local/public/sync.js'), 'utf8');
  vm.runInNewContext(src.slice(0, src.indexOf('function syOpenNew')) + '\nSY.sum = state; renderSyList();',
    { state: { ...state, engine: { ...state.engine, on: true } }, $: () => view, esc: String, fmtBytes: String });
  assert.match(view.innerHTML, /data-act="sy-fix".*核对并修复/);
  await api.repair(id);
  assert.deepEqual(f.machines[1].rules.get(id), f.machines[0].rules.get(id));
  delete f.cfg.sync.folders[id];
  f.writes.length = 0;
  await assert.rejects(api.update(id, { paused: true, exclude: null }), /只能暂停/);
  assert.equal(f.writes.length, 0);
  await api.update(id, { paused: true });
  assert.ok(f.writes.every(c => c.body.paused === true));
  assert.equal(f.cfg.sync.folders[id], undefined);
});

test('只暂停不会重写规则，同时保存被拒，最终写盘失败时可重复核对', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create(f.opts);
  f.writes.length = 0;
  const pause = api.update(id, { paused: true });
  await assert.rejects(api.update(id, { paused: false }), /正在核对/);
  await pause;
  assert.ok(f.writes.every(c => c.method === 'PATCH' && c.body.paused === true));
  f.hooks.save = patch => { if (!Object.keys(patch.sync.pending).length) throw Error('确认落盘失败'); };
  await assert.rejects(api.update(id, { paused: false }), /确认落盘失败/);
  assert.equal(f.pending().length, 1);
  assert.ok(f.machines.every(m => m.folders.get(id).paused));
  delete f.hooks.save;
  await api.repair(id);
  assert.equal(f.cfg.sync.folders[id].paused, false);
  assert.ok(f.machines.every(m => !m.folders.get(id).paused));
  assert.ok(!f.writes.some(c => c.method === 'POST'), '规则未漂移，重复核对不会重写忽略文件');
});

test('继续同步之前修复暂停期间漂移的方向与规则，另一端已经正确的设置不重写', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create(f.opts);
  await api.update(id, { paused: true });
  f.machines[1].folders.get(id).type = 'sendonly';
  f.machines[1].rules.set(id, ['*.wrong']);
  f.writes.length = 0;
  f.hooks.before = c => {
    if (c.body?.paused === false) {
      assert.equal(f.machines[1].folders.get(id).type, 'receiveonly');
      assert.deepEqual(f.machines[1].rules.get(id), f.machines[0].rules.get(id));
    }
  };
  await api.update(id, { paused: false });
  assert.deepEqual(f.writes.filter(c => c.method === 'POST').map(c => c.index), [1]);
  assert.ok(f.machines.every(m => !m.folders.get(id).paused));
});

test('服务端宣称写入成功但回读方向错误、设备被替换或忽略解析失败时拒绝继续', async () => {
  const f = fixture(), api = f.open();
  const { id } = await api.create(f.opts);
  const other = f.machines[1].folders.get(id);
  f.hooks.after = c => { if (c.index && c.body?.type) other.type = 'receiveonly'; };
  await assert.rejects(api.update(id, { mode: 'two' }), /方向/);
  assert.ok(f.machines.every(m => m.folders.get(id).paused));
  delete f.hooks.after;
  f.hooks.readRules = c => ({ ignore: f.machines[c.index].rules.get(id), error: 'parse error' });
  await assert.rejects(api.repair(id), /忽略规则/);
  assert.ok(f.machines.every(m => m.folders.get(id).paused));
  delete f.hooks.readRules;
  other.devices = [{ deviceID: 'else' }, { deviceID: 'vps' }];
  const count = f.writes.length;
  await assert.rejects(api.repair(id), /设备/);
  assert.equal(f.writes.length, count);
});

test('错误的忽略规则可在原待办上改正，子目录和路径不变，过期的设置窗口不能覆盖新操作', async () => {
  const f = fixture(), api = f.open();
  f.hooks.before = c => { if (c.body?.ignore?.includes('[')) throw Error('规则无效'); };
  await assert.rejects(api.create({ ...f.opts, outputs: ['dist'], exclude: ['['] }), /规则无效/);
  const state = await f.state(), [{ id, op, settings }] = state.pending;
  assert.equal(op, f.pending()[0].op);
  assert.deepEqual(settings.exclude, ['[']);
  const src = fs.readFileSync(require.resolve('../../local/public/sync.js'), 'utf8');
  const list = {}, form = { scrollIntoView() {} };
  vm.runInNewContext(src.slice(0, src.indexOf('async function syBrowse')) +
    '\nSY.sum = state; renderSyList(); syOpenEdit(state.pending[0].id, state.pending[0].op);',
    { state: { ...state, engine: { ...state.engine, on: true } }, $: sel => sel === '#sy-list' ? list : form, esc: String });
  assert.match(list.innerHTML, /data-act="sy-edit"/);
  assert.match(form.innerHTML, /<textarea[^>]+>\[<\/textarea>/);
  assert.match(form.innerHTML, /dist/);
  const before = f.writes.length;
  await assert.rejects(api.update(id, { op, remotePath: '~/other', exclude: [] }), /待办/);
  assert.equal(f.writes.length, before);
  await assert.rejects(api.update(id, { op, exclude: ['['] }), /规则无效/);
  const [next] = f.pending();
  assert.notEqual(next.op, op);
  await assert.rejects(api.update(id, { op, exclude: [] }), /刷新/);
  await assert.rejects(api.repair(id, op), /刷新/);
  await f.open().update(id, { op: next.op, exclude: ['.git'] });
  assert.equal(f.pending().length, 0);
  assert.deepEqual(f.cfg.sync.folders[id].children, [next.items[1].id]);
  assert.equal(f.cfg.sync.folders[id].remotePath, '/home/test/project');
  assert.ok(f.machines.every(m => !m.folders.get(id).paused && m.rules.get(id).includes('.git')));
  await assert.rejects(api.update(id, { op: next.op, exclude: [] }), /刷新/);
});

test('两端任一运行状态缺失时，同步页不能把未知当成已同步', async () => {
  const f = fixture();
  await f.open().create(f.opts);
  const state = await f.state(), src = fs.readFileSync(require.resolve('../../local/public/sync.js'), 'utf8');
  const show = () => vm.runInNewContext(src.slice(0, src.indexOf('function syProgress')) +
    '\nSY.sum = state; syFState(state.folders[0])[0];', { state });
  assert.match(show(), /未知/);
  state.folders[0].remote.status = { state: 'idle' };
  assert.equal(show(), '已同步');
  state.folders[0].local.status = {};
  assert.match(show(), /未知/);
});

test('切换回收站或设备后丢弃旧响应，确认期间换目录不会还原到另一处', async () => {
  const src = fs.readFileSync(require.resolve('../../local/public/sync.js'), 'utf8');
  const requests = [], writes = [], ACTS = {}, box = {};
  let confirm;
  const ui = vm.runInNewContext(src + '\n({ SY, loadSyBin, renderSyBinHead })', {
    ACTS, document: { addEventListener() {} }, $: id => id === '#sy-bin-f' ? null : box,
    ask: () => new Promise(resolve => { confirm = resolve; }), toast() {}, fmtTime: String, fmtBytes: String, esc: String,
    api: (url, opts) => {
      if (opts) { writes.push(opts.body); return {}; }
      return new Promise(resolve => requests.push(resolve));
    },
  });
  const { bin } = ui.SY;
  ui.SY.sum = { engine: { localId: 'pc', remoteId: 'one' }, folders: [{ id: 'dir', label: '目录' }] };
  ui.renderSyBinHead();
  const result = path => ({ list: [{ path, time: '2026-01-01', size: 12 }], total: 1 });
  const local = ui.loadSyBin();
  bin.side = 'remote';
  const remote = ui.loadSyBin();
  assert.equal(requests.length, 2);
  requests[1](result('VPS.txt'));
  await remote;
  requests[0](result('PC.txt'));
  await local;
  assert.match(box.innerHTML, /VPS\.txt/);
  assert.doesNotMatch(box.innerHTML, /PC\.txt/);
  const restore = ACTS['sy-restore']({ dataset: { i: '0' } });
  bin.id = 'other';
  confirm(true);
  await restore;
  assert.deepEqual(writes, []);
  const old = ui.loadSyBin();
  ui.SY.sum.engine.remoteId = 'two';
  requests[2](result('server-one.txt'));
  await old;
  assert.equal(bin.data, null);
  assert.doesNotMatch(box.innerHTML, /server-one\.txt/);
});

test('同步事务通过签名代理完成主子目录断点恢复、改向、核对与停止', async t => {
  const f = fixture(), dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sync-pair-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const sign = require('../../remote/test/fixtures/window.js').testWindow(dir);
  const device = c => Array(8).fill(c.repeat(7)).join('-');
  const home = fs.realpathSync(dir).replace(/\\/g, '/');
  const local = device('A'), remote = device('B');
  Object.assign(f.pair, { local, remote, home });
  const manage = require('../../remote/sync.js').createManager({
    home, conf: dir, request: async (method, route, body) => {
      if (route === '/rest/system/status') return { status: 200, body: { myID: remote } };
      if (route === '/rest/config/devices/' + local) return { status: 200, body: { deviceID: local, paused: false } };
      const result = await f.service(method, route, body);
      if (method !== 'GET') return { status: 204, body: '' };
      return { status: result === null ? 404 : 200, body: result };
    },
  });
  let lost = false;
  f.hooks.remote = require('../../local/sync.js').remoteRest({
    pair: () => ({ ...f.pair }), sign: b => sign(b).windowProof,
    agentReq: async (route, { method, body }) => {
      assert.equal(route, '/sync/api');
      assert.equal(method, 'POST');
      const value = await manage(JSON.parse(JSON.stringify(body)));
      if (!lost && body.values.method === 'POST') {
        lost = true;
        throw Error('规则回执丢失');
      }
      return { ok: true, value };
    },
  });
  await assert.rejects(f.open().create({ ...f.opts, outputs: ['成品/文档'] }), /回执丢失/);
  const [{ id }] = f.pending();
  await f.open().resumePending();
  assert.deepEqual(f.pending(), []);
  const [kid] = f.cfg.sync.folders[id].children;
  assert.equal(f.machines[1].folders.get(kid).path, home + '/project/成品/文档');
  assert.equal(f.machines[1].folders.get(kid).paused, false);
  await f.open().update(id, { mode: 'two', exclude: ['*.tmp'] });
  assert.equal(f.machines[1].folders.get(id).type, 'sendreceive');
  f.machines[1].rules.set(id, []);
  await f.open().repair(id);
  assert.deepEqual(f.machines[1].rules.get(id), f.machines[0].rules.get(id));
  await f.open().remove(id);
  assert.ok(f.machines.every(m => !m.folders.size));
  assert.deepEqual(f.cfg.sync.folders, {});
});
