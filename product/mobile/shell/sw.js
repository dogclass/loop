'use strict';
// 只显示固定文案，点击只打开手机页。没有网络请求处理器，也不存任何资源或凭据。
self.addEventListener('push', event => {
  let data;
  try { data = event.data.json(); } catch { /* 无法解析时也显示通用提醒，避免连续静默推送 */ }
  const labels = { waiting: '等你处理', done: '做完了', failed: '出错了' };
  const lines = [];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const [k, label] of Object.entries(labels)) {
      if (Object.hasOwn(data, k) && Number.isSafeInteger(data[k]) && data[k] >= 1 && data[k] <= 1000000)
        lines.push('有 ' + data[k] + ' 单' + label);
    }
  }
  event.waitUntil(self.registration.showNotification('回环', {
    body: lines.join('，') || '有新提醒，请打开回环查看。', tag: 'loop-counts', renotify: true,
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL('/m', self.location.origin);
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const tab of tabs) {
      const u = new URL(tab.url);
      if (u.origin === target.origin && u.pathname === target.pathname) return tab.focus();
    }
    return self.clients.openWindow(target.href);
  })());
});
