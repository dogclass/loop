'use strict';
if (!require('./need-cloud.js')(__filename)) return; // 要用 cloud/：开源导出版没有云端时整份跳过
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const { mask } = require('../../cloud/conf');

test('敏感配置按父键整体遮盖，只有明确的备份密钥文件位置可见', () => {
  const hidden = '（已配）';
  assert.deepEqual(mask({
    mail: { accessKeySecret: '/private', type: 'test' }, tokens: [{ value: 'x' }], secret: { inner: 'y' },
    backup: { keyFile: '/dir/file', oss: { keyFile: '/inner' } }, more: [{ password: 'z', secret: '' }],
  }), {
    mail: { accessKeySecret: hidden, type: 'test' }, tokens: hidden, secret: hidden,
    backup: { keyFile: '/dir/file', oss: { keyFile: hidden } }, more: [{ password: hidden, secret: '' }],
  });
});

test('配置 CLI 不把整组 JSON 或解析出错的配置片段写到日志', () => {
  const source = fs.readFileSync(require.resolve('../../cloud/conf'), 'utf8');
  function cli(args, config) {
    const output = [];
    const log = x => output.push(x);
    let written, status = 0;
    const mockFs = {
      readFileSync: file => file === 0 ? '{"secret":"private"}' : config,
      writeFileSync: (_, v) => { written = JSON.parse(v); }, statSync: () => ({ mode: 0o600 }),
      chmodSync() {}, renameSync() {}, rmSync() {},
    };
    const mod = {};
    vm.runInNewContext(source, {
      console: { log, error: log }, process: { argv: ['node', 'conf', ...args], stdin: {}, exit: code => { status = code; } },
      module: mod, require: Object.assign(() => mockFs, { main: mod }),
    });
    assert.doesNotMatch(output.join('\n'), /private/);
    return { written, status };
  }
  assert.deepEqual(cli(['set', 'conf', 'mail', '--json'], '{}'), { written: { mail: { secret: 'private' } }, status: 0 });
  assert.equal(cli(['show', 'conf'], '{"secret": private}').status, 1);
});
