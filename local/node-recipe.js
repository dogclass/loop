'use strict';
// 节点上跑一键视频模板单（N2 ①）：在 runJob 里排在执行者之前。
//   做成了 → 这一单不叫 AI，输出在 输出/<单号>/；
//   做不成但 AI 能接手（素材怪、ffmpeg 报错、用户补了额外要求）→ 返回给执行者的说明，runJob 接着走原来的 AI 流程；
//   做不成也不该交给 AI（没选对文件、没有字幕文件、视频工具没备好）→ 报错，写清楚怎么办。
// 原片只读：视频文件夹（混合存底）已经整体保护；普通文件夹只保护这一单用到的文件。
const fs = require('fs');
const path = require('path');
const hybridMod = require('./node-hybrid.js');
const { recipeOf, latestTakes, VIDEO_EXT } = require('./media-recipes.js');
const media = require('./media-run.js');

// 视频工具从哪下：只有装好的回环版（安装目录里有随包的 update.json 和验签公钥 release-root.js）才自动下载；
// 当数据读，不 require（执行机的自更新包里没有这两个文件，也不该有）。开发目录、Linux 执行机只找机器上装好的 ffmpeg
function releaseSource(env = process.env, appDir = path.join(__dirname, '..')) {
  if (env.VPSC_EDITION !== 'loop') return { feed: '', pubkey: '' };
  try {
    const feed = env.VPSC_UPDATE_FEED || JSON.parse(fs.readFileSync(path.join(appDir, 'update.json'), 'utf8')).feed || '';
    const src = fs.readFileSync(path.join(appDir, 'local', 'release-root.js'), 'utf8');
    const pubkey = JSON.parse(src.slice(src.indexOf('=') + 1).trim().replace(/;\s*$/, ''));
    return { feed, pubkey: typeof pubkey === 'string' ? pubkey : '' };
  } catch { return { feed: '', pubkey: '' }; } // 开发目录没有随包文件
}

function defaultTools(dir) {
  const mediaTools = require('./media-tools.js');
  const src = releaseSource();
  return {
    ensure: (onProgress, signal) => mediaTools.ensure({ dataDir: dir, feed: src.feed, pubkey: src.pubkey, onProgress, signal }),
    run: media.run, probe: media.probe,
  };
}

// 相对这一单项目目录的路径 → 绝对路径；跑出项目目录、不存在、不是普通文件的一律拒绝
function resolveIn(base, rel, allowMissing = false, root = base) {
  const abs = path.resolve(base, ...String(rel).split(/[\\/]/));
  if (abs !== base && !abs.startsWith(base + path.sep)) throw Object.assign(Error(`「${rel}」不在这个文件夹里`), { recipeUser: true });
  if (hybridMod.isProjectFile(root, abs)) return abs;
  if (allowMissing) return null;
  throw Object.assign(Error(`找不到「${rel}」，可能被移走或改名了`), { recipeUser: true });
}

// 「每个镜头最新的一版」：原片是 base 最上层的视频，成品在 root/输出/ 下（最多三层、两千项，跳过链接和隐藏项）
async function latestEntries(base, root, requested) {
  const list = async (dir) => (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => !e.isSymbolicLink() && !e.name.startsWith('.'));
  const stat = (abs) => fs.promises.stat(abs).then((s) => s.mtimeMs, () => -1);
  const originals = [];
  for (const e of await list(base)) if (e.isFile() && VIDEO_EXT.test(e.name)) originals.push({ rel: e.name, mtime: await stat(path.join(base, e.name)) });
  const made = [], dirs = [[hybridMod.OUT_DIR, 0]];
  for (let i = 0; i < dirs.length && made.length < 2000; i++) {
    const [rel, depth] = dirs[i];
    for (const e of await list(path.join(root, ...rel.split('/')))) {
      const r = rel + '/' + e.name;
      if (e.isDirectory() && depth < 3) dirs.push([r, depth + 1]);
      else if (e.isFile() && VIDEO_EXT.test(e.name)) made.push({ rel: r, mtime: await stat(path.join(root, ...r.split('/'))) });
    }
  }
  // 重做只刷新表里的位置，不把后来加到文件夹的新镜头插进来。原片即使已移走，也保留它的位置。
  if (requested) for (const rel of requested) {
    if (!rel.includes('/') && !originals.some(i => i.rel === rel)) originals.push({ rel });
  }
  let picks = latestTakes(originals, made);
  if (requested) {
    const byName = new Map(picks.map(p => [p.shot, p]));
    picks = requested.map(file => {
      // 老回执只存了选中的成品路径，用和初次选片相同的规则认回原片，认不出时只复检原路径。
      const name = file.includes('/') ? latestTakes(originals, [{ rel: file, mtime: 0 }]).find(p => p.rel === file)?.shot : file;
      return byName.get(name) || { shot: file, rel: file };
    });
  }
  return picks.map(({ shot, rel }) => {
    const abs = rel.startsWith(hybridMod.OUT_DIR + '/') ? path.join(root, ...rel.split('/')) : path.join(base, rel);
    return { job: '', file: rel, shot, abs: hybridMod.isProjectFile(root, abs) ? abs : null };
  });
}

// 只把通过检查的文件和对应的探测结果按原顺序交给拼接配方。工具没装好或整单取消不能算素材损坏。
async function inspectConcat(entries, missing, probe, ffprobe, signal) {
  const files = [], checked = [], issues = (missing || []).map(({ job }) => ({ job, file: '', reason: '上一步没有交出成品' }));
  for (const { job, file, abs } of entries) {
    if (signal?.aborted) throw Error('已取消');
    let reason = '', info;
    if (!abs) reason = '找不到文件，可能被移走或改名了';
    else {
      try { ({ info } = await probe(ffprobe, abs, { signal })); }
      catch (e) {
        if (e.aiOk === false) throw e;
        reason = '读不出文件，可能已损坏';
      }
      if (signal?.aborted) throw Error('已取消');
      if (!reason && !(Number.isFinite(info?.duration) && info.duration > 0)) reason = '读不出时长';
      if (!reason && !info.video && !info.audio) reason = '没有画面或声音';
    }
    if (reason) issues.push({ job, file, reason });
    else { files.push(abs); checked.push(info); }
  }
  return { files, checked, issues };
}

// 节流：百分比变了 5 以上或过了 2 秒才发一次，最后 100 一定发
function throttle(fn, { now = Date.now } = {}) {
  let lastAt = -Infinity, lastPct = -1;
  return (pct, extra) => {
    const t = now();
    if (pct !== 100 && pct - lastPct < 5 && t - lastAt < 2000) return;
    lastAt = t; lastPct = pct;
    fn(pct, extra);
  };
}

async function step({ spec, project, dir, hybrid, out, emit = () => {}, signal, tools = defaultTools(dir) }) {
  const r = spec.recipe, title = (recipeOf(r.id) || {}).title || r.id;
  const root = hybrid ? hybrid.root : require('./node-config.js').folderRoot(project.path, dir);
  const base = spec.subdir ? path.join(root, ...spec.subdir.split('/')) : root;
  const res = { ok: false, out, guard: null };
  try {
    const concat = r.id === 'concat';
    let pickNote = ''; // 结果卡片上也写明哪段换成了做过的新版
    const latest = concat && (r.latest || r.refreshTakes);
    const entries = latest ? await latestEntries(base, root, r.refreshTakes && r.files) : r.files.map(file => {
      // 在子文件夹选「最新的一版」时，做过的片子仍然放在项目最上层的输出目录。
      const dir = r.rootOutputs && file.startsWith(hybridMod.OUT_DIR + '/') ? root : base;
      return { job: '', file, abs: resolveIn(dir, file, concat || r.handoff, root) };
    });
    if (latest) {
      if (!entries.length) throw Object.assign(Error('这个文件夹最上层没有视频，不知道要拼哪几段'), { recipeUser: true, hint: '点「拼接」模板手动选要拼的片段' });
      if (entries.length > 200 || entries.some(i => [i.file, i.shot].some(name => name.length > 260 || /[:\\]/.test(name))))
        throw Object.assign(Error('文件太多或名字不合适，请按批次选片拼接'), { recipeUser: true });
      res.takes = entries.map(i => i.file);
      if (entries.every(i => !i.shot.includes('/'))) res.takeNames = entries.map(i => i.shot);
      const newer = entries.filter((i) => i.file !== i.shot);
      pickNote = '按每个镜头最新的一版拼接：' + (newer.length ? newer.map((i) => i.shot + ' 用 ' + i.file).join('，') + (newer.length < entries.length ? '，其余用原片' : '') : '都还没有做过的版本，用原片');
      emit({ kind: 'log', text: pickNote });
    }
    if (r.useInputs) entries.push(...hybridMod.inputFiles(root, spec.inputs, { includeMissing: true }));
    // 同一输出目录可以有多份补片。按最终片单里的位置插回，不按文件名重新排。
    for (const { job, file, at } of r.copies || []) {
      const [copy] = hybridMod.inputFiles(root, [{ job, files: [file] }], { includeMissing: true });
      entries.splice(at, 0, copy || { job, file, abs: null });
    }
    let files = entries.map(i => i.abs).filter(Boolean);
    if (!files.length && !r.handoff && !(concat && (entries.length || r.missing?.length))) throw Object.assign(Error(`「${title}」没有拿到要处理的文件`), { recipeUser: true, hint: '上一步没有产出文件，或者文件已被删掉' });
    const subtitle = r.subtitle ? resolveIn(base, r.subtitle, r.handoff, root) : null;
    if (out) await fs.promises.mkdir(out, { recursive: true });
    else res.out = await hybridMod.ensureOut(root, spec.id);
    if (!hybrid) res.guard = await hybridMod.protect({ dir, root, big: files.filter(f => f.startsWith(root + path.sep)).map(f => path.relative(root, f).split(path.sep).join('/')), id: spec.id + '-' + spec.attempt });

    if (r.handoff) {
      emit({ kind: 'log', text: `镜头没做成，直接交给 AI 接手「${title}」` });
      const handoff = { recipe: r.id, files: entries.map(i => hybrid && i.abs || (i.job ? path.join(hybridMod.OUT_DIR, i.job, i.file) : i.file)) };
      const extra = [r.extra, r.subtitle && '字幕文件：' + r.subtitle, '原模板选项：' + JSON.stringify(r.opts)].filter(Boolean).join('\n');
      return { ...res, handoff: true, prompt: '\n\n---\n' + media.handoffPrompt(handoff, { extra, outDir: res.out, showPaths: true }) };
    }
    const prep = throttle((pct, p) => emit({ kind: 'status', status: 'preparing', percent: pct }), {});
    let toolLogged = false;
    const tool = !files.length ? {} : await tools.ensure((p) => {
      if (!toolLogged && p.state === 'checking') { toolLogged = true; emit({ kind: 'log', text: p.text }); }
      if (p.state === 'downloading' && p.total) prep(Math.round(p.got / p.total * 100));
      if (p.state === 'done') emit({ kind: 'log', text: p.text });
    }, signal);

    const tick = throttle((pct, p) => emit({ kind: 'status', status: 'running', percent: pct, ...(p && p.etaSec != null && { etaSec: p.etaSec }) }));
    tick(0); // 模板单不走执行者那一轮，开跑状态在这里发
    let checked, partial = false;
    if (concat) {
      emit({ kind: 'log', text: '拼接前逐段检查文件、时长和画面或声音' });
      const inspected = await inspectConcat(entries, r.missing, tools.probe || media.probe, tool.ffprobe, signal);
      ({ files, checked } = inspected);
      partial = inspected.issues.length > 0;
      if (partial) {
        res.issues = inspected.issues; res.joined = files.length;
        emit({ kind: 'log', text: `有 ${res.issues.length} 段没法拼接，${files.length} 段可以用` });
      }
      if (files.length <= 1 && (partial || r.useInputs && !r.extra)) {
        const outputs = [];
        if (files.length) {
          const dest = path.join(res.out, partial ? '拼接-部分.mp4' : '拼接.mp4');
          await fs.promises.copyFile(files[0], dest, fs.constants.COPYFILE_EXCL);
          outputs.push(dest);
        }
        tick(100);
        return { ...res, ok: true, outputs, notes: [files.length ? '只有一段，已保留副本' : '没有可拼接的片段，这次没有出片'] };
      }
    }
    const planOnly = Boolean(r.extra) && !partial;
    emit({ kind: 'log', text: planOnly ? `模板「${title}」：你补了要求，先按固定配方看好素材，再交给 AI 接着做` : `模板「${title}」：按固定配方直接处理，不用 AI（${files.length} 个文件）` });
    const ran = await tools.run({ ffmpeg: tool.ffmpeg, ffprobe: tool.ffprobe, recipe: r.id, files, opts: r.opts, outDir: res.out, subtitle, signal,
      planOnly, checked, partial, useInputs: r.useInputs, onProgress: (p) => tick(p.percent, p) });
    if (ran.ok) {
      for (const n of ran.notes || []) emit({ kind: 'log', text: n });
      emit({ kind: 'log', text: `模板「${title}」做完了：${ran.outputs.map(f => path.basename(f)).join('、')}` });
      return { ...res, ok: true, outputs: ran.outputs, notes: [...(pickNote ? [pickNote.length > 300 ? pickNote.slice(0, 299) + '…' : pickNote] : []), ...(ran.notes || [])].slice(0, 10) };
    }
    if (ran.aborted) throw Error('已取消');
    if (ran.aiOk && ran.handoff) {
      if (r.templateOnly) return { ...res, error: ran.error, needsLogin: true };
      if (!ran.planned) emit({ kind: 'log', text: `固定配方没做成（${ran.error}），交给 AI 接着做` });
      const filename = partial ? '拼接-部分.mp4' : '拼接.mp4';
      const extra = [!partial && r.extra, concat && (partial || r.useInputs) && `只按上面列出的顺序拼接这些片段，输出文件名为「${filename}」。`].filter(Boolean).join('\n');
      return { ...res, handoff: true, prompt: '\n\n---\n' + media.handoffPrompt(ran.handoff, { extra, outDir: res.out, showPaths: concat, planned: Boolean(ran.planned) }), error: ran.error };
    }
    throw Object.assign(Error(ran.error), { recipeUser: true, hint: ran.hint });
  } catch (e) {
    if (res.guard) { try { res.guard.release(); } catch { /* 下次启动时 recover 会再解 */ } res.guard = null; }
    e.message = e.hint ? `${e.message}。${e.hint}` : e.message;
    throw e;
  }
}

module.exports = { step, resolveIn, throttle, releaseSource };
