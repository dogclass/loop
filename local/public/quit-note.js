'use strict';
// 退出 / 在线更新前的提示：会被打断的单、会错过的定时任务（数据来自 /api/quit-check，见 local/server.js quitCheck）
// kind：'update' 重启几秒到半分钟就回来；'quit' 彻底退出，要等下次打开
function quitNoteHtml(c, kind) {
  if (!c) return '';
  const e = (s) => (typeof esc === 'function' ? esc(s) : String(s ?? ''));
  const list = (xs, f) => '<ul>' + xs.slice(0, 5).map((x) => '<li>' + f(x) + '</li>').join('') + (xs.length > 5 ? '<li>…共 ' + xs.length + ' 个</li>' : '') + '</ul>';
  const title = (j) => e(j.title || j.id) + (j.node && j.node !== 'vps' && j.node !== 'local' ? '<span class="muted">（' + e(j.node) + '）</span>' : '');
  const jobs = c.jobs || [], scheds = c.scheds || [];
  const running = jobs.filter((j) => j.status !== 'queued'), queued = jobs.filter((j) => j.status === 'queued');
  const back = kind === 'update' ? '重新打开后' : '下次打开后';
  const parts = [];
  if (c.clone) parts.push('<b>正在克隆 GitHub 仓库「' + e(c.clone) + '」</b>：' + (kind === 'update' ? '更新' : '退出') + '会停下克隆并删掉没下完的文件，' + back + '要重新克隆。');
  if (c.unknown) parts.push('<b>没查到在跑的单和定时任务</b>（本机控制面没回话），如果有在跑的单会被打断。');
  if (running.length) parts.push('<b>正在跑的单 ' + running.length + ' 个会被打断</b>：改到一半的内容存成补丁，' + back + '可以接着做。' + list(running, title));
  if (queued.length) parts.push('<b>排队的单 ' + queued.length + ' 个</b>' + back + '才开始。' + list(queued, title));
  if (scheds.length) {
    parts.push(kind === 'update'
      ? '开着的定时任务 ' + scheds.length + ' 个：更新期间到点的那次，重新打开后补跑。'
      : '<b>开着的定时任务 ' + scheds.length + ' 个，退出后到点不会跑</b>：一小时内重新打开会补跑一次，再晚就等下一次；开了「登录时自启」的话下次登录 Windows 会自己起来。'
        + list(scheds, (s) => e(s.title) + '<span class="muted"> · ' + e(s.whenText || '') + '</span>'));
  }
  if (!parts.length) return '';
  return '<div class="notice warn">' + parts.join('<br>') + '</div>';
}
async function quitNote(kind) {
  try { return quitNoteHtml(await api('/api/quit-check'), kind); } catch { return ''; }
}
