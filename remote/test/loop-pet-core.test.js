'use strict';
// 回环萌宠纯逻辑（local/public/loop/pet/pet-core.js）：状态机、动作包格式与回退链、文件名关键字归类、执行者和单子状态的映射。
// 验收 docs/acceptance/loop-pet-1.md「本机测试」。全部用假时钟，不硬等。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../../local/public/loop/pet/pet-core.js');

// 假时钟：schedule 记下到点时间，advance 按时间顺序触发
function clock() {
  let t = 1000, n = 0;
  const timers = new Map();
  return {
    now: () => t,
    schedule: (fn, ms) => { timers.set(++n, { fn, at: t + ms }); return n; },
    cancel: (id) => timers.delete(id),
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); t = due[1].at; due[1].fn();
      }
      t = end;
    },
    get pending() { return timers.size; },
  };
}
function machine() {
  const c = clock(), seen = [];
  const m = core.createMachine({ now: c.now, schedule: c.schedule, cancel: c.cancel, onChange: (s) => seen.push(s) });
  return { c, m, seen };
}

test('状态机：优先级 failed > waiting > running = review > jump = wave > idle', () => {
  const { c, m } = machine();
  assert.equal(m.state, 'idle');
  m.set('waiting'); assert.equal(m.state, 'waiting');
  m.pulse('jump'); assert.equal(m.state, 'waiting', '等你批准时摸头不盖过等待');
  m.set('failed'); assert.equal(m.state, 'failed');
  m.set('review'); assert.equal(m.state, 'review');
  m.pulse('wave'); assert.equal(m.state, 'review', '审查中打招呼不盖过审查');
  m.set('idle'); assert.equal(m.state, 'idle');
  m.pulse('wave'); assert.equal(m.state, 'wave', '空闲时打招呼');
  c.advance(core.TIMES.pulseMs - 1); assert.equal(m.state, 'wave');
  c.advance(1); assert.equal(m.state, 'idle', '播 1.2 秒后回落');
  assert.ok(core.RANK.failed > core.RANK.waiting && core.RANK.waiting > core.RANK.running && core.RANK.running === core.RANK.review
    && core.RANK.review > core.RANK.jump && core.RANK.jump === core.RANK.wave && core.RANK.wave > core.RANK.idle && core.RANK.idle > core.RANK.sleep);
  assert.throws(() => m.set('jump'), /业务状态/);
  assert.throws(() => m.pulse('failed'), /jump/);
});

test('状态机：running 至少显示 800ms，更急的状态立刻切换', () => {
  const { c, m, seen } = machine();
  m.set('running'); c.advance(100);
  m.set('idle'); assert.equal(m.state, 'running', '刚开始跑就结束：先撑满 800ms');
  m.set('running'); m.set('review'); assert.equal(m.state, 'running', '同级的 review 也等');
  c.advance(core.TIMES.runningMin - 101); assert.equal(m.state, 'running');
  c.advance(1); assert.equal(m.state, 'review');
  m.set('running'); c.advance(50);
  m.set('waiting'); assert.equal(m.state, 'waiting', '等你批准比在跑急，立刻换');
  m.set('running'); c.advance(50);
  m.set('failed'); assert.equal(m.state, 'failed');
  assert.deepEqual(seen, ['running', 'review', 'running', 'waiting', 'running', 'failed']);
});

test('状态机：60 秒没活动睡着，新活动先 jump 再切到目标状态', () => {
  const { c, m } = machine();
  c.advance(core.TIMES.sleepAfter - 1); assert.equal(m.state, 'idle');
  c.advance(1); assert.equal(m.state, 'sleep');
  m.set('running'); assert.equal(m.state, 'jump', '睡着时来了单子：先跳一下');
  c.advance(core.TIMES.pulseMs); assert.equal(m.state, 'running');
  c.advance(10 * core.TIMES.sleepAfter); assert.equal(m.state, 'running', '在跑不睡');
  m.set('idle'); c.advance(core.TIMES.runningMin); assert.equal(m.state, 'idle');
  c.advance(core.TIMES.sleepAfter - core.TIMES.runningMin - 1); m.activity();
  c.advance(core.TIMES.sleepAfter - 1); assert.equal(m.state, 'idle', '有活动重新计时');
  c.advance(1); assert.equal(m.state, 'sleep');
  m.activity(); assert.equal(m.state, 'jump', '普通活动也叫醒');
  c.advance(core.TIMES.pulseMs); assert.equal(m.state, 'idle');
  m.sleepNow(); assert.equal(m.state, 'sleep');
  m.pulse('wave'); assert.equal(m.state, 'jump', '叫醒先跳');
});

test('状态机：动作测试条预览不管优先级，到时回到原来的状态；dispose 后不再排定时器', () => {
  const { c, m } = machine();
  m.set('failed');
  m.preview('sleep'); assert.equal(m.state, 'sleep');
  c.advance(core.TIMES.previewMs); assert.equal(m.state, 'failed');
  assert.throws(() => m.preview('dance'), /没有这个状态/);
  m.set('idle'); m.dispose();
  assert.equal(c.pending, 0);
});

test('动作包格式：manifest 校验、文件名清洗、缺状态按回退链补', () => {
  const ok = core.validateManifest({ id: 'my-cat', name: '  小猫\n', model: 'codex', engine: 'actionpack', actions: { idle: ['idle.webp', 'idle.webp'], jump: 'happy.png', dance: ['x.png'] },
    dialogues: { jump: ['开心', '', 'x'.repeat(99)], nope: ['?'] }, author: 'me', license: 'CC BY-NC' }, { files: ['idle.webp', 'happy.png'] });
  assert.deepEqual(ok, { id: 'my-cat', name: '小猫', model: 'codex', engine: 'actionpack', actions: { idle: ['idle.webp'], jump: ['happy.png'] },
    dialogues: { jump: ['开心', 'x'.repeat(60)] }, author: 'me', license: 'CC BY-NC' });
  assert.deepEqual(core.packFiles(ok), ['idle.webp', 'happy.png']);
  const base = { id: 'a', name: 'a', model: 'claude', engine: 'actionpack', actions: { idle: ['i.png'] } };
  const bad = (patch, re, opt) => assert.throws(() => core.validateManifest({ ...base, ...patch }, opt), re);
  bad({ id: '../x' }, /id/); bad({ id: 'A' }, /id/); bad({ name: ' ' }, /名字/); bad({ model: 'gpt' }, /model/);
  bad({ engine: 'v2-spritesheet' }, /engine/); bad({ actions: { jump: ['j.png'] } }, /idle/);
  bad({ actions: { idle: ['../evil.png'] } }, /不合规/); bad({ actions: { idle: ['a.svg'] } }, /不合规/); bad({ actions: { idle: ['a.exe'] } }, /不合规/);
  bad({}, /不在包里/, { files: ['other.png'] });
  bad({ actions: { idle: Array.from({ length: 9 }, (_, i) => i + '.png') } }, /最多 8/);
  assert.throws(() => core.validateManifest(null), /对象/);
  assert.equal(core.validateManifest({ ...base, actions: { idle: ['c.svg'] } }, { svg: true }).actions.idle[0], 'c.svg', '内置占位包认 svg');
  // 清洗：只留最后一段、去控制字符、怪字符换下划线、扩展名小写、不是图片返回空
  assert.equal(core.cleanName('..\\..\\x/待机 01.PNG'), '待机_01.png');
  assert.equal(core.cleanName('.hidden.webp'), 'hidden.webp');
  assert.equal(core.cleanName('a\u0000b<>.gif'), 'ab.gif');
  assert.equal(core.cleanName('a b<>c.gif'), 'a_b_c.gif');
  assert.equal(core.cleanName('run.apng'), 'run.apng');
  assert.equal(core.cleanName('x.svg'), ''); assert.equal(core.cleanName('x.svg', { svg: true }), 'x.svg');
  assert.equal(core.cleanName('manifest.json'), ''); assert.equal(core.cleanName('.png'), ''); assert.equal(core.cleanName(null), '');
  // 回退链
  const r = (actions, s) => core.resolveAction(actions, s);
  assert.deepEqual(r({ idle: ['i'], running: ['r'] }, 'review'), { state: 'running', files: ['r'] });
  assert.deepEqual(r({ idle: ['i'] }, 'review'), { state: 'idle', files: ['i'] });
  assert.deepEqual(r({ idle: ['i'], jump: ['j'] }, 'wave'), { state: 'jump', files: ['j'] });
  assert.deepEqual(r({ idle: ['i'], jump: ['j'] }, 'waiting'), { state: 'idle', files: ['i'] }, 'waiting 直接回 idle，不经过 jump');
  assert.deepEqual(r({ idle: ['i'], running: ['r'] }, 'sleep'), { state: 'idle', files: ['i'] });
  assert.deepEqual(r({ idle: ['i'], failed: ['f'] }, 'failed'), { state: 'failed', files: ['f'] });
  assert.equal(r({}, 'idle'), null);
  assert.deepEqual(core.FALLBACK.review, ['running', 'idle']); assert.deepEqual(core.FALLBACK.wave, ['jump', 'idle']);
});

test('选包：选过的那套优先（内置导入同名分得开），没选过或选的已删掉就用这个角色的默认内置包', () => {
  const b = (id, model) => ({ id, model, builtin: true });
  const builtin = [b('claude-genki', 'claude'), b('claude-quiet', 'claude'), b('codex-zzp', 'codex'), b('gemini-twin', 'gemini'), b('gemini-cat', 'gemini'), b('generic', 'generic')];
  const imported = [{ id: 'claude-quiet', model: 'claude', builtin: false }, { id: 'cat', model: 'gemini', builtin: false }];
  const pick = (model, want) => core.packRef(core.pickPack(builtin, imported, model, want));
  assert.equal(pick('claude'), 'b:claude-genki', '没选过：默认元气版');
  assert.equal(pick('gemini'), 'b:gemini-twin');
  assert.equal(pick('codex'), 'b:codex-zzp');
  assert.equal(pick('generic'), 'b:generic');
  assert.equal(pick('claude', 'b:claude-quiet'), 'b:claude-quiet', '同角色换一套');
  assert.equal(pick('claude', 'u:claude-quiet'), 'u:claude-quiet', '导入的同名包分得开');
  assert.equal(pick('gemini', 'u:cat'), 'u:cat');
  assert.equal(pick('claude', 'b:gemini-cat'), 'b:claude-genki', '选的是别的角色的包不认');
  assert.equal(pick('claude', 'b:claude'), 'b:claude-genki', '老版本存的占位包记号找不到时回到默认');
  // 默认包缺了：用这个角色别的内置包；这个角色一个都没有：第一个内置包
  assert.equal(core.packRef(core.pickPack(builtin.slice(1), [], 'claude')), 'b:claude-quiet');
  assert.equal(core.packRef(core.pickPack([b('generic', 'generic')], [], 'codex')), 'b:generic');
  assert.equal(core.pickPack([], [], 'claude'), null);
});

test('内置包：一个角色可以有几套，目录名 = manifest id，默认那套都在；正式立绘八种状态齐、透明 webp 每张 ≤ 60 KB；通用角色保留占位 SVG', () => {
  const fs = require('node:fs'), path = require('node:path');
  const dir = path.join(__dirname, '../../local/public/loop/pet/packs');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['claude-genki', 'claude-quiet', 'codex-zzp', 'gemini-cat', 'gemini-twin', 'generic']);
  const byModel = {};
  for (const id of fs.readdirSync(dir)) {
    const files = fs.readdirSync(path.join(dir, id)).filter((f) => f !== 'manifest.json');
    const m = core.validateManifest(JSON.parse(fs.readFileSync(path.join(dir, id, 'manifest.json'), 'utf8')), { files, svg: true });
    assert.equal(m.id, id, '目录名和 manifest id 一致（本机服务按这个认包）');
    (byModel[m.model] ||= []).push(id);
    for (const s of core.STATES) assert.ok(core.resolveAction(m.actions, s), id + ' ' + s + ' 能回退到图');
    // 只放图片、manifest 和授权文件，不带草稿、脚本、原图
    for (const f of files) assert.ok(core.packFiles(m).includes(f) || f === 'LICENSE.txt', id + ' 多了 ' + f);
    if (m.model === 'generic') {
      for (const f of core.packFiles(m)) assert.match(fs.readFileSync(path.join(dir, id, f), 'utf8'), /<svg[\s\S]*<text[^>]*>[^<]+<\/text>/, id + ' 占位图标着角色名');
      continue;
    }
    assert.deepEqual(Object.keys(m.actions).sort(), [...core.STATES].sort(), id + ' 八种状态都有自己的图');
    for (const f of core.packFiles(m)) {
      const b = fs.readFileSync(path.join(dir, id, f));
      assert.ok(f.endsWith('.webp') && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP', id + '/' + f + ' 是 webp');
      assert.ok(b.length <= 60 * 1024, id + '/' + f + ' 不超过 60 KB');
    }
  }
  assert.deepEqual(Object.keys(byModel).sort(), [...core.MODELS].sort(), '每个角色都有内置包');
  for (const m of core.MODELS) {
    const [id, first] = core.DEFAULT_PACK[m];
    assert.ok(byModel[m].includes(id), m + ' 的默认包 ' + id + ' 在');
    assert.ok(fs.existsSync(path.join(dir, id, first)), m + ' 先显示的 ' + first + ' 在');
  }
  assert.deepEqual([core.DEFAULT_PACK.claude[0], core.DEFAULT_PACK.gemini[0], core.DEFAULT_PACK.codex[0], core.DEFAULT_PACK.generic[0]], ['claude-genki', 'gemini-twin', 'codex-zzp', 'generic']);
  // Codex 形象另有授权（CC BY-NC-SA 4.0），授权文件随包
  assert.match(fs.readFileSync(path.join(dir, 'codex-zzp', 'LICENSE.txt'), 'utf8'), /ZipZipPipe[\s\S]*CC BY-NC-SA 4\.0/);
});
