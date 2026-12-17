'use strict';
// 私密检查回放：拿仓库历史上每个提交的补丁当作「执行者交上来的补丁」，配一份和真实登录文件同结构、值随机的假凭据，
// 按工作流的补丁检查（VPS remote/flow.js 与节点 local/node-work.js 同一套）逐个判：命中当单凭据原文 = 整单作废（应为 0），
// 长得像凭据 = 只标待核对（照常交补丁），分开计数。
// 用法：node tools/private-check-replay.js [提交数，默认 400]。只打印提交号、文件、行号和命中类别，不打印内容。
// 正常代码改动都应当通过；有命中就说明规则会误伤正常开发，改规则或改那段测试数据。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { privateDiagnostics } = require('../remote/flow-private-output.js');

const ROOT = path.resolve(__dirname, '..');
const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 512 << 20 });
const rnd = (n) => crypto.randomBytes(n).toString('base64url').slice(0, n);

// 和真实登录文件同结构的假凭据（反重力、Codex、Claude 常见字段）
function fakeLogins() {
  return [
    { access_token: 'ya29.' + rnd(255), token_type: 'Bearer', refresh_token: '1//' + rnd(124), id_token_email: rnd(8) + '@gmail.com', expiry: '2026-12-31T00:00:00Z' },
    { OPENAI_API_KEY: null, tokens: { id_token: 'eyJ' + rnd(40) + '.' + rnd(40) + '.' + rnd(40), access_token: 'eyJ' + rnd(60), refresh_token: rnd(40), account_id: crypto.randomUUID() }, last_refresh: '2026-12-01T00:00:00Z' },
    { claudeAiOauth: { accessToken: 'sk' + '-ant-oat01-' + rnd(80), refreshToken: 'sk' + '-ant-ort01-' + rnd(80), expiresAt: 1796553111849, scopes: ['user:inference'], subscriptionType: 'max' } },
  ];
}

function checker() {
  const d = privateDiagnostics();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-replay-'));
  try {
    for (const [i, login] of fakeLogins().entries()) {
      const f = path.join(dir, i + '.json');
      fs.writeFileSync(f, JSON.stringify(login));
      const fd = fs.openSync(f, 'r');
      try { d.credential(fd); } finally { fs.closeSync(fd); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return d;
}

function replay(limit = 400) {
  const d = checker();
  const commits = git('rev-list', '--no-merges', '-n', String(limit), 'HEAD').split('\n').filter(Boolean);
  const bad = [];
  let flagged = 0;
  for (const c of commits) {
    const patch = Buffer.from(git('show', '--binary', '--format=', '--src-prefix=a/', '--dst-prefix=b/', c));
    const hits = d.patchHits(patch);
    if (!hits.length) continue;
    if (hits.some((h) => h.exact)) bad.push({ commit: c.slice(0, 8), why: hits.map((h) => h.file ? `${h.file}:${h.line}` : '位置不明') });
    else flagged++;
  }
  return { total: commits.length, bad, flagged };
}

module.exports = { replay, checker, fakeLogins };

if (require.main === module) {
  const { total, bad, flagged } = replay(Number(process.argv[2]) || 400);
  for (const b of bad) console.log(b.commit, b.why.slice(0, 5).join('  '), b.why.length > 5 ? `等 ${b.why.length} 处` : '');
  console.log(`\n回放 ${total} 个提交：整单作废 ${bad.length} 个；只标待核对、补丁照常交 ${flagged} 个`);
  process.exitCode = bad.length ? 1 : 0;
}
