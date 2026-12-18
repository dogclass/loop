'use strict';
const crypto = require('crypto');
const path = require('path');
const { readJson, writeJson } = require('./jsonfile.js');
const { encode, decode, assemble } = require('./feishu-frame.js');
const { hintText } = require('./flow-verify.js');
const { DECIDE } = require('./flow-chat-pick.js');
const { CHAT_QUOTA_RE } = require('./flow-classify.js');
const wsConnect = require('./ws-client.js');
const { ymd } = require('./time.js');
const BOARD_LIMIT = '今天的看板卡片已到上限，其余请到电脑看';
const BOARD_STATUS = { triage: '待分拣', todo: '待办', doing: '进行中', review: '待审', blocked: '卡住', done: '完成', cancelled: '已取消' };
const DAY = 86400e3, DESKTOP = '请到电脑控制台操作';
// 权限和订阅在飞书开放平台设置。两版窗口从这里取向导内容，收信也按这里的名称分发。
const SETUP = {
  permissions: ['im:message', 'im:message:send_as_bot', 'im:message.p2p_msg:readonly'],
  event: 'im.message.receive_v1', callback: 'card.action.trigger',
};
const validCredentials = (appId, secret) => typeof appId === 'string' && /^cli_[a-zA-Z0-9]{1,64}$/.test(appId) &&
  typeof secret === 'string' && secret.length <= 512 && secret.trim().length > 0;
// 手机派的对话没地方选模型：没选过就用 Opus（账号默认可能是要额外付费的模型，11-28 默认 Fable 5.2 报 usage credits）
const PHONE_MODEL = 'claude-opus-5-5';
const plain = content => ({ tag: 'plain_text', content: String(content) });
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const chatHash = id => typeof id === 'string' && id ? digest(id) : undefined;
const unbound = () => ({ owner: '', binding: '', p2pHash: undefined, chatId: '', replies: [], board: undefined, challenge: null });
const toast = content => ({ toast: { type: 'info', content } });

module.exports = function feishuApp({ CONF_DIR, flow, board, chat, events, fetch = globalThis.fetch, connect = wsConnect,
  now = Date.now, random = Math.random, later = setTimeout }) {
  const file = path.join(CONF_DIR, 'feishu-app.json');
  const beats = require('./flow-beat.js')({ CONF_DIR });
  let cfg = readJson(file, {}) || {}, started = false, online = false, generation = 0, socket, retry, ping, poll;
  let credentials = 0, attempt = 0, settings = {}, cached, loading, polling = false, chatQueue = Promise.resolve();
  const configured = () => validCredentials(cfg.appId, cfg.secret);
  const enabled = () => configured() && cfg.enabled !== false; // 兼容已在收信的 VPS 旧配置
  // 关闭再开启时仍绑定同一个人，但旧的异步操作不能接着派单或记投递进度。
  // 持久化的卡片签名、重试 UUID 只用原绑定 ID，不受开关和重连影响。
  const currentBinding = () => ({ id: cfg.binding, version: credentials });
  const active = binding => binding.version === credentials && binding.id === cfg.binding && enabled();
  const pending = () => enabled() && !cfg.owner && cfg.challenge?.until > now() && cfg.challenge.tries > 0;
  const status = () => ({ appId: cfg.appId || '', configured: configured(), enabled: enabled(), bound: Boolean(cfg.owner),
    pending: pending(), connected: online, needsPrivateChat: Boolean(cfg.owner && !cfg.p2pHash),
    agyFallback: cfg.agyFallback?.enabled !== false, boardCards: cfg.boardCards !== false, setup: SETUP });
  function redact(text) {
    let safe = String(text);
    for (const value of [cfg.secret, cached?.token]) if (value) safe = safe.split(value).join('***');
    return safe.replace(/\bou_[a-zA-Z0-9_-]+|\bt-[a-zA-Z0-9_-]{20,}/g, '***');
  }
  function save(changes) {
    const next = { ...cfg, ...changes };
    if (!writeJson(file, next)) throw Error('飞书状态保存失败');
    cfg = next;
  }
  // 旧版已绑定的账号没有会话摘要，只从本人私聊或发给本人的回执补齐。
  function rememberPrivateChat(id) {
    if (!cfg.p2pHash && id) save({ p2pHash: chatHash(id) });
  }
  function configure(b) {
    if (b.id === 'save' || b.id === 'test') {
      const appId = b.appId, changed = appId !== cfg.appId;
      const secret = b.id === 'test' && !changed && !b.secret ? cfg.secret : b.secret;
      if (!validCredentials(appId, secret)) throw Error('请输入有效的 App ID 和 App Secret');
      if (b.id === 'test') return testConnection(appId, secret);
      if (changed && cfg.owner) throw Error('请先解绑飞书账号，再更换飞书应用');
      save({ appId, secret, ...(changed ? { ...unbound(), seen: {} } : {}) });
      resetConnection();
    } else if (['board-on', 'board-off'].includes(b.id)) {
      save({ boardCards: b.id === 'board-on' });
    } else if (['fallback-on', 'fallback-off'].includes(b.id)) {
      save({ agyFallback: { ...cfg.agyFallback, enabled: b.id === 'fallback-on' } });
    } else if (!configured()) throw Error('请先设置飞书应用');
    else if (b.id === 'on' || b.id === 'off') {
      if (enabled() === (b.id === 'on')) return status();
      save({ enabled: b.id === 'on', ...(b.id === 'off' && { challenge: null }) });
      resetConnection();
      if (!enabled()) beats.beat('feishu-ws', true, '已在窗口关闭飞书私聊');
    } else if (b.id === 'bind' && !cfg.owner) {
      if (!enabled()) throw Error('请先开启飞书私聊');
      const code = String(crypto.randomInt(1000000)).padStart(6, '0');
      save({ challenge: { hash: digest(code), until: now() + 600e3, tries: 10 } });
      return { ...status(), code };
    } else if (b.id === 'unbind') save(unbound());
    else throw Error('请先解绑或重新选择操作');
    return status();
  }
  async function post(route, body, token) {
    let code = '';
    try {
      const r = await fetch('https://open.feishu.cn' + route, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => null);
      // 只带数字错误码（缺权限、机器人没启用等），不带响应原文：供应商响应 / URL 可能包含凭证。
      if (!r.ok || j?.code !== 0) { code = Number.isSafeInteger(j?.code) ? String(j.code) : 'HTTP ' + r.status; throw Error(); }
      return j;
    } catch { throw Error('飞书请求失败' + (code ? '（错误码 ' + code + '）' : '')); }
  }
  async function endpoint(appId, secret) {
    const { data } = await post('/callback/ws/endpoint', { AppID: appId, AppSecret: secret });
    if (typeof data?.URL !== 'string' || !data.URL.startsWith('wss://')) throw Error('飞书没有返回长连接地址');
    return data;
  }
  async function testConnection(appId, secret) {
    const data = await endpoint(appId, secret);
    // 同一应用已经在线时复用现有连接，避免两个连接抢收事件。试连只握手，不改配置、不处理消息、不重连。
    if (!online || appId !== cfg.appId || secret !== cfg.secret) {
      let probe;
      try {
        await new Promise((resolve, reject) => {
          probe = connect(data.URL, { open: resolve, close: reject, message() {} });
        });
      } catch { throw Error('飞书长连接失败，请检查网络和应用配置'); }
      finally { probe?.close(); }
    }
    return { ok: true };
  }
  async function send(to, content, kind = 'text', binding = currentBinding(), uuid) {
    if (!active(binding) || !to || to !== cfg.owner) return;
    const version = credentials;
    if (!cached || cached.until <= now()) {
      if (!loading) loading = post('/open-apis/auth/v3/tenant_access_token/internal', { app_id: cfg.appId, app_secret: cfg.secret })
        .then(j => {
          if (version !== credentials || !j.tenant_access_token) throw Error('飞书凭证不可用');
          cached = { token: j.tenant_access_token, until: now() + (j.expire - 300) * 1000 };
        }).finally(() => { if (version === credentials) loading = null; });
      await loading;
    }
    if (!active(binding)) return;
    const safe = JSON.stringify(kind === 'text' ? { text: content } : content, (_, value) => typeof value === 'string' ? redact(value) : value);
    const res = await post('/open-apis/im/v1/messages?receive_id_type=open_id', { receive_id: to, msg_type: kind, content: safe, uuid }, cached.token);
    if (active(binding)) rememberPrivateChat(res.data?.chat_id);
    return res.data?.message_id;
  }
  function claim(...keys) {
    const seen = Object.fromEntries(Object.entries(cfg.seen || {}).filter(([, t]) => now() - t < DAY));
    const hashes = keys.map(digest);
    if (hashes.some(h => Object.hasOwn(seen, h))) return false;
    for (const hash of hashes) seen[hash] = now();
    save({ seen }); // 先原子登记再执行，跨重启和并发点击也只执行一次。
    return true;
  }
  async function call(api, p, data, method = 'POST') {
    const [code, result] = await api.handle('/flow/' + p, method, new URLSearchParams(method === 'GET' ? data : {}), () => data, 'feishu');
    if (code === 403 || result?.error === DESKTOP) throw Error(DESKTOP);
    if (code === 409 && p === 'action' && data.ticket) throw Object.assign(Error('单已变化'), { status: code });
    if (code !== 200 && p === 'chat' && CHAT_QUOTA_RE.test(result?.error)) throw Error('Claude 本轮额度不足');
    if (code === 400 && p === 'job' && result?.error === '没有这个任务') return null;
    if (code !== 200 && p === 'jobs') {
      const reason = result?.error || '';
      if (/^(请先在电脑上给飞书对话选个目录|任务说明太长|任务说明不能为空|反重力 还没装)$/.test(reason)) throw Error(reason);
      if (/目录/.test(reason)) throw Error('项目目录不可用，请在电脑上核对');
      if (/隔离/.test(reason)) throw Error('工作流隔离执行不可用');
      throw Error('工作流拒绝建单，请在控制台查看');
    }
    if (code !== 200) throw Error(/补丁.*(变|不一致)/.test(result.error) ? '补丁已变，请重新看' : '操作未完成，请在控制台查看');
    return result;
  }
  function button(label, action, id, extra = '', ifVersion) {
    const value = { action, id, extra, ...(ifVersion !== undefined && { ifVersion }), at: now(), token: crypto.randomUUID() };
    value.mac = mac(value);
    return { tag: 'button', text: plain(label), value };
  }
  function mac(v) {
    // 回调可能重排对象字段。队员和补丁参数按键排序签名，旧按钮仍沿用原来的签名内容。
    const extra = v.ifVersion !== undefined && v.extra && typeof v.extra === 'object'
      ? Object.keys(v.extra).sort().map(k => [k, v.extra[k]]) : v.extra;
    return crypto.createHmac('sha256', cfg.binding).update(JSON.stringify([v.action, v.id, extra, v.at, v.token, ...(v.ifVersion === undefined ? [] : [v.ifVersion])])).digest('hex');
  }
  function card(title, lines, buttons = []) {
    const elements = [{ tag: 'div', text: plain(lines.filter(Boolean).join('\n').slice(0, 7500) || title) }];
    for (let i = 0; i < buttons.length; i += 5) elements.push({ tag: 'action', actions: buttons.slice(i, i + 5) });
    return { header: { title: plain(title.slice(0, 150)) }, elements };
  }
  async function boardCall(route, data = {}, method = 'GET') {
    if (!board) return null;
    const [code, result] = await board.handle('/board/' + route, method, new URLSearchParams(method === 'GET' ? data : {}), () => data, 'feishu');
    if (code === 404 && method === 'GET' && route === 'ticket') return null;
    if (code !== 200) throw Object.assign(Error(code === 403 ? DESKTOP : result.error), { status: code });
    return result;
  }
  const boardNeeds = () => board ? boardCall('needs') : { active: false, needs: [] };
  function ticketCard(t, why) {
    const run = t.lastRun, who = t.assignee.member || t.assignee.who || '未指派';
    const lines = ['状态：' + BOARD_STATUS[t.status], why, t.dependencyText, '指派：' + who];
    if (run) lines.push([run.executor, '验收' + (run.verifyOk == null ? '未运行' : run.verifyOk ? '通过' : '失败'),
      run.add != null && '+' + run.add + ' / −' + run.del, run.amount != null && '花费 ' + run.amount].filter(Boolean).join(' · '));
    if (t.issue?.number) lines.push('GitHub #' + t.issue.number);
    if (t.description && ![cfg.secret, cached?.token].some(value => value && t.description.includes(value)))
      lines.push(Array.from(redact(t.description)).slice(0, 200).join(''));
    if (t.fused) lines.push('已熔断，请到电脑处理');
    const buttons = [];
    const add = (label, act, extra) => buttons.push(button(label, 'board-' + act, t.id, extra, t.version));
    if (run?.status === 'awaiting-impact') lines.push('等你确认影响面，请到电脑控制台操作');
    else if (run?.status === 'awaiting-start') lines.push('请到电脑控制台允许开跑');
    else if (!['done', 'cancelled'].includes(t.status)) {
      if (t.status === 'triage') add('收下', 'move');
      if (!t.fused) {
        for (const m of t.candidates) add('指派给 ' + m.name, 'assign', { kind: 'executor', who: m.executor, member: m.name });
        if (t.assignee.kind !== 'person') add('我来', 'assign', { kind: 'person' });
      }
      if (run?.sha256 && ['awaiting', 'conflict'].includes(run.status)) {
        // 手机批不了的（有风险项、冲突、流程未到）不给「批准」，写明原因；拒绝照旧可点。
        if (run.phoneBlock?.length) lines.push('有风险项，请到电脑批准：' + run.phoneBlock.join('；').slice(0, 160));
        else add('批准', 'approve', { id: run.id, sha256: run.sha256 });
        add('拒绝', 'reject', { id: run.id, sha256: run.sha256 });
      }
    }
    return card(t.id + ' · ' + t.title, [...lines, '详情和完成请到电脑控制台'], buttons);
  }
  const saveBoard = changes => save({ board: { ...cfg.board, ...changes } });
  const boardUuid = (...parts) => digest(JSON.stringify([cfg.binding, 'board', ...parts])).slice(0, 48);
  const todayCount = day => day === cfg.board?.day ? cfg.board.count : 0;
  const needKey = (status, why) => digest(JSON.stringify([status, why]));
  function keptMessages(messageId, id) {
    const messages = Object.entries(cfg.board?.messages || {}).filter(([mid, m]) => mid !== messageId && now() - m.at < 7 * DAY);
    if (messageId) messages.push([messageId, { id, at: now() }]);
    return Object.fromEntries(messages.slice(-500));
  }
  async function limitNotice(binding, day) {
    if (cfg.board.noticeDay !== day) {
      await send(cfg.owner, BOARD_LIMIT, 'text', binding, boardUuid('cap', day));
      if (active(binding)) saveBoard({ noticeDay: day });
    }
    return BOARD_LIMIT;
  }
  let boardQueue = Promise.resolve();
  function deliverBoard(row, binding, options = {}) {
    // 旧卡补发和轮询共用一个发送队列，检查配额、发送及记账之间不能插入另一张卡。
    const task = boardQueue.then(() => sendBoard(row, binding, options));
    boardQueue = task.catch(() => {});
    return task;
  }
  async function sendBoard(row, binding, { ticket, refresh, request }) {
    const automatic = !refresh && !request;
    if (!active(binding) || automatic && cfg.boardCards === false || refresh && !cfg.board?.refresh?.[refresh]) return;
    const day = ymd(now()), count = todayCount(day);
    if (!request && count >= 40) return limitNotice(binding, day);
    if (!row) return;
    const id = row.id, isTicket = row.kind === 'board';
    const index = isTicket ? id : row.kind + ':' + id;
    const previous = cfg.board?.sent?.[index];
    let why = row.why || row.title;
    let key = needKey(isTicket ? row.status : day, why);
    let content;
    const retry = refresh ? cfg.board?.refresh?.[refresh]?.delivery : automatic && cfg.board?.retry;
    // 发送可能已被飞书接收，只是回包丢了。重试原卡和原 UUID，才能让记账的版本与手机收到的一致。
    if (retry && retry.index === index && now() - retry.at < DAY) {
      return postBoard(retry, binding, request, refresh);
    }
    // 10 分钟只压同一状态下的原因变化；状态变了（例如运行做完进待审）马上发（12-01 实测：审批卡被前一张卡压了 10 分钟）。
    const held = p => now() - p.at < 600e3 && (p.status === undefined || p.status === (isTicket ? row.status : day));
    if (automatic && previous && (previous.key === key || held(previous))) return;
    if (isTicket) {
      ticket ??= await boardCall('ticket', { id });
      if (!ticket || !active(binding) || automatic && (cfg.boardCards === false || ticket.needsPerson === false)) return;
      why = ticket.why || why;
      key = needKey(ticket.status, why);
      if (automatic && previous?.key === key) return;
      content = ticketCard(ticket, why);
    } else content = card(row.title, [why]);
    const uuid = boardUuid(index, request || refresh || [key, previous?.at]);
    const delivery = { id: isTicket ? id : '', index, key, status: isTicket ? ticket.status : day, uuid, content, at: now() };
    if (automatic) saveBoard({ retry: delivery });
    if (refresh) saveBoard({ refresh: { ...cfg.board.refresh, [refresh]: { id, delivery } } });
    return postBoard(delivery, binding, request, refresh);
  }
  async function postBoard({ id, index, key, status, uuid, content }, binding, request, refresh) {
    const day = ymd(now()), count = todayCount(day);
    const mid = await send(cfg.owner, content, 'interactive', binding, uuid);
    if (!active(binding)) return;
    if (!mid) throw Error('飞书未返回看板卡片消息 ID');
    const pending = { ...cfg.board?.refresh };
    if (refresh) delete pending[refresh];
    saveBoard({ ...(!request && cfg.board?.retry?.index === index && { retry: undefined }),
      ...(refresh && { refresh: pending }), ...(id && { messages: keptMessages(mid, id) }),
      ...(!request && { day, count: count + 1, sent: { ...cfg.board?.sent, [index]: { key, status, at: now() } } }) });
    if (!request && count + 1 === 40) await limitNotice(binding, day);
    return '已发送';
  }
  async function refreshBoard(id, token, binding) {
    const result = await deliverBoard({ kind: 'board', id }, binding, { refresh: token });
    if (active(binding) && cfg.board?.refresh?.[token]) {
      const refresh = { ...cfg.board.refresh };
      delete refresh[token];
      saveBoard({ refresh });
    }
    if (!result) return '卡片已失效';
    return result === BOARD_LIMIT ? '单已变化，' + result : '单已变化，已发新卡片';
  }
  async function boardTick(binding) {
    if (!board) return;
    if (Object.values(cfg.board?.messages || {}).some(m => now() - m.at >= 7 * DAY)) saveBoard({ messages: keptMessages() });
    if (cfg.boardCards === false) return;
    for (const [token, { id }] of Object.entries(cfg.board?.refresh || {})) {
      if (!active(binding) || cfg.boardCards === false) return;
      await refreshBoard(id, token, binding);
    }
    if (!active(binding) || cfg.boardCards === false) return;
    const { needs } = await boardNeeds();
    // 第四十张成功、提示失败时，即使待处理列表已清空，也要重试当天的提示。
    if (todayCount(ymd(now())) >= 40) {
      await deliverBoard(null, binding);
      return;
    }
    const retry = cfg.board?.retry;
    if (retry) {
      const row = needs.find(n => (n.kind === 'board' ? n.id : n.kind + ':' + n.id) === retry.index);
      if (row && now() - retry.at < DAY) await deliverBoard(row, binding);
      else if (active(binding)) saveBoard({ retry: undefined });
    }
    for (const row of needs) {
      if (!active(binding) || cfg.boardCards === false) return;
      await deliverBoard(row, binding);
      if (todayCount(ymd(now())) >= 40) break;
    }
  }
  async function boardClick(v, binding) {
    const action = v.action.slice(6), fields = { id: v.id, ifVersion: v.ifVersion };
    try {
      if (action === 'approve' || action === 'reject') {
        const result = await call(flow, 'action', { ...v.extra, action, ticket: v.id, ifVersion: v.ifVersion, via: '飞书' });
        if (action === 'approve') return result.status === 'applied' ? '已合入，完成请到电脑确认' :
          result.status === 'applying' ? '等待节点合入，完成请到电脑确认' : '合并未完成，请到控制台查看';
      } else {
        const result = await boardCall('ticket', { ...fields, action, ...(action === 'move' ? { status: 'todo' } : { assignee: v.extra }) }, 'POST');
        if (result?.runs?.findLast(r => r.mention == null)?.status === 'awaiting-start') return '请到电脑控制台允许开跑';
      }
      return '已处理';
    } catch (e) {
      if (e.status !== 409 || !active(binding)) throw e;
      saveBoard({ refresh: { ...cfg.board?.refresh, [v.token]: { id: v.id } } });
      return refreshBoard(v.id, v.token, binding);
    }
  }
  async function boardReply(id, text, binding) {
    if ([cfg.secret, cached?.token].some(v => v && text.includes(v))) return '消息里像有凭据，没记录';
    if (Array.from(text).length > 2000) return '评论最多 2000 字';
    if (!active(binding)) return;
    try {
      await boardCall('ticket', { action: 'comment', id, text }, 'POST');
      return '已记到 ' + id;
    } catch (e) {
      if (/凭据/.test(e.message)) return '消息里像有凭据，没记录';
      throw e;
    }
  }
  async function chatAction(data, binding) {
    const task = chatQueue.then(async () => {
      if (!active(binding) || (data.id && data.id !== cfg.chatId)) return '卡片已失效';
      let picked = '';
      if (cfg.chatId && !data.id) {
        const [code, previous] = await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id: cfg.chatId }));
        if (!active(binding)) return '绑定已变更';
        if (code === 400 && previous.error === '没有这个对话') save({ chatId: '' });
        else picked = previous?.pick || '';
      }
      if (data.action === 'send' && !data.id && data.model === undefined && !picked) data = { ...data, model: cfg.model || PHONE_MODEL };
      if (data.action === 'send' && !cfg.chatId && cfg.feishuCwd) data = { ...data, cwd: cfg.feishuCwd };
      const c = await call(chat, 'chat', { ...data, id: cfg.chatId });
      if (active(binding)) save({ chatId: c.id });
      return '已交给主控';
    });
    chatQueue = task.catch(() => {});
    return task;
  }
  async function jobCwd(home) {
    const binding = currentBinding();
    if (!enabled() || !cfg.owner) return '';
    if (cfg.chatId) {
      const [code, c] = await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id: cfg.chatId }));
      if (!active(binding)) return '';
      if (code === 200 && c.cwd && c.cwd !== home) return c.cwd;
    }
    return cfg.feishuCwd || '';
  }
  function quotaState() {
    const snap = quota() || {}, t = now(), age = t - snap.at;
    const fresh = Number.isFinite(snap.at) && age >= 0 && age < 1800e3;
    const cool = readJson(path.join(CONF_DIR, 'flow', 'cooldown.json'), {});
    const slots = tool => Array.isArray(snap.loggedIn?.[tool]) ? snap.loggedIn[tool] : Object.keys(snap[tool] || {});
    const reasons = (fresh ? slots('claude') : []).map(slot => {
      const hit = snap.claude?.[slot]?.wins?.find(w => Number.isFinite(w.pct) && (w.w === '5h' && w.pct >= (cfg.agyFallback?.five ?? 85) ||
        w.w === 'week' && w.pct >= (cfg.agyFallback?.week ?? 90)));
      if (hit) return slot + (hit.w === 'week' ? ' 周窗口' : ' 5 小时窗口') + '已用 ' + hit.pct + '%';
      return cool['claude:' + slot]?.until > t ? slot + ' 在冷却' : '';
    });
    const agy = slots('agy');
    const empty = (agy.length > 0 || fresh && Array.isArray(snap.loggedIn?.agy)) && agy.every(slot => {
      const a = snap.agy?.[slot];
      return cool['agy:' + slot]?.until > t || fresh && (Number.isFinite(a?.left) && a.left <= 5 || a?.wins?.some(w => w.pct >= 95));
    });
    return { reason: reasons.length && reasons.every(Boolean) ? reasons.join('，') : '', empty };
  }
  async function agyJob(text, reason) {
    try {
      const j = await call(flow, 'jobs', { executor: 'agy', prompt: redact(text) });
      return redact([reason + '，这单交给反重力：' + j.id, j.pick?.why && '判档：' + j.pick.why, hintText(j)].filter(Boolean).join('\n'));
    } catch (e) { return '反重力建单失败：' + redact(e.message); }
  }
  async function routeText(text, id, binding) {
    const forced = /^用反重力\s*/.exec(text);
    const eligible = cfg.agyFallback?.enabled !== false && (forced || !/^用\s*Claude/i.test(text) && !DECIDE.test(text));
    const data = { action: 'send', text };
    if (!eligible) return chatAction(data, binding);
    const { reason, empty } = quotaState();
    if (reason || forced) {
      if (empty) {
        let reply;
        try { reply = await chatAction(data, binding); } catch (e) { reply = e.message; }
        return '反重力也没额度，仍交给 Claude。' + reply;
      }
      return { receipt: await agyJob(forced ? text.slice(forced[0].length) : text, reason ? 'Claude 额度紧（' + reason + '）' : '已按要求指定反重力') };
    }
    try { return await chatAction({ ...data, messageKey: digest(id) }, binding); }
    catch (e) {
      if (!active(binding) || cfg.agyFallback?.enabled === false || !(e.message === 'Claude 本轮额度不足' || CHAT_QUOTA_RE.test(e.message))) throw e;
      return { receipt: quotaState().empty ? 'Claude 本轮额度不足，反重力也没额度' : await agyJob(text, 'Claude 额度紧（本轮额度报错）') };
    }
  }
  async function click(v, eventId) {
    if (!v || !['approve', 'reject', 'continue', 'handoff', 'resume', 'board-move', 'board-assign', 'board-approve', 'board-reject'].includes(v.action)) return DESKTOP;
    if (!Number.isSafeInteger(v.at) || now() - v.at >= DAY || v.at > now() || v.mac !== mac(v)) return '卡片已失效';
    if (!claim('button:' + v.token, 'callback:' + (eventId || v.token))) return '已处理过这个按钮';
    if (v.action.startsWith('board-')) return boardClick(v, currentBinding());
    if (v.action === 'handoff') return chatAction({ action: 'handoff', id: v.id, slot: v.extra }, currentBinding());
    if (v.action === 'resume') return chatAction({ action: 'send', id: v.id, text: '接着做' }, currentBinding());
    const result = await call(flow, v.action === 'continue' ? 'runs' : 'action', { action: v.action, id: v.id, ...(v.action === 'continue' ? { waitAt: v.extra } : { sha256: v.extra }), via: '飞书' });
    if (v.action === 'approve' && result.status === 'applying') return '已批准，等待节点合入';
    return v.action === 'approve' && result.status !== 'applied' ? '合并未完成，请到控制台查看' : '已处理';
  }
  async function receive({ header, event }) {
    if (!enabled() || !event || (header?.app_id && header.app_id !== cfg.appId)) return;
    if (header?.event_type === SETUP.callback) {
      if (!cfg.owner || event.operator?.open_id !== cfg.owner) return;
      if ([event.context?.chat_type, event.message?.chat_type, event.chat_type].some(type => type && type !== 'p2p')) return;
      // 卡片回调的 context 可以只有 open_chat_id，没有 chat_type。绑定人转到群里点也不处理。
      // 旧版绑定没记私聊会话：只提示绑定人本人先私聊发一句，补上会话信息，不执行。
      if (!cfg.p2pHash && event.context?.open_chat_id) return toast('请先在私聊里给机器人发一句「进展」，再点卡片');
      if (chatHash(event.context?.open_chat_id) !== cfg.p2pHash) return;
      try { return toast(await click(event.action?.value, header.event_id)); } catch (e) { return toast(redact(e.message)); }
    }
    const m = event.message, who = event.sender?.sender_id?.open_id;
    // 派单信任已绑定本人的私聊纯文字；将来接群聊或转发时须作为外部来源。
    if (header?.event_type !== SETUP.event || typeof who !== 'string' || !who || event.sender.sender_type !== 'user' || m?.chat_type !== 'p2p' || m.message_type !== 'text') return;
    const id = m.message_id || header.event_id;
    if (!id || (cfg.owner && who !== cfg.owner)) return;
    if (!cfg.owner && !pending()) return;
    let text;
    try { text = JSON.parse(m.content)?.text; } catch { return; }
    if (typeof text !== 'string' || !text.trim()) return;
    text = text.trim();
    if (!cfg.owner) {
      // 仅在窗口发码后接受「绑定 123456」或纯数字。重投不重复扣次数，猜错也不回信。
      const c = cfg.challenge, match = /^(?:绑定\s+)?([0-9]{6})$/.exec(text);
      if (!match || !claim('message:' + id)) return;
      if (digest(match[1]) !== c.hash) {
        save({ challenge: c.tries > 1 ? { ...c, tries: c.tries - 1 } : null });
        return;
      }
      save({ owner: who, binding: crypto.randomUUID(), p2pHash: chatHash(m.chat_id), challenge: null, cursor: now() });
      return send(who, '绑定成功');
    }
    if (!claim('message:' + id)) return;
    rememberPrivateChat(m.chat_id);
    beats.beat('feishu-msg', true, '收到私聊消息');
    const binding = currentBinding();
    let reply;
    try {
      const ticket = [m.parent_id, m.root_id].map(mid => cfg.board?.messages?.[mid])
        .find(entry => entry && now() - entry.at < 7 * DAY);
      if (ticket) reply = await boardReply(ticket.id, text, binding);
      else if (/^绑定\s/.test(text)) reply = '已绑定';
      else if (text.includes(cfg.secret) || /(?:加|改|设|删|更新|操作).{0,12}(?:白名单|备份公钥|飞书配置|飞书应用)|风险审批|批准风险单|^解绑/.test(text)) reply = DESKTOP;
      else if (/^BD-\d+$/i.test(text)) {
        const ticket = await boardCall('ticket', { id: text.toUpperCase() });
        if (!ticket) reply = '没有这张单';
        else return await deliverBoard({ id: ticket.id, kind: 'board' }, binding, { ticket, request: id });
      } else if (text === '看板') {
        const { needs } = await boardNeeds();
        const rows = needs.filter(n => n.kind === 'board').slice(0, 10);
        if (rows.length) return await send(who, card('看板', [...rows.map(n => [n.id, n.title, n.why].join(' · ')), '发单号看详情']), 'interactive', binding);
        reply = '看板上没有要你处理的单';
      } else if (text === '进展') {
        const s = await call(flow, 'summary', {}, 'GET');
        reply = ['在跑 / 排队 ' + s.live + ' 单，待批 ' + s.awaiting + ' 单', ...s.items.map(j =>
          j.id + ' · ' + j.title + ' · ' + ({ awaiting: '待批', queued: '排队', preparing: '准备中', running: '在跑', verifying: '验收中', settling: '结算中' }[j.status] || j.status))].join('\n');
        const { active, needs } = await boardNeeds();
        if (active) reply += '\n看板：需要你处理 ' + needs.filter(n => n.kind === 'board').length + ' 张';
      } else reply = await routeText(text, id, binding);
    } catch (e) { reply = e.message; }
    if (reply?.receipt) {
      const uuid = digest([binding.id, id, 'receipt'].join(':')).slice(0, 48);
      try { await send(who, reply.receipt, 'text', binding, uuid); }
      catch (e) {
        if (active(binding)) save({ replies: [...(cfg.replies || []), { receipt: reply.receipt, uuid }] });
        throw e;
      }
      return;
    }
    return send(who, reply, 'text', binding);
  }

  const quota = () => readJson(path.join(CONF_DIR, 'quota-now.json'), {});
  function chatCard(title, text, id, slot) {
    const buttons = [button('接着做', 'resume', id)];
    const snap = quota();
    if (now() - snap.at < 1800e3) {
      const other = snap.claude?.[slot]?.alt?.[0];
      if (other) buttons.push(button('换号接着 · ' + other.slot, 'handoff', id, other.slot));
    }
    return card(title, [text], buttons);
  }
  function replyReady(c, m) {
    if (!enabled() || !cfg.owner || !cfg.chatId || (c.id !== cfg.chatId && c.from !== cfg.chatId)) return;
    const fallback = m.fallback && cfg.agyFallback?.enabled !== false ? m.fallback : null;
    save({ chatId: c.id, replies: [...(cfg.replies || []), { id: c.id, n: m.n, slot: c.slot, ...(fallback && { fallback }) }].slice(-100) });
  }
  async function notification(e) {
    if (!enabled() || !cfg.owner) return;
    const { owner } = cfg, binding = currentBinding();
    let result;
    if (e.ev === 'Notify' && e.title === 'VPS 晨报') {
      const snap = quota(), lines = [e.msg];
      if (now() - snap.at < 1800e3) for (const [tool, accounts] of [['Claude', snap.claude], ['反重力', snap.agy]]) {
        for (const [slot, a] of Object.entries(accounts || {})) lines.push(tool + ' · ' + slot + ' ' +
          (a.wins || []).map(w => (w.w === 'week' ? '本周' : '5 小时') + '剩 ' + (100 - w.pct) + '%').join('，'));
      }
      if (lines.length === 1) lines.push('暂无近 30 分钟的账号额度');
      result = card(e.title, lines);
    } else if (e.ev === 'Flow') {
      // 看板唤醒也会写入流程事件，由看板轮询统一投递才能遵守开关和配额。
      if (board && /^BD-[1-9]\d*$/.test(e.sid)) return;
      const summary = await call(flow, 'summary', {}, 'GET');
      const need = e.sid && summary.needs.find(n => n.id === e.sid || n.job === e.sid || (n.kind === 'login' && 'auth-' + n.id === e.sid));
      if (need?.kind === 'node-start') {
        result = card(need.title, [need.why, '请到电脑控制台允许开跑']);
      } else if (need?.kind === 'pipe' && need.wait !== 'approve') {
        result = card(need.title, [need.why], [button('接着做', 'continue', need.id, need.at)]);
      } else if (need && ['pipe', 'approve', 'conflict', 'failed'].includes(need.kind)) {
        const j = await call(flow, 'job', { id: need.job || need.id }, 'GET');
        if (!j) return; // 从读摘要到投递之间，已结束的单可能被清理。
        // 看板运行的补丁随单卡投递；另发普通审批卡会绕过单版本检查和推送限额。
        if (board && j.ticket) return;
        const buttons = [], files = j.fileList;
        if (['awaiting', 'conflict'].includes(j.status)) {
          if (j.sha256) buttons.push(button('批准', 'approve', j.id, j.sha256));
          buttons.push(button('拒绝', 'reject', j.id));
        }
        const counts = files.reduce((s, f) => [s[0] + (f.add || 0), s[1] + (f.del || 0)], [0, 0]);
        result = card(j.title, [j.executor + ' · ' + (j.account || '默认'), '验收' + (j.verifyOk == null ? '未运行' : j.verifyOk ? '通过' : '失败'),
          '+' + counts[0] + ' / -' + counts[1], files.map(f => f.from ? f.from + ' → ' + f.path : f.path).join('\n').slice(0, 4500),
          need.why, String(j.answer || '').split('\n').find(line => line.trim() && !/^(diff |@@|[+@-])/.test(line))?.slice(0, 240),
          (j.progress || e.msg || '').slice(0, 200)], buttons);
      } else if (!need && e.sid && /做完了（|已(?:完成|批准)并应用$/.test(e.msg)) {
        const j = await call(flow, 'job', { id: e.sid }, 'GET');
        if (j?.from === 'feishu' && ['done', 'applied'].includes(j.status)) result = card(j.title, [j.id, e.msg, j.answer]);
      } else if (need || /要你|等你|失败|停用|已停|不正常|等额度/.test(e.msg)) result = card(need?.title || 'AI 工作流', [e.msg]);
    } else if (e.ev === 'Notification' || e.ev === 'Notify') {
      if (e.title === '额度提醒' && cfg.chatId) {
        const [code, c] = await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id: cfg.chatId }));
        result = code === 200 ? chatCard(e.title, e.msg, c.id, c.slot) : card(e.title, [e.msg]);
      } else result = card(e.title || 'Claude 等确认', [e.msg, e.sess]);
    }
    if (result && active(binding)) {
      const uuid = digest(JSON.stringify([binding.id, e.t, e.ev, e.sid, e.sess, e.cwd, e.slot, e.title, e.msg])).slice(0, 48);
      await send(owner, result, 'interactive', binding, uuid);
    }
  }
  let boardPolling;
  async function tick() {
    if (!enabled() || !cfg.owner) return;
    // 流程事件积压时仍按时读看板；两边各自保留进度，失败各自重试。
    boardPolling ??= boardTick(currentBinding()).finally(() => { boardPolling = null; });
    const results = await Promise.allSettled([boardPolling, tickEvents()]);
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
  async function tickEvents() {
    if (polling || !cfg.owner) return;
    const { owner } = cfg, binding = currentBinding();
    polling = true;
    try {
      // 普通回复按位置读取；回退后的回执单独保存，发送失败只重试回执。
      for (const r of cfg.replies || []) {
        if (!active(binding)) return;
        if (r.receipt || (r.fallback && cfg.agyFallback?.enabled !== false)) {
          if (!r.receipt) {
            if (!claim('fallback:' + r.fallback.key)) r.receipt = '这条消息的回退已处理，请在控制台核对单号';
            else if (quotaState().empty) r.receipt = 'Claude 本轮额度不足，反重力也没额度';
            else r.receipt = await agyJob(r.fallback.text, 'Claude 额度紧（' + r.slot + ' 本轮额度报错）');
            if (!active(binding)) return;
            save({ replies: cfg.replies });
          }
          await send(owner, r.receipt, 'text', binding, r.uuid || digest([binding.id, r.id, r.n, 'fallback'].join(':')).slice(0, 48));
          if (active(binding)) save({ replies: cfg.replies.filter(item => item !== r) });
          continue;
        }
        const [code, c] = await chat.handle('/flow/chat', 'GET', new URLSearchParams({ id: r.id, after: r.n - 1 }));
        if (!active(binding)) return;
        const m = code === 200 && c.msgs.find(m => m.n === r.n);
        const parts = Array.from(m?.text || '回复记录已过期，请在控制台查看');
        for (let offset = 0; offset < parts.length; offset += 3500) {
          const text = parts.slice(offset, offset + 3500).join('');
          const msg = offset + 3500 < parts.length ? card('主控 Claude 回复', [text]) : chatCard('主控 Claude 回复', text, r.id, r.slot);
          await send(owner, msg, 'interactive', binding, digest([binding.id, r.id, r.n, offset].join(':')).slice(0, 48));
        }
        if (!active(binding)) return;
        save({ replies: cfg.replies.filter(item => item !== r) });
      }
      if (!events) return;
      const { list } = await events(cfg.cursor, true);
      list.sort((a, b) => a.t - b.t);
      for (const [i, e] of list.entries()) {
        if (!active(binding)) return;
        await notification(e);
        // 同毫秒的事件全部送达再前移，失败时用相同 uuid 重试。
        if (active(binding) && e.t !== list[i + 1]?.t) save({ cursor: e.t });
      }
    } finally { polling = false; }
  }

  function disconnect() {
    generation++; online = false;
    clearTimeout(retry); clearInterval(ping); socket?.close(); socket = null;
  }
  function down() {
    if (beats.state()['feishu-ws']?.ok !== false) beats.beat('feishu-ws', false, '长连接已断开');
  }
  async function startConnection() {
    if (!started || !enabled()) return;
    const gen = generation, join = assemble();
    function lost() {
      if (gen !== generation) return;
      disconnect(); down();
      const base = (Number(settings.ReconnectInterval) || 1) * 1000;
      const jitter = (Number(settings.ReconnectNonce) || 0.25) * 1000 * random();
      const ms = Math.min(300000, Math.max(1000, base) * 2 ** Math.min(attempt++, 12) + jitter);
      retry = later(startConnection, ms); retry.unref?.();
    }
    down();
    try {
      const data = await endpoint(cfg.appId, cfg.secret);
      if (gen !== generation) return;
      settings = data.ClientConfig || {};
      const service = Number(new URL(data.URL).searchParams.get('service_id'));
      let lastPong = now();
      function heartbeat() {
        clearInterval(ping);
        const interval = Math.max(1000, (Number(settings.PingInterval) || 120) * 1000);
        ping = setInterval(() => {
          if (now() - lastPong > interval * 2) return lost();
          try { socket.send(encode({ service, method: 0, headers: { type: 'ping' } })); } catch { lost(); }
        }, interval); ping.unref();
      }
      async function message(bytes) {
        if (gen !== generation) return;
        const f = decode(bytes);
        if (f.method === 0 && f.headers.type === 'ping') {
          socket.send(encode({ ...f, headers: { ...f.headers, type: 'pong' } })); return;
        }
        if (f.method === 0 && f.headers.type === 'pong') {
          lastPong = now(); attempt = 0;
          if (f.payload?.length) Object.assign(settings, JSON.parse(f.payload));
          heartbeat(); return;
        }
        if (f.method !== 1 || !['event', 'card'].includes(f.headers.type)) return;
        const payload = join(f);
        if (!payload) return;
        let event;
        // 坏包只回 500，不能抛到外层把长连接断掉重连
        try { event = JSON.parse(payload); } catch { socket.send(encode({ ...f, payload: Buffer.from('{"code":500}') })); return; }
        const binding = currentBinding();
        let acknowledged = false;
        const ack = (code, result) => {
          if (gen !== generation || acknowledged) return;
          acknowledged = true;
          const response = { code };
          if (result) response.data = Buffer.from(JSON.stringify(result)).toString('base64');
          socket.send(encode({ ...f, payload: Buffer.from(JSON.stringify(response)) }));
        };
        // 飞书限时等回执。慢合并先确认收件，实际结果再单独回给点击者。
        const isCard = event.header?.event_type === SETUP.callback;
        const deadline = setTimeout(() => {
          try { ack(200, isCard ? toast('正在处理，结果稍后私聊') : undefined); } catch { lost(); }
        }, 2000);
        try {
          const result = await receive(event);
          if (isCard && acknowledged && result && active(binding)) await send(event.event.operator.open_id, result.toast.content, 'text', binding);
          else ack(200, isCard ? result : undefined);
        } catch (e) { beats.beat('feishu-msg', false, redact(String(e?.message || '处理失败')).slice(0, 120)); ack(500); } finally { clearTimeout(deadline); }
      }
      socket = connect(data.URL, {
        open() { if (gen === generation) { online = true; lastPong = now(); beats.beat('feishu-ws', true, '长连接已建立'); heartbeat(); } },
        message: bytes => message(bytes).catch(lost), close: lost,
      });
    } catch { lost(); }
  }
  function resetConnection() {
    disconnect(); clearInterval(poll);
    credentials++; cached = loading = null; settings = {}; attempt = 0;
    if (!started || !enabled()) return;
    startConnection();
    poll = setInterval(() => tick().catch(() => { /* 保留游标，下轮重试 */ }), 5000); poll.unref();
  }
  function start() { if (!started) { started = true; resetConnection(); } }
  function stop() { started = false; resetConnection(); }
  return { status, configure, jobCwd, receive, notification, replyReady, redact, tick, start, stop };
};
