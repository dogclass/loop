'use strict';
// Windows 系统通知：用系统自带的 PowerShell 调 WinRT，不装任何东西。标题正文走环境变量，不拼进命令。
// 控制台（ops.js）和回环（server.js 的 /api/loop-notify）共用。不是 Windows 时直接返回 false，由页面自己退回浏览器通知。
const { spawn } = require('node:child_process');
const { PS_EXE, psEnv } = require('./win-ps.js');

const TOAST_PS = [
  '$ErrorActionPreference="Stop"',
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
  '$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  '$t = $x.GetElementsByTagName("text")',
  '$t.Item(0).AppendChild($x.CreateTextNode($env:VPSC_T)) > $null',
  '$t.Item(1).AppendChild($x.CreateTextNode($env:VPSC_B)) > $null',
  '$id = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
].join('; ');

// 弹出成功 resolve true；失败把第一行错误交给 onErr，resolve false。不抛错
function winToast(title, body, onErr = () => {}, { platform = process.platform, run = spawn } = {}) {
  if (platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    let err = '', done = false, timer = 0;
    const end = (ok, why) => { if (done) return; done = true; clearTimeout(timer); if (!ok && why) onErr(why); resolve(ok); };
    let p;
    try {
      p = run(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', TOAST_PS], {
        env: psEnv({ VPSC_T: String(title).slice(0, 100), VPSC_B: String(body).slice(0, 300) }), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (e) { return end(false, e.message); }
    timer = setTimeout(() => { try { p.kill(); } catch { /* 已经退了 */ } end(false, '系统通知超时'); }, 15000);
    p.stderr?.on('data', (d) => { err += d; });
    p.on('exit', (code) => end(!code, code ? err.trim().split('\n')[0] : ''));
    p.on('error', (e) => end(false, e.message));
  });
}

module.exports = { winToast, TOAST_PS };
