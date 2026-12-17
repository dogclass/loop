'use strict';

const { validateEntry } = require('./generate.js');
const { classify } = require('../tools-taxonomy.js');
const { licOk } = require('./scan.js');
const { day } = require('./network.js');
const { params, levels, lockedPin, hits } = require('../tools-policy.js');
function vet(previous, collected, now, { allowNominated = false } = {}) {
  const {
      e,
      facts: f
    } = collected,
    metrics = e.metrics || {},
    base = previous?.fingerprint || {};
  const reasons = [],
    warnings = [...(f.held || [])],
    review = [...f.review];
  let status = 'listed',
    level = '';
  const notes = [...(f.notes || [])];
  const rules = new Set(notes.flatMap(n => n.rules));
  function note(target, rule, reason) {
    rules.add(rule);
    target.push(reason);
    notes.push({ reason, rules: [rule] });
  }
  function mark(state, reason, anomaly, ...hard) {
    const ids = [anomaly, ...hard];
    ids.forEach(id => rules.add(id));
    notes.push({ reason, rules: ids });
    if (status !== 'delisted') {
      status = state;
      level = levels[anomaly];
    }
    reasons.push(reason);
  }
  const owned = new Set([lockedPin(previous || e), ...(previous?.pinHistory || [])]);
  const confirmed = hits(f);
  const malicious = confirmed.filter(m => owned.has(m.pin));
  const advisories = confirmed.filter(m => !owned.has(m.pin));
  if (advisories.length) rules.add('A-MAL');
  const holdUpgrade = previous && lockedPin(previous) !== lockedPin(e) && advisories.some(m => m.pin === lockedPin(e));
  if (holdUpgrade) note(warnings, 'H-SAFE', '候选新版检查未通过，保留当前锁定版本');
  if (malicious.length) mark('delisted', '恶意公告 ' + [...new Set(malicious.map(m => m.advisory))].join('、'), 'A-MAL', 'H-SAFE');
  const expectedOwner = base.owner || (previous?.repo || e.repo)?.split('/')[0];
  if (f.missing) mark('delisted', '仓库已删除或不再公开', 'A-IDENTITY');
  if (f.owner && expectedOwner && f.owner.toLowerCase() !== expectedOwner.toLowerCase()) mark('delisted', '仓库所有者变更', 'A-IDENTITY');
  if (base.repoId && f.repoId && base.repoId !== f.repoId) mark('delisted', '同名仓库重新登记', 'A-IDENTITY');
  if (base.maintainers && f.maintainers && base.maintainers !== f.maintainers) mark('delisted', '包维护者变更', 'A-IDENTITY');
  if (f.withdrawn) mark('delisted', '锁定版本已撤回', 'A-IDENTITY');
  if (f.blocked) mark('delisted', f.blocked, 'A-IDENTITY', 'H-SAFE');
  // 脚本模式匹配不是恶意证据：不下架，标成不推荐并写明原因，等人看过再说。还没收录的候选照样进不来（状态不是 listed）
  if (f.suspicious) mark('notRecommended', 'Skill 脚本有没人工看过的可疑写法', 'A-QUALITY', 'H-SCAN');
  if (f.archived) mark('notRecommended', '仓库已归档', 'A-QUALITY', 'H-ACTIVE');
  const last = [metrics.lastCommit, metrics.lastRelease, f.lastRelease].filter(Boolean).sort().pop();
  if (e.repo && !(Date.parse(last) >= now - params.activeDays * day)) mark('notRecommended', '近 6 个月无提交或发版', 'A-QUALITY', 'H-ACTIVE');
  if (!(e.transport === 'http' && e.channel === 'official') && !licOk(e.license)) mark('notRecommended', '缺少开源许可证', 'A-QUALITY', 'H-LICENSE');
  if (f.high?.length) mark('notRecommended', '锁定版本有未修复的高危漏洞 ' + f.high.join('、'), 'A-QUALITY', 'H-SAFE');
  if (e.transport !== 'http' && !(Date.parse(e.pinPublished) <= now - params.pinCoolDays * day)) note(review, 'H-AGE', '锁定版本发布未满 ' + params.pinCoolDays + ' 天');
  try {
    validateEntry(e);
  } catch (err) {
    note(review, 'H-PIN', err.message);
  }
  if (e.transport === 'http' && !e.repo && e.channel !== 'official') note(review, 'H-SOURCE', '无法核实托管服务');
  const history = (previous?.observations || []).filter(x => x.at > now - 100 * day);
  const before = days => history.filter(x => x.at <= now - days * day).at(-1);
  const month = before(30),
    prior = before(60);
  if (month && metrics.stars != null && month.stars != null) {
    const gain = metrics.stars - month.stars;
    if (gain > params.starSpikeMin || prior && month.stars > prior.stars && gain > params.starSpikeRatio * (month.stars - prior.stars)) note(warnings, 'A-SIGNALS', 'star 月增长异常');
  }
  if (month?.downloads30d && metrics.downloads30d != null && metrics.downloads30d < params.downloadsDropRatio * month.downloads30d) note(warnings, 'A-SIGNALS', '月下载骤降超过 80%');
  if (metrics.openedIssues6m >= params.proIssuesOpened6m && metrics.closedIssues6m === 0) note(warnings, 'A-SIGNALS', 'issue 长期无人处理');
  let channel = e.channel;
  const proReasons = [];
  if (channel !== 'official') {
    if (e.registry?.length || metrics.inRegistry) proReasons.push('已进官方注册表');
    if (metrics.vendorDocs) proReasons.push('厂商文档引用');
    if (metrics.contributors6m >= params.proContributors6m) proReasons.push('近半年至少三位贡献者');
    if (metrics.openedIssues6m >= params.proIssuesOpened6m && metrics.closedIssues6m / metrics.openedIssues6m >= params.proIssueResolveRate) proReasons.push('issue 关闭率达标');
    if (metrics.downloads30d >= (e.command === 'npx' ? params.npmWeeklyDownloads * 30 / 7 : params.pypiMonthlyDownloads)) proReasons.push('下载量达标');
    const nominatedAllowed = allowNominated || previous?.channel === 'nominated' || e.channel === 'nominated';
    if (metrics.stars >= params.popularStars) channel = 'popular';
    else if (e.kind === 'mcp' && proReasons.length >= params.proSignalsNeeded) channel = 'pro';
    else if (nominatedAllowed) channel = 'nominated';
    else {
      channel = 'pro';
      note(review, 'C-PRO', '缺少公开专业信号');
    }
  }
  const ageOnly = !previous && status === 'listed' && review.length > 0 &&
    review.every(reason => notes.some(n => n.reason === reason && n.rules.includes('H-AGE')));
  if (review.length && status === 'listed') mark('notRecommended', review.join('；'), 'A-QUALITY');
  if (!previous && status !== 'listed') return {
    review: [...reasons, ...review],
    ageOnly,
    warnings, rules: [...rules], notes
  };
  const selected = previous && (status !== 'listed' || holdUpgrade) ? previous : e;
  const historyPins = [...(previous?.pinHistory || [])];
  if (previous && lockedPin(previous) !== lockedPin(selected)) historyPins.unshift(lockedPin(previous));
  const entry = classify({
    ...selected,
    status,
    ...(e.transport === 'http' && !e.pin && {pin: 'http'}),
    level,
    reason: reasons.join('；'),
    metrics,
    channel: status === 'listed' ? channel : previous?.channel || channel,
    proReasons,
    malicious,
    advisories,
    rules: [...rules],
    pinHistory: [...new Set(historyPins)].filter(pin => pin && pin !== lockedPin(selected)).slice(0, params.historyPins),
    flags: e.flags || [],
    trust: channel === 'official' ? 'official' : 'community',
    fingerprint: {
      owner: base.owner || expectedOwner || f.owner,
      repoId: base.repoId || f.repoId,
      maintainers: base.maintainers || f.maintainers
    },
    observations: [...history.filter(x => x.at <= now - day), {
      at: now,
      stars: metrics.stars,
      downloads30d: metrics.downloads30d
    }],
    firstSeen: previous?.firstSeen || new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString()
  });
  if (!entry.rules.length) delete entry.rules;
  if (!entry.advisories.length) delete entry.advisories;
  if (!entry.pinHistory.length) delete entry.pinHistory;
  // 本轮扫到、没人看过的脚本命中（held = 在新提交上、因此没升级）；本轮没有就清掉上一轮留下的
  if (f.scanHits?.length) entry.scanHits = f.scanHits;
  else delete entry.scanHits;
  return {
    entry, rules: [...rules], notes,
    warnings,
    review
  };
}
function diff(before, after, at) {
  const old = new Map(before.map(e => [e.id, e]));
  const d = {
    at,
    added: [],
    delisted: [],
    notRecommended: [],
    upgraded: [],
    recat: [],
    restored: [],
    scoreChanges: [],
    review: []
  };
  for (const e of after) {
    const p = old.get(e.id),
      row = {
        id: e.id,
        title: e.title,
        rules: e.rules || []
      };
    if (!p) {
      d.added.push(row);
      continue;
    }
    if (p.status !== e.status || p.reason !== e.reason && e.status !== 'listed') {
      const locks = new Set([lockedPin(p), ...(p.pinHistory || [])]);
      const reportOnly = p.malicious?.length && p.malicious.every(m => !locks.has(m.pin));
      (e.status === 'listed' ? d.restored : d[e.status]).push({
        ...row,
        ...(e.status === 'listed' && { rules: [...new Set([...row.rules, ...(p.rules || []), ...(reportOnly ? ['A-MAL'] : [])])] }),
        level: e.level,
        reason: e.reason || (reportOnly ? '旧版本上报不影响目录锁定版本，恢复上架' : '异常已撤销，恢复上架')
      });
    }
    if (p.pin !== e.pin) d.upgraded.push({
      ...row,
      from: p.pin,
      to: e.pin
    });
    if (p.cat !== e.cat || JSON.stringify(p.cats) !== JSON.stringify(e.cats)) d.recat.push({
      ...row,
      from: p.cat,
      to: e.cat
    });
    if (Math.abs(p.scores.default - e.scores.default) >= params.scoreJump) d.scoreChanges.push({
      ...row, rules: ['A-SIGNALS'],
      from: p.scores.default,
      to: e.scores.default
    });
  }
  return d;
}
module.exports = {
  vet,
  diff
};
