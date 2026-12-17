'use strict';
// 扣除在跑预留后，五小时/周分别留底 5/10 个百分点。周富余 = 周剩余 − 距重置时间占整周的百分比。
// 周进度超前单独排后；其余按周富余 + 五小时剩余 × (0.25 + 已过窗口比例) 排序。
// 五小时项受周余量可支撑的同档单数限制。未开窗按完整时长；相差两分以内优先当前号。
// 单号要等所有不足的窗口恢复，跨号取最早；轻单兜底按瓶颈窗口的剩余量排序。
const keys = ['five', 'week'];
const floor = { five: 5, week: 10 };
function rank(rows, { cost, current, now, wait = false }) {
  const ranked = rows.map((r) => {
    let retry = 0, spare = 100, weekly = 0, short = 0;
    const why = r.quotaUnknown && !r.disabled ? [r.bad ? '登录已过期，额度查不到' : '额度查不到，按默认估算'] : [];
    for (const k of keys) {
      const win = r[k]; if (!win) continue;
      const reserved = r.reserved?.[k] || 0, left = win.left - reserved;
      const fraction = win.reset ? Math.min(1, Math.max(0, (win.reset - now) / win.length)) : 1;
      const fits = left >= cost[k] + floor[k];
      spare = Math.min(spare, left);
      if (!fits) retry = Math.max(retry, win.reset > now && 100 - reserved >= cost[k] + floor[k] ? win.reset : Infinity);
      const label = k === 'five' ? '5 小时' : '周';
      why.push(label + '剩 ' + Math.round(left) + '%' + (reserved ? '（已扣预留）' : '') + (fits ? '' : '，扣掉本单后不足留底'));
      if (k === 'five') {
        short = left * (1.25 - fraction);
        why.push(win.reset ? Math.max(0, Math.ceil((win.reset - now) / 60000)) + ' 分钟后重置' : '未开窗');
      } else {
        weekly = win.reset ? left - 100 * fraction : 0;
        if (win.reset) why.push('周进度' + (weekly < 0 ? '超前 ' : '富余 ') + Math.round(Math.abs(weekly)) + '%');
        if (cost.week > 0) short = Math.min(short, Math.max(0, left - floor.week) * cost.five / cost.week);
      }
    }
    if (r.until > now) { retry = Math.max(retry, r.until); why.unshift('额度冷却中'); }
    if (r.disabled) why.unshift(r.disabled);
    return { slot: r.slot, fit: !retry && !r.disabled, reason: why.join('，') || '额度未知，按默认估算', disabled: r.disabled, cooled: r.until > now,
      retry, spare, unknown: r.quotaUnknown, score: short + weekly, ahead: weekly < 0 };
  });
  const tier = (a) => a.disabled ? 6 : a.cooled ? 5 : !a.fit ? 4 : a.unknown ? 3 : a.ahead ? 2 : 1;
  const value = (a) => a.fit ? a.score : a.spare;
  ranked.sort((a, b) => tier(a) - tier(b) || value(b) - value(a) || a.slot.localeCompare(b.slot));
  const top = ranked[0], i = ranked.findIndex((a) => a.slot === current);
  if (i > 0 && top.fit && tier(ranked[i]) === tier(top) && top.score - ranked[i].score <= 2) ranked.unshift(ranked.splice(i, 1)[0]);
  // 不等的单（轻 / 中档）可以挤留底，但不能挑已经用光（剩 0）或在冷却的号：11-28 #61 中档单挑了剩 0% 的 project4，开跑 2 秒就撞墙
  const best = ranked[0], ready = best && !best.disabled && (best.fit || (!wait && !best.cooled && best.spare > 0));
  const earliest = Math.min(...ranked.filter((a) => !a.disabled).map((a) => a.retry));
  return { slot: ready ? best.slot : null, reason: best?.reason || '没有可用账号', retryAt: earliest && Number.isFinite(earliest) ? earliest : null,
    ranked: ranked.map(({ slot, fit, reason, disabled }) => ({ slot, fit, reason, eligible: !disabled })) };
}
module.exports = { rank };
