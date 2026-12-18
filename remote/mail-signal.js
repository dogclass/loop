'use strict';
// 控制面负责配置、调度和看板收据。IMAP 和信件解析只在验签后的外置插件里运行。
const path = require('node:path');
const { readJson, writeJson } = require('./jsonfile.js');
const { MAIL, mailAuthority, sha256 } = require('./plugin-manifest.js');

const reasons = {
  config: '请先保存邮箱设置',
  connect: '无法连接 IMAP 服务器，请核对公网主机和网络',
  tls: 'IMAP 安全连接失败，请核对主机名和证书',
  login: 'IMAP 登录失败，请核对账号、密码或授权码',
  select: '无法打开邮件文件夹，请核对文件夹名',
  read: '读取邮件失败，请检查 IMAP 服务',
  timeout: '收信超时',
  sandbox: '邮件插件无法运行，请检查插件签名和沙箱是否可用',
  board: '邮件信号未写入看板，将重试',
  save: '收信进度保存失败，请检查数据目录权限',
};
const uint = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
function settings(values, saved) {
  function text(s, max = 256) {
    if (typeof s !== 'string' || s.length > max || /[\x00-\x1f\x7f]/.test(s)) throw Error('邮箱设置格式不对');
    return s.trim();
  }
  const host = text(values?.host).toLowerCase(), account = text(values.account);
  mailAuthority(host);
  if (!account) throw Error('请填写邮箱账号');
  const folder = text(values.folder ?? '').replace(/^inbox$/i, 'INBOX') || 'INBOX';
  const from = text(values.from ?? ''), subject = text(values.subject ?? '');
  const intervalMinutes = values.intervalMinutes ?? 5;
  if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1 || !Number.isFinite(new Date(Date.now() + intervalMinutes * 60000).getTime()))
    throw Error('检查间隔须为至少 1 分钟的整数');
  let imapPassword = values.imapPassword;
  // 更换账号或目的地时绝不把已保存的密码带过去。
  if ((imapPassword === '' || imapPassword === undefined) && host === saved?.host && account === saved.account)
    imapPassword = saved.imapPassword;
  if (!text(imapPassword ?? '', 1024)) throw Error('首次设置或更换主机、账号时，请填写密码或授权码');
  return { host, account, folder, from, subject, intervalMinutes, imapPassword };
}
const mailbox = cfg => sha256(JSON.stringify([cfg.host, cfg.account, cfg.folder]));
// 十六进制散列也可能偶然连续出现 11 个数字，避免被看板认作手机号。
const digestText = hex => /\d{11}/.test(hex) ? hex.match(/.{1,8}/g).join('_') : hex;

module.exports = function mailSignal({ CONF_DIR, plugins, board, now = Date.now, auto = true, timers = { setTimeout, clearTimeout } }) {
  const file = path.join(CONF_DIR, 'mail-signal.json'), cursor = path.join(CONF_DIR, 'mail-signal-state.json');
  let cfg, timer, running;
  const savedSettings = readJson(file);
  try { if (savedSettings) cfg = settings(savedSettings); } catch { /* 文件损坏时不启动 */ }
  function restore() {
    if (!cfg) return {};
    const saved = readJson(cursor);
    if (saved?.box !== mailbox(cfg) || !uint(saved.lastUid) || !uint(saved.uidValidity)) return {};
    return { box: saved.box, lastUid: saved.lastUid, uidValidity: saved.uidValidity,
      lastAt: Number.isSafeInteger(saved.lastAt) ? saved.lastAt : 0,
      nextAt: Number.isSafeInteger(saved.nextAt) ? saved.nextAt : 0,
      failures: uint(saved.failures) ? saved.failures : 0,
      code: typeof saved.code === 'string' && Object.hasOwn(reasons, saved.code) ? saved.code : '',
      received: uint(saved.received) ? saved.received : 0, matched: uint(saved.matched) ? saved.matched : 0 };
  }
  let state = restore();
  function describe(rows, desktop) {
    return rows.map(row => {
      if (row.id !== MAIL || !row.signed || row.reason) return row;
      const mail = { configured: Boolean(cfg) };
      if (desktop && cfg) {
        const { host, account, folder, from, subject, intervalMinutes } = cfg;
        mail.settings = { host, account, folder, from, subject, intervalMinutes };
      }
      if (row.enabled) Object.assign(mail, { checking: !!running, lastAt: state.lastAt, nextAt: state.nextAt,
        lastError: !cfg ? reasons.config : reasons[state.code] || '', received: state.received, matched: state.matched });
      return { ...row, mail };
    });
  }
  function configure({ id, version, values }) {
    const list = plugins.list();
    if (id !== MAIL || !list.some(row => row.id === MAIL && row.version === version && row.signed && !row.reason))
      throw Error('邮件插件不可用或版本已变更，请刷新后重试');
    const next = settings(values, cfg);
    if (!writeJson(file, next, 2, { durable: true })) throw Error('邮箱设置保存失败');
    cfg = next;
    if (state.box !== mailbox(cfg)) state = {};
    reset();
    return list;
  }
  function schedule() {
    timers.clearTimeout(timer);
    if (!auto || running || !cfg || !plugins.enabledVersion(MAIL)) return;
    const wait = Math.max(0, Math.min(2147483647, (state.nextAt || 0) - now()));
    timer = timers.setTimeout(tick, wait).unref();
  }
  function reset() {
    running?.abort();
    const { box, lastUid, uidValidity } = state;
    state = { box, lastUid, uidValidity };
    schedule();
  }
  function stop() {
    auto = false;
    timers.clearTimeout(timer);
    running?.abort();
  }

  function toSignal(mail, uid, progress) {
    if (typeof mail?.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(mail.fingerprint)) throw Error();
    const safe = (s, max) => {
      if (typeof s !== 'string' || s.length > max) throw Error();
      if (s.includes(cfg.imapPassword) || s.includes(JSON.stringify(cfg.imapPassword).slice(1, -1)) || !board.publicSignalText(s))
        return '[已打码]';
      return s;
    };
    const id = sha256([progress.box, progress.uidValidity, uid].join('/')).slice(0, 40);
    return { id: 'mail.' + digestText(id), at: now(), source: 'mail', kind: 'mail', severity: 'info',
      title: safe(mail.title, 120), summary: safe(mail.summary, 1000), fingerprint: digestText(mail.fingerprint),
      labels: [safe(mail.domain, 253)], metrics: {}, refs: [], audience: 'tech', needsRaw: false };
  }
  async function tick() {
    if (!cfg || running) return;
    // 系统时间回拨或间隔超过单个定时器的上限时，继续等待剩余时间。
    if (now() < state.nextAt) return schedule();
    const version = plugins.enabledVersion(MAIL);
    if (!version) return;
    const controller = running = new AbortController();
    const current = () => !controller.signal.aborted && plugins.enabledVersion(MAIL) === version;
    const { host, account, folder, from, subject, intervalMinutes, imapPassword } = cfg;
    const { lastUid = 0, uidValidity = 0 } = state;
    const progress = { box: mailbox(cfg), uidValidity, lastUid, received: 0, matched: 0 };
    let code = 'sandbox';
    try {
      const reply = await plugins.run(MAIL, { account, folder, from, subject, lastUid, uidValidity },
        { imapHost: host, secrets: { imapPassword }, signal: controller.signal });
      if (!current()) return;
      code = 'read';
      const failure = ['connect', 'tls', 'login', 'select', 'read'].includes(reply?.error) ? reply.error : '';
      if (!failure || reply.rows) {
        if (!uint(reply?.uidValidity) || !Array.isArray(reply.rows) || reply.rows.length > 50) throw Error();
        if (reply.uidValidity !== uidValidity) {
          progress.uidValidity = reply.uidValidity;
          progress.lastUid = 0;
        }
        for (const row of reply.rows) {
          if (!current()) return;
          if (!uint(row?.uid) || row.uid <= progress.lastUid) throw Error();
          if (row.mail) {
            const signal = toSignal(row.mail, row.uid, progress);
            code = 'board';
            const receipt = await board.signal(signal);
            // 超额和已停用也有看板收据，校验失败没有，不能据此越过这封邮件。
            if (receipt.outcome === 'invalid') throw Error();
            progress.matched++;
            code = 'read';
          }
          progress.received++;
          progress.lastUid = row.uid;
        }
      }
      code = failure;
    } catch (e) {
      if (code === 'sandbox' && e.message === '插件运行超时，已结束子进程') code = 'timeout';
    } finally {
      running = null;
      if (current()) {
        const lastAt = now(), interval = intervalMinutes * 60000;
        const failures = code ? Math.min(16, (state.failures || 0) + 1) : 0;
        const delay = failures ? Math.min(Math.max(interval, 3600000), interval * 2 ** (failures - 1)) : interval;
        state = { ...progress, lastAt, nextAt: lastAt + delay, code, failures };
        // 和看板分开落盘。断电后重收相同 UID 时，看板按稳定 id 认出已写完的收据。
        if (!writeJson(cursor, state, 2, { durable: true })) state.code = 'save';
      }
      schedule();
    }
  }
  schedule();
  return { id: MAIL, configure, describe, reset, tick, stop };
};
