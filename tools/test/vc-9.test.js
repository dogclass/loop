'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { callerAuth } = require('../../local/caller-auth.js');
const actionsMod = require('../../remote/actions.js');
const { runVc } = require('../../bin/vc.js');

function temp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-vc9-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startFakeConsole(t, { edition = 'personal', prefix = '/api/vps', extraActions = [], onAct, onJob } = {}) {
  const stateDir = temp(t);
  let auth = null;
  const actCalls = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/api/hello' && req.headers['x-vpsc-nonce']) {
      const hello = auth.hello(req, '1.0.0-test');
      return send(hello ? 200 : 401, hello || { error: 'bad proof' });
    }
    if (!auth.cli(req)) return send(401, { error: 'unauthorized caller' });
    if (u.pathname === prefix + '/flow/actions' && req.method === 'GET') {
      const base = actionsMod.list({ source: 'client' });
      return send(200, { actions: [...base, ...extraActions] });
    }
    if (u.pathname === prefix + '/flow/act' && req.method === 'POST') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw || '{}');
      actCalls.push(body);
      const reply = onAct ? await onAct(body) : { status: 200, data: { ok: true, echo: body } };
      return send(reply.status ?? 200, reply.data ?? {});
    }
    if (u.pathname === prefix + '/flow/job' && req.method === 'GET') {
      const id = u.searchParams.get('id');
      const reply = onJob ? await onJob(id) : { status: 200, data: { id, status: 'done', title: '完成单', executor: 'codex', answer: '搞定' } };
      return send(reply.status ?? 200, reply.data ?? {});
    }
    return send(404, { error: 'not found: ' + u.pathname });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  auth = callerAuth(stateDir, edition, port);
  t.after(() => server.close());
  return { port, stateDir, edition, prefix, actCalls, close: () => new Promise(r => server.close(r)) };
}

test('§10 vc：假 3900 caller-auth 握手、动态生成命令、位置参数与 --flag、--json 与 --wait', async t => {
  let jobPolls = 0;
  const extraAction = {
    id: 'custom-ping',
    slash: null,
    aliases: [],
    title: '动态探测',
    desc: '验证 vc 完全从 /flow/actions 动态生成命令而非手写清单',
    argHint: '<目标>',
    kind: 'panel',
    readonly: true,
    scope: ['global'],
    surfaces: { vc: 'dynping', mcp: null, ui: false },
    auth: 'any',
    args: { target: { type: 'string', required: true }, count: { type: 'integer' } },
    pinned: 0,
    enabled: true,
    why: '',
  };
  const fake3900 = await startFakeConsole(t, {
    edition: 'personal',
    prefix: '/api/vps',
    extraActions: [extraAction],
    onAct: (b) => {
      if (b.action === 'status') {
        return { status: 200, data: { scope: 'global', running: 2, awaiting: 1, queued: 0, nodesOnline: 3, nodesTotal: 3, gatewayToday: 1.5 } };
      }
      if (b.action === 'dispatch') {
        return { status: 200, data: { id: 'j-wait-1', status: 'queued', executor: b.args.executor, title: '派单测试' } };
      }
      return { status: 200, data: { received: b } };
    },
    onJob: (id) => {
      jobPolls++;
      return {
        status: 200,
        data: jobPolls < 2
          ? { id, status: 'running', executor: 'codex', title: '派单测试' }
          : { id, status: 'done', executor: 'codex', title: '派单测试', answer: '全部通过' },
      };
    },
  });

  const run = async (argv) => {
    const logs = [], errs = [];
    const code = await runVc(argv, {
      personalPort: fake3900.port,
      personalState: fake3900.stateDir,
      loopPort: 1, // 不可达端口
      loopState: temp(t),
      pollMs: 10,
      ssh: () => { throw new Error('3900 在线时不应调用 ssh'); },
      log: s => logs.push(s),
      err: s => errs.push(s),
    });
    return { code, out: logs.join('\n'), err: errs.join('\n') };
  };

  // 1. 人话输出 vs --json 原样输出
  const stHuman = await run(['status']);
  assert.equal(stHuman.code, 0);
  assert.match(stHuman.out, /在跑 2/);
  assert.match(stHuman.out, /在线节点 3\/3/);

  const stJson = await run(['status', '--json']);
  assert.equal(stJson.code, 0);
  assert.deepEqual(JSON.parse(stJson.out), {
    scope: 'global', running: 2, awaiting: 1, queued: 0, nodesOnline: 3, nodesTotal: 3, gatewayToday: 1.5,
  });

  // 2. 服务端动态下发的新 surfaces.vc 命令无需硬编码即可调用，且位置参数 + 整数 --flag 正确解析
  const dyn = await run(['dynping', 'node-a', '--count', '3', '--json']);
  assert.equal(dyn.code, 0);
  assert.deepEqual(JSON.parse(dyn.out).received, {
    action: 'custom-ping',
    args: { target: 'node-a', count: 3 },
  });

  // 3. dispatch 位置参数 + 布尔与键值参数 + --wait 轮询直到完成
  const disp = await run(['dispatch', 'codex', 'worker:demo', '修测试', '--write', '--verify', 'npm test', '--level', 'heavy', '--wait', '--json']);
  assert.equal(disp.code, 0, disp.err);
  assert.equal(jobPolls, 2);
  assert.equal(JSON.parse(disp.out).status, 'done');
  const sentDispatch = fake3900.actCalls.find(c => c.action === 'dispatch');
  assert.deepEqual(sentDispatch.args, {
    executor: 'codex',
    target: 'worker:demo',
    prompt: '修测试',
    write: true,
    verify: 'npm test',
    level: 'heavy',
    wait: true,
  });

  // 4. 参数错误退出码 2
  const badArg = await run(['job']); // 缺少必填 <id>
  assert.equal(badArg.code, 2);
  const badFlag = await run(['status', '--not-a-flag']);
  assert.equal(badFlag.code, 2);
});

test('§10 vc：3900 不在时自动连回环 3920；窗口动作退出码 3 且不发请求；无控制台时只读走 ssh 而写动作绝不走 ssh', async t => {
  // 1. 3900 关闭，3920（loop）在线 → 自动握手并调用 3920
  const fake3920 = await startFakeConsole(t, {
    edition: 'loop',
    prefix: '/api',
    onAct: (b) => ({ status: 200, data: { files: [{ path: 'src/app.js', score: 0 }], total: 1, truncated: false, source: 'git', fromLoop: b.args.q } }),
  });

  let sshCount = 0;
  const callLoop = async (argv) => {
    const logs = [], errs = [];
    const code = await runVc(argv, {
      personalPort: 1,
      personalState: temp(t),
      loopPort: fake3920.port,
      loopState: fake3920.stateDir,
      ssh: () => { sshCount++; return ''; },
      log: s => logs.push(s),
      err: s => errs.push(s),
    });
    return { code, out: logs.join('\n'), err: errs.join('\n') };
  };

  const loopFiles = await callLoop(['files', 'home-pc:demo', 'app', '--json']);
  assert.equal(loopFiles.code, 0, loopFiles.err);
  assert.equal(JSON.parse(loopFiles.out).fromLoop, 'app');
  assert.equal(sshCount, 0);

  // 2. 只认窗口的动作（approve、revert、patrol）：不发 POST /flow/act、不调 ssh，打印提示并退出码 3
  const beforeActs = fake3920.actCalls.length;
  for (const [cmd, id] of [['approve', 'j-88'], ['revert', 'j-99'], ['patrol', '']]) {
    const res = await callLoop(id ? [cmd, id] : [cmd]);
    assert.equal(res.code, 3, cmd);
    assert.match(res.err, /这一步只能在窗口里点/);
    if (id) assert.ok(res.err.includes(id), cmd);
  }
  assert.equal(fake3920.actCalls.length, beforeActs, '窗口动作不应发出 POST /flow/act');
  assert.equal(sshCount, 0);

  // 3. 3900 与 3920 都不在：只读动作走 ssh 退路，写动作提示「先开控制台」（退出码 1）且绝不调 ssh
  await fake3920.close();
  const sshCalls = [];
  const callOffline = async (argv) => {
    const logs = [], errs = [];
    const code = await runVc(argv, {
      personalPort: 1,
      personalState: temp(t),
      loopPort: 1,
      loopState: temp(t),
      ssh: (remoteCmd, opts) => {
        sshCalls.push({ remoteCmd, opts });
        return JSON.stringify({ scope: 'global', running: 0, awaiting: 0, queued: 0, nodesOnline: 1, nodesTotal: 1, gatewayToday: 0 }) + '\n200';
      },
      log: s => logs.push(s),
      err: s => errs.push(s),
    });
    return { code, out: logs.join('\n'), err: errs.join('\n') };
  };

  // 写动作：cancel、dispatch、retry、btw 都不调 ssh
  for (const writeArgv of [['cancel', 'j-1'], ['retry', 'j-1'], ['dispatch', 'codex', '~/repo', 'test'], ['btw', '你好']]) {
    const r = await callOffline(writeArgv);
    assert.equal(r.code, 1, writeArgv[0]);
    assert.match(r.err, /先开控制台/, writeArgv[0]);
  }
  assert.equal(sshCalls.length, 0, '写动作绝不能触发 ssh 退路');

  // 离线下的窗口动作依然退出码 3 且不触发 ssh
  const offApprove = await callOffline(['approve', 'j-77']);
  assert.equal(offApprove.code, 3);
  assert.equal(sshCalls.length, 0);

  // 只读动作：status 触发 ssh 退路成功返回
  const offStatus = await callOffline(['status', '--json']);
  assert.equal(offStatus.code, 0, offStatus.err);
  assert.equal(sshCalls.length, 1);
  assert.equal(JSON.parse(offStatus.out).nodesOnline, 1);
});
