'use strict';
// N2 ④-4：视频文件夹（混合存底）里的 Code 会话也走派单的规矩：原片由系统设为只读、成品写到 输出/<会话号-第几轮>/、
// 跑完解开并记下产出；下一轮知道上一轮的输出在哪；普通 Git 文件夹不受影响
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const createCodeSession = require('../code-session.js');
const hybrid = require('../../local/node-hybrid.js');

function mkTemp(t) {
  // Windows 的临时目录在 AppData（受保护位置），放用户目录下
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.homedir() : os.tmpdir(), 'code-video-')));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return dir;
}

// 假 Claude：从提示词里读出输出目录，往里写成品；顺手试着改原片，把改没改成写进成品；提示词原样记下
const FAKE = `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (args.includes('--version')) { process.stdout.write('claude 2.1.331\\n'); process.exit(0); }
if (args.includes('--help')) { process.stdout.write('  --permission-mode <mode>  Permission mode (default, acceptEdits, auto, plan)\\n  --permission-prompt-tool <tool>\\n'); process.exit(0); }
const i = args.indexOf('--tools');
if (i >= 0 && args[i + 1] === 'default') { emit({ type: 'system', subtype: 'init', session_id: 'probe', tools: ['Read'] }); setTimeout(() => process.exit(0), 300); return; }
let prompt = fs.readFileSync(0, 'utf8');
if (args.includes('--input-format')) prompt = JSON.parse(prompt.trim()).message.content.find((x) => x.type === 'text').text;
if (prompt.trim() === '/context') process.exit(1);
if (process.env.FAKE_PROMPT_LOG) fs.appendFileSync(process.env.FAKE_PROMPT_LOG, JSON.stringify(prompt) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: 'vid-sid', model: 'claude-sonnet-5-5', cwd: process.cwd(), tools: ['Read', 'Write', 'Bash'] });
const m = prompt.match(/这一轮的输出文件写到：(.+?)（/);
let blocked = 'no-note';
if (m) {
  try { fs.appendFileSync(path.join(process.cwd(), '素材', 'raw.mp4'), 'x'); blocked = 'no'; } catch (e) { blocked = 'yes'; }
  fs.writeFileSync(path.join(m[1], '降噪.mp4'), blocked);
}
emit({ type: 'assistant', message: { usage: { input_tokens: 100 }, content: [{ type: 'text', text: 'video ' + blocked }] } });
emit({ type: 'result', session_id: 'vid-sid', total_cost_usd: 0.01 });
`;

function setup(t) {
  const root = mkTemp(t);
  const home = path.join(root, 'home'), conf = path.join(root, 'conf'), bins = path.join(root, 'bins'), vid = path.join(root, '宣传视频');
  for (const d of [home, conf, bins, path.join(vid, '素材')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(vid, '素材', 'raw.mp4'), 'raw-bytes');
  fs.writeFileSync(path.join(vid, '脚本.txt'), '第3集\n');
  // 回环建过的混合存底：只提交小文件，带标记
  const git = (...a) => cp.execFileSync('git', a, { cwd: vid, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(vid, '.git', hybrid.MARK), 'v1\n');
  hybrid.writeExclude(vid, ['素材/raw.mp4']);
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  const fake = path.join(bins, 'fake-claude.js');
  fs.writeFileSync(fake, FAKE);
  const log = path.join(root, 'prompts.log');
  const prev = process.env.FAKE_PROMPT_LOG;
  process.env.FAKE_PROMPT_LOG = log;
  t.after(() => { if (prev === undefined) delete process.env.FAKE_PROMPT_LOG; else process.env.FAKE_PROMPT_LOG = prev; });
  const cs = createCodeSession({
    HOME: home, CONF_DIR: conf, local: { env: { VPSC_LOCAL_CONTROL: '1' }, dirs: () => [vid] },
    bins: { claude: { cmd: process.execPath, args: [fake] } }, getNodes: () => [], platformName: process.platform, autoBase: true,
  });
  t.after(() => cs.close());
  const get = (p, q = {}) => cs.handle(p, 'GET', new URLSearchParams(q), async () => ({}), 'console');
  const post = (p, b = {}) => cs.handle(p, 'POST', new URLSearchParams(), async () => b, 'console');
  // 等这一轮结束；视频轮还要等收尾（解锁、记产出）做完
  const turn = async (body, { video = true } = {}) => {
    const [c, b] = await post('/flow/code/session', { action: 'send', executor: 'claude', cwd: vid, ...body });
    assert.equal(c, 200, b.error);
    for (const end = Date.now() + 30000; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) {
      const [, d] = await get('/flow/code/session', { id: b.id });
      const last = d.turns?.at(-1);
      if (!d.running && last?.endedAt && (!video || last.outputs)) return d;
    }
    throw Error('等这一轮做完超时');
  };
  const prompts = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { vid, conf, turn, prompts };
}

test('视频文件夹的 Code 会话：原片只读、成品进 输出/<会话-第几轮>/、跑完解开；下一轮知道上一轮输出在哪', async (t) => {
  const h = setup(t);
  const d1 = await h.turn({ text: '给第3集降噪' });
  const t1 = d1.turns.at(-1);
  assert.match(t1.outputs.dir, /^输出\/[\w]{1,8}-1$/);
  assert.deepEqual(t1.outputs.files.map((f) => f.path), ['降噪.mp4']);
  const made = path.join(h.vid, ...t1.outputs.dir.split('/'), '降噪.mp4');
  assert.equal(fs.readFileSync(made, 'utf8'), 'yes', '跑的时候原片写不进去');
  assert.equal(fs.readFileSync(path.join(h.vid, '素材', 'raw.mp4'), 'utf8'), 'raw-bytes');
  fs.appendFileSync(path.join(h.vid, '素材', 'raw.mp4'), ''); // 跑完解开了
  assert.ok(d1.msgs.some((m) => m.role === 'sys' && /这一轮的成品在 输出\/.+降噪\.mp4/.test(m.text)));
  assert.deepEqual(fs.readdirSync(path.join(h.conf, 'code-video')).filter((n) => n.endsWith('.json')), [], '锁的记录清掉了');

  const d2 = await h.turn({ id: d1.id, text: '再调亮一点' });
  assert.match(d2.turns.at(-1).outputs.dir, /-2$/);
  const p2 = h.prompts().at(-1);
  assert.match(p2, /上一轮的输出在：/);
  assert.ok(p2.includes(path.join(h.vid, ...t1.outputs.dir.split('/'))));
});

test('不是回环建的混合存底（普通 Git 文件夹）：不锁、不建输出文件夹', async (t) => {
  const h = setup(t);
  fs.rmSync(path.join(h.vid, '.git', hybrid.MARK));
  const d = await h.turn({ text: '看看' }, { video: false });
  assert.equal(d.turns.at(-1).outputs, undefined);
  assert.equal(fs.existsSync(path.join(h.vid, hybrid.OUT_DIR)), false);
  assert.equal(h.prompts().at(-1).includes('这一轮的输出文件写到'), false);
});
