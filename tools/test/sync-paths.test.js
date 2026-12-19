'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const syncFolders = require('../../local/sync-folders.js');

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-sync-path-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'repo'), outside = root + '-old';
  for (const dir of [root, outside]) fs.mkdirSync(dir);
  const copy = 'file.sync-conflict-20261128-090000-ABCDEFG.md';
  const writes = [];
  const pair = { local: 'l', remote: 'r', home: '/home/test' };
  const folder = { id: 'id', path: root, paused: false, type: 'sendreceive', devices: [{ deviceID: 'l' }, { deviceID: 'r' }] };
  const cfg = { sync: { folders: { id: { localPath: root, localDevice: 'l', remoteDevice: 'r' } } } };
  const api = syncFolders({
    getCfg: () => cfg,
    ids: () => ({ ...pair }),
    lrest: async (method, url) => {
      if (method !== 'GET') writes.push(url);
      return url === '/rest/config/folders' ? [folder] : folder;
    },
    rrest: async () => [],
    log: () => {},
  });
  return { api, root, outside, copy, writes, pair, folder, cfg };
}

async function checkLink(t, type) {
  const { api, root, outside, copy, writes } = fixture(t);
  fs.writeFileSync(path.join(outside, copy), 'outside');
  fs.symlinkSync(outside, path.join(root, 'linked'), type);
  for (const keep of ['orig', 'copy']) {
    await assert.rejects(api.resolveConflict({ folder: 'id', copy: 'linked/' + copy, keep }), /链接|重解析点/);
  }
  await assert.rejects(api.restore('id', 'local', [{ path: 'linked/new.md', time: 'test' }]), /链接|重解析点/);
  assert.deepEqual(writes, []);
  assert.equal(fs.readFileSync(path.join(outside, copy), 'utf8'), 'outside');
  assert.equal(fs.existsSync(path.join(outside, 'file.md')), false);
  if (process.platform === 'win32') {
    await assert.rejects(api.create({ label: 'test', localPath: root, remotePath: '~/project', outputs: ['linked/new'] }), /链接|重解析点/);
    assert.equal(fs.existsSync(path.join(outside, 'new')), false);
    assert.deepEqual(writes, []);
  }
}
test('同步冲突、恢复拒绝穿越目录链接', { skip: process.platform === 'win32' }, (t) => checkLink(t, 'dir'));
test('Windows 同步冲突、恢复和新建输出目录拒绝目录联接', { skip: process.platform !== 'win32' }, (t) => checkLink(t, 'junction'));
test('冲突替换检查两端，普通副本能改名到不存在的正文', async (t) => {
  const { api, root, outside, copy } = fixture(t);
  fs.writeFileSync(path.join(root, copy), 'copy');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(outside, 'missing'), path.join(root, 'file.md'));
    await assert.rejects(api.resolveConflict({ folder: 'id', copy, keep: 'copy' }), /链接/);
    fs.unlinkSync(path.join(root, 'file.md'));
  }
  await api.resolveConflict({ folder: 'id', copy, keep: 'copy' });
  assert.equal(fs.readFileSync(path.join(root, 'file.md'), 'utf8'), 'copy');
  fs.writeFileSync(path.join(root, copy), 'next');
  await api.resolveConflict({ folder: 'id', copy, keep: 'orig' });
  assert.equal(fs.existsSync(path.join(root, copy)), false);
});

test('冲突只列当前设备对，切换设备、目录改向或设置未完成时不能删改副本', async t => {
  const { api, root, outside, copy, pair, folder, cfg } = fixture(t);
  const resolve = keep => api.resolveConflict({ folder: folder.id, copy, keep });
  for (const dir of [root, outside]) fs.writeFileSync(path.join(dir, copy), '保留');
  assert.equal((await api.conflicts())[0].copy, copy);
  pair.remote = 'other';
  assert.deepEqual(await api.conflicts(), []);
  await assert.rejects(resolve('orig'), /设备/);
  pair.remote = 'r';
  folder.path = outside;
  assert.deepEqual(await api.conflicts(), [], '路径改向的文件夹不列冲突，也不让整页报错');
  await assert.rejects(resolve('copy'), /路径/);
  folder.path = root;
  folder.type = 'sendonly';
  await assert.rejects(resolve('orig'), /方向/);
  folder.type = 'sendreceive';
  cfg.sync.pending = { id: { items: [{ id: folder.id }] } };
  assert.deepEqual(await api.conflicts(), []);
  await assert.rejects(resolve('copy'), /未完成/);
  for (const dir of [root, outside]) {
    assert.equal(fs.readFileSync(path.join(dir, copy), 'utf8'), '保留');
    assert.equal(fs.existsSync(path.join(dir, 'file.md')), false);
  }
});
