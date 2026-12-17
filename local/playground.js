'use strict';
// O6 / U12 一键练习文件夹（loop-playground）：
// 建几份示例文档、一个小脚本、两段几秒的原创示例视频 + 一份 .srt 字幕，让新手不用拿自己资料就能直接试用。
// 随包自带的 clip1.mp4 / clip2.mp4 由 ffmpeg 的 lavfi（testsrc / smptebars + sine 正弦音）合成，无外部素材。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { writeText } = require('../remote/jsonfile.js');

const PLAYGROUND_NAME = 'loop-playground';
const PLAYGROUND_LABEL = '练习文件夹';
const PLAYGROUND_EXAMPLE = '先看看这个练习文件夹里有哪些文档、脚本和视频素材，给我列一份简要清单（先不要改文件）';

const ASSETS_DIR = path.join(__dirname, 'assets', 'playground');

const TEXT_FILES = [
  ['README.md', [
    '# 回环练习文件夹（loop-playground）',
    '',
    '这是一个专门用来练手的文件夹，里面的内容都可以放心试用，改坏了也能随时恢复。',
    '',
    '里面放了：',
    '- `文档/`：几份示例文档和待办清单，可以试试整理文档、写周报、批量改名',
    '- `脚本/统计字数.js`：一个很小的 Node 脚本，可以试试定位问题或加功能',
    '- `视频/`：两段 2 秒示例视频（`镜头01-开场.mp4`、`镜头02-结尾.mp4`）和一份字幕（`镜头01-开场.srt`），可以直接试试视频模板',
    '',
  ].join('\n')],
  ['文档/会议纪要-2026-12-01.md', [
    '# 项目周会纪要（2026-12-01）',
    '',
    '参会人：林悦、陈涛、周岚',
    '',
    '## 本周进展',
    '- 完成首页改版初稿，确认配色和字号。',
    '- 整理完 11 月用户反馈，高频问题集中在「找不到入口」和「不敢直接改原文件」。',
    '- 录制了两段 2 秒的测试短片用于验证剪辑流程。',
    '',
    '## 下周计划',
    '- 周三前发出新版上手指南。',
    '- 周五前完成模板页和练习文件夹的走查。',
    '',
  ].join('\n')],
  ['文档/活动方案草稿.md', [
    '# 冬季公开课活动方案（草稿）',
    '',
    '时间：待定（建议周六下午 14:00）',
    '地点：线上直播',
    '',
    '## 环节安排',
    '1. 开场介绍（10 分钟）',
    '2. 现场演示：用练习文件夹跑通第一单（20 分钟）',
    '3. 问答与现场答疑（15 分钟）',
    '',
    '## 待确认事项',
    '- 宣传海报尺寸需要 9:16 竖屏和 16:9 横屏各一版。',
    '- 直播回放需要加中文字幕后发布。',
    '',
  ].join('\n')],
  ['文档/待办清单.txt', [
    '[ ] 把活动方案草稿里的待确认事项补齐',
    '[x] 准备好练习用的两段短视频和字幕文件',
    '[ ] 整理这个文件夹里的文件命名，统一加上日期前缀',
    '[ ] 周五下班前根据会议纪要起草一份周报',
    '',
  ].join('\n')],
  ['脚本/统计字数.js', [
    "'use strict';",
    '// 统计「文档」目录里每份文件的行数和字数（零依赖 Node 脚本）',
    "const fs = require('fs');",
    "const path = require('path');",
    '',
    "const docsDir = path.join(__dirname, '..', '文档');",
    'for (const name of fs.readdirSync(docsDir).sort()) {',
    '  const full = path.join(docsDir, name);',
    '  if (!fs.statSync(full).isFile()) continue;',
    "  const text = fs.readFileSync(full, 'utf8');",
    "  const lines = text.split(/\\r?\\n/).length;",
    "  const chars = text.replace(/\\s+/g, '').length;",
    '  console.log(`${name}: ${lines} 行, ${chars} 字`);',
    '}',
    '',
  ].join('\n')],
  ['视频/镜头01-开场.srt', [
    '1',
    '00:00:00,000 --> 00:00:01,000',
    '欢迎试用回环练习文件夹',
    '',
    '2',
    '00:00:01,000 --> 00:00:02,000',
    '可以直接点视频模板体验处理效果',
    '',
  ].join('\n')],
];

const VIDEO_FILES = [
  { rel: '视频/镜头01-开场.mp4', asset: 'clip1.mp4', vsrc: 'testsrc=size=320x180:rate=24:duration=2', freq: 440 },
  { rel: '视频/镜头02-结尾.mp4', asset: 'clip2.mp4', vsrc: 'smptebars=size=320x180:rate=24:duration=2', freq: 554 },
];

function defaultPlaygroundDir({ baseDir, home = os.homedir() } = {}) {
  const root = baseDir || process.env.VPSC_PLAYGROUND_ROOT || home;
  return path.join(root, PLAYGROUND_NAME);
}

function findFfmpeg(opts = {}) {
  if (opts.ffmpeg) return opts.ffmpeg;
  try {
    const found = require('./media-tools.js').find({ dataDir: opts.dataDir });
    return found ? found.ffmpeg : '';
  } catch {
    return '';
  }
}

function writeSampleVideo(dest, spec, ffmpegBin) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const bundled = path.join(ASSETS_DIR, spec.asset);
  if (fs.existsSync(bundled)) {
    fs.copyFileSync(bundled, dest);
    return 'bundled';
  }
  if (ffmpegBin) {
    execFileSync(ffmpegBin, [
      '-y', '-f', 'lavfi', '-i', spec.vsrc,
      '-f', 'lavfi', '-i', `sine=frequency=${spec.freq}:sample_rate=44100:duration=2`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '48k', '-movflags', '+faststart', '-shortest', dest,
    ], { windowsHide: true, timeout: 15000, stdio: 'ignore' });
    return 'ffmpeg';
  }
  throw new Error('找不到练习视频素材，也没有可用的 ffmpeg');
}

function createPlayground(opts = {}) {
  const dir = defaultPlaygroundDir(opts);
  fs.mkdirSync(dir, { recursive: true });
  const created = [];
  for (const [rel, content] of TEXT_FILES) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full) || opts.reset) {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      writeText(full, content);
      created.push(rel);
    }
  }
  let ff = null;
  for (const spec of VIDEO_FILES) {
    const full = path.join(dir, spec.rel);
    if (!fs.existsSync(full) || opts.reset) {
      if (ff === null) ff = findFfmpeg(opts);
      writeSampleVideo(full, spec, ff);
      created.push(spec.rel);
    }
  }
  return {
    path: dir,
    label: PLAYGROUND_LABEL,
    example: PLAYGROUND_EXAMPLE,
    created,
    files: [...TEXT_FILES.map(([r]) => r), ...VIDEO_FILES.map((v) => v.rel)],
  };
}

module.exports = { createPlayground, defaultPlaygroundDir, PLAYGROUND_NAME, PLAYGROUND_LABEL, PLAYGROUND_EXAMPLE };
