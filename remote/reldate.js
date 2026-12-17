'use strict';
const { bj } = require('./time.js');
const DAY = 864e5;
const date = t => new Date(t).toISOString().slice(0, 10);
const weekdays = '一二三四五六日';
const offsets = { 前天: -2, 昨天: -1, 今天: 0, 明天: 1, 后天: 2, 大后天: 3 };
const tokens = /(?<!大)(?:大后天|后天)|今天|明天|昨天|前天|(?<![上下本这每个])(?:本周|这周|下周|下个星期|上周|周|星期|礼拜)[一二三四五六日天]|(?<![上下本这每个])(?:本周|这周|下周|上周)(?![末几])|(?<![上下])(?:下个月|这个月|本月)|(?<![上下个本这])(?:月底|月初)|(?<![\d零一二三四五六七八九十百千万两几.负-])(?:\d+|[一二三四五六七八九十]) *[天周] *(?:后|内)/g;

function absolutize(text, now) {
  const d = bj(now);
  if (!d || !text) return text;
  const year = d.getUTCFullYear(), month = d.getUTCMonth();
  const today = Date.UTC(year, month, d.getUTCDate());
  const monday = today - ((d.getUTCDay() + 6) % 7) * DAY;
  const range = (a, b) => date(a) + '～' + (date(a).slice(0, 4) === date(b).slice(0, 4) ? date(b).slice(5) : date(b));
  function annotate(word, index, source) {
    if (/^[（(]\d{4}-[^）)\n]+[）)]/.test(source.slice(index + word.length))) return word;
    let value;
    if (Object.hasOwn(offsets, word)) value = date(today + offsets[word] * DAY);
    else if (word.includes('月')) {
      if (word === '月底') value = date(Date.UTC(year, month + 1, 0));
      else if (word === '月初') value = date(Date.UTC(year, month, 1));
      else value = date(Date.UTC(year, month + Number(word === '下个月'), 1)).slice(0, 7);
    } else {
      const count = /^(\d+|[一二三四五六七八九十]) *([天周]) *(后|内)$/.exec(word);
      if (count) {
        if (count[2] === '周' && count[3] === '内') return word;
        const n = /^\d/.test(count[1]) ? Number(count[1]) : '零一二三四五六七八九十'.indexOf(count[1]);
        const end = today + n * (count[2] === '周' ? 7 : 1) * DAY;
        if (!Number.isFinite(end) || end > Date.UTC(9999, 11, 31)) return word;
        value = count[3] === '内' ? range(today, end) : date(end);
      } else {
        const start = monday + (word.startsWith('下') ? 7 : word.startsWith('上') ? -7 : 0) * DAY;
        const weekday = weekdays.indexOf(word.slice(-1).replace('天', '日'));
        value = weekday >= 0 ? date(start + weekday * DAY) : range(start, start + 6 * DAY);
      }
    }
    return word + '（' + value + '）';
  }
  // 成对的反引号保留原样，未闭合的围栏延伸到文末。
  return text.split(/(`{3}[\s\S]*?(?:`{3}|$)|`{2}[^\n]*?`{2}|`[^`\n]*`)/).map((s, i) => i % 2 ? s : s.replace(tokens, annotate)).join('');
}
module.exports = { absolutize };
