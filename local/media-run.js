'use strict';
// 跑一键视频模板（N2 ①）：ffprobe 看素材 → media-recipes.plan 出参数 → 逐步跑 ffmpeg，读 -progress 报百分比。
// 参数一律数组传给 spawn，不经过 shell；字幕和拼接清单写到临时目录，跑完删掉。
// 失败时返回能交给 AI 接着做的材料（配方命令、ffprobe 结果、报错末尾），由调用方决定转不转 AI 单。
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const recipes = require('./media-recipes.js');

const TAIL = 4000;

function runProc(bin, args, { cwd, signal, onLine, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    let out = '', err = '', buf = '', done = false;
    const p = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); signal && signal.removeEventListener('abort', onAbort); resolve(r); };
    // 中止 / 超时：先杀进程，等它真退出（Windows 上句柄放掉）再返回，调用方才删得掉半截输出；5 秒还没退就不等了
    let why = null;
    const stop = (k) => { if (why) return; why = k; try { p.kill(); } catch { /* 已经退出了，等 close 或 5 秒兜底 */ } setTimeout(() => finish({ code: null, out, err, [why]: true }), 5000).unref(); };
    const onAbort = () => stop('aborted');
    const timer = timeoutMs ? setTimeout(() => stop('timedOut'), timeoutMs) : null;
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort); }
    p.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      if (!onLine) { out += s; return; }
      buf += s;
      let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    p.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-TAIL * 4); });
    p.on('error', (e) => finish({ code: null, out, err: err + '\n' + e.message, spawnError: e }));
    p.on('close', (code) => finish(why ? { code: null, out, err, [why]: true } : { code, out, err }));
  });
}

async function probe(ffprobe, file, { signal, videoFile = false } = {}) {
  // 来自文件选择框的补片只读本地视频容器，不能拿播放列表去读其它文件或网址。
  const limits = videoFile ? ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,mpegts,avi,asf,flv,mxf'] : [];
  const r = await runProc(ffprobe, ['-v', 'error', ...limits, '-print_format', 'json', '-show_format', '-show_streams', file], { signal, timeoutMs: 60000 });
  if (r.spawnError) throw new recipes.RecipeError('找不到视频工具 ffprobe', { hint: '回环会在第一次用时自动准备；可以点「重新检测」', aiOk: false });
  if (r.code !== 0) throw new recipes.RecipeError(`读不出「${path.basename(file)}」`, { hint: (r.err || '').trim().split('\n').slice(-2).join(' ') || '文件可能损坏或格式少见' });
  return { raw: r.out, info: recipes.parseProbe(r.out) };
}

// 字幕文件不是 UTF-8 时（常见 GBK）转成 UTF-8，不然 libass 显示乱码
function toUtf8(buf) {
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.slice(3);
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return buf; } catch { /* 不是 UTF-8，下面按 GBK 试 */ }
  try { return Buffer.from(new TextDecoder('gb18030').decode(buf), 'utf8'); } catch { return buf; }
}

// 跑一个模板。返回 { ok, outputs, notes, steps } 或 { ok:false, error, hint, aiOk, handoff }
// planOnly：只看素材、出命令不跑（用户补了额外要求时直接交给 AI，把配方命令当起点）
async function run({ ffmpeg, ffprobe, recipe, files, opts = {}, outDir, subtitle = null, signal, onProgress = () => {}, planOnly = false, checked, partial = false, useInputs = false }) {
  files = files.map(f => path.resolve(f));
  const probes = [];
  let planned = null, tmp = null;
  const handoff = (extra = {}) => ({
    recipe, files, opts,
    probe: files.map((f, i) => ({ file: path.basename(f), ...(probes[i] || {}) })),
    commands: planned ? planned.steps.map(s => recipes.commandText(s.args)) : [],
    ...extra,
  });
  try {
    // 拼接已经逐个验过可读性，沿用同一批结果，避免再探测一遍。
    for (const [i, f] of files.entries()) probes.push(checked?.[i] || (await probe(ffprobe, f, { signal })).info);
    planned = recipes.plan(recipe, files, probes, opts, outDir, { subtitle: subtitle && path.resolve(subtitle), partial, useInputs });
    if (planOnly) return { ok: false, planned: true, aiOk: true, handoff: handoff() };
    await fsp.mkdir(outDir, { recursive: true });
    if (planned.list || planned.steps.some(s => s.subtitle)) tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'loop-recipe-'));
    const total = planned.steps.reduce((s, x) => s + (x.duration || 0), 0) || planned.steps.length;
    let doneSec = 0;
    for (const [n, step] of planned.steps.entries()) {
      let args = step.args, cwd;
      if (planned.list) {
        const lf = path.join(tmp, 'list.txt');
        await fsp.writeFile(lf, planned.list, 'utf8'); // guard:ok 临时目录里的拼接清单，跑完就删
        args = args.map(a => (a === '{list}' ? lf : a));
      }
      if (step.subtitle) {
        await fsp.writeFile(path.join(tmp, step.subLocal), toUtf8(await fsp.readFile(step.subtitle))); // guard:ok 临时目录里的字幕副本，跑完就删
        cwd = tmp;
      }
      // -progress 放在输入前：只影响全局，不改变配方参数的含义
      const full = [...args.slice(0, 3), '-progress', 'pipe:1', '-nostats', ...args.slice(3)];
      const started = Date.now();
      const r = await runProc(ffmpeg, full, {
        cwd, signal,
        onLine: (line) => {
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
          if (!m) return;
          const sec = Number(m[1]) / 1e6;
          const frac = Math.min(1, (doneSec + Math.min(sec, step.duration || sec)) / total);
          const elapsed = (Date.now() - started) / 1000;
          const eta = sec > 0.5 && step.duration ? Math.max(0, elapsed / sec * (step.duration - sec)) : null;
          onProgress({ step: n + 1, steps: planned.steps.length, percent: Math.round(frac * 100), etaSec: eta == null ? null : Math.round(eta), file: path.basename(step.output) });
        },
      });
      if (r.aborted) { await fsp.rm(step.output, { force: true }).catch(() => {}); return { ok: false, aborted: true, error: '已中止', aiOk: false }; }
      if (r.code !== 0) {
        await fsp.rm(step.output, { force: true }).catch(() => {});
        const tail = (r.err || '').trim().slice(-TAIL);
        if (r.spawnError) return { ok: false, error: '找不到视频工具 ffmpeg', hint: '回环会在第一次用时自动准备；可以点「重新检测」', aiOk: false };
        return { ok: false, error: `处理「${path.basename(step.output)}」时 ffmpeg 出错`, hint: tail.split('\n').slice(-1)[0], aiOk: true, handoff: handoff({ stderr: tail, failedStep: n + 1 }) };
      }
      doneSec += step.duration || 1;
    }
    onProgress({ step: planned.steps.length, steps: planned.steps.length, percent: 100, etaSec: 0 });
    return { ok: true, outputs: planned.steps.map(s => s.output), notes: planned.notes || [], order: planned.order, steps: planned.steps.map(s => recipes.commandText(s.args)) };
  } catch (e) {
    if (!(e instanceof recipes.RecipeError)) throw e;
    return { ok: false, error: e.message, hint: e.hint, aiOk: e.aiOk, handoff: e.aiOk ? handoff() : null };
  } finally {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// 交给 AI 接着做时的说明（给执行者看的提示词片段）
function handoffPrompt(h, { extra = '', outDir = '', showPaths = false, planned = false } = {}) {
  const r = recipes.recipeOf(h.recipe);
  const lines = [
    // 补了要求时配方只看了素材、没失败（N2 ⑦ 走查），别让 AI 以为配方出了错去查错
    planned ? `用户点了一键模板「${r ? r.title : h.recipe}」，还补了额外要求。固定配方已经看好素材（见下面），请照配方的做法、同时满足额外要求完成。`
      : `用户点了一键模板「${r ? r.title : h.recipe}」，固定配方没做成，请在下面的基础上改好并完成。`,
    `要处理的文件：${h.files.map(f => showPaths ? f : path.basename(f)).join('、')}`,
  ];
  if (extra) lines.push(`用户的额外要求：${extra}`);
  if (outDir) lines.push(`输出写到：${outDir}（不要改动、覆盖原文件）`);
  if (h.commands && h.commands.length) lines.push('配方原本要跑的命令：', ...h.commands.map(c => '  ' + c));
  if (h.probe && h.probe.length) lines.push('ffprobe 看到的素材：', ...h.probe.map(p => '  ' + JSON.stringify(p)));
  // N2 ⑦ 走查：AI 在 PowerShell 里把 $input 当变量名，它是自动变量，会一直等输入，卡到 15 分钟超时
  lines.push('如果用 PowerShell 写脚本：不要用 $input 做变量名（它是自动变量，会一直等输入卡住）；ffmpeg 一律加 -nostdin。');
  if (h.stderr) lines.push('ffmpeg 报错末尾：', h.stderr.split('\n').slice(-15).join('\n'));
  return lines.join('\n');
}

module.exports = { run, probe, runProc, handoffPrompt, toUtf8 };
