'use strict';
// 回环「云端隐私政策有重要更新」弹窗（local/public/loop/loop-policy.js）：同一版本只弹一次；「暂不」只报给本机 agent、
// 不碰本机功能；「同意」带上版本号；设置页点「查看并同意」能再打开；手机页不弹。
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./helpers/loop-window.js');

// 弹窗用 createElement 一层层拼，helper 自带的元素按标签名存会互相覆盖，这里换一个能挂子节点的
function richDom(doc) {
  const make = (tag) => {
    const el = { tagName: tag.toUpperCase(), children: [], dataset: {}, attrs: {}, handlers: {}, hidden: false, disabled: false, textContent: '', open: false,
      setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; if (k === 'href') delete this.href; },
      append(...xs) { for (const x of xs) { x.parent = this; this.children.push(x); } },
      addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
      all() { return this.children.flatMap((c) => [c, ...c.all()]); },
      querySelector(sel) { return this.all().find((c) => (sel.startsWith('#') ? c.id === sel.slice(1) : false)) || null; },
      querySelectorAll(sel) { const k = /^\[data-(\w+)\]$/.exec(sel)?.[1]; return this.all().filter((c) => k && c.dataset[k] !== undefined); },
      closest(sel) { const k = /^\[data-(\w+)\]$/.exec(sel)?.[1]; for (let e = this; e; e = e.parent) if (k && e.dataset[k] !== undefined) return e; return null; },
      showModal() { this.open = true; doc.modals.push(this.dataset.version); }, close() { this.open = false; },
      async fire(type, target = this) { for (const fn of this.handlers[type] || []) await fn({ target, preventDefault() {} }); } };
    return el;
  };
  doc.modals = [];
  doc.createElement = make;
  doc.body = { append(el) { doc.dialog = el; } };
  doc.getElementById = (id) => (id === 'lp-policy' ? doc.dialog || null : null);
  return doc;
}

function setup({ policy, phone = false } = {}) {
  const posts = [], events = [];
  const state = { policy };
  const h = fixture({
    vps: async (p, o) => {
      if (o && o.method === 'POST') {
        posts.push([p, JSON.parse(JSON.stringify(o.body))]); // 页面那边的对象在另一个上下文里，比之前先拷一份
        if (o.body.action === 'policy-later') state.policy = { ...state.policy, prompt: false };
        if (o.body.action === 'policy-agree') state.policy = null;
        return { policy: state.policy };
      }
      if (p === '/flow/cloud') return { loggedIn: true, policy: state.policy && { ...state.policy } };
      if (p === '/flow/relay') { posts.push([p, 'GET']); return {}; }
      throw Error('没有这个地址 ' + p);
    },
  });
  richDom(h.ctx.document);
  h.ctx.CustomEvent = class { constructor(type, o) { this.type = type; this.detail = o && o.detail; } };
  h.ctx.dispatchEvent = (e) => events.push([e.type, JSON.parse(JSON.stringify(e.detail))]);
  if (phone) h.ctx.LoopPhone = {};
  h.load('policy');
  const tick = async () => {
    const [id, t] = [...h.timers.entries()].find(([, x]) => x.ms === 4000 || x.ms === 60000);
    h.timers.delete(id); await t.fn(); await new Promise((r) => setImmediate(r));
  };
  const click = async (kind) => {
    const d = h.ctx.document.dialog;
    const b = d.querySelectorAll('[data-policy]').find((x) => x.dataset.policy === kind);
    await d.fire('click', b);
  };
  return { h, state, posts, events, tick, click, doc: h.ctx.document };
}

const POL = { version: '2', url: 'https://dogclass.cn/loop/privacy', summary: '新增手机提醒的境外推送', prompt: true };

test('有待同意的新版：弹一次，带摘要和链接；没答之前再读也不重复弹', async () => {
  const s = setup({ policy: POL });
  await s.tick();
  assert.deepEqual(s.doc.modals, ['2']);
  const d = s.doc.dialog;
  assert.match(d.querySelector('#lp-policy-h').textContent, /^隐私政策和用户协议有重要更新$/);
  assert.equal(d.querySelector('#lp-policy-sum').textContent, '新增手机提醒的境外推送');
  assert.equal(d.querySelector('#lp-policy-link').href, POL.url);
  assert.deepEqual(d.querySelectorAll('[data-policy]').map((b) => b.textContent), ['暂不', '同意']);
  d.close(); // 比如别的弹窗把它顶掉了：同一版本这个窗口里不再弹
  await s.tick();
  assert.deepEqual(s.doc.modals, ['2']);
});

test('「暂不」：只报 policy-later，之后不再弹；本机功能不受影响（不碰别的接口、不退出云端）', async () => {
  const s = setup({ policy: POL });
  await s.tick();
  await s.click('later');
  assert.deepEqual(s.posts, [['/flow/cloud', { action: 'policy-later' }]]);
  assert.equal(s.doc.dialog.open, false);
  assert.deepEqual(s.events, [['lp-policy', { kind: 'later' }]]);
  assert.match(s.h.notices.at(-1)[0], /本机功能照常/);
  await s.tick(); await s.tick();
  assert.deepEqual(s.doc.modals, ['2'], '选过暂不就不再弹');
  // 设置页云端卡片上点「查看并同意」：强制再打开
  await s.h.ctx.lpPolicy.check(true);
  assert.deepEqual(s.doc.modals, ['2', '2']);
  // Esc 关窗也当暂不
  await s.doc.dialog.fire('cancel');
  assert.deepEqual(s.posts.at(-1), ['/flow/cloud', { action: 'policy-later' }]);
});

test('「同意」：带版本号报给本机 agent，再读一次手机接力把连接接上；云端又升了版本就换新版本重弹', async () => {
  const s = setup({ policy: POL });
  await s.tick();
  await s.click('agree');
  assert.deepEqual(s.posts[0], ['/flow/cloud', { action: 'policy-agree', version: '2' }]);
  assert.deepEqual(s.posts[1], ['/flow/relay', 'GET']);
  assert.equal(s.doc.dialog.open, false);
  assert.match(s.h.notices.at(-1)[0], /已同意/);

  // 出了 3 版
  s.state.policy = { ...POL, version: '3', summary: '换了推送服务' };
  await s.tick();
  assert.deepEqual(s.doc.modals, ['2', '3']);
  assert.equal(s.doc.dialog.querySelector('#lp-policy-sum').textContent, '换了推送服务');
});

test('手机页不弹，也不去读 /flow/cloud', async () => {
  const s = setup({ policy: POL, phone: true });
  await s.tick();
  assert.deepEqual(s.doc.modals, []);
  assert.equal(await s.h.ctx.lpPolicy.check(true), null);
});
