'use strict';
// 登录页和搭建向导共用这个确认框。核对请求只有地址和端口，密码留在表单里。
async function verifyHost(host, port) {
  const k = await api('/api/setup/hostkey/check', { host, port });
  if (!k.token) return k.fingerprint;

  const algorithm = k.type === 'ssh-ed25519' ? 'ed25519' : k.type === 'ssh-rsa' ? 'rsa' : 'ecdsa';
  const d = document.createElement('dialog');
  d.className = 'hostkey-dialog';
  d.setAttribute('aria-label', '核对服务器指纹');
  d.innerHTML = `<form method="dialog">
    <h2>${k.previous ? '这台服务器的指纹变了' : '第一次连接，请核对服务器指纹'}</h2>
    <p>${esc(k.host)} · SSH 端口 ${esc(k.port)}</p>
    ${k.previous ? `<p>上次确认的指纹<code>${esc(k.previous)}</code></p>` : ''}
    <p>这次看到的指纹（${esc(k.type)}）<code>${esc(k.fingerprint)}</code></p>
    <p>可以在服务商控制台核对这台服务器的 SSH 主机指纹。只有和这次看到的完全一样，才点确认。对不上或拿不准，就点取消。</p>
    <details><summary>服务商只提供终端，怎么查？</summary>
      <p>在服务商提供的这台 VPS 的终端里运行下面这行，对照输出里 SHA256 开头的整串字符。</p>
      <code>ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_${algorithm}_key.pub</code></details>
    <div class="row wrap"><button class="btn" value="cancel" autofocus>取消</button>
    <button class="btn primary" value="confirm">我已核对，${k.previous ? '保存新指纹' : '确认指纹'}</button></div></form>`;
  document.body.appendChild(d);
  const closed = new Promise((resolve) => d.addEventListener('close', resolve, { once: true }));
  try {
    d.showModal();
    await closed;
    if (d.returnValue !== 'confirm') throw new Error('已取消，指纹记录没有改动。');
  } finally { d.remove(); }
  const r = await api('/api/setup/hostkey/confirm', { host: k.host, port: k.port, token: k.token });
  return r.fingerprint;
}
