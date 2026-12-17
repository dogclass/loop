'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { windowVerifier, checkKeyWrite, keyDir } = require('../window-proof.js');
const { testWindow } = require('./fixtures/window.js');

test('窗口签名绑定实际动作、单号、补丁和提交说明，拒绝篡改、过期、重放', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-sign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sign = testWindow(dir), verify = windowVerifier(dir);
  const b = { id: 'j1', action: 'approve', sha256: 'a'.repeat(64), commit: '提交说明' };
  const signed = sign(b);
  assert.throws(() => verify(b), /请更新本机控制台/);
  for (const changes of [{ id: 'j2' }, { action: 'continue' }, { sha256: 'b'.repeat(64) }, { commit: '另一条' }]) {
    assert.throws(() => verify({ ...signed, ...changes }), /校验失败/);
  }
  for (const changes of [{ at: signed.windowProof.at + 1 }, { nonce: '0'.repeat(32) }, { signature: '0'.repeat(128) }]) {
    assert.throws(() => verify({ ...signed, windowProof: { ...signed.windowProof, ...changes } }), /校验失败/);
  }
  for (const skew of [-125000, 125000]) assert.throws(() => verify(sign(b, Date.now() + skew)), /过期/);
  verify(signed);
  assert.throws(() => verify(signed), /已使用/);
  verify(sign({ id: 'r1', action: 'continue' }));
  fs.rmSync(path.join(dir, keyDir), { recursive: true });
  assert.throws(() => verify(sign(b)), /公钥.*重连.*重新部署/);
});

test('文件接口拒绝写入 SSH 公钥目录及其内容，旁边的普通目录仍可上传', () => {
  const conf = path.resolve('conf');
  for (const [dir, name] of [[conf, keyDir], [path.join(conf, keyDir), 'new.pub'], [path.join(conf, keyDir, 'sub'), 'key']]) {
    assert.throws(() => checkKeyWrite(conf, dir, name), { status: 403 });
  }
  checkKeyWrite(conf, path.join(conf, keyDir + '-old'), 'new.pub');
});
