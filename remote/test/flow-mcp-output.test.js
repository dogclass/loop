'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const flow = require('../flow.js');
const { NOTICE, MISSING, readOutputStats } = require('../flow-output-store.js');

function temp(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'loop-mcp-output-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}
// 和真实桥一样走请求、JSON 编解码和 MCP 分页，不起服务、不接触机器上的令牌。
function bridge(conf, handle, { chat = 'chat1', job = '', phone = false } = {}) {
  const file = require.resolve('../flow-mcp.js'), local = createRequire(file), mod = { exports: {} };
  const stdin = new PassThrough(), replies = new EventEmitter(), requests = [];
  const proc = { argv: phone ? ['node', file, '--feishu'] : ['node', file], stdin,
    stdout: { write: message => replies.emit('reply', JSON.parse(message)) },
    env: { VPSC_CONF_DIR: conf, VPSC_FLOW_CHAT: chat, VPSC_FLOW_JOB: job } };
  const http = { request(opts, cb) {
    const request = new EventEmitter(), u = new URL(opts.path, 'http://localhost');
    let body;
    request.write = data => { body = JSON.parse(data); };
    request.end = async () => {
      try {
        requests.push({ method: opts.method, url: u, body });
        const [statusCode, value] = await handle(u.pathname, opts.method, u.searchParams, () => body, 'mcp');
        const response = Object.assign(new PassThrough(), { statusCode });
        cb(response);
        const bytes = Buffer.from(JSON.stringify(value));
        const at = bytes.findIndex(byte => byte > 127);
        if (at >= 0) response.write(bytes.subarray(0, at + 1));
        response.end(bytes.subarray(at + 1));
      } catch (e) { request.emit('error', e); }
    };
    return request;
  } };
  const load = name => name === 'http' ? http : name === 'fs' ? { readFileSync: () => 'test-bridge' } : local(name);
  load.main = mod;
  vm.compileFunction(fs.readFileSync(file, 'utf8'), ['require', 'module', 'process', 'setTimeout'], { filename: file })(
    load, mod, proc, fn => queueMicrotask(fn));
  let i = 0;
  const rpc = async (method, params = {}) => {
    const reply = once(replies, 'reply');
    const bytes = Buffer.from(JSON.stringify({ id: ++i, method, params }) + '\n');
    const at = bytes.findIndex(byte => byte > 127);
    if (at >= 0) stdin.write(bytes.subarray(0, at + 1));
    stdin.write(bytes.subarray(at + 1));
    return (await reply)[0].result;
  };
  return { rpc, requests, tools: mod.exports.TOOLS, call: (name, args = {}) => mod.exports.call(++i, name, args) };
}
const sourceId = text => {
  const id = text.match(/sourceId=([a-f0-9]{32})/);
  assert.ok(id, text.slice(-200));
  return id[1];
};
const rows = n => Array.from({ length: n }, (_, i) => '数据行' + (i + 1)).join('\n');
const original = { id: 'job1', executor: 'codex', status: 'done', title: '测试', answer: '已做完' };
function fixed(conf, detail = original) {
  const registry = flow.controlActions({}, path.join(conf, 'flow'));
  return async (p, method, q, body, source) => {
    if (p === '/flow/act') {
      const { chat, job, action, args } = body();
      assert.equal(method, 'POST');
      assert.equal(action, 'query-output');
      return [200, await registry.act(action, { chat, job, source }, args)];
    }
    if (p === '/flow/status') return [200, { jobs: [detail] }];
    if (p === '/flow/jobs') return [200, { id: detail.id, status: 'queued' }];
    if (p === '/flow/job' && q.get('id') === detail.id) return [200, detail];
    throw Error('多余的请求 ' + p);
  };
}

test('工具在第二页末尾，只读、不能传归属或路径。job_status 参数和描述保持原样，飞书不开放 query_output', async t => {
  const dir = temp(t), mcp = bridge(dir, fixed(dir));
  const a = await mcp.rpc('tools/list'), b = await mcp.rpc('tools/list', { cursor: a.nextCursor });
  assert.equal(a.tools.some(x => x.name === 'query_output'), false);
  assert.equal(mcp.tools.at(-2).name, 'query_output');
  assert.equal(mcp.tools.at(-1).name, 'job_file');
  const jsTool = a.tools.find(x => x.name === 'job_status');
  assert.deepEqual(Object.keys(jsTool.inputSchema.properties), ['id', 'full']);
  assert.equal(jsTool.inputSchema.properties.full.description, 'true = 回复全文，默认摘要');
  assert.equal(jsTool.description, '查一个任务的详情：还在跑的给出最近的进展日志，做完的给出执行者的回复、改了哪些文件、验收结果、为什么要批准。回复超过 1800 字时只给开头和结论段（省你的额度）；要逐行审时再传 full=true。');
  const tool = b.tools.at(-2);
  assert.equal(tool.name, 'query_output');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['sourceId', 'query', 'from', 'lines', 'limit']);
  assert.deepEqual(tool.inputSchema.required, ['sourceId']);
  assert.equal(tool.inputSchema.properties.limit.maximum, 80);
  assert.match(tool.description, /只读.*何时用.*何时不要用/);
  const phone = bridge(dir, fixed(dir), { phone: true });
  const phoneList = (await phone.rpc('tools/list')).tools;
  assert.equal(phoneList.some(x => x.name === 'query_output'), false);
  assert.deepEqual(Object.keys(phoneList.find(x => x.name === 'job_status').inputSchema.properties), ['id', 'full']);
  await assert.rejects(phone.call('query_output', { sourceId: 'a'.repeat(32) }), /电脑控制台/);
  assert.equal(mcp.requests.length + phone.requests.length, 0);
});

test('短报告逐字节保留原样，按显示文本判阈值，超阈值且存失败时恢复同一份旧截断', async t => {
  const dir = temp(t), j = { ...original }, mcp = bridge(dir, fixed(dir, j));
  const status = () => mcp.call('job_status', { id: j.id });
  const end = '\n\n---\n任务 job1 · codex ·  · 状态：完成（没有文件改动）';
  assert.equal(await status(), j.answer + end);
  j.answer = 'a'.repeat(2100);
  const legacy = () => j.answer.slice(0, 700) + '\n\n…（中间省略，全文 ' + j.answer.length +
    ' 字；要逐行看用 job_status full=true）…\n\n' + j.answer.slice(-900) + end;
  assert.equal(await status(), legacy());
  // 7000 ASCII 字符经旧 1800 字摘要后仅 ~1750 字节，未超显示阈值，不建仓、逐字节同旧版
  j.answer = 'a'.repeat(7000);
  assert.equal(await status(), legacy());
  assert.equal(fs.existsSync(path.join(dir, 'flow', 'outputs')), false);
  assert.equal(mcp.requests.length, 3);
  // 中文长回复经旧 1800 字摘要后仍超 4 KB，走输出仓；存失败时回退同一份旧截断
  fs.writeFileSync(path.join(dir, 'flow'), '占住数据目录');
  j.answer = '中'.repeat(7000);
  assert.equal(await status(), legacy() + '\n这次没能存下完整输出，先按原来的方式显示。');
});

test('第 1 条：已结束且验收失败的大输出单，状态行、改动文件行、验收结论行、风险提示原样保留，验收输出可查', async t => {
  const dir = temp(t);
  const verifyOut = '失败根因: AssertionError expected 1 to equal 2\n' +
    Array.from({ length: 220 }, (_, i) => `test-case-${i + 1} FAIL 详情`).join('\n');
  const j = {
    ...original,
    status: 'failed',
    from: 'claude',
    answer: '已尝试修改登录逻辑，详见下方输出。\n' + rows(140),
    fileList: [{ st: 'M', path: 'remote/auth.js' }, { st: 'A', path: 'remote/test/auth.test.js' }],
    sha256: 'b'.repeat(64),
    verify: 'npm test',
    verifyResult: { code: 1, out: verifyOut },
    risk: ['修改鉴权核心逻辑'],
  };
  const mcp = bridge(dir, fixed(dir, j));
  const text = await mcp.call('job_status', { id: j.id, full: true });
  assert.ok(text.includes('\n---\n'));
  assert.ok(text.includes('任务 job1 · codex · Claude 派的 · 状态：失败'));
  assert.ok(text.includes('改动的文件：M remote/auth.js、A remote/test/auth.test.js'));
  assert.ok(text.includes('完整补丁 SHA-256：' + 'b'.repeat(64)));
  assert.ok(text.includes('验收 `npm test`：没通过（退出码 1）'));
  assert.ok(text.includes('需要批准的原因：修改鉴权核心逻辑'));
  assert.ok(text.includes('test-case-220'));
  assert.match(text, /另有 209 处/);
  const errLine = Number(/(\d+): 失败根因/.exec(text)?.[1]);
  assert.ok(errLine > 140);
  const id = sourceId(text);
  assert.match(await mcp.call('query_output', { sourceId: id, from: errLine, lines: 1 }), /失败根因: AssertionError expected 1 to equal 2/);
  const found = await mcp.call('query_output', { sourceId: id, query: '失败根因', limit: 3 });
  assert.match(found, /失败根因: AssertionError/);
});

test('第 2 条：运行中 130 行短日志与改前逐字节相同；200 行日志 + 15 行回复始终可见最新日志行', async t => {
  const dir = temp(t);
  const shortLog = Array.from({ length: 130 }, (_, i) => `line ${i + 1}`).join('\n');
  const j = { id: 'job1', executor: 'codex', status: 'running', title: '运行单', log: shortLog, answer: '' };
  const mcp = bridge(dir, fixed(dir, j));
  const expectedLegacy = '任务 job1 还在进行：执行者在干活\n最近的进展：\n' +
    Array.from({ length: 8 }, (_, i) => `line ${123 + i}`).join('\n');
  const gotShort = await mcp.call('job_status', { id: j.id });
  assert.deepEqual(Buffer.from(gotShort), Buffer.from(expectedLegacy));
  assert.equal(readOutputStats(path.join(dir, 'flow')).count, 0);

  // 运行中：日志 200 行 + 回复 15 行（短行场景 -> 显示文本未超阈值，保留最新 8 行日志）
  j.log = Array.from({ length: 200 }, (_, i) => `log-${i + 1}`).join('\n');
  j.answer = Array.from({ length: 15 }, (_, i) => `reply-${i + 1}`).join('\n');
  const liveNormal = await mcp.call('job_status', { id: j.id });
  assert.ok(liveNormal.includes('log-200'));
  assert.ok(liveNormal.includes('log-193'));
  assert.doesNotMatch(liveNormal, /\blog-1\b/);
  assert.equal(readOutputStats(path.join(dir, 'flow')).count, 0);

  // 运行中：日志 200 行（每行很长使显示文本超 4 KB）+ 回复 15 行 -> 摘要保留最新日志行，且旧行可按编号查回
  j.log = Array.from({ length: 200 }, (_, i) => `log-${i + 1} ` + '进'.repeat(220)).join('\n');
  j.answer = Array.from({ length: 15 }, (_, i) => `reply-${i + 1}`).join('\n');
  const liveBig = await mcp.call('job_status', { id: j.id });
  assert.ok(liveBig.includes('任务 job1 还在进行：执行者在干活'));
  assert.ok(liveBig.includes('log-200 '));
  assert.doesNotMatch(liveBig, /log-1 /);
  const id = sourceId(liveBig);
  assert.match(await mcp.call('query_output', { sourceId: id, query: 'log-1', limit: 2 }), /log-1 /);

  // 运行中的回复很长时，摘要同样留最新的几行，不给最早的
  j.answer = Array.from({ length: 300 }, (_, i) => `reply-${i + 1} ` + '说'.repeat(40)).join('\n');
  const liveAnswer = await mcp.call('job_status', { id: j.id });
  assert.ok(liveAnswer.includes('reply-300 '));
  assert.doesNotMatch(liveAnswer, /reply-1 /);
});

test('job_status、wait 和同步派单都能检索原本会被截掉的中段，query_output 不再被摘要，桥重启后仍限同单同对话', async t => {
  const dir = temp(t), j = { ...original, answer: '头'.repeat(2400) + '\n标记 abc-xyz\n' + '末尾'.repeat(1400) };
  const handle = fixed(dir, j), env = { chat: 'same', job: 'A' }, mcp = bridge(dir, handle, env);
  // full=true 是主控明说要全文：32 KB 以内原样给（和改前逐字节相同），不存、不给编号
  const whole = await mcp.call('job_status', { id: j.id, full: true });
  assert.equal(whole, await bridge(dir, handle, { ...env, phone: true }).call('job_status', { id: j.id, full: true }));
  assert.ok(whole.includes('\n标记 abc-xyz\n') && !/sourceId=/.test(whole));
  assert.equal(readOutputStats(path.join(dir, 'flow')).count, 0);
  for (const [name, args] of [['job_status', { id: j.id }],
    ['wait', { ids: [j.id] }], ['dispatch', { executor: 'codex', prompt: '检查', cwd: '/example' }]]) {
    const text = await mcp.call(name, args);
    assert.ok(text.includes('状态：完成（没有文件改动）'));
    const id = sourceId(text), params = { sourceId: id, query: 'abc-xyz', limit: 1 };
    const peer = bridge(dir, handle, env);
    assert.match(await peer.call('query_output', params), /\d+: 标记 abc-xyz/);
    for (const other of [{ chat: 'same', job: 'B' }, { chat: 'other', job: 'A' }, { chat: 'same' }]) {
      assert.equal(await bridge(dir, handle, other).call('query_output', params), MISSING);
    }
    for (const extra of [{ job: 'A' }, { chat: 'same' }, { path: '../../file' }])
      assert.equal(await peer.call('query_output', { ...params, ...extra }), MISSING);
    const result = await mcp.call('query_output', { sourceId: id, from: 1, lines: 15 });
    assert.ok(result.startsWith(NOTICE));
    assert.doesNotMatch(result, /sourceId=/);
  }
  assert.equal(readOutputStats(path.join(dir, 'flow')).count, 3);
  // 超过 32 KB 的回复，full=true 也只给摘要和编号，中段照样取得到
  const huge = { ...j, answer: '头'.repeat(9000) + '\n标记 far-mark\n' + '末尾'.repeat(3000) };
  const big = await bridge(dir, fixed(dir, huge), env).call('job_status', { id: huge.id, full: true });
  assert.ok(Buffer.byteLength(big) < 2000 && big.includes('状态：完成（没有文件改动）'));
  assert.match(await mcp.call('query_output', { sourceId: sourceId(big), query: 'far-mark', limit: 1 }), /\d+: 标记 far-mark/);
  const terminal = bridge(dir, handle, { chat: '' });
  const id = sourceId(await terminal.call('job_status', { id: j.id }));
  assert.notEqual(await terminal.call('query_output', { sourceId: id }), MISSING);
  assert.equal(await bridge(dir, handle, { chat: '' }).call('query_output', { sourceId: id }), MISSING);
  const jobOnly = { chat: '', job: 'A' };
  const jobResult = await bridge(dir, handle, jobOnly).call('job_status', { id: j.id });
  const lookup = opts => bridge(dir, handle, opts).call('query_output', { sourceId: sourceId(jobResult) });
  assert.ok((await lookup(jobOnly)).startsWith(NOTICE + '\n1: 头'));
  assert.equal(await lookup({ chat: '', job: 'B' }), MISSING);
});

test('无权查看、坏编号和控制面查不到的返回都带警示，连接异常也不会把报错原文直接送回', async t => {
  const conf = temp(t), valid = 'a'.repeat(32);
  const mcp = bridge(conf, () => [403, { error: '不该透出的原因' }]);
  assert.equal(await mcp.call('query_output', { sourceId: '../test' }), MISSING);
  assert.equal(mcp.requests.length, 0);
  assert.equal(await mcp.call('query_output', { sourceId: valid }), MISSING);
  const offline = bridge(conf, () => { throw Error('不该透出的原因'); });
  await assert.rejects(offline.call('query_output', { sourceId: valid }), e => e.message === NOTICE + '\n这次没查到，请稍后再试。');
});

test('查询参数和摘录里的汉字拆在两个数据块里，也能完整查回', async t => {
  const dir = temp(t), j = { ...original, answer: '原原原\n' + rows(139) + '\n⛰️ 雪原标记' };
  const mcp = bridge(dir, fixed(dir, j));
  const id = sourceId(await mcp.call('job_status', { id: j.id }));
  const result = await mcp.rpc('tools/call', { name: 'query_output',
    arguments: { sourceId: id, query: '雪原', limit: 1 } });
  assert.equal(mcp.requests.at(-1).body.args.query, '雪原');
  assert.equal(result.content[0].text, NOTICE + '\n141: ⛰️ 雪原标记');
});

test('第 4/5 条：单行 200 文件 JSON 按行能取到第 200 个；账本原文字节数记实际会返回的那份；运行中日志与看板报错走同一出口', async t => {
  const dir = temp(t), j = { ...original, status: 'running', log: '开工定位\n' + rows(200), answer: rows(300) };
  const files = { files: Array.from({ length: 200 }, (_, i) => ({ path: 'folder/文件-' + i + '.js', score: 1 })) };
  const mock = fixed(dir, j);
  const mcp = bridge(dir, (p, ...rest) => {
    if (p === '/flow/act' && rest[2]().action === 'project-files') return [200, files];
    if (p === '/flow/steps') return [200, { list: files.files.map((f, i) => ({ id: i, title: f.path })) }];
    if (p === '/board/ticket') return [409, { error: rows(140) }];
    return mock(p, ...rest);
  });
  const search = (text, query) => mcp.call('query_output', { sourceId: sourceId(text), query });
  const status = () => mcp.call('job_status', { id: j.id });
  const runSummary = await status();
  assert.ok(runSummary.includes('数据行200'));
  assert.match(await search(runSummary, '开工定位'), /开工定位/);

  // 第 5 条：验收失败未截断输出 > 20 KB，fallback 只截末尾 1500 字，账本原文字节数应等于 fallback 字节数
  const beforeOrig = readOutputStats(path.join(dir, 'flow')).originalBytes;
  const bigOut = '失败根因\n' + rows(1200);
  Object.assign(j, original, { verify: 'check', verifyResult: { code: 1, out: bigOut } });
  const failFallback = j.answer + '\n\n---\n任务 job1 · codex ·  · 状态：完成（没有文件改动）\n验收 `check`：没通过（退出码 1）\n' + bigOut.slice(-1500);
  const failRes = await status();
  assert.ok(failRes.includes('验收 `check`：没通过（退出码 1）'));
  assert.match(await search(failRes, '失败根因'), /失败根因/);
  const deltaOrig = readOutputStats(path.join(dir, 'flow')).originalBytes - beforeOrig;
  assert.equal(deltaOrig, Buffer.byteLength(failFallback));
  assert.ok(deltaOrig < Buffer.byteLength(bigOut));

  // 第 4 条：200 文件单行 JSON（> 6 KB）排成多行后，按行号也能取到最后几个文件
  const pfSummary = await mcp.call('project_files', { project: 'app' });
  assert.match(pfSummary, /JSON 已排成多行/);
  const pfId = sourceId(pfSummary);
  const pfLines = Number(/^(\d+) 行/.exec(pfSummary)[1]);
  assert.match(await mcp.call('query_output', { sourceId: pfId, from: pfLines - 10, lines: 15 }), /文件-199\.js/);
  assert.match(await mcp.call('query_output', { sourceId: pfId, query: '文件-199.js' }), /文件-199\.js/);

  assert.match(await search(await mcp.call('steps', { action: 'list' }), '文件-170.js'), /文件-170\.js/);
  const err = await mcp.rpc('tools/call', { name: 'board_get', arguments: { id: 'BD-1' } });
  assert.equal(err.isError, true);
  assert.equal(err._meta.status, 409);
  assert.match(await search(err.content[0].text, '数据行76'), /数据行76/);
});

test('第 6 条：handoff、executors、lessons、usage 的大返回不摘要也不写仓', async t => {
  const dir = temp(t);
  const bigHandoff = Array.from({ length: 160 }, (_, i) => `交接项 ${i + 1}: ` + '说明'.repeat(20)).join('\n');
  const manyLessons = Array.from({ length: 40 }, (_, i) => ({
    id: 'L' + i, fp: 'fp' + i, repo: '/home/u/app', kind: 'lead', text: `教训 ${i + 1}: ` + '细节'.repeat(40), n: 1, t: Date.now(), title: '单' + i,
  }));
  const manyWeeks = Array.from({ length: 16 }, (_, i) => ({ text: `第 ${i + 1} 周：` + '统计明细'.repeat(120) }));
  const manyCooling = Array.from({ length: 140 }, (_, i) => ({ key: 'model:m' + i, until: Date.now() + 3600000, why: '限流原因 ' + i }));
  const mcp = bridge(dir, async p => {
    if (p === '/flow/handoff') return [200, { text: bigHandoff }];
    if (p === '/flow/lessons') return [200, { list: manyLessons }];
    if (p === '/flow/usage') return [200, { weeks: manyWeeks, monthText: '月账汇总' }];
    if (p === '/flow/status') return [200, { executors: [{ id: 'codex', name: 'Codex', installed: true, loggedIn: true, running: 0 }], cooling: manyCooling }];
    if (p === '/flow/autopick') return [200, { tiers: { codex: { light: { model: 'm1', effort: 'low', efforts: [] } } } }];
    throw Error('意外路径 ' + p);
  });
  const h = await mcp.call('handoff', { action: 'read' });
  assert.equal(h, bigHandoff);
  const ex = await mcp.call('executors');
  assert.ok(Buffer.byteLength(ex) > 4096);
  assert.doesNotMatch(ex, /sourceId=/);
  assert.ok(ex.includes('模型 m139'));
  const ls = await mcp.call('lessons', { action: 'list' });
  assert.ok(Buffer.byteLength(ls) > 4096);
  assert.doesNotMatch(ls, /sourceId=/);
  assert.ok(ls.includes('L39'));
  // usage 的返回带结构化数字（J 单），正文在 content 里；同样原样透传、不摘要
  const usage = await mcp.call('usage', { weeks: 16 });
  const us = usage.content[0].text;
  assert.equal(usage.structuredContent.weeks.length, 16);
  assert.ok(Buffer.byteLength(us) > 4096);
  assert.doesNotMatch(us, /sourceId=/);
  assert.ok(us.includes('第 16 周'));
  assert.equal(fs.existsSync(path.join(dir, 'flow', 'outputs')), false);
});

function control(t, options = {}) {
  const home = temp(t), conf = path.join(home, 'control'), work = path.join(home, 'work');
  fs.mkdirSync(work);
  const c = { id: 'chat1', turns: 4, compactions: [] };
  const f = flow({ HOME: home, CONF_DIR: conf, localControl: false, ...options }, {
    noTimers: true, offlineExecutors: true, getChat: id => id === c.id ? c : null, compactChat: async id => ({ id }),
  });
  t.after(() => f._t.saveNow());
  const j = { ...original, chat: c.id, mode: 'write', node: 'vps', status: 'running', cwd: work, wt: work, root: work, createdAt: Date.now(),
    files: [{ st: 'M', path: '入口.js' }], log: '', from: 'claude', prompt: '测试' };
  f._t.jobs().push(j);
  return { c, f, j, conf, work, make: opts => bridge(conf, f.handle, opts) };
}

test('控制面只把查询开放给主控，注册表是只读，不能用工具参数冒充另一张单或另一个对话', async t => {
  const { f, j, make } = control(t);
  const [code, list] = await f.handle('/flow/actions', 'GET', new URLSearchParams(), null, 'mcp');
  assert.equal(code, 200);
  assert.equal(list.actions.at(-2).id, 'query-output');
  assert.equal(list.actions.at(-1).id, 'job-file');
  const action = list.actions.at(-2);
  assert.equal(action.id, 'query-output');
  assert.equal(action.readonly, true);
  assert.equal(action.auth, 'master');
  assert.deepEqual(action.surfaces, { mcp: 'query_output', vc: null, ui: false });
  j.log = rows(200);
  j.answer = rows(200);
  const mcp = make({ job: 'own' }), id = sourceId(await mcp.call('job_status', { id: j.id }));
  const query = (source, extra = {}, args = {}) => f.handle('/flow/act', 'POST', new URLSearchParams(),
    () => ({ chat: j.chat, job: 'own', action: 'query-output', args: { sourceId: id, ...args }, ...extra }), source);
  for (const src of ['client', 'console', 'feishu', 'relay']) assert.equal((await query(src))[0], 403);
  for (const ctx of [{ chat: 'another' }, { job: 'other' }, { chat: '' }, { job: '' }])
    assert.equal((await query('mcp', ctx))[1].text, MISSING);
  assert.equal((await query('mcp', {}, { chat: j.chat }))[1].text, MISSING);
  assert.match((await query('mcp'))[1].text, /数据行1/);
});

test('C：控制面不再对含 boardSecret 的 MCP 返回整条 403；/flow/file 仍不对主控开放', async t => {
  const marker = 'fixture-board-marker-01';
  const { j, make, f } = control(t, { boardSecret: s => s.includes(marker) });
  j.status = 'done';
  j.answer = '正常回复 ' + marker;
  const text = await make().call('job_status', { id: j.id });
  assert.ok(text.includes(marker));
  assert.equal((await f.handle('/flow/file', 'GET', new URLSearchParams({ id: j.id, path: '入口.js' }), null, 'mcp'))[0], 403);
});

test('第 3/6 条：长补丁保留原预览与指纹、复用编号不占 20 份名额、不破坏代码且仍打码真凭据与节点令牌', async t => {
  const { f, conf, j, make } = control(t);
  const patch = [
    'diff --git a/a.ts b/a.ts',
    '@@ -1,2 +1,6 @@',
    '+const token = getToken(req);',
    '+if (token === x) return;',
    '+  password: string;',
    '+const key = "sk-12345678abcdefgh";',
    '普通行\n'.repeat(76000) + 'diff --git a/b.js b/b.js',
    '+tail marker',
  ].join('\n');
  const sha = createHash('sha256').update(patch).digest('hex');
  Object.assign(j, { status: 'applied', sha256: sha, endedAt: Date.now() });
  fs.writeFileSync(path.join(conf, 'flow', j.id + '.patch'), patch);
  const [code, before] = await f.handle('/flow/job', 'GET', new URLSearchParams({ id: j.id, output: '1' }), null, 'console');
  assert.equal(code, 200);
  assert.equal(before.patch.length, 300000);
  assert.equal(before.patch, patch.slice(0, 300000));
  assert.equal(before.previewCut, true);
  assert.equal(before.patchFull, undefined);
  assert.equal(before.sha256, sha);
  const mcp = make();
  const result = await mcp.call('job_status', { id: j.id });
  assert.ok(result.includes('完整补丁 SHA-256：' + sha));
  assert.ok(result.includes(original.answer));
  assert.doesNotMatch(result, /行，\d+ 字节/);
  const patchId = sourceId(result);
  // 反复查 25 次，补丁编号复用且只存 1 份
  for (let i = 0; i < 24; i++) assert.equal(sourceId(await mcp.call('job_status', { id: j.id })), patchId);
  const outDir = path.join(conf, 'flow', 'outputs');
  assert.equal(fs.readdirSync(outDir).filter(n => n.endsWith('.txt')).length, 1);
  // 第 3 条：补丁里的代码原样，真实样式凭据被打码
  const head = await mcp.call('query_output', { sourceId: patchId, from: 1, lines: 8 });
  assert.ok(head.includes('+const token = getToken(req);'));
  assert.ok(head.includes('+if (token === x) return;'));
  assert.ok(head.includes('+  password: string;'));
  assert.doesNotMatch(head, /sk-12345678abcdefgh/);
  assert.match(head, /\[已打码\]/);
  const tail = await mcp.call('query_output', { sourceId: patchId, query: 'b.js' });
  assert.match(tail, /diff --git a\/b.js b\/b.js\n\d+: \+tail marker/);
  assert.equal(readOutputStats(path.join(conf, 'flow')).count, 0);
  // 节点令牌在到桥之前打码
  const fake = 'fedcba0123456789'.repeat(4);
  const old = f.nodes.redactSecrets;
  t.mock.method(f.nodes, 'redactSecrets', s => old(s).replaceAll(fake, '[已打码]'));
  j.answer = '测试 ' + fake + '\n' + rows(160);
  const response = await mcp.call('job_status', { id: j.id });
  assert.doesNotMatch(response, new RegExp(fake));
  assert.ok(response.includes('完整补丁 SHA-256：' + sha));
  assert.equal((response.match(/sourceId=/g) || []).length, 2);
  assert.equal(readOutputStats(path.join(conf, 'flow')).returnedBytes, Buffer.byteLength(response));
  assert.ok(Buffer.byteLength(response) <= 800);
  for (const file of fs.readdirSync(outDir)) assert.equal(fs.readFileSync(path.join(outDir, file), 'utf8').includes(fake), false);
});

test('回复本身是 diff 时保留原来的全文，日志里只提到 diff 时仍能按编号查', async t => {
  const dir = temp(t), patch = 'diff --git a/test.js b/test.js\n' + rows(200);
  const j = { ...original, answer: patch }, mcp = bridge(dir, fixed(dir, j));
  const read = () => mcp.call('job_status', { id: j.id, full: true });
  const diff = await read();
  assert.ok(diff.startsWith(patch + '\n'));
  assert.doesNotMatch(diff, /行，\d+ 字节/);
  assert.match(await mcp.call('query_output', { sourceId: sourceId(diff), lines: 1 }), /1: diff --git/);
  j.answer = '测试记录\n' + patch;
  const report = await mcp.call('job_status', { id: j.id });
  assert.match(report, /行，\d+ 字节/);
  assert.match(await mcp.call('query_output', { sourceId: sourceId(report), query: 'test.js' }), /2: diff --git/);
});

test('L1-13 MCP 与 HTTP 建单不能冒充 from，飞书和定时任务仍保留受信 from', async (t) => {
  const dir = temp(t), conf = path.join(dir, 'conf');
  const flow = require('../flow.js');
  const { testWindow } = require('./fixtures/window.js');
  const f = flow({ HOME: dir, CONF_DIR: conf }, { noTimers: true, offlineExecutors: true });
  const sign = testWindow(conf);
  const [rc] = await f.handle('/flow/nodes', 'POST', new URLSearchParams(), () => sign({ id: 'worker', name: 'worker', action: 'add' }), 'console');
  assert.equal(rc, 200);
  await f.nodes.handle('worker', '/node/hello', {
    v: 1, node: 'worker', platform: 'linux', version: 'fake', concurrency: 4, requiresApproval: false,
    projects: [{ id: 'demo', label: 'Demo', path: '/tmp/demo' }], executors: [{ id: 'cursor' }, { id: 'agy' }],
  });

  // 正例 1：flow-mcp 桥 body 带 from:'feishu' 时，发送给控制面的载荷强制 from:'claude'
  const mcp = bridge(conf, (p, M, q, body) => f.handle(p, M, q, body, 'mcp'));
  const sent = [];
  const origHandle = f.handle;
  const mcpCapture = bridge(conf, async (p, M, q, body) => {
    const b = body ? await body() : null;
    if (p === '/flow/jobs' && M === 'POST') sent.push(b);
    return origHandle(p, M, q, () => b, 'mcp');
  });
  await mcpCapture.call('dispatch', {
    node: 'worker', project: 'demo', executor: 'cursor', model: 'm',
    mode: 'read', prompt: '查看一下', from: 'feishu', wait: false,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from, 'claude', 'MCP 桥应覆盖 body.from 为 claude');
  const mcpJob = f._t.jobs().at(-1);
  assert.equal(mcpJob.from, 'claude');

  // 正例 2：HTTP 页面请求 body 带 from:'schedule' 时，建出的单 from 仍为 'page'
  const [pageCode, pageBrief] = await f.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    node: 'worker', project: 'demo', executor: 'cursor', model: 'm',
    mode: 'read', prompt: '页面派单', from: 'schedule',
  }), 'console');
  assert.equal(pageCode, 200);
  assert.equal(f._t.jobs().find((x) => x.id === pageBrief.id).from, 'page');

  // 正例 3：直接调 create() 不给 trustedFrom 时忽略 b.from
  const direct = await f._t.create({
    node: 'worker', project: 'demo', executor: 'cursor', model: 'm',
    mode: 'read', prompt: '直接调用', from: 'feishu',
  });
  assert.equal(direct.from, 'page');

  // 反例 1：定时任务内部通道 fire() 建单 from 仍是 'schedule'
  const schedJob = await f._t.fire({
    id: 's1', title: '每日检查', when: '09:00',
    job: { node: 'worker', project: 'demo', executor: 'cursor', model: 'm', mode: 'read', prompt: '定时巡查' },
  }, true);
  assert.equal(schedJob.from, 'schedule');

  // 反例 2：飞书受信通道（source='feishu'）建单 from 仍是 'feishu'
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const confF = path.join(dir, 'conf-f');
  const fakeFeishu = { jobCwd: async () => repoDir };
  const feishuFlow = flow({ HOME: dir, CONF_DIR: confF, localControl: true, getFeishu: () => fakeFeishu }, { noTimers: true, offlineExecutors: true });
  const localNode = feishuFlow.cfg().defaultNode || 'local-pc';
  await feishuFlow.nodes.register({ action: 'add', name: localNode });
  await feishuFlow.nodes.handle(localNode, '/node/hello', {
    v: 1, node: localNode, platform: 'linux', version: 'fake', concurrency: 4, requiresApproval: true,
    projects: [{ id: 'demo', label: 'Demo', path: repoDir }], executors: [{ id: 'agy' }],
  });
  const [fsCode, fsBrief] = await feishuFlow.handle('/flow/jobs', 'POST', new URLSearchParams(), () => ({
    executor: 'agy', prompt: '帮我查一下状态',
  }), 'feishu');
  assert.equal(fsCode, 200, fsBrief.error);
  assert.equal(feishuFlow._t.jobs().find((x) => x.id === fsBrief.id).from, 'feishu');
  void mcp;
});
