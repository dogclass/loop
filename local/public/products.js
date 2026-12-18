'use strict';
// VPS 窗口和回环共用一份设置、一张账本。签名由本机窗口代理生成。
window.flowProducts = (() => {
  const panel = $('#product-settings'), box = $('#fl-products'), ledger = $('#fl-ledger');
  const post = (action, id, values) => vps('/flow/products', { method: 'POST', body: { action, id, values } });
  const bjDay = t => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);
  const independent = new Map();
  let repos = [], dirty = false, settingSeq = 0;

  function paintSettings(data) {
    repos = data.repos;
    dirty = false;
    const named = new Set(repos.map(r => r.product).filter(Boolean));
    // 同名的独立仓库没有唯一对应的产品，留给用户明确选一个新名字。
    independent.clear();
    repos.forEach(({ name, product }, i) => {
      if (!product && !named.has(name) && name.length <= 80 && name === name.trim() && !/[\x00-\x1f\x7f]/.test(name))
        independent.set(name, independent.has(name) ? -1 : i);
    });
    for (const [name, i] of independent) if (i >= 0) named.add(name);
    const names = [...named].sort();
    const fields = repos.map(({ name, repo, product }, i) => `<div class="product-field">
      <label for="product-${i}">${esc(repo)}</label>
      <select id="product-${i}" aria-label="${esc(repo)} 归到哪个产品">
        <option value="">单独统计（${esc(name)}）</option>
        ${names.map(n => `<option value="${esc(n)}"${n === product ? ' selected' : ''}>${esc(n)}</option>`).join('')}
      </select><button class="btn sm" data-act="product-new" data-i="${i}" aria-label="为 ${esc(repo)} 新建产品">新建产品</button>
    </div>`).join('');
    panel.innerHTML = fields ? `<p class="small muted">每个仓库默认单独统计。选择已有产品或新建一个，让要合并的仓库选中同一个产品名，再保存归组。过去季度的快照保持不变。</p>
      ${fields}<div class="row wrap"><button class="btn sm" data-act="product-save">保存归组</button>
      <button class="link" data-act="product-reload">重新读取</button></div>`
      : '<p class="muted">派出第一单后，这里会列出对应的仓库。</p>';
  }
  function choose(name) {
    dirty = true;
    // 选独立产品时把原仓库也列入明确归组，保存前两行都能看到。不改用户已选的其他组。
    const i = independent.get(name);
    if (i >= 0) $$('select', panel)[i].value ||= name;
  }
  panel.addEventListener('change', e => choose(e.target.value));
  async function settings() {
    if (dirty || panel.disabled || window.LoopPhone) return;
    const seq = ++settingSeq;
    try {
      const data = await vps('/flow/products?settings=1');
      if (seq === settingSeq && !dirty) paintSettings(data);
    } catch (e) {
      if (seq === settingSeq && !dirty) panel.innerHTML = `${esc(friendlyErr(e))} <button class="link" data-act="product-reload">重试</button>`;
    }
  }
  async function add(b) {
    const v = await ask('新建产品', { fields: [{ name: 'name', label: '产品名', required: true, maxChars: 80 }], ok: '选用' });
    if (!v || !b.isConnected) return;
    const name = v.name.trim();
    if (!name) throw Error('请填写产品名');
    const fields = $$('select', panel);
    for (const field of fields) if (![...field.options].some(o => o.value === name)) field.add(new Option(name, name));
    fields[b.dataset.i].value = name;
    choose(name);
  }
  async function save() {
    const values = Object.create(null);
    $$('select', panel).forEach(({ value }, i) => {
      if (value) (values[value] ??= []).push(repos[i].repo);
    });
    settingSeq++;
    panel.disabled = true;
    try {
      paintSettings(await post('product-groups', 'groups', values));
      toast('已保存产品归组', 'ok');
    } finally { panel.disabled = false; }
  }

  const num = v => v > 0 && v < 0.05 ? '&lt;0.1' : Number(v.toFixed(1));
  const minutes = ms => num(ms / 60000) + ' 分钟';
  const duration = ms => ms >= 864e5 ? num(ms / 864e5) + ' 天' : ms >= 36e5 ? num(ms / 36e5) + ' 小时' : minutes(ms);
  const days = d => d + ' 天';
  function change(v, prev, fmt) {
    if (!Number.isFinite(prev) || !Number.isFinite(v)) return '';
    return v === prev ? ' · → 持平' : ` · ${v > prev ? '↑' : '↓'} ${fmt(Math.abs(v - prev))}`;
  }
  function metric(label, v, prev, fmt) {
    const before = Number.isFinite(prev) ? `<span class="small muted">上季 ${fmt(prev)}${change(v, prev, fmt)}</span>` : '';
    return `<div class="product-metric">${label} <b>${Number.isFinite(v) ? fmt(v) : '—'}</b> ${before}</div>`;
  }
  function samples(n, prev) {
    const count = x => esc(x) + (x < 3 ? ' · 样本少' : '');
    return `<div class="small muted">样本 ${count(n)}${prev == null ? '' : ' ／ 上季 ' + count(prev)}</div>`;
  }
  function coverage(r) {
    const total = r.timed + r.untimed;
    return total ? Math.round(r.timed * 100 / total) + '%（' + r.timed + '/' + total + '）' : '—';
  }
  function productRow(r, prev, index, hasPrevious) {
    const o = r.opening, p = prev?.opening, launched = o.launchedAt != null;
    const action = launched ? '撤销上线' : '已上线';
    const list = r.repos.map(k => `<div class="small muted">${esc(k)}</div>`).join('');
    return `<tr><td><strong>${esc(r.name)}</strong>
      ${r.repos.length > 1 ? `<details><summary>${r.repos.length} 个仓库</summary>${list}</details>` : list}
      ${hasPrevious && !prev ? '<div class="small muted">上季没有这个产品的记录</div>' : ''}
      ${prev && JSON.stringify(prev.repos) !== JSON.stringify(r.repos) ? '<div class="small muted">归组已变化</div>' : ''}
      <button class="btn sm" data-act="product-launch" data-i="${index}" aria-label="${esc(r.name)} · ${action}">${action}</button></td>
      <td>${metric('看单中位数', r.medianMs, prev?.medianMs, minutes)}
        ${metric('平均', r.meanMs, prev?.meanMs, minutes)}
        ${metric('等你多久（中位）', r.waitMs, prev?.waitMs, duration)}
        ${samples(r.samples, prev?.samples)}
        <div class="small muted">合入 ${esc(r.merged)} 个改动 · 决定计时覆盖率 ${esc(coverage(r))}</div>
        <div class="small muted">没计时的决定 ${esc(r.untimed)} 次</div>
        ${prev ? `<div class="small muted">上季覆盖率 ${esc(coverage(prev))} · 没计时 ${esc(prev.untimed)} 次</div>` : ''}</td>
      <td>${metric('合入', r.fixMs, prev?.fixMs, duration)}${samples(r.fixSamples, prev?.fixSamples)}
        ${metric('云端确认消失', r.goneMs, prev?.goneMs, duration)}${samples(r.goneSamples, prev?.goneSamples)}</td>
      <td>${metric(launched ? '已上线，用时' : '还在开，已', o.days, p?.days, days)}
        ${metric('有单子', o.activeDays, p?.activeDays, days)}
        ${metric('你花了', o.userMs, p?.userMs, minutes)}
        <div class="small muted">首单 ${bjDay(o.firstJobAt)}${launched ? '<br>上线 ' + bjDay(o.launchedAt) : ''}</div></td></tr>`;
  }
  let rows = [], reportSeq = 0;
  function paint({ current, previous, previousQuarter, previousDamaged, ledger }) {
    const byId = new Map((previous?.rows || []).map(r => [r.id, r]));
    rows = current.rows;
    box.innerHTML = `<div class="row wrap"><strong>本季 ${esc(current.quarter)}</strong>
      <span class="small muted">对比上季 ${esc(previousQuarter)}${previous ? '' : previousDamaged ? '（快照读不出）' : '（暂无快照）'} · 北京时间 ${bjDay(current.at)}</span>
      <button class="link" data-act="product-refresh">刷新</button></div>
      ${ledger === false ? '<p class="small">工作流账本已暂停记录。</p>' : ''}
      ${current.damaged ? '<p class="small">部分账本记录读不出，以下只计可用数据。</p>' : ''}
      ${previous?.damaged ? '<p class="small">上季快照有部分账本记录缺失。</p>' : ''}
      ${rows.length ? `<p class="small muted">每个合入的改动合计整条返工链。看单只算点开详情到决定的时间，等待另列。覆盖率按决定次数计算，整条链都没计时就不计入用时样本。</p>
      <div class="product-scroll"><table class="files product-table" aria-label="本季度与上季度产品对比"><thead>
      <tr><th>产品</th><th>每合入一个改动，你花的时间</th><th>反馈到修好（中位数）</th><th>开新产品</th></tr></thead><tbody>
      ${rows.map((r, i) => productRow(r, byId.get(r.id), i, Boolean(previous))).join('')}</tbody></table></div>
      <p class="small muted">合入和云端确认消失分别按发生季度统计。开新产品从首单算到上线，首尾两天都算，同一天有多个仓库派单只算一天。</p>`
      : '<p class="muted">还没有产品。派出第一单后，可在设置里的「产品归组」合并仓库。</p>'}`;
  }
  async function load() {
    const seq = ++reportSeq;
    if (!rows.length) box.textContent = '正在读取产品账本…';
    try {
      const data = await vps('/flow/products');
      if (seq === reportSeq) paint(data);
    } catch (e) {
      if (seq === reportSeq) box.innerHTML = `${esc(friendlyErr(e))} <button class="link" data-act="product-refresh">重试</button>`;
    }
  }
  async function launch(b) {
    const r = rows[b.dataset.i], launched = r.opening.launchedAt == null;
    const seq = ++reportSeq;
    const data = await post('product-launch', r.id, { repos: r.repos, launched });
    if (seq === reportSeq) paint(data);
    toast(launched ? '已记录上线时间' : '已撤销上线', 'ok');
  }
  function select(products) {
    ledger.hidden = products;
    box.hidden = !products;
    for (const b of $$('#fl-ledger-tabs button')) {
      const on = (b.dataset.view === 'products') === products;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }
  Object.assign(ACTS, {
    'product-new': add, 'product-save': save, 'product-reload': () => { dirty = false; return settings(); },
    'product-launch': launch, 'product-refresh': load,
    'ledger-view': b => { select(b.dataset.view === 'products'); return box.hidden ? loadLedger() : load(); }
  });
  return { panel, settings, select, active: () => !box.hidden, load };
})();
