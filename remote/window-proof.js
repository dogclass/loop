'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const keyDir = 'window-keys';
const windowMs = 120000;
function actionPath(action) {
  if (['node-weight', 'add', 'remove', 'login-codex', 'login-status', 'login-browser', 'update-begin', 'update-status', 'update-end'].includes(action)) return '/flow/nodes';
  if (action === 'feishu-app') return '/flow/feishu-app';
  if (action === 'plugin-enable' || action === 'plugin-disable' || action === 'plugin-mail') return '/flow/plugins';
  if (action === 'backup-key') return '/flow/backup-key';
  if (action === 'account-remove') return '/ai/account-remove';
  if (action === 'github-sync') return '/board/github';
  if (action === 'signals') return '/board/signals';
  if (action === 'move') return '/board/ticket';
  if (['approve','revert','revert-round','restore','shot-file','node-approve','impact-approve','impact-rewrite','impact-cancel','allow-sensitive-tools'].includes(action)) return '/flow/action';
  if (['tools-install', 'tools-sync', 'tools-remove', 'tools-upgrade', 'tools-check', 'tools-restore', 'tools-enable', 'tools-disable', 'catalog-delist', 'catalog-relist', 'catalog-probe-node', 'catalog-refresh', 'catalog-review', 'nominate', 'nomination-approve', 'nomination-decline', 'own-remove', 'report', 'report-seen'].includes(action)) return '/flow/tools';
  if (action === 'continue') return '/flow/runs';
  if (action === 'idle-sources' || action === 'learn') return '/flow/' + action;
  if (action === 'auto-opt') return '/flow/auto-opt'; // id 同时绑定选项名和开关值
  if (action === 'product-groups' || action === 'product-launch') return '/flow/products';
  if (['memory-export', 'memory-preview', 'memory-import'].includes(action)) return '/flow/memory';
  if (['rule-approve', 'rule-decline', 'rule-retire'].includes(action)) return '/flow/rules';
  if (['lesson-forget', 'lesson-add'].includes(action)) return '/flow/lessons';
  if (action === 'loopdata') return '/flow/loopdata'; // id 绑定开关、导出或全部删除
  if (action === 'exam') return '/flow/exam';
  if (action === 'chat-auto-switch') return '/flow/chat-auto-switch'; // id 绑定 on/off
  if (action === 'gateway-calibrate' || action === 'gateway-caps') return '/flow/gateway'; // id = 套餐 provider / 'caps'，values 一起签
  if (action === 'allow') return '/flow/allow'; // 加 Claude 命令白名单：id = 目标文件，sha256 = 规则哈希
  return null;
}

// 两端从实际请求重建相同的字节。「批准并提交」连同提交说明一起绑定。
function signedBytes(b, { at, nonce, key }) {
  const target = actionPath(b.action) === '/flow/nodes' ? b.name : b.action === 'nominate' ? b.url : b.id;
  // revert 的 sha256 是 appliedHash || sha256；revert-round 是倒序成员 ID 用逗号连接后的 SHA-256。
  const fields = ['vpsc-window-v1', key, b.action, target, b.sha256 ?? null, b.commit ?? null, at, nonce];
  if (b.action === 'catalog-delist') fields.push(b.reason);
  // 脚本命中「已看」：签名绑定是哪个文件、哪份内容（blob）、哪种写法
  if (b.action === 'catalog-review') fields.push(b.file ?? null, b.blob ?? null, b.pattern ?? null);
  if (b.action === 'nominate') fields.push(b.toPublic ?? null, b.note ?? null);
  if (b.action === 'nomination-approve') fields.push(b.cat ?? null);
  if (b.action === 'nomination-decline') fields.push(b.reason ?? null);
  if (b.action === 'report') fields.push(b.kind ?? null, b.note ?? null);
  if (b.action === 'node-weight') fields.push(b.weight);
  if (b.action === 'login-codex') fields.push(b.loginPublic);
  if (b.action === 'login-browser') fields.push(b.executor, b.slot ?? 'default');
  if (['update-status','update-end'].includes(b.action)) fields.push(b.updateId);
  if (b.action === 'shot-file') fields.push(b.project, b.num, b.file);
  if (b.action === 'node-approve') fields.push(b.specHash);
  if (b.action === 'github-sync') fields.push(b.enabled, b.importLabel);
  if (b.action === 'signals') fields.push(b.enabled, b.dailyCap);
  if (b.action === 'move') fields.push(b.status, b.ifVersion);
  if (b.action === 'move' && b.doneChecks !== undefined) fields.push(b.doneChecks);
  if (b.action === 'impact-rewrite') fields.push(b.note ?? null);
  if (b.action === 'feishu-app') fields.push(b.appId ?? null, b.secret ?? null);
  if (b.action === 'plugin-enable' || b.action === 'plugin-disable') fields.push(b.version);
  if (b.action === 'plugin-mail') fields.push(b.version, b.values);
  if (b.action === 'idle-sources') fields.push(b.repos ?? null, b.owner ?? null, b.token ?? null);
  if (b.action === 'account-remove') fields.push(b.duplicateOf ?? null);
  if (['gateway-calibrate', 'gateway-caps', 'exam', 'product-groups', 'product-launch', 'memory-export', 'memory-preview', 'memory-import', 'lesson-add'].includes(b.action)) fields.push(b.values ?? null);
  if (['rule-approve', 'rule-decline', 'rule-retire', 'lesson-forget'].includes(b.action)) fields.push(b.executor ?? null, b.note ?? null, b.fp ?? null);
  if (['tools-install', 'tools-sync', 'tools-remove', 'tools-upgrade', 'tools-check', 'tools-restore', 'tools-enable', 'tools-disable'].includes(b.action)) {
    fields.push(
      b.node ?? null, b.to ?? null, b.tool ?? null, b.key ?? null, b.name ?? null,
      b.from ?? null, b.slot ?? null, b.project ?? null, b.overwrite ?? null,
      b.spec ?? null, b.env ?? null,
    );
  }
  return Buffer.from(JSON.stringify(fields));
}

function windowVerifier(confDir) {
  const dir = path.join(confDir, keyDir);
  const used = new Map();
  return function verify(b) {
    const proof = b.windowProof;
    if (!proof) throw new Error('窗口请求缺少签名，请更新本机控制台');
    const { at, nonce, key, signature } = proof;
    const target = actionPath(b.action) === '/flow/nodes' ? b.name : b.action === 'nominate' ? b.url : b.id;
    if (!actionPath(b.action) || typeof target !== 'string' || (!target && b.action !== 'catalog-probe-node') ||
        (['approve','revert','revert-round','allow','backup-key'].includes(b.action) && (typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(b.sha256))) ||
        (b.action === 'node-approve' && !/^[0-9a-f]{64}$/.test(b.specHash)) ||
        !Number.isSafeInteger(at) || typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce) ||
        typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) ||
        typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature)) throw new Error('窗口签名或审批字段格式不对');
    const now = Date.now();
    if (Math.abs(now - at) > windowMs) throw new Error('窗口签名已过期，请检查两端时钟并重新确认');
    let publicKey;
    try {
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('公钥目录无效');
      const der = fs.readFileSync(path.join(dir, key + '.pub'));
      if (crypto.createHash('sha256').update(der).digest('hex') !== key) throw new Error('公钥指纹不对');
      publicKey = crypto.createPublicKey({ key: der, type: 'spki', format: 'der' });
    } catch { throw new Error('VPS 缺少可用的窗口公钥，请重连 SSH 隧道；仍有问题请重新部署服务端'); }
    if (publicKey.asymmetricKeyType !== 'ed25519' || !crypto.verify(null, signedBytes(b, proof), publicKey, Buffer.from(signature, 'hex'))) {
      throw new Error('窗口签名校验失败，请重新核对后确认');
    }
    // 直到该签名自身的有效期结束才释放，兼容本机时钟略快的情况。检查和登记之间不让出事件循环。
    for (const [n, until] of used) if (until < now) used.delete(n);
    if (used.has(nonce)) throw new Error('窗口签名已使用，请勿重复提交');
    used.set(nonce, at + windowMs);
  };
}

// parent 是已打开目录的真实路径，包含经符号链接访问的情况。
function checkKeyWrite(confDir, parent, name) {
  const reserved = path.join(confDir, keyDir), dest = path.join(parent, name);
  checkFeishuFile(confDir, dest);
  // 文件上传和建目录也不能绕开插件开关，或替换已校验、即将启动的副本。
  const data = path.relative(confDir, dest).split(path.sep).join('/');
  const app = path.relative(__dirname, dest).split(path.sep).join('/');
  if (/^(?:plugins|\.plugin-[^/]+)(?:\/|$)/.test(data) || /^plugin-state\.json(?:\.\d+\.\d+\.tmp)?$/.test(data) ||
      /^(?:plugins(?:\/|$)|plugin-release\.json$)/.test(app))
    throw Object.assign(Error('插件只允许在窗口管理'), { status: 403 });
  if (path.dirname(dest) === path.join(confDir, 'flow') && /^tools-(?:catalog-(?:overrides|live|own)|nominations|reports|node-own)\.json(?:\.\d+\.\d+\.tmp)?$/.test(name)) {
    throw Object.assign(new Error('目录上下架请在窗口操作'), { status: 403 });
  }
  const relative = process.platform === 'win32' ? data.toLowerCase() : data;
  if (/^flow\/(learn|config|products|locks|rules|lessons)\.json(?:\.\d+\.\d+\.tmp)?$/.test(relative)) {
    throw Object.assign(new Error('工作流设置和学习调整请在窗口修改'), { status: 403 });
  }
  if (/^flow\/metrics(?:\/|$)/.test(relative)) throw Object.assign(Error('季度快照只由工作流写入'), { status: 403 });
  if (dest === path.join(confDir, 'backup.pub')) throw Object.assign(new Error('备份公钥需要窗口签名'), { status: 403 });
  const board = path.join(confDir, 'board');
  const exam = path.join(confDir, 'exam');
  if (dest === exam || dest.startsWith(exam + path.sep)) throw Object.assign(Error('考场和选模型存底只允许重考程序写入'), { status: 403 });
  if (dest === board || dest.startsWith(board + path.sep)) throw Object.assign(Error('看板记录请经看板接口修改'), { status: 403 });
  const codeSessions = path.join(confDir, 'flow', 'code-sessions');
  if (dest === codeSessions || dest.startsWith(codeSessions + path.sep)) throw Object.assign(Error('Code 会话请经会话接口修改'), { status: 403 });
  if (dest === reserved || dest.startsWith(reserved + path.sep)) throw Object.assign(new Error('窗口公钥只能经 SSH 写入'), { status: 403 });
}
function checkFeishuFile(confDir, dest) {
  if (path.dirname(dest) === confDir && /^mail-signal(?:-state)?\.json(?:\.\d+\.\d+\.tmp)?$/i.test(path.basename(dest)))
    throw Object.assign(Error('邮箱配置和收信进度只允许在插件设置里管理'), { status: 403 });
  const loopdata = path.join(confDir, 'loopdata');
  if (dest === loopdata || dest.startsWith(loopdata + path.sep)) throw Object.assign(Error('闭环数据请在设置里管理'), { status: 403 });
  const nodes = path.join(confDir, 'nodes');
  if (dest === nodes || dest.startsWith(nodes + path.sep)) throw Object.assign(Error('节点配置仅供登记接口使用'), { status: 403 });
  if (dest === path.join(confDir, 'signal-feed.token')) throw Object.assign(Error('信号令牌仅供拉取器读取'), { status: 403 });
  if (path.dirname(dest) === confDir && /^idle-sources\.json(?:\.\d+\.\d+\.tmp)?$/.test(path.basename(dest))) {
    throw Object.assign(new Error('取活凭据只允许在窗口设置'), { status: 403 });
  }
  if (path.dirname(dest) === confDir && /^feishu-app\.json(?:\.\d+\.\d+\.tmp)?$/.test(path.basename(dest))) {
    throw Object.assign(new Error('飞书配置只允许在窗口设置'), { status: 403 });
  }
}
module.exports = { checkFeishuFile, keyDir, actionPath, signedBytes, windowVerifier, checkKeyWrite };
