'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { absolutize } = require('../reldate.js');

const monday = Date.parse('2026-12-06T16:05:00Z');
test('北京时间周一：逐个日期词保留原文、标注后可再次处理', () => {
  const cases = {
    今天: '2026-12-07', 明天: '2026-12-08', 后天: '2026-12-09', 大后天: '2026-12-10', 昨天: '2026-12-06', 前天: '2026-12-05',
    本周一: '2026-12-07', 这周二: '2026-12-08', 周三: '2026-12-09', 星期四: '2026-12-10', 礼拜五: '2026-12-11',
    下周六: '2026-12-19', 下个星期天: '2026-12-20', 上周日: '2026-12-06',
    本周: '2026-12-07～12-13', 这周: '2026-12-07～12-13', 下周: '2026-12-14～12-20', 上周: '2026-11-30～12-06',
    本月: '2026-12', 这个月: '2026-12', 下个月: '2027-01', 月底: '2026-12-31', 月初: '2026-12-01',
    '2 天后': '2026-12-09', 三天内: '2026-12-07～12-10', 十周后: '2027-02-15'
  };
  for (const [word, result] of Object.entries(cases)) {
    const expected = word + '（' + result + '）';
    assert.equal(absolutize(word, monday), expected);
    assert.equal(absolutize(expected, monday + 864e5), expected);
  }
  assert.equal(absolutize('周四后', monday), '周四（2026-12-10）后');
  for (const [i, n] of Array.from('一二三四五六七八九十').entries())
    assert.equal(absolutize(n + '天后', monday), n + '天后（2026-12-' + String(8 + i).padStart(2, '0') + '）');
});

test('周日回指同周，跨月、跨年和闰月按公历', () => {
  assert.equal(absolutize('周一 周天', Date.parse('2027-01-03T12:00:00+08:00')), '周一（2026-12-28） 周天（2027-01-03）');
  assert.equal(absolutize('本周', Date.parse('2026-12-31')), '本周（2026-12-28～2027-01-03）');
  assert.equal(absolutize('月底', Date.parse('2028-02-01')), '月底（2028-02-29）');
});

test('跳过反引号、已有两种括注和未支持的说法', () => {
  const code = ['`今天`', '``a `下周` b``', '```js\n明天\n\n周四\n```', '昨天(2020-01-01)', '上周（2020-01-02～01-09）',
    '稍后、周末、下下周、每周五、两天后、十一天后、2.5天后、上星期四、上周末'].join('\n');
  assert.equal(absolutize(code + '\n今天', monday), code + '\n今天（2026-12-07）');
});
