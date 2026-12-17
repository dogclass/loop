'use strict';
// 回环萌宠的纯逻辑：状态机、动作包格式（manifest + 回退链）、文件名关键字归类、执行者 → 角色和单子 / Code 会话 → 状态的映射。
// 不碰 DOM：窗口里挂成 window.LoopPetCore，本机服务（local/pet.js）和测试直接 require 同一份。验收 docs/acceptance/loop-pet-1.md P1 第 1、2、3、5 项。
(function (root, make) {
  const api = make();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LoopPetCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // ---------------------------------------------------------------- 状态
  const STATES = ['idle', 'running', 'waiting', 'review', 'failed', 'wave', 'jump', 'sleep'];
  const BASE = ['idle', 'running', 'waiting', 'review', 'failed']; // 跟着业务走的状态；jump / wave 是一下子的，sleep 由没活动的时间算出来
  // 优先级：failed > waiting > running = review > jump = wave > idle > sleep
  const RANK = { failed: 5, waiting: 4, running: 3, review: 3, jump: 2, wave: 2, idle: 1, sleep: 0 };
  const TIMES = { runningMin: 800, pulseMs: 1200, sleepAfter: 60000, previewMs: 2400 };

  // 状态机。时钟和定时器可以注入（测试用假时钟）；onChange(显示的状态) 只在变了时调。
  // set(业务状态) / pulse('jump'|'wave') / activity() / preview(任意状态) / sleepNow()
  function createMachine(opt = {}) {
    const now = opt.now || (() => Date.now());
    const schedule = opt.schedule || ((fn, ms) => setTimeout(fn, ms));
    const cancel = opt.cancel || ((t) => clearTimeout(t));
    const onChange = opt.onChange || (() => {});
    const T = { ...TIMES, ...(opt.times || {}) };
    const t0 = now();
    let base = 'idle', shown = 'idle', shownAt = t0, lastAct = t0, pulse = null, wake = 0, prev = null, timer = null, dead = false;

    function want(t) {
      if (prev && t < prev.until) return prev.state; // 动作测试条：点哪个看哪个，不管优先级
      if (wake > t) return 'jump'; // 睡着时来了新活动：先跳一下再切过去
      let s = base;
      if (pulse && t < pulse.until && RANK[pulse.state] > RANK[s]) s = pulse.state;
      if (s === 'idle' && t - lastAct >= T.sleepAfter) s = 'sleep';
      // 在跑至少显示 runningMin：终端刷屏时不闪；比它急的（等你 / 出错）立刻换
      if (shown === 'running' && s !== 'running' && RANK[s] <= RANK.running && t - shownAt < T.runningMin) s = 'running';
      return s;
    }
    function plan(t) {
      if (timer !== null) cancel(timer);
      timer = null;
      if (dead) return;
      const marks = [];
      if (prev) marks.push(prev.until);
      marks.push(wake);
      if (pulse) marks.push(pulse.until);
      if (shown === 'running') marks.push(shownAt + T.runningMin);
      if (base === 'idle' && shown !== 'sleep') marks.push(lastAct + T.sleepAfter);
      const next = Math.min(...marks.filter((x) => x > t));
      if (Number.isFinite(next)) timer = schedule(update, next - t);
    }
    function update() {
      const t = now();
      if (prev && t >= prev.until) prev = null;
      if (pulse && t >= pulse.until) pulse = null;
      const s = want(t);
      if (s !== shown) { shown = s; shownAt = t; onChange(s); }
      plan(t);
    }
    // 有新活动：记下时间；睡着的先叫醒（跳一下）
    function touch(t) {
      if (shown === 'sleep') wake = t + T.pulseMs;
      lastAct = t;
    }
    plan(t0); // 一开机就开始数睡眠时间
    return {
      get state() { return shown; },
      get base() { return base; },
      set(s) {
        if (!BASE.includes(s)) throw new Error('萌宠业务状态只能是 ' + BASE.join(' / '));
        if (s === base) return;
        base = s; touch(now()); update();
      },
      pulse(s) {
        if (s !== 'jump' && s !== 'wave') throw new Error('一下子的动作只有 jump / wave');
        // 被更急的状态压着时不排队：等审查完再补一个招手就不对了，只算一次活动
        const t = now(); touch(t); pulse = RANK[s] > RANK[base] ? { state: s, until: t + T.pulseMs } : null; update();
      },
      activity() { touch(now()); update(); },
      preview(s) {
        if (!STATES.includes(s)) throw new Error('没有这个状态：' + s);
        const t = now(); lastAct = t; prev = { state: s, until: t + T.previewMs }; update();
      },
      sleepNow() { if (base !== 'idle') return; lastAct = now() - T.sleepAfter; pulse = null; wake = 0; update(); },
      dispose() { dead = true; if (timer !== null) cancel(timer); timer = null; },
    };
  }

  // ---------------------------------------------------------------- 动作包格式
  // manifest.json：{ id, name, model, engine: 'actionpack', actions: { 状态: [文件…] }, dialogues?, author?, license? }，图片和它放在同一层。
  // 内置包（local/public/loop/pet/packs/<包 id>/）和导入的包（<数据>/control/pets/<id>/）同一种格式；内置包多认 svg（占位图）。
  // 一个角色可以有几套内置包，没选过时用 DEFAULT_PACK 这一套（[包 id, 服务还没回话时先显示的待机图]）。
  const MODELS = ['claude', 'codex', 'gemini', 'generic'];
  const DEFAULT_PACK = { claude: ['claude-genki', 'idle.webp'], codex: ['codex-zzp', 'idle.webp'], gemini: ['gemini-twin', 'idle.webp'], generic: ['generic', 'generic.svg'] };
  const IMAGE_EXT = ['webp', 'png', 'gif', 'apng'];
  const LIMITS = { files: 64, perState: 8, packBytes: 20 * 1024 * 1024, lines: 12, lineChars: 60 };
  // 缺了的状态按回退链补：review → running → idle，waiting → idle，wave → jump → idle，sleep → idle；其余直接用 idle
  const FALLBACK = { idle: [], running: ['idle'], waiting: ['idle'], review: ['running', 'idle'], failed: ['idle'], wave: ['jump', 'idle'], jump: ['idle'], sleep: ['idle'] };
  const extOf = (n) => (/\.([a-z0-9]+)$/i.exec(n) || [])[1]?.toLowerCase() || '';

  // 文件名清洗：只留最后一段，去掉控制字符，奇怪字符换成 _，不许点开头；扩展名小写。认不出图片扩展名返回 ''。
  // 本机服务只收「清洗后不变」的名字，所以界面先洗好再发。
  function cleanName(raw, { svg = false } = {}) {
    let s = String(raw == null ? '' : raw).normalize('NFC').split(/[\\/]/).pop();
    s = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[^\w.\-一-鿿]+/g, '_').replace(/_+/g, '_').replace(/^[._]+/, '');
    const ext = extOf(s);
    if (!ext || !(IMAGE_EXT.includes(ext) || (svg && ext === 'svg'))) return '';
    const stem = s.slice(0, -ext.length - 1).replace(/[._]+$/, '').slice(0, 56);
    return stem ? stem + '.' + ext : '';
  }
  const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

  // 校验并整理 manifest；files 给了就要求 actions 里的文件都在里面。出错抛中文说明。
  function validateManifest(raw, { files = null, svg = false } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('manifest.json 不是一个对象');
    const has = files ? new Set(files) : null;
    const id = String(raw.id || '');
    if (!ID_RE.test(id)) throw new Error('动作包 id 只能用小写字母、数字、- 和 _，最长 40 个字');
    const name = text(raw.name, 40);
    if (!name) throw new Error('动作包要有名字');
    if (!MODELS.includes(raw.model)) throw new Error('model 只能是 ' + MODELS.join(' / '));
    if (raw.engine !== 'actionpack') throw new Error("engine 要写 'actionpack'（精灵图格式第 2 版再做）");
    if (!raw.actions || typeof raw.actions !== 'object' || Array.isArray(raw.actions)) throw new Error('actions 要按状态列出图片');
    const actions = {};
    for (const s of STATES) {
      let list = raw.actions[s];
      if (list == null) continue;
      if (typeof list === 'string') list = [list];
      if (!Array.isArray(list)) throw new Error(`actions.${s} 要是文件名列表`);
      const out = [];
      for (const f of list) {
        if (typeof f !== 'string' || cleanName(f, { svg }) !== f) throw new Error(`actions.${s} 里的文件名不合规：${text(f, 60)}`);
        if (has && !has.has(f)) throw new Error(`actions.${s} 用到的 ${f} 不在包里`);
        if (!out.includes(f)) out.push(f);
      }
      if (out.length > LIMITS.perState) throw new Error(`actions.${s} 最多 ${LIMITS.perState} 张`);
      if (out.length) actions[s] = out;
    }
    if (!actions.idle) throw new Error('至少要有 idle（待机）的图片，别的状态缺了会回退到它');
    const m = { id, name, model: raw.model, engine: 'actionpack', actions };
    if (raw.dialogues && typeof raw.dialogues === 'object' && !Array.isArray(raw.dialogues)) {
      const d = {};
      for (const s of STATES) {
        const lines = (Array.isArray(raw.dialogues[s]) ? raw.dialogues[s] : []).map((x) => text(x, LIMITS.lineChars)).filter(Boolean).slice(0, LIMITS.lines);
        if (lines.length) d[s] = lines;
      }
      if (Object.keys(d).length) m.dialogues = d;
    }
    for (const k of ['author', 'license']) { const v = text(raw[k], 80); if (v) m[k] = v; }
    return m;
  }
  // 这个状态用哪组图：自己有就用自己的，没有按回退链找；返回 { state: 实际用的状态, files } 或 null
  function resolveAction(actions, state) {
    for (const s of [state, ...(FALLBACK[state] || ['idle'])]) {
      const list = actions && actions[s];
      if (Array.isArray(list) && list.length) return { state: s, files: list };
    }
    return null;
  }
  // 一个包里实际用到的文件（去重），导入时只存这些
  const packFiles = (m) => [...new Set(Object.values(m.actions).flat())];
  // 选包：内置包和导入的包 id 可能重名，所以记成 'b:<id>' / 'u:<id>'
  const packRef = (p) => (p ? (p.builtin ? 'b:' : 'u:') + p.id : '');
  // 某个角色用哪套：选过的（记号对得上、角色也对）→ 这个角色的默认内置包 → 这个角色的任意内置包 → 第一个内置包
  function pickPack(builtin, imported, model, want) {
    const all = [...(builtin || []), ...(imported || [])];
    const own = (builtin || []).filter((p) => p.model === model);
    const def = DEFAULT_PACK[model] && DEFAULT_PACK[model][0];
    return all.find((p) => want && packRef(p) === want && p.model === model) || own.find((p) => p.id === def) || own[0] || (builtin || [])[0] || null;
  }

  // ---------------------------------------------------------------- 多选图片按文件名归类（借鉴书第四节的关键字表）
  // 英文按「词」认（下划线、横线、数字、驼峰都算分隔），可带 s / ed / ing 这类尾巴：codex_idle 不会因为 code 被认成在跑。中文按包含认。
  // 一个名字认出几个状态时按下面的顺序取第一个（越少见的越先）：happy_wave → wave。
  const KEYWORDS = [
    ['sleep', ['sleep', 'zzz', 'nap', '睡觉', '睡']],
    ['failed', ['err', 'error', 'fail', 'cry', '429', '报错', '哭', '失败']],
    ['waiting', ['wait', 'ask', '等待', '等']],
    ['review', ['review', 'check', 'read', '检查']],
    ['wave', ['wave', 'waving', 'hi', 'hello', '打招呼', '招手']],
    ['jump', ['happy', 'jump', 'dance', 'dancing', 'pat', '开心', '摸头', '跳']],
    ['running', ['work', 'code', 'coding', 'type', 'typing', 'think', 'run', 'running', '工作', '思考']],
    ['idle', ['idle', 'idling', 'stand', 'breath', 'breathe', '待机', '呼吸']],
  ];
  function classifyName(raw) {
    const stem = String(raw == null ? '' : raw).split(/[\\/]/).pop().replace(/\.[a-z0-9]+$/i, '');
    const low = stem.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    const words = low.split(/[^a-z0-9]+|(?<=[a-z])(?=[0-9])|(?<=[0-9])(?=[a-z])/).filter(Boolean);
    const tail = /^(?:s|es|ed|ing|er)?$/;
    for (const [state, keys] of KEYWORDS) {
      for (const k of keys) {
        if (/^[a-z0-9]+$/.test(k) ? words.some((w) => w.startsWith(k) && tail.test(w.slice(k.length))) : low.includes(k)) return state;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- 状态联动（验收 P1 第 5 项）
  // 执行者 → 角色：claude→claude、codex→codex、agy（反重力）→gemini，其余（opencode、cursor、grok、没写的）→generic
  const EXEC_MODEL = { claude: 'claude', codex: 'codex', agy: 'gemini', gemini: 'gemini' };
  const modelOf = (ex) => EXEC_MODEL[String(ex || '').toLowerCase()] || 'generic';
  // 单子状态（flow.js FL_ST）→ 萌宠状态；done 是「做完了」，萌宠回到待机并跳一下
  const JOB = {
    waiting: ['awaiting', 'awaiting-impact', 'awaiting-start', 'conflict'],
    running: ['preparing', 'running', 'settling', 'applying'],
    review: ['verifying'],
    failed: ['failed', 'check-red'],
    done: ['done', 'applied', 'check-ok'],
  };
  const LIVE = ['running', 'review', 'waiting'];
  function jobState(j) {
    if (!j) return 'idle';
    const s = j.status;
    if (JOB.waiting.includes(s)) return 'waiting';
    if (JOB.failed.includes(s)) return 'failed';
    if (JOB.done.includes(s)) return 'done';
    // 自动预审 / 终审单（reviewOf）在跑、单子在验收中 → 检查
    if (JOB.review.includes(s) || (j.reviewOf && JOB.running.includes(s))) return 'review';
    if (JOB.running.includes(s)) return 'running';
    return 'idle';
  }
  // Code 会话（loop-code.js 的会话对象）：等批准 / 问题 / 计划 → 等你；在跑 → 在跑；断了 / 出错 → 出错
  function codeState(s) {
    if (!s) return 'idle';
    if (s.pendingApproval || s.hasPendingApproval || s.hasPendingQuestion || s.hasPendingPlan || /^waiting_/.test(s.status || '')) return 'waiting';
    if (s.running || s.status === 'running') return 'running';
    if (['failed', 'error', 'disconnected', 'interrupted'].includes(s.status)) return 'failed';
    if (s.status === 'done' || (s.hasCompletedTurn && !s.status)) return 'done';
    return 'idle';
  }
  // 看的是哪一样：正开着的单 → 正开着的 Code 会话 → 「需要你处理」最上面那条 → 什么都不跟
  // v = { mode: LPT.mode, job: LPT.job, jobs, needs, code: 会话对象 }
  const NEED_IDLE = ['node-away', 'notice'];
  function derive(v = {}) {
    const jobs = v.jobs || [];
    const find = (id) => (id ? jobs.find((j) => j.id === id) : null);
    if (v.mode === 'task' && v.job) {
      const j = find(v.job);
      if (j) return { key: 'job:' + j.id, model: modelOf(j.executor), state: jobState(j), title: j.title || '' };
    }
    if (v.mode === 'code' && v.code) {
      const c = v.code;
      return { key: 'code:' + (c.id || ''), model: modelOf(c.executor), state: codeState(c), title: c.title || '' };
    }
    const n = (v.needs || [])[0];
    if (n) {
      const j = find(n.job) || find(n.id);
      return { key: 'need:' + n.kind + ':' + (n.job || n.id || ''), model: modelOf(n.executor || (j && j.executor)), state: NEED_IDLE.includes(n.kind) ? 'idle' : 'waiting', title: n.title || '' };
    }
    return { key: null, model: null, state: 'idle', title: '' };
  }
  // 连续看：跟着的那一样从在跑 / 检查 / 等你变成做完 → 跳一下 + 说「做完了」；别的单在后台做完也说一声（带标题）
  // step(v) → { key, model, state（done 已换成 idle）, events: [{ pulse, say }] }
  function createLinker() {
    let last = null;
    const seen = new Map();
    return function step(v = {}) {
      const d = derive(v), events = [];
      if (last && d.key && d.key === last.key && d.state === 'done' && LIVE.includes(last.state)) events.push({ pulse: 'jump', say: '做完了' });
      const alive = new Set();
      for (const j of v.jobs || []) {
        const st = jobState(j), was = seen.get(j.id);
        alive.add(j.id);
        if (was && LIVE.includes(was) && st === 'done' && 'job:' + j.id !== d.key && !events.length) {
          const t = String(j.title || '').trim();
          events.push({ pulse: 'jump', say: (t ? '「' + (t.length > 16 ? t.slice(0, 15) + '…' : t) + '」' : '') + '做完了' });
        }
        seen.set(j.id, st);
      }
      for (const id of seen.keys()) if (!alive.has(id)) seen.delete(id);
      last = d;
      return { key: d.key, model: d.model, state: d.state === 'done' ? 'idle' : d.state, title: d.title, events };
    };
  }

  return { STATES, BASE, RANK, TIMES, createMachine, MODELS, DEFAULT_PACK, packRef, pickPack, IMAGE_EXT, LIMITS, FALLBACK, cleanName, validateManifest, resolveAction, packFiles, KEYWORDS, classifyName,
    modelOf, jobState, codeState, derive, createLinker };
});
