'use strict';
const { capsOf } = require('../executor-caps.js');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// 回环使用本机节点已经配置的官方程序；未配置时再找 PATH。
function executable(tool, home, conf, win) {
  const config = require('../jsonfile.js').readJson(path.join(conf, 'node.json'), {});
  const configured = config?.executors?.[tool]?.bin;
  if (configured && path.isAbsolute(configured)) return configured;
  const dirs = [path.join(home, '.local', 'bin'), ...(process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute)];
  // Windows 上 npm 装的官方 CLI 只有 codex.cmd 这类转接脚本，没有 .exe（12-05 终审实测本机就是）
  const names = win ? [tool + '.exe', tool + '.cmd'] : [tool];
  for (const name of names) for (const dir of dirs) {
    const file = path.join(dir, name);
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }
  return '';
}
function command(bin, args) {
  if (/\.[cm]?js$/i.test(bin)) return [process.execPath, [bin, ...args]];
  // .cmd 不能直接 spawn；参数都是本文件写死的子命令（app-server、login），不含用户输入
  if (/\.cmd$/i.test(bin)) return [process.env.ComSpec || 'cmd.exe', ['/d', '/c', bin, ...args]];
  return [bin, args];
}
// Windows 环境变量名不分大小写，清掉继承的同名项再写入槽位目录。
// 反重力自带的自动更新约 20 分钟一次：起一个脱离控制台的后台进程，它再跑 agy --version 时 Windows 给它新开可见控制台，
// 这就是工作流和 Code 里的闪窗（12-10 实测，日志 auto_updater.go "Spawned background update process"）。
// 只认 true：以前各处写的 '1' 不生效（同日实测照样起后台进程）。关掉后由节点空闲时自己跑 agy update（local/agy-update.js）。
const AGY_NO_UPDATE = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
function agyEnv(env, dir, { windows }) {
  for (const key of Object.keys(env)) {
    if (/^AGY_CLI_FORCE_FILE_TOKEN_STORAGE$/i.test(key) || windows && /^(?:HOME|USERPROFILE)$/i.test(key)) delete env[key];
  }
  Object.assign(env, AGY_NO_UPDATE);
  env.HOME = dir;
  if (windows) {
    env.USERPROFILE = dir;
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  }
  return env;
}
function login(tool, dir, bin, win, start = spawn, opts = {}) {
  if (!bin) throw Error('本机找不到官方 CLI，请在节点设置中选择程序');
  const args = { codex: ['login'], claude: ['auth','login'], opencode: ['auth','login'], agy: [] }[tool];
  const [file, argv] = command(bin, args);
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(?:VPSC_|ANTHROPIC_|OPENAI_|CODEX_API_KEY$|CLAUDE_CODE_OAUTH_TOKEN$|GEMINI_API_KEY$|GOOGLE_API_KEY$|CLAUDECODE$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/i.test(k)) delete env[k];
  if (opts && typeof opts.proxy === 'string' && opts.proxy) {
    for (const k of Object.keys(env)) if (/^(?:http_proxy|https_proxy|all_proxy)$/i.test(k)) delete env[k];
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) env[k] = env[k.toLowerCase()] = opts.proxy;
    const bypass = Object.entries(env).filter(([k]) => k.toLowerCase() === 'no_proxy').flatMap(([, v]) => String(v || '').split(','));
    env.NO_PROXY = env.no_proxy = [...new Set([...bypass, 'localhost', '127.0.0.1', '::1'].filter(Boolean))].join(',');
  }
  const { homeEnv } = capsOf(tool).accounts;
  if (homeEnv === 'profile-dir') agyEnv(env, dir, { windows: win });
  else if (homeEnv) env[homeEnv] = dir;
  let exe = 'x-terminal-emulator', params = ['-e', file, ...argv];
  if (win) {
    // 参数不拼进命令文本。独立窗口有真正的控制台输入，父进程只取得退出码。
    exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    env.VPSC_LOGIN_EXE = file;
    env.VPSC_LOGIN_ARGS = argv.map(a => '"' + a + '"').join(' ');
    params = ['-NoProfile','-NonInteractive','-Command',
      "$p=@{FilePath=$env:VPSC_LOGIN_EXE;Wait=$true;PassThru=$true}; if($env:VPSC_LOGIN_ARGS){$p.ArgumentList=$env:VPSC_LOGIN_ARGS}; exit (Start-Process @p).ExitCode"];
  }
  return new Promise((resolve, reject) => {
    // Windows 上不能把账号目录当工作目录：反重力登录后留下的后台更新进程会继承它，目录被锁住就删不掉号（12-05 实测）
    const cwd = win ? require('os').tmpdir() : dir;
    const child = start(exe, params, { cwd, env, windowsHide: true, stdio: 'ignore' });
    child.once('error', () => reject(Error('无法打开本机登录窗口')));
    child.once('exit', code => code === 0 ? resolve() : reject(Error('官方 CLI 登录未完成')));
  });
}
module.exports = { executable, command, login, agyEnv, AGY_NO_UPDATE };
