'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sessions = require('../sessions.js');

const sid = (n) => `0000000${n}-aaaa-bbbb-cccc-dddddddddddd`;
const L = (o) => JSON.stringify(o);
const user = (content, extra = {}) => L({ type: 'user', message: { role: 'user', content }, timestamp: '2026-12-01T00:00:0' + (extra.n || 0) + 'Z', ...extra });

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsc-sessions-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const HOME = fs.realpathSync.native(tmp);
  const dirs = { default: path.join(HOME, '.claude'), b: path.join(HOME, '.claude-b'), c: path.join(HOME, '.claude-c') };
  fs.mkdirSync(dirs.c); // 没有 projects 目录的账号
  let clock = Date.parse('2026-12-01T00:00:00Z') / 1000;
  const write = (slot, proj, name, lines) => {
    const d = path.join(dirs[slot], 'projects', proj);
    fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, name);
    fs.writeFileSync(f, Array.isArray(lines) ? lines.join('\n') + '\n' : lines);
    clock += 60; fs.utimesSync(f, clock, clock); // 后写的更新
    return f;
  };
  const api = sessions({ HOME, listSlotNames: async () => Object.keys(dirs), slotPaths: (s) => ({ dir: dirs[s] }) });
  return { HOME, dirs, write, api };
}

test('按修改时间从新到旧列出有对话的会话，标题按 手动名 > 自动标题 > 摘要 > 第一句 取', async (t) => {
  const { HOME, write, api } = fixture(t);
  // 1：命令式开头 + 摘要当标题；本地命令输出不算一句话
  write('default', 'p1', sid(1) + '.jsonl', [
    L({ type: 'summary', summary: '旧会话的摘要' }),
    user('<local-command-stdout>ok</local-command-stdout>', { cwd: HOME }),
    user('<command-name>/review</command-name><command-args> 123 </command-args>'),
  ]);
  // 2：自动标题在前、手动名在后、之后又来一个自动标题：手动名胜出；系统提醒从第一句里去掉
  write('default', 'p1', sid(2) + '.jsonl', [
    user('<system-reminder>别管我</system-reminder>  修一下\n登录  bug ', { cwd: HOME }),
    L({ type: 'assistant', message: { content: [{ type: 'text', text: '好' }] } }),
    L({ aiTitle: '自动起的' }), L({ customTitle: '登录修复' }), L({ aiTitle: '后来的自动标题' }),
  ]);
  // 3：只有工具结果、元信息和旁支：没说过话，不列出（但算进 total）
  write('default', 'p2', sid(3) + '.jsonl', [
    user([{ type: 'tool_result', content: 'x' }], { cwd: HOME }),
    user('meta', { isMeta: true }), user('side', { isSidechain: true }),
  ]);
  // 4：别的账号、工作目录在主目录外，不能续聊；内容是数组时只取文字块
  write('b', 'p3', sid(4) + '.jsonl', [user([{ type: 'image' }, { type: 'text', text: '看图' }, { type: 'text', text: '说话' }], { cwd: path.join(path.dirname(HOME), 'elsewhere') })]);
  // 不认的文件：名字不是会话号、空文件
  write('default', 'p1', 'notes.jsonl', [user('x', { cwd: HOME })]);
  write('default', 'p1', sid(5) + '.jsonl', '');

  const r = await api.recent();
  assert.equal(r.total, 4);
  assert.deepEqual(r.list.map((x) => [x.slot, x.sid, x.title, x.prompt]), [
    ['b', sid(4), '看图 说话', '看图 说话'],
    ['default', sid(2), '登录修复', '修一下 登录 bug'],
    ['default', sid(1), '旧会话的摘要', '/review 123'],
  ]);
  assert.deepEqual(r.list.map((x) => x.resumable), [false, true, true]);
  assert.equal(r.list[1].cwd, HOME);
  assert.ok(r.list[1].size > 0 && r.list[1].mtime > r.list[2].mtime);

  // 只要最新的 n 个
  assert.deepEqual((await api.recent(1)).list.map((x) => x.sid), [sid(4)]);
});

test('大文件只读头尾：头里取工作目录和第一句，尾里取后来起的名字', async (t) => {
  const { HOME, write, api } = fixture(t);
  const filler = L({ type: 'assistant', message: { content: 'y'.repeat(1000) } });
  const lines = [user('第一句话', { cwd: HOME })];
  for (let i = 0; i < 300; i++) lines.push(filler); // 约 300 KB：中间部分不读
  lines.push(L({ customTitle: '结尾起的名字' }));
  write('default', 'p', sid(6) + '.jsonl', lines);
  const [s] = (await api.recent()).list;
  assert.ok(s.size > 200 * 1024);
  assert.deepEqual([s.title, s.prompt, s.cwd, s.resumable], ['结尾起的名字', '第一句话', HOME, true]);
});

test('工作目录已删除、或只是名字以主目录开头的目录，都不能续聊', async (t) => {
  const { HOME, write, api } = fixture(t);
  write('default', 'p', sid(7) + '.jsonl', [user('a', { cwd: path.join(HOME, 'gone') })]);
  write('default', 'p', sid(8) + '.jsonl', [user('b', { cwd: HOME + '-other' })]);
  fs.mkdirSync(HOME + '-other');
  t.after(() => fs.rmSync(HOME + '-other', { recursive: true, force: true }));
  const sub = path.join(HOME, 'work');
  fs.mkdirSync(sub);
  write('default', 'p', sid(9) + '.jsonl', [user('c', { cwd: sub })]);
  const r = (await api.recent()).list;
  assert.deepEqual(r.map((x) => x.sid), [sid(9), sid(8), sid(7)]);
  assert.equal(r[1].resumable, false);
  assert.equal(r[2].resumable, false);
  // 主目录下的子目录：VPS（Linux）按「/」判断能续聊；Windows 路径用反斜杠，这条路由只在 VPS 上用，判为不能续聊
  assert.equal(r[0].resumable, process.platform !== 'win32');
});

test('没有任何账号目录时返回空列表', async () => {
  const api = sessions({ HOME: '/nonexistent-home', listSlotNames: async () => ['default'], slotPaths: () => ({ dir: path.join(os.tmpdir(), 'vpsc-sessions-none-' + process.pid) }) });
  assert.deepEqual(await api.recent(), { list: [], total: 0 });
});
