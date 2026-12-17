'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const proto = require('../node-proto.js');
const { windowSigner } = require('../../local/window-sign.js');
const { accept } = require('../../local/node-approval.js');
const spec = { v: 1, id: 'j1', attempt: 1, project: 'p', subdir: '', mode: 'write', executor: 'codex', model: '', effort: '',
  account: '', prompt: '工作', verify: 'npm test', retries: 1, timeouts: { runMs: 300, verifyMs: 200 }, title: '工作' };
const project = { id: 'p', executors: ['codex'], verify: ['npm test'] };
test('批准指纹只取执行字段，顺序和重派不影响，每个执行字段均绑定', () => {
  const h = proto.specHash(spec);
  assert.notEqual(proto.specHash({ ...spec, timeouts: { ...spec.timeouts, verifyMs: 1 } }), h);
  assert.notEqual(proto.specHash({ ...spec, carry: { sha256: 'a'.repeat(64) } }),
    proto.specHash({ ...spec, carry: { sha256: 'b'.repeat(64) } }));
  const reordered = Object.fromEntries(Object.entries(spec).reverse());
  assert.equal(proto.specHash({ ...reordered, attempt: 2, timeouts: { verifyMs: 200, runMs: 300 } }), h);
  for (const [k,v] of Object.entries({ id: 'j2', project: 'other', subdir: 'src', mode: 'read', executor: 'agy', model: 'large',
    effort: 'high', prompt: 'changed', verify: '', retries: 2, timeouts: { ...spec.timeouts, runMs: 100 }, carry: { sha256: 'a'.repeat(64) } }))
    assert.notEqual(proto.specHash({ ...spec, [k]: v }), h, k);
});
test('本机独立验签、原文清单、持久防重放及三次重派', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const signer = windowSigner(dir), at = Date.now();
  const signed = s => ({ ...s, approval: signer.sign({ action: 'node-approve', id: s.id, specHash: proto.specHash(s) }) });
  const job = signed(spec);
  const run = (s, time = Date.now()) => accept(dir, signer.publicKey, s, { projects: [project] }, time);
  for (const b of [{ ...job, prompt: '变了' }, { ...job, id: 'j2' }, { ...job, approval: { ...job.approval, key: 'a'.repeat(64) } },
    signed({ ...spec, verify: 'npm test ' }), signed({ ...spec, project: 'q' }), signed({ ...spec, executor: 'agy' })])
    assert.throws(() => run(b), /本机拒绝/);
  assert.throws(() => run(job, at - 10), /时间/);
  assert.throws(() => run(job, at + 7201000), /时间/);
  run(job);
  assert.throws(() => run(job), /重放/);
  for (const attempt of [2,3,4]) run({ ...job, attempt });
  assert.throws(() => run({ ...job, attempt: 5 }), /重放/);
});
