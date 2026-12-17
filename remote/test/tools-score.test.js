'use strict';

const test = require('node:test'),
  assert = require('node:assert/strict');
const { scoreAll, byScore } = require('../tools-score.js');
test('四池单独归一化，缺项转移权重，缺公开数据补池中位数', () => {
  const entries = ['official', 'popular'].flatMap(channel => ['mcp', 'skill'].flatMap(kind => {
    const base = {
        channel,
        kind
      },
      id = channel + kind;
    return [{
      ...base,
      id,
      metrics: {
        stars: 10,
        forks: 1
      }
    }, {
      ...base,
      id: id + '2',
      metrics: {
        stars: 1000,
        forks: 100
      }
    }, {
      ...base,
      id: id + '3',
      metrics: {
        inRegistry: true
      }
    }];
  }));
  const scores = scoreAll(entries, {
    today: '2026-12-08'
  });
  for (const entry of entries.filter(e => !e.id.match(/\d$/))) {
    const id = entry.id,
      s = scores[id],
      hi = scores[id + '2'],
      mid = scores[id + '3'];
    assert.ok(Math.abs(s.hot - 100 * Math.log1p(10) / Math.log1p(950.5)) < .1);
    assert.ok(Math.abs(mid.hot - (s.hot + hi.hot) / 2) < .11);
    assert.deepEqual(mid.imputed, ['hot', 'rating']);
    const both = scoreAll([...entries, {
      ...entry,
      id: 'extra',
      metrics: {
        stars: 100000000
      }
    }], {
      today: '2026-12-08'
    });
    for (const e of entries.filter(e => e.channel !== entry.channel || e.kind !== entry.kind)) assert.deepEqual(both[e.id], scores[e.id]);
  }
});
test('套装与 Skill 同池，上手分取最难项再扣分，同分按 id', () => {
  const all = ['z', 'a'].map(id => ({
    id,
    channel: 'pro',
    kind: id === 'z' ? 'set' : 'skill',
    setup: {
      needsKey: true,
      needsLogin: true,
      needsApp: true
    }
  }));
  const sc = scoreAll(all, {
    today: '2026-12-08'
  });
  assert.equal(sc.a.ease, -1);
  for (const sort of ['default', 'hot', 'rating']) assert.deepEqual(all.map(e => ({
    ...e,
    scores: sc[e.id]
  })).sort(byScore(sort)).map(e => e.id), ['a', 'z']);
});
