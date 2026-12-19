'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const sysSh = fs.readFileSync(path.join(ROOT, 'remote', 'setup', 'sys.sh'), 'utf8');
const installSh = fs.readFileSync(path.join(ROOT, 'remote', 'install.sh'), 'utf8');

test('L3-03：sys.sh 与 install.sh 静态安全检查（无固定 /tmp 名、口令长度检查、local.json 原子写、Node 先解压临时目录）', () => {
  // sys.sh：不能再出现固定 /tmp/xxx 文件名，必须用 mktemp -d + trap 清理
  assert.ok(!/\/tmp\/[\w.$"-]+/.test(sysSh), 'sys.sh 不应使用固定 /tmp 文件名');
  assert.ok((sysSh.match(/mktemp -d/g) || []).length >= 2, 'sys.sh 下载 Chrome/Selkies 均应使用 mktemp -d');
  assert.ok((sysSh.match(/trap 'rm -rf -- "\$T"' EXIT/g) || []).length >= 2, 'sys.sh 临时目录应带 EXIT trap 清理');

  // install.sh：无固定 /tmp 路径
  assert.ok(!/\/tmp\/[\w.$"-]+/.test(installSh), 'install.sh 不应使用固定 /tmp 文件名');

  // install.sh：口令生成必须循环补足并断言长度
  assert.match(installSh, /gen_alnum\s*\(\)\s*\{/);
  assert.match(installSh, /while \[ "\$\{#out\}" -lt "\$len" \]/);
  assert.match(installSh, /\[ "\$\{#out\}" -eq "\$len" \]/);
  assert.match(installSh, /gen_alnum 8 >"\$CONF\/vnc\.pass"/);
  assert.match(installSh, /gen_alnum 20 >"\$CONF\/fec\.key"/);
  assert.ok(!/head -c 64 \/dev\/urandom \| tr -dc/.test(installSh), '不应再用单次 head -c 64 | tr -dc 生成口令');

  // install.sh：local.json 必须走同目录临时文件 + mv 原子替换
  assert.ok(!/>"\$CONF\/local\.json"/.test(installSh), 'local.json 不应直接重定向写入目标文件');
  assert.match(installSh, /mktemp "\$CONF\/\.local\.json\.XXXXXXXX"/);
  assert.match(installSh, /mv -f -- "\$local_tmp" "\$CONF\/local\.json"/);

  // install.sh：Node 22 必须先解压到临时目录、校验 --version 后再 mv 替换
  assert.ok(!/tar -xJ -C "\$NODE22"/.test(installSh), 'Node 不应直接解压到 $NODE22 目标目录');
  assert.match(installSh, /NODE_TMP=\$\(mktemp -d "\$APP\/\.node22\.XXXXXXXX"\)/);
  assert.match(installSh, /tar -xJ -C "\$NODE_TMP" --strip-components=1/);
  assert.match(installSh, /"\$NODE_TMP\/bin\/node" --version/);
  assert.match(installSh, /mv -- "\$NODE_TMP" "\$NODE22"/);
});

test('L3-03：从 install.sh 抽出的口令生成函数连跑 100 次长度均为 20，脚本通过 bash -n 语法检查', () => {
  const fnMatch = installSh.match(/gen_alnum\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, '应在 install.sh 中找到 gen_alnum 函数');
  const hasBash = spawnSync('bash', ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0;
  if (!hasBash) {
    assert.equal(process.platform, 'win32', '非 Windows 环境应具备 bash');
    return;
  }
  const syn1 = spawnSync('bash', ['-n', path.join(ROOT, 'remote', 'setup', 'sys.sh')], { encoding: 'utf8', windowsHide: true });
  assert.equal(syn1.status, 0, syn1.stderr);
  const syn2 = spawnSync('bash', ['-n', path.join(ROOT, 'remote', 'install.sh')], { encoding: 'utf8', windowsHide: true });
  assert.equal(syn2.status, 0, syn2.stderr);

  const script = `set -euo pipefail\n${fnMatch[0]}\nfor i in $(seq 1 100); do\n  gen_alnum 20\n  printf '\\n'\ndone\n`;
  const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.equal(lines.length, 100);
  for (const pw of lines) {
    assert.equal(pw.length, 20, '口令长度必须严格为 20：' + pw);
    assert.match(pw, /^[A-Za-z0-9]{20}$/);
  }
});
