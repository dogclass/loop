'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPlayground, defaultPlaygroundDir, PLAYGROUND_EXAMPLE } = require('../../local/playground.js');

test('练习文件夹创建文档、小脚本、两段示例视频和字幕，重复调用不覆盖用户修改', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-pg-'));
  try {
    const res = createPlayground({ baseDir: tmp });
    assert.equal(res.path, defaultPlaygroundDir({ baseDir: tmp }));
    assert.equal(path.basename(res.path), 'loop-playground');
    assert.equal(res.example, PLAYGROUND_EXAMPLE);
    assert.ok(fs.existsSync(path.join(res.path, 'README.md')));
    assert.ok(fs.existsSync(path.join(res.path, '文档', '会议纪要-2026-12-01.md')));
    assert.ok(fs.existsSync(path.join(res.path, '文档', '活动方案草稿.md')));
    assert.ok(fs.existsSync(path.join(res.path, '文档', '待办清单.txt')));
    assert.ok(fs.existsSync(path.join(res.path, '脚本', '统计字数.js')));
    const srt = fs.readFileSync(path.join(res.path, '视频', '镜头01-开场.srt'), 'utf8');
    assert.match(srt, /00:00:00,000 --> 00:00:01,000/);
    for (const v of ['镜头01-开场.mp4', '镜头02-结尾.mp4']) {
      const buf = fs.readFileSync(path.join(res.path, '视频', v));
      assert.ok(buf.length > 4096, v + ' 应为有效视频文件');
      assert.ok(buf.subarray(0, 16).includes(Buffer.from('ftyp')), v + ' 应包含 MP4 文件头');
    }
    const readme = path.join(res.path, 'README.md');
    fs.writeFileSync(readme, '用户自己的笔记');
    const second = createPlayground({ baseDir: tmp });
    assert.deepEqual(second.created, []);
    assert.equal(fs.readFileSync(readme, 'utf8'), '用户自己的笔记');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('local/server.js 开放 /api/practice-folder 路由并复用现有窗口校验和本机项目登记', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../local/server.js'), 'utf8');
  assert.match(src, /'\/api\/practice-folder'/);
  assert.match(src, /p === '\/api\/practice-folder'[\s\S]*?auth\.cli\(req\)[\s\S]*?createPlayground[\s\S]*?add-project/);
});
