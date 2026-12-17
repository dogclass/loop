'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { windowSigner } = require('../../local/window-sign.js');
const { accept } = require('../../local/node-approval.js');
const proto = require('../node-proto.js');

test('签名绑定 taint，Windows 本机拒绝已签的外部单', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-taint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const signer = windowSigner(dir);
  const config = { projects: [{ id: 'demo', executors: ['codex'], verify: [] }] };
  const spec = { v: 1, id: 'job', attempt: 1, executor: 'codex', project: 'demo', subdir: '', prompt: '检查', title: '检查',
    mode: 'read', model: '', account: '', effort: '', verify: '', retries: 0, timeouts: { runMs: 1000, verifyMs: 500 } };
  const sign = taint => {
    const s = { ...spec, taint };
    assert.equal(proto.startFields(s).taint, taint === true ? true : undefined); // 只在为 true 时进签名
    return { ...s, approval: signer.sign({ action: 'node-approve', id: s.id, specHash: proto.specHash(s) }) };
  };
  const run = (s, platform) => accept(dir, signer.publicKey, s, config, Date.now(), platform);
  const external = sign(true);
  assert.throws(() => run(external, 'win32'), /外部来源的单不在本机跑/);
  assert.throws(() => run({ ...external, taint: false }, 'win32'), /窗口签名与任务不符/);
  assert.throws(() => run({ ...external, taint: 'false' }, 'win32'), /字段无效/);
  assert.doesNotThrow(() => run(external, 'linux'));
  assert.doesNotThrow(() => run(sign(false), 'win32'));
});

test('设置、节点列表、开跑窗口与单详情显示验收原文', () => {
  const elements = new Map();
  const $ = key => {
    if (!elements.has(key)) elements.set(key, { value: '', options: [], closest: () => ({}), addEventListener() {} });
    return elements.get(key);
  };
  const context = vm.createContext({ $, Element: class {}, ACTS: {}, store: { get: (_, d) => d }, document: { addEventListener() {} },
    esc: v => String(v ?? '').replaceAll('<', '&lt;'), fmtDay: String, setTimeout() {}, setInterval() {} });
  for (const file of ['jobview.js', 'flow.js', 'local-node.js']) vm.runInContext(fs.readFileSync(require.resolve('../../local/public/' + file), 'utf8'), context);
  const run = exp => vm.runInContext(exp, context);
  const risk = '这台电脑上的执行者没有沙箱：能读写整台电脑的文件、能联网。只跑你自己（窗口、飞书）或主控 Claude 派的单；外部来源（GitHub Issues、云端信号）的单只会在 VPS 上跑。别在这台电脑放用不着的私钥和浏览器保存的密码。';
  const note = '这台电脑未开启运行隔离，AI 能访问这台电脑上的文件'; // N2 ④-5 开跑卡说人话后的措辞（意思不变：没隔离就明说）
  context.config = { projects: [], executors: Object.fromEntries(['codex','agy','claude','opencode'].map(id => [id, { bin: '' }])) };
  for (const platform of ['win32', 'linux']) {
    context.platform = platform;
    run("nodeSettings({ platform, config, running: [], logs: [], checks: {} })");
    assert.equal($('#local-node').innerHTML.includes(risk), platform === 'win32');
    run("FL.nodes = [{ name: 'pc', platform, projects: [], executors: [] }]; renderNodes()");
    assert.equal($('#fl-nodes').innerHTML.includes(risk), platform === 'win32');
    const html = run("nodeStartHtml({ start: { prompt: '检查' }, status: 'awaiting-start', nodePlatform: platform })");
    assert.match(run("nodeStartHtml({ start: { prompt: '本轮补充', board: { index: 2 } }, status: 'running', nodePlatform: platform })"), /本轮补充/);
    assert.equal(html.includes(note), platform === 'win32');
  }
  for (const code of [0,1]) {
    context.code = code;
    assert.match(run("FL.detail.job = { id:'job',status:'awaiting',verify:'npm test',verifyResult:{code,base:{code:1,n:2},out:''} }; flDetailHtml('job')"), /起点就挂 2 条/);
  }
  assert.match(run("FL.detail.job = { id: 'job', taint: { why: '<外部>' }, status: 'done' }; flDetailHtml('job')"), /来源：外部（&lt;外部>）/);
});

test('Windows 节点文档说明安全边界和低权限账户的下一步', require('../../tools/test/need-cloud.js').privateDoc('docs/windows-native-plan.md'), () => {
  const doc = fs.readFileSync(path.join(__dirname, '../../docs/windows-native-plan.md'), 'utf8');
  const section = doc.split('## 安全边界')[1];
  for (const words of ['整台电脑', '飞书', '窗口签', 'GitHub Issue', '需要你处理', 'VPS', '下一步：低权限本地账户']) {
    assert.ok(section.includes(words), words);
  }
});
