'use strict';
// N2 ① 一键视频模板：配方选分支和生成参数（纯计算）+ 有 ffmpeg 时用合成小视频真跑四个模板
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const R = require('../../local/media-recipes.js');
const run = require('../../local/media-run.js');

const probe = (o = {}) => R.parseProbe({
  format: { duration: String(o.dur ?? 3) },
  streams: [
    ...(o.video === false ? [] : [{ codec_type: 'video', codec_name: o.vc || 'h264', width: o.w || 640, height: o.h || 360, avg_frame_rate: o.fps || '25/1', pix_fmt: 'yuv420p' }]),
    ...(o.audio === false ? [] : [{ codec_type: 'audio', codec_name: o.ac || 'aac', sample_rate: '48000', channels: 2 }]),
  ],
});
const OUT = path.join(os.tmpdir(), 'out');

test('parseProbe：封面图不算画面，帧率按分数算', () => {
  const p = R.parseProbe({ format: { duration: '2.5' }, streams: [
    { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
    { codec_type: 'audio', codec_name: 'mp3', sample_rate: '44100', channels: 2 }] });
  assert.equal(p.video, null);
  assert.equal(p.audio.codec, 'mp3');
  assert.equal(probe({ fps: '30000/1001' }).video.fps, 29.97);
});

test('naturalSort：第2 在 第10 前面，全角数字、中文数字都认', () => {
  assert.deepEqual(R.naturalSort(['第10段.mp4', '第2段.mp4', '第1段.mp4']), ['第1段.mp4', '第2段.mp4', '第10段.mp4']);
  assert.deepEqual(R.naturalSort(['第三集.mp4', '第１集.mp4', '第十二集.mp4', '第2集.mp4']), ['第１集.mp4', '第2集.mp4', '第三集.mp4', '第十二集.mp4']);
});

test('选项只认表里的值，乱填落回默认', () => {
  const r = R.recipeOf('resize');
  assert.deepEqual(R.cleanOpts(r, { size: '1:1', fill: 'x;rm -rf' }), { size: '1:1', fill: 'blur' });
});

test('降噪：只降声音时画面直接复制；没声音自动改成画面降噪', () => {
  let p = R.plan('denoise', ['a.mp4'], [probe()], {}, OUT);
  let a = p.steps[0].args;
  assert.ok(a.includes('-af') && a[a.indexOf('-c:v') + 1] === 'copy' && !a.includes('-vf'));
  p = R.plan('denoise', ['a.mp4'], [probe({ audio: false })], {}, OUT);
  a = p.steps[0].args;
  assert.ok(a.includes('-vf') && !a.includes('-af'));
  assert.match(p.notes[0], /没有声音/);
  p = R.plan('denoise', ['b.wav'], [probe({ video: false })], { strength: 'strong' }, OUT);
  assert.ok(p.steps[0].output.endsWith('b-降噪.wav'));
  assert.match(p.steps[0].args.join(' '), /highpass/);
});

test('拼接：规格一样走无损清单，不一样统一规格，没声音的段补静音', () => {
  // 按给的顺序拼（用户拖过的顺序、上游各单的顺序），不再按文件名重排；默认排序在模板页做
  let p = R.plan('concat', ['第10段.mp4', '第2段.mp4'], [probe(), probe()], {}, OUT);
  assert.deepEqual(p.order, ['第10段.mp4', '第2段.mp4']);
  assert.match(p.list, /第10段\.mp4'\nfile '.*第2段/);
  assert.deepEqual(R.naturalSort(['第10段.mp4', '第2段.mp4']), ['第2段.mp4', '第10段.mp4'], '默认排序还在，给模板页用');
  p = R.plan('concat', ['第2段.mp4', '第10段.mp4'], [probe(), probe()], {}, OUT);
  assert.ok(p.steps[0].args.includes('{list}') && p.steps[0].args.includes('copy'));
  assert.match(p.list, /第2段\.mp4'\nfile '.*第10段/);
  p = R.plan('concat', ['a.mp4', 'b.mp4'], [probe({ w: 1280, h: 720 }), probe({ audio: false })], {}, OUT);
  const a = p.steps[0].args.join(' ');
  assert.match(a, /scale=1280:720/);
  assert.match(a, /anullsrc/);
  assert.match(a, /concat=n=2:v=1:a=1/);
  p = R.plan('concat', ['a.mp4', 'b.mp4', 'c.mp4'], [probe({ dur: 3 }), probe({ dur: 2 }), probe({ dur: 4 })], { fade: 'yes' }, OUT);
  const g = p.steps[0].args[p.steps[0].args.indexOf('-filter_complex') + 1];
  assert.match(g, /xfade=transition=fade:duration=0.5:offset=2.500/);
  assert.match(g, /offset=4.000\[v\]/);
});

test('拼接：清单里文件名带单引号也转义对', () => {
  const p = R.plan('concat', ["it's.mp4", 'b.mp4'], [probe(), probe()], {}, OUT);
  assert.ok(p.list.includes("it'\\''s.mp4'"));
});

test('分镜拼接按探测结果接收无扩展名成品，保留顺序，并根据缺片与编码选择 MP4 输出', () => {
  const files = ['第一段.mkv', '接力成品'];
  const p = R.plan('concat', files, [probe(), probe()], {}, OUT, { useInputs: true });
  assert.deepEqual(p.order, files);
  assert.equal(path.basename(p.steps[0].output), '拼接.mp4');
  assert.ok(p.steps[0].args.includes('copy'));
  const audio = probe({ video: false, ac: 'pcm_s16le' });
  const part = R.plan('concat', ['a.wav', 'b.wav'], [audio, audio], {}, OUT, { partial: true });
  assert.equal(path.basename(part.steps[0].output), '拼接-部分.mp4');
  assert.ok(!part.steps[0].args.includes('copy') && part.steps[0].args.includes('aac'));
  const mixed = R.plan('concat', ['a.wav', 'b.mp4'], [audio, probe({ audio: false })], {}, OUT, { useInputs: true });
  const args = mixed.steps[0].args.join(' ');
  assert.match(args, /color=black:s=640x360/);
  assert.match(args, /anullsrc/);
  assert.match(args, /\[v0\]\[a0\]\[v1\]\[a1\]concat=n=2:v=1:a=1/);
});

test('改尺寸：三种补法；只有声音的文件不让改', () => {
  for (const fill of ['black', 'blur', 'crop']) {
    const p = R.plan('resize', ['a.mov'], [probe({ ac: 'pcm_s16le' })], { size: '9:16', fill }, OUT);
    const a = p.steps[0].args;
    assert.ok(p.steps[0].output.endsWith('a-竖屏.mp4'));
    assert.match(a[a.indexOf('-vf') + 1], /1080:1920/);
    assert.equal(a[a.indexOf('-c:a') + 1], 'aac', 'pcm 进不了 mp4，要转 aac');
  }
  assert.throws(() => R.plan('resize', ['a.wav'], [probe({ video: false })], {}, OUT), /不是视频文件/);
});

test('加字幕：同名优先；没有字幕文件给人话提示；上方是老 SSA 编号 6', () => {
  assert.equal(R.pickSubtitle('D:/x/第3集.mp4', ['D:/x/第3集.srt', 'D:/x/别的.srt']).pick, 'D:/x/第3集.srt');
  assert.equal(R.pickSubtitle('D:/x/第3集.mp4', ['D:/x/第3集.zh.srt', 'D:/x/a.txt']).pick, 'D:/x/第3集.zh.srt');
  assert.deepEqual(R.pickSubtitle('a.mp4', ['x.srt', 'y.ass']).choices, ['x.srt', 'y.ass']);
  assert.throws(() => R.plan('subtitle', ['a.mp4'], [probe()], {}, OUT), (e) => /没有字幕文件/.test(e.message) && /\.srt/.test(e.hint) && e.aiOk === false);
  const p = R.plan('subtitle', ['a.mp4'], [probe()], { place: 'top' }, OUT, { subtitle: 'D:/x/中文 字幕.srt' });
  assert.match(p.steps[0].args.join(' '), /subtitles=sub\.srt:force_style='[^']*Alignment=6/);
  const q = R.plan('subtitle', ['a.mp4'], [probe()], {}, OUT, { subtitle: 'x.ass' });
  assert.ok(q.steps[0].args.includes('subtitles=sub.ass'), '.ass 默认不覆盖自带样式');
});

test('文件个数、类型不对时说人话', () => {
  assert.throws(() => R.plan('concat', ['a.mp4'], [probe()], {}, OUT), /至少要选 2 个/);
  assert.throws(() => R.plan('denoise', ['a.txt'], [probe()], {}, OUT), /不是音视频文件/);
  assert.throws(() => R.plan('nope', ['a.mp4'], [probe()], {}, OUT), /没有这个模板/);
});

test('handoffPrompt：带上配方命令、素材信息和用户的额外要求', () => {
  const t = run.handoffPrompt({ recipe: 'denoise', files: ['D:/v/a.mp4'], commands: ['ffmpeg -i a.mp4 x'], probe: [{ file: 'a.mp4', duration: 3 }], stderr: 'boom' }, { extra: '再调亮一点', outDir: 'D:/v/输出/j1' });
  assert.match(t, /「降噪」/);
  assert.match(t, /再调亮一点/);
  assert.match(t, /ffmpeg -i a\.mp4 x/);
  assert.match(t, /boom/);
  assert.match(t, /固定配方没做成/);
  assert.match(t, /不要用 \$input 做变量名.*-nostdin/, '提醒 PowerShell 自动变量会卡住（N2 ⑦ 走查）');
  const asked = run.handoffPrompt({ recipe: 'denoise', files: ['D:/v/a.mp4'] }, { extra: '响度统一', planned: true });
  assert.match(asked, /还补了额外要求。固定配方已经看好素材/);
  assert.doesNotMatch(asked, /没做成/, '补了要求不是配方失败');
});

test('toUtf8：GBK 字幕转成 UTF-8，带 BOM 的去掉 BOM', () => {
  const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // 「你好」
  assert.equal(run.toUtf8(gbk).toString('utf8'), '你好');
  assert.equal(run.toUtf8(Buffer.from('\ufeff你好', 'utf8')).toString('utf8'), '你好');
});

// ---------------------------------------------------------------- 真跑（机器上有 ffmpeg 才跑）
const has = (b) => { try { return spawnSync(b, ['-version'], { windowsHide: true }).status === 0; } catch { return false; } };
const real = has('ffmpeg') && has('ffprobe');

// 没有 ffmpeg 的机器（比如 CI）上不跳过：验证新手这时看到的是「找不到视频工具」这句人话
async function noTools() {
  const r = await run.run({ ffmpeg: 'loop-no-such-ffmpeg', ffprobe: 'loop-no-such-ffprobe', recipe: 'denoise', files: ['a.mp4'], outDir: path.join(os.tmpdir(), 'o') });
  assert.equal(r.ok, false);
  assert.match(r.error, /找不到视频工具/);
  assert.equal(r.aiOk, false);
}

test('真跑四个模板：时长、尺寸、字幕位置都对；怪文件名不出错', async (t) => {
  if (!real) return noTools();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ff = (...a) => assert.equal(spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a], { windowsHide: true }).status, 0);
  const a = path.join(dir, "第2段 it's, [x].mp4"), b = path.join(dir, '第10段.mp4'), srt = path.join(dir, "第2段 it's, [x].srt");
  ff('-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-f', 'lavfi', '-i', 'anoisesrc=a=0.1:r=48000', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', a);
  ff('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', b);
  fs.writeFileSync(srt, Buffer.concat([Buffer.from('1\r\n00:00:00,000 --> 00:00:02,000\r\n'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), Buffer.from('\r\n')]));
  const info = (f) => run.probe('ffprobe', f).then(x => x.info);
  const go = (recipe, files, opts, sub) => run.run({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', recipe, files, opts, subtitle: sub, outDir: path.join(dir, '输出', recipe + (opts.tag || '')) });

  let r = await go('denoise', [a], { picture: 'yes' });
  assert.ok(r.ok, r.error);
  assert.ok(Math.abs((await info(r.outputs[0])).duration - 2) < 0.2);

  const pct = [];
  r = await run.run({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', recipe: 'concat', files: [a, b], opts: {}, outDir: path.join(dir, '输出', 'c'), onProgress: (p) => pct.push(p.percent) });
  assert.ok(r.ok, r.error);
  assert.deepEqual(r.order.map(f => path.basename(f)), [path.basename(a), '第10段.mp4']);
  const c = await info(r.outputs[0]);
  assert.ok(Math.abs(c.duration - 3) < 0.3 && c.video.width === 640 && c.audio, '统一到第一段的规格，第二段补静音');
  assert.equal(pct[pct.length - 1], 100);

  r = await go('resize', [a], { size: '9:16', fill: 'blur' });
  assert.ok(r.ok, r.error);
  const z = await info(r.outputs[0]);
  assert.deepEqual([z.video.width, z.video.height], [1080, 1920]);

  r = await go('subtitle', [a], { place: 'top' }, srt);
  assert.ok(r.ok, r.error);
  // 上方那一条和原片差得多（有字），下方几乎一样
  const diff = (y) => {
    const o = spawnSync('ffmpeg', ['-hide_banner', '-i', r.outputs[0], '-i', a, '-filter_complex',
      `[0:v]select=eq(n\\,25),crop=640:90:0:${y}[p];[1:v]select=eq(n\\,25),crop=640:90:0:${y}[q];[p][q]blend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YMAX`,
      '-frames:v', '1', '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8' });
    return Number((/YMAX=(\d+)/.exec(o.stderr) || [])[1]);
  };
  assert.ok(diff(0) > 100, '上方应有字幕');
  assert.ok(diff(270) < 40, '下方不该有字幕');
});

test('分镜真拼：纯音频、无声视频能混拼，部分片和重拼全片的轨道、时长都对', async t => {
  if (!real) return noTools();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-shots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (src, name) => {
    const file = path.join(dir, name);
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', src, '-t', '1', file], { windowsHide: true });
    assert.equal(r.status, 0, r.stderr?.toString());
    return file;
  };
  const a = make('sine=frequency=440', '声音.wav'), b = make('color=red:s=160x90:r=25', '无声.mp4');
  const restored = path.join(dir, '接力成品');
  fs.copyFileSync(b, restored);
  const join = async (files, partial) => {
    const r = await run.run({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', recipe: 'concat', files, partial, useInputs: true, outDir: path.join(dir, '输出') });
    assert.ok(r.ok, r.error + ' ' + (r.handoff?.stderr || ''));
    assert.deepEqual(r.order, files);
    assert.equal(path.basename(r.outputs[0]), partial ? '拼接-部分.mp4' : '拼接.mp4');
    const { info, raw } = await run.probe('ffprobe', r.outputs[0]);
    assert.match(JSON.parse(raw).format.format_name, /mp4/);
    assert.ok(Math.abs(info.duration - files.length) < 0.2);
    return info;
  };
  const audio = await join([a, a], true);
  assert.equal(audio.audio.codec, 'aac');
  assert.equal(audio.video, null);
  const full = await join([a, restored, b], false);
  assert.equal(full.video.width, 160);
  assert.equal(full.audio.codec, 'aac');
  // 两段画面、帧率、编码都相同，容器时间基不同，直接复制包会把 2 秒拼成几十秒。
  const mkv = path.join(dir, '重包.mkv');
  const remux = await run.runProc('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', b, '-c', 'copy', mkv]);
  assert.equal(remux.code, 0, remux.err);
  const mixed = await join([mkv, b], false);
  assert.equal(mixed.video.fps, 25);
});

test('ffmpeg 出错时给 AI 兜底材料；中止时删掉半截输出', async (t) => {
  await noTools();
  if (!real) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bad = path.join(dir, 'bad.mp4');
  fs.writeFileSync(bad, 'not a video');
  let r = await run.run({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', recipe: 'denoise', files: [bad], outDir: path.join(dir, 'o') });
  assert.equal(r.ok, false);
  assert.match(r.error, /读不出「bad\.mp4」/);
  assert.ok(r.handoff && r.aiOk);
  r = await run.run({ ffmpeg: path.join(dir, 'no-such-ffmpeg.exe'), ffprobe: 'ffprobe', recipe: 'denoise', files: [bad], outDir: path.join(dir, 'o') });
  assert.equal(r.ok, false);
  const ac = new AbortController();
  const v = path.join(dir, 'long.mp4');
  spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30', '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', v], { windowsHide: true });
  const p = run.run({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', recipe: 'resize', files: [v], opts: { fill: 'blur' }, outDir: path.join(dir, 'o2'), signal: ac.signal, onProgress: () => ac.abort() });
  r = await p;
  assert.equal(r.aborted, true);
  assert.equal(fs.existsSync(path.join(dir, 'o2', 'long-竖屏.mp4')), false);
});
