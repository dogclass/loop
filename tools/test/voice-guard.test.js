'use strict';
// 语音 V2 ⑦：语音代码和 Claude 账号隔开的守卫（fail-closed：guard:ok 不放行、旧账不算数）
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../guard.js');

const rule = guard.LINE_RULES.find((r) => r.id === 'voice-isolation');

test('语音守卫：扫语音的服务端、云端、页面脚本，不扫别的', () => {
  assert.ok(rule, '有这条规则');
  assert.equal(rule.strict, true, 'fail-closed');
  assert.equal(rule.deep, true, '子目录 local/public 也扫');
  for (const f of ['local/voice.js', 'local/voice-cloud.js', 'local/voice-worker.js', 'local/voice-new-thing.js', 'local/public/voice.js']) assert.ok(rule.files(f), f);
  for (const f of ['local/server.js', 'remote/voice.js', 'local/public/loop/loop-pages.js', 'local/voiceover/x.js']) assert.equal(rule.files(f), false, f);
});

test('语音守卫：拦住 Anthropic 地址、改环境变量、碰 .claude 凭据目录（正例）', () => {
  const bad = [
    "fetch('https://api.anthropic.com/v1/messages')",
    "const u = 'https://claude.ai/api/organizations'",
    'process.env.DASHSCOPE_API_KEY = key;',
    "process.env['OPENAI_API_KEY'] = k",
    'process.env.X ??= k',
    'process.env = { ...process.env, K: k }',
    'Object.assign(process.env, { K: k })',
    'delete process.env.K',
    "Reflect.set(process.env, 'K', k)",
    "path.join(os.homedir(), '.claude', '.credentials.json')",
    "fs.readFileSync(home + '/.claude.json')",
    "const dir = '~/.claude-2'",
    'const d = process.env.CLAUDE_CONFIG_DIR',
  ];
  for (const l of bad) assert.equal(rule.test(l), true, '漏掉 ' + l);
});

test('语音守卫：正常写法不误拦（反例）', () => {
  const good = [
    'const env = { ...process.env, VPSC_VOICE_RT: rt() };',
    "if (process.env.VPSC_DEBUG === '1') log(x)",
    "const lang = process.env.LANG || 'zh'",
    'env.LD_LIBRARY_PATH = [libDir, env.LD_LIBRARY_PATH].join(":")',
    "const base = 'https://dashscope.aliyuncs.com/compatible-mode/v1'",
    "fd.append('model', c.model)",
    "const label = '本机识别（Fun-ASR-Nano）'",
  ];
  for (const l of good) assert.equal(rule.test(l), false, '误拦 ' + l);
});

test('语音守卫：现有语音文件干净；guard:ok 放不过、旧账不算数', () => {
  const cur = guard.scan();
  assert.deepEqual(cur.counts['voice-isolation'], {}, '现有语音代码一处都不许有');
  assert.equal(guard.lineHits(rule, "process.env.K = 'x'; // guard:ok 想放行也不行"), true);
  assert.equal(guard.lineHits(rule, "  // 注释里提到 https://claude.ai 不算"), false);
  const other = guard.LINE_RULES.find((r) => r.id === 'empty-catch');
  assert.equal(guard.lineHits(other, 'try { x() } catch {} // guard:ok 别的规则照旧认'), false);
  const src = require('node:fs').readFileSync(require.resolve('../guard.js'), 'utf8');
  assert.match(src, /old = r\.strict \? 0 :/, '比对旧账时 strict 规则按 0 算');
  assert.match(src, /if \(r\.strict\) continue; \/\/ fail-closed 的规则不建旧账/);
});
