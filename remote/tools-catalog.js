'use strict';
// §5 目录与「从 GitHub 添加」：
// - 目录优先读刷新快照，损坏时回退种子；旧接口保留注册表离线提示。
// - GitHub 仓库只读 inspect：仅通过 GitHub 公开接口读取清单文件，全程不执行仓库代码、不 npm install
// - 目录中只有 official 渠道享有官方信任。旧注册表和手装来源沿用 ⑥ 的判定。
// - 严格锁版本白名单（npx -y pkg@X.Y.Z / uvx pkg==X.Y.Z / http(s) / Skill 40 位 commit）
// - Skill 由服务端按锁定提交号自行拉取完整字节内容，超上限整包拒装

const fs = require('node:fs');
const path = require('node:path');
const toml = require('./tools-toml.js');
const tools = require('./tools.js');

const DEFAULT_BLOCKLIST = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'tools-refresh', 'seeds.json'), 'utf8'));
    return raw && typeof raw.blocklist === 'object' && !Array.isArray(raw.blocklist) ? raw.blocklist : {};
  } catch {
    return {};
  }
})();

function normalizeBlocklistMap(blocklist) {
  const out = new Map();
  if (!blocklist || typeof blocklist !== 'object') return out;
  for (const [rawKey, reason] of Object.entries(blocklist)) {
    if (!rawKey || typeof reason !== 'string') continue;
    const low = rawKey.trim().toLowerCase();
    if (low.startsWith('pypi:')) out.set('pypi:' + tools.normalizePypiName(low.slice(5)), reason);
    else if (low.startsWith('uvx:')) out.set('uvx:' + tools.normalizePypiName(low.slice(4)), reason);
    else out.set(low, reason);
  }
  return out;
}

function findBlocklistReason(parsed, spec, entry, blocklist = DEFAULT_BLOCKLIST) {
  const map = normalizeBlocklistMap(blocklist);
  if (!map.size) return '';
  const repos = [parsed?.repo, spec?.repo, entry?.repo]
    .filter(r => typeof r === 'string' && r.trim())
    .map(r => r.trim().toLowerCase());
  const subdir = String(parsed?.subdir || spec?.subdir || entry?.subdir || '').replace(/^\/+|\/+$/g, '').toLowerCase();
  for (const r of repos) {
    if (map.has(r)) return map.get(r);
    if (subdir) {
      const full = r + '/' + subdir;
      if (map.has(full)) return map.get(full);
      for (const [k, reason] of map) {
        if (k.startsWith(r + '/') && full.startsWith(k + '/')) return reason;
      }
    }
  }
  if (parsed?.kind === 'mcp') {
    if (parsed.runner === 'npx' && parsed.packageName) {
      const k = 'npm:' + parsed.packageName.toLowerCase();
      if (map.has(k)) return map.get(k);
    }
    if (parsed.runner === 'uvx' && parsed.packageName) {
      const norm = tools.normalizePypiName(parsed.packageName);
      if (map.has('pypi:' + norm)) return map.get('pypi:' + norm);
      if (map.has('uvx:' + norm)) return map.get('uvx:' + norm);
    }
    if (parsed.transport === 'http' && parsed.url) {
      try {
        const host = new URL(parsed.url).hostname.toLowerCase();
        if (map.has('host:' + host)) return map.get('host:' + host);
      } catch { /* 无效 URL 在前序解析阶段已拦截 */ }
    }
  }
  return '';
}

const DEFAULT_REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0/servers?limit=100';
const DEFAULT_GITHUB_API = 'https://api.github.com';
const CACHE_TTL_MS = 6 * 3600 * 1000;
const SHA40_RE = /^[0-9a-f]{40}$/i;

function fault(status, message, extra) {
  return Object.assign(new Error(message), { status, ...extra });
}

const { hits } = require('./tools-policy.js');
const directoryMod = require('./tools-directory.js');
function loadCurated() { return directoryMod.topItems(directoryMod.seed); }

function catalogEntryKey(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.kind === 'skill') return '';
  return tools.canonicalMcpIdentity({
    transport: item.transport || (item.url && !item.command ? 'http' : 'stdio'),
    command: item.command,
    args: item.args,
    url: item.url,
    name: item.name,
  }).key;
}

function isPinnedVersion(v) {
  return tools.isExactVersion(v) || SHA40_RE.test(String(v || '').trim());
}

// 服务端判定 trust：完全忽略请求里的 spec.trust / spec.pin
function resolveTrustWithLists(spec, { curated = [], registryItems = [], scannedItem = null } = {}) {
  const entry = directoryMod.match(curated, scannedItem || spec);
  // Skill / 套装成员：只有目录锁定的那个提交才算目录里的东西。换了提交号（fork 的提交也能经父仓库取到）一律按 community，要用户确认
  const src = scannedItem || spec;
  if (entry && entry.kind !== 'mcp' && String(src?.commit || '').trim().toLowerCase() !== String(entry.commit || '').toLowerCase()) return 'community';
  if (entry?.channel) return entry.channel === 'official' ? 'official' : 'community';
  const dynamicRegistryKeys = new Set(registryItems.map(catalogEntryKey).filter(Boolean));
  // sync 场景：基于本机 / 节点实际扫描到的源条目判定
  if (scannedItem) {
    if (scannedItem.kind === 'mcp') {
      const k = scannedItem.key;
      if (dynamicRegistryKeys.has(k)) return 'registry';
    }
    if (scannedItem.origin === 'manual') return 'local';
    return 'community';
  }

  // install / upgrade 场景
  if (!spec || typeof spec !== 'object') return 'community';
  if (spec.kind === 'mcp' && dynamicRegistryKeys.has(catalogEntryKey(spec))) return 'registry';
  return 'community';
}

function validateInstallSpec(spec, {
  ackCommunity = false,
  ackRemoteSecret = false,
  isRemote = false,
  hasEnv = false,
  curated = directoryMod.seed,
  registryItems = [],
  blocklist = DEFAULT_BLOCKLIST,
} = {}) {
  // 1. 先过严格的锁版本与白名单校验（忽略请求自带的 pin / trust）
  let parsed;
  try { parsed = tools.parsePinnedInstallSpec(spec); }
  catch (err) { throw Object.assign(err, { rules: ['H-PIN'] }); }

  const entry = directoryMod.match(curated,spec);
  const blockReason = findBlocklistReason(parsed, spec, entry, blocklist);
  if (blockReason) throw fault(409, '该工具已被列入封禁名单：' + blockReason, { rules: ['A-MAL'] });
  const pin = parsed.commit || parsed.pin;
  const blocked = curated.find(e => hits(e).some(hit => tools.samePinnedVersion(hit.pin, pin)) &&
    (parsed.kind === 'mcp' ? e.kind === 'mcp' && catalogEntryKey(e) === parsed.canonicalKey :
      e.kind !== 'mcp' && e.repo?.toLowerCase() === parsed.repo.toLowerCase()));
  if (blocked) throw fault(409, blocked.reason || '锁定版本命中恶意公告', { rules: ['A-MAL'] });
  if (!entry && registryItems.some(e => e.status && e.status !== 'listed' && catalogEntryKey(e) === parsed.canonicalKey)) {
    throw fault(409, '注册表候选等待来源校验和执行机检查', { rules: ['H-SOURCE', 'H-PROBE'] });
  }
  const set = spec.kind === 'skill' && curated.find(e => e.kind === 'set' && e.repo?.toLowerCase() === spec.repo?.toLowerCase());
  if (set && !entry) throw fault(409, '请从套装中选择一个已收录的成员', { rules: ['H-PIN'] });
  if (entry?.kind === 'set' && (entry.commit !== parsed.commit || !entry.members.some(m => m.dirName === spec.dirName && m.subdir === (spec.subdir || '')))) {
    throw fault(409, '套装成员或锁定提交与目录不符', { rules: ['H-PIN'] });
  }
  if (entry?.status && entry.status !== 'listed') throw fault(409,entry.reason || '目录条目未上架', { rules: entry.rules?.length ? entry.rules : ['H-SAFE'] });
  // 同一个包在目录里有几条（比如同一个工具箱分 PostgreSQL / SQLite 两个入口）：任何一条没上架，这个包就都装不了，不能换个名字绕过去
  const sibling = parsed.kind === 'mcp' && curated.find(e => e.kind === 'mcp' && e.status && e.status !== 'listed' && catalogEntryKey(e) === parsed.canonicalKey);
  if (sibling) throw fault(409, sibling.reason || '目录条目未上架', { rules: sibling.rules?.length ? sibling.rules : ['H-SAFE'] });
  if (directoryMod.picks.some(p=>p.archivedKey && p.archivedKey===parsed.canonicalKey)) throw fault(409,'这个包已被官方归档', { rules: ['H-ACTIVE'] });
  // 2. 服务端判定真实 trust（完全不看 spec.trust）
  const trust = resolveTrustWithLists(spec, { curated, registryItems });

  if (trust === 'community' && ackCommunity !== true) {
    throw fault(403, '这是个人仓库（community），会在你电脑上运行并能接触你给它的账号，请确认（ackCommunity: true）', { rules: ['H-SAFE'] });
  }
  if (isRemote && hasEnv && ackRemoteSecret !== true) {
    throw fault(403, '密钥会写到目标机器上，请逐条确认（ackRemoteSecret: true）', { rules: ['H-SAFE'] });
  }

  return {
    kind: parsed.kind,
    ...(parsed.transport && { transport: parsed.transport }),
    trust,
    pin: parsed.pin,
    ...(parsed.commit && { commit: parsed.commit }),
    ...(parsed.canonicalKey && { canonicalKey: parsed.canonicalKey }),
  };
}

function parseGithubUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  let u;
  try { u = new URL(trimmed); } catch { throw fault(400, '请提供有效的 GitHub 仓库链接'); }
  if (!['https:', 'http:'].includes(u.protocol) || u.hostname.toLowerCase() !== 'github.com') {
    throw fault(400, '目前只支持 github.com 仓库链接');
  }
  const rawPath = trimmed.replace(/^https?:\/\/[^/?#]+/i, '').split(/[?#]/)[0];
  let decodedRawPath;
  try {
    decodedRawPath = decodeURIComponent(rawPath);
  } catch {
    throw fault(400, 'GitHub 仓库链接编码无效');
  }
  if (decodedRawPath.includes('\\') || /[\u0000-\u001f\u007f-\u009f]/.test(decodedRawPath) ||
      decodedRawPath.split('/').some(seg => seg === '.' || seg === '..')) {
    throw fault(400, 'GitHub 仓库子目录路径无效');
  }
  const rawSegs = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  if (rawSegs.length < 2) throw fault(400, 'GitHub 仓库链接缺少 owner/repo');
  let owner, repo;
  try {
    owner = decodeURIComponent(rawSegs[0]);
    repo = decodeURIComponent(rawSegs[1]).replace(/\.git$/i, '');
  } catch {
    throw fault(400, 'GitHub 仓库链接编码无效');
  }
  const fullName = `${owner}/${repo}`;
  if (!tools.isSafeRepoName(fullName)) {
    throw fault(400, 'GitHub 仓库名称无效');
  }
  let ref = '';
  let subdir = '';
  if (rawSegs[2] === 'tree' && rawSegs[3]) {
    try {
      ref = decodeURIComponent(rawSegs[3]);
      if (/[\u0000-\u001f\u007f-\u009f]/.test(ref)) throw fault(400, 'GitHub 仓库分支名称无效');
      const decodedSub = rawSegs.slice(4).map(s => decodeURIComponent(s)).join('/');
      if (decodedSub.includes('\\') || /[\u0000-\u001f\u007f-\u009f]/.test(decodedSub)) {
        throw fault(400, 'GitHub 仓库子目录路径无效');
      }
      subdir = decodedSub.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean).join('/');
    } catch (err) {
      if (err.status) throw err;
      throw fault(400, 'GitHub 仓库子目录编码无效');
    }
    if (!tools.isSafeSubdir(subdir)) throw fault(400, 'GitHub 仓库子目录路径无效');
  }
  return { owner, repo, fullName, ref, subdir };
}

function extractEnvKeysFromReadme(readmeText) {
  const found = new Set();
  const s = String(readmeText || '');
  for (const m of s.matchAll(/"env"\s*:\s*\{([^}]{0,2000})\}/g)) {
    for (const km of m[1].matchAll(/"([A-Z][A-Z0-9_]{2,60})"\s*:/g)) {
      found.add(km[1]);
    }
  }
  for (const m of s.matchAll(/\b([A-Z][A-Z0-9_]{1,40}_(?:API_KEY|ACCESS_TOKEN|TOKEN|SECRET|PASSWORD|KEY|URL|DSN|URI|HOST))\b/g)) {
    found.add(m[1]);
  }
  return [...found].sort().slice(0, 20);
}

function normalizeRegistryServer(raw) {
  const srv = raw?.server && typeof raw.server === 'object' ? raw.server : raw;
  if (!srv || typeof srv !== 'object') return null;
  const name = String(srv.name || srv.id || '').trim();
  if (!name) return null;
  const shortName = (name.includes('/') ? name.split('/').pop() : name).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '');
  if (!shortName) return null;
  const description = String(srv.description || '').slice(0, 300);
  const version = String(srv.version || srv.version_detail?.version || '').trim();
  const repoUrl = String(srv.repository?.url || '');
  const repoMatch = /github\.com\/([^/\s]+\/[^/\s#?]+)/i.exec(repoUrl);
  const rawRepo = repoMatch ? repoMatch[1].replace(/\.git$/i, '') : '';
  const repo = tools.isSafeRepoName(rawRepo) ? rawRepo : '';

  const pkgs = Array.isArray(srv.packages) ? srv.packages : [];
  for (const p of pkgs) {
    const regType = String(p.registryType || p.registry_type || p.registry_name || '').toLowerCase();
    const pkgId = String(p.identifier || p.name || '').trim();
    const pkgVer = String(p.version || version || '').trim();
    if (!pkgId || !tools.isExactVersion(pkgVer)) continue;
    const envKeys = Array.isArray(p.environmentVariables || p.environment_variables)
      ? (p.environmentVariables || p.environment_variables).map(e => String(e?.name || '')).filter(Boolean)
      : [];
    if (regType === 'npm') {
      if (!tools.isValidNpmPackageName(pkgId)) continue;
      return {
        id: name,
        name: shortName,
        title: srv.title || shortName,
        category: '官方注册表',
        description,
        kind: 'mcp',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', `${pkgId}@${pkgVer}`],
        pin: pkgVer,
        envKeys,
        repo,
        trust: 'registry',
      };
    }
    if (regType === 'pypi') {
      if (!tools.isValidPypiPackageName(pkgId)) continue;
      return {
        id: name,
        name: shortName,
        title: srv.title || shortName,
        category: '官方注册表',
        description,
        kind: 'mcp',
        transport: 'stdio',
        command: 'uvx',
        args: [`${pkgId}==${pkgVer}`],
        pin: pkgVer,
        envKeys,
        repo,
        trust: 'registry',
      };
    }
  }
  const remotes = Array.isArray(srv.remotes) ? srv.remotes : [];
  for (const r of remotes) {
    const url = String(r?.url || '').trim();
    if (/^https?:\/\//i.test(url)) {
      return {
        id: name,
        name: shortName,
        title: srv.title || shortName,
        category: '官方注册表',
        description,
        kind: 'mcp',
        transport: 'http',
        url: tools.sanitizeUrlForPublic(url),
        pin: tools.isExactVersion(version) ? version : 'http',
        envKeys: [],
        repo,
        trust: 'registry',
      };
    }
  }
  return null;
}

function createCatalog({
  fetchFn = globalThis.fetch,
  registryUrl = DEFAULT_REGISTRY_URL,
  githubApiBase = DEFAULT_GITHUB_API,
  cacheTtlMs = CACHE_TTL_MS,
  now = Date.now, dir, localControl = false, upstream, peerFetch, translationsEnabled = () => true, isTeam,
} = {}) {
  const store = directoryMod.directory({dir, localControl, upstream, fetchFn:peerFetch || fetchFn, now, ttl: cacheTtlMs, isTeam});
  const curated = loadCurated();
  let cache = { at: 0, items: [], offline: false };

  async function refreshRegistry(force = false) {
    const t = now();
    if (!force && cache.at && t - cache.at < cacheTtlMs) return cache;
    try {
      const res = await fetchFn(registryUrl, {
        headers: { accept: 'application/json', 'user-agent': 'vpsc-tools' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const rawList = Array.isArray(data) ? data : (Array.isArray(data?.servers) ? data.servers : []);
      // ⑥ 的注册表搜索仍可显示来源，经过刷新和执行机检查后才进入可安装目录。
      const parsed = rawList.map(normalizeRegistryServer).filter(Boolean).map(e => ({
        ...e, status: 'notRecommended', rules: ['H-SOURCE', 'H-PROBE'], reason: '注册表候选等待来源校验和执行机检查',
      }));
      cache = { at: t, items: parsed, offline: false };
    } catch {
      cache = { at: t, items: [], offline: true };
    }
    return cache;
  }

  async function getCatalog(params = {}, { forNode = false } = {}) {
    await store.ready();
    const caps = new Set(String(params.caps || '').split(',').map(s => s.trim()).filter(Boolean));
    const legacyNode = forNode && !caps.has('nominated');
    const baseSnap = store.current();
    const snapshot = legacyNode
      ? { ...baseSnap, items: baseSnap.items.map(e => e.channel === 'nominated' ? { ...e, channel: 'pro' } : e) }
      : store.mergedSnapshot({ forNode });
    const result = directoryMod.listing(snapshot, legacyNode ? { ...params, caps: '' } : params);
    const legacy = !['top','side','kind','sort','cat','limit','offset','sync','scope','caps'].some(k => k in params);
    if (!legacy || localControl) return { ...result, registryOffline: false, cachedAt: now(), notice: '' };
    const reg = await refreshRegistry(params.force === true || params.force === '1');
    const legacyFields = { registryOffline:reg.offline, cachedAt:reg.at, notice:reg.offline ? '目录暂时拉不到' : '' };
    const query = String(params.q || '').trim().toLowerCase();
    const known = new Set(snapshot.items.filter(e => e.kind === 'mcp').map(catalogEntryKey));
    const extra = reg.items.filter(e => query && !known.has(catalogEntryKey(e)) &&
      (!query || [e.name,e.title,e.description,e.id].some(v => String(v).toLowerCase().includes(query))));
    // 兼容 ⑥ 的注册表搜索结果。已纳入目录的包使用目录状态，不能从旧注册表绕过下架。
    return { ...result, items: [...result.items, ...extra].slice(0, 60), total: result.total + extra.length, ...legacyFields };
  }

  async function ghJson(apiPath) {
    const url = githubApiBase.replace(/\/+$/, '') + apiPath;
    const res = await fetchFn(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'vpsc-tools',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw fault(502, `读取 GitHub 失败（HTTP ${res.status}）`);
    return res.json();
  }

  async function ghRawFile(owner, repo, filePath, ref, blobSha = '') {
    const encoded = filePath.split('/').map(encodeURIComponent).join('/');
    const data = await ghJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encoded}?ref=${encodeURIComponent(ref)}`);
    if (data && typeof data === 'object') {
      if (Number.isFinite(data.size) && data.size > tools.MAX_SKILL_FILE_BYTES) {
        throw fault(400, `Skill 单个文件超过 1 MB 上限：${filePath}`);
      }
      if (typeof data.content === 'string') {
        const buf = data.encoding === 'base64'
          ? Buffer.from(data.content.replace(/\s+/g, ''), 'base64')
          : Buffer.from(data.content, 'utf8');
        if (buf.length > tools.MAX_SKILL_FILE_BYTES) {
          throw fault(400, `Skill 单个文件超过 1 MB 上限：${filePath}`);
        }
        return buf;
      }
    }
    // 若 /contents/ 未内联内容（如大文件），尝试 git blob 但同样严格执行 1 MB 上限，绝不静默写空文件
    if (blobSha && /^[0-9a-f]{40}$/i.test(blobSha)) {
      const blob = await ghJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`);
      if (blob && typeof blob === 'object') {
        if (Number.isFinite(blob.size) && blob.size > tools.MAX_SKILL_FILE_BYTES) {
          throw fault(400, `Skill 单个文件超过 1 MB 上限：${filePath}`);
        }
        if (typeof blob.content === 'string') {
          const buf = blob.encoding === 'base64'
            ? Buffer.from(blob.content.replace(/\s+/g, ''), 'base64')
            : Buffer.from(blob.content, 'utf8');
          if (buf.length > tools.MAX_SKILL_FILE_BYTES) {
            throw fault(400, `Skill 单个文件超过 1 MB 上限：${filePath}`);
          }
          return buf;
        }
      }
    }
    return null;
  }

  async function ghTextFile(owner, repo, filePath, ref) {
    const buf = await ghRawFile(owner, repo, filePath, ref);
    return buf === null ? null : buf.toString('utf8');
  }

  function resolveTrust(spec, { scannedItem = null } = {}) {
    return resolveTrustWithLists(spec, { curated: store.allItems(), registryItems: cache.items, scannedItem });
  }

  function validateSpec(spec, opts = {}) {
    const items = store.allItems();
    const entry = directoryMod.match(items, spec);
    return { ...validateInstallSpec(spec, { ...opts, curated: items, registryItems: cache.items }), ...(entry && { catalogId: entry.id }) };
  }

  async function inspectGithubRepo(rawUrl) {
    const parsed = parseGithubUrl(rawUrl);
    const repoInfo = await ghJson(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`);
    if (!repoInfo) throw fault(404, '找不到这个 GitHub 仓库');

    const defaultBranch = String(repoInfo.default_branch || 'main');
    const targetRef = parsed.ref || defaultBranch;
    const commitInfo = await ghJson(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/commits/${encodeURIComponent(targetRef)}`);
    const commitSha = String(commitInfo?.sha || '').trim();
    if (!SHA40_RE.test(commitSha)) throw fault(502, '无法获取仓库提交号');

    const treeData = await ghJson(`/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`);
    const treeEntries = Array.isArray(treeData?.tree) ? treeData.tree.filter(e => e?.type === 'blob' && typeof e.path === 'string') : [];
    const prefix = parsed.subdir ? parsed.subdir.replace(/\/+$/, '') + '/' : '';
    const scopedPaths = prefix
      ? treeEntries.map(e => e.path).filter(p => p.startsWith(prefix))
      : treeEntries.map(e => e.path);

    const common = {
      repo: parsed.fullName,
      url: repoInfo.html_url || `https://github.com/${parsed.fullName}`,
      stars: Number(repoInfo.stargazers_count) || 0,
      updatedAt: repoInfo.pushed_at || repoInfo.updated_at || '',
      license: repoInfo.license?.spdx_id || repoInfo.license?.name || '',
      description: String(repoInfo.description || '').slice(0, 300),
      commit: commitSha,
    };

    const readmePath = scopedPaths.find(p => /^(?:.*\/)?readme(?:\.md|\.txt)?$/i.test(p) && (!prefix ? !p.includes('/') : p.slice(prefix.length).indexOf('/') < 0));
    const readmeText = readmePath ? await ghTextFile(parsed.owner, parsed.repo, readmePath, commitSha).catch(() => '') : '';
    const envKeys = extractEnvKeysFromReadme(readmeText);

    // 1. 检查 package.json（Node / npm MCP 包，先校验包名与完整版本号再拼 args）
    const pkgPath = prefix + 'package.json';
    if (scopedPaths.includes(pkgPath)) {
      const rawPkg = await ghTextFile(parsed.owner, parsed.repo, pkgPath, commitSha).catch(() => null);
      if (rawPkg) {
        let pkg = null;
        try { pkg = JSON.parse(rawPkg); } catch { pkg = null; }
        const pkgName = typeof pkg?.name === 'string' ? pkg.name.trim() : '';
        const pkgVer = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
        const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
        const looksMcp = Boolean(
          tools.isValidNpmPackageName(pkgName) && tools.isExactVersion(pkgVer) && (
            pkg.bin ||
            Object.keys(deps).some(d => d.includes('modelcontextprotocol') || d.includes('mcp')) ||
            (Array.isArray(pkg.keywords) && pkg.keywords.some(k => String(k).toLowerCase().includes('mcp'))) ||
            /mcp/i.test(pkgName + ' ' + String(pkg.description || ''))
          )
        );
        if (looksMcp) {
          const shortName = pkgName.split('/').pop().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'mcp-server';
          const proposed = {
            kind: 'mcp',
            name: shortName,
            packageName: pkgName,
            transport: 'stdio',
            command: 'npx',
            args: ['-y', `${pkgName}@${pkgVer}`],
            pin: pkgVer,
            envKeys,
          };
          return {
            ok: true,
            ...proposed,
            trust: resolveTrust(proposed),
            ...common,
          };
        }
      }
    }

    // 2. 检查 pyproject.toml（Python / uvx MCP 包，先校验包名与完整版本号再拼 args）
    const pyPath = prefix + 'pyproject.toml';
    if (scopedPaths.includes(pyPath)) {
      const rawPy = await ghTextFile(parsed.owner, parsed.repo, pyPath, commitSha).catch(() => null);
      if (rawPy) {
        let proj = {};
        try { proj = toml.parseTable(rawPy, 'project'); } catch { proj = {}; }
        const pyName = typeof proj.name === 'string' ? proj.name.trim() : '';
        const pyVer = typeof proj.version === 'string' ? proj.version.trim() : '';
        if (tools.isValidPypiPackageName(pyName) && tools.isExactVersion(pyVer)) {
          const shortName = pyName.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'mcp-server';
          const proposed = {
            kind: 'mcp',
            name: shortName,
            packageName: pyName,
            transport: 'stdio',
            command: 'uvx',
            args: [`${pyName}==${pyVer}`],
            pin: pyVer,
            envKeys,
          };
          return {
            ok: true,
            ...proposed,
            trust: resolveTrust(proposed),
            ...common,
          };
        }
      }
    }

    // 3. 检查 SKILL.md 列表
    const skillMdPaths = scopedPaths.filter(p => /(?:^|\/)SKILL\.md$/i.test(p)).slice(0, 30);
    if (skillMdPaths.length) {
      const skills = [];
      for (const mdPath of skillMdPaths) {
        const mdText = await ghTextFile(parsed.owner, parsed.repo, mdPath, commitSha).catch(() => '');
        const front = tools.parseSkillFrontmatter(mdText);
        const dir = path.posix.dirname(mdPath);
        const subdir = dir === '.' ? '' : dir;
        if (!tools.isSafeSubdir(subdir)) continue;
        const rawDirName = subdir ? path.posix.basename(subdir) : parsed.repo;
        const dirName = tools.isSafeSkillDirName(rawDirName) ? rawDirName : rawDirName.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '');
        if (!tools.isSafeSkillDirName(dirName)) continue;
        const files = scopedPaths
          .filter(p => (subdir ? p.startsWith(subdir + '/') : !p.includes('/')))
          .map(p => (subdir ? p.slice(subdir.length + 1) : p));
        skills.push({
          dirName,
          name: front.name || dirName,
          description: String(front.description || '').slice(0, 200),
          subdir,
          files,
          fileCount: files.length,
        });
      }
      if (skills.length) {
        return {
          ok: true,
          kind: 'skill',
          name: skills.length === 1 ? skills[0].name : parsed.repo,
          pin: commitSha.slice(0, 12),
          skills,
          envKeys: [],
          trust: resolveTrust({ kind: 'skill', repo: parsed.fullName, subdir: parsed.subdir }),
          ...common,
        };
      }
    }

    return {
      ok: false,
      kind: 'unknown',
      error: '仓库里没找到 MCP 包（package.json / pyproject.toml）或 SKILL.md',
      name: parsed.repo,
      pin: '',
      envKeys,
      trust: 'community',
      ...common,
    };
  }

  // 批注 13：服务端按锁定的提交号自行列树并逐字节拉取，绝不信请求自带的 files，超上限整包拒装
  async function skillTargets({ repo, commit, subdir = '' }) {
    const cleanCommit = String(commit || '').trim();
    if (!SHA40_RE.test(cleanCommit)) throw fault(400, '要锁定版本：Skill 必须锁到 40 位提交号');
    if (!tools.isSafeRepoName(repo)) throw fault(400, 'GitHub 仓库名无效');
    if (!tools.isSafeSubdir(subdir)) throw fault(400, 'Skill 子目录路径无效');
    const [owner, repoName] = String(repo).trim().split('/');

    const treeData = await ghJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/trees/${encodeURIComponent(cleanCommit)}?recursive=1`);
    if (!treeData || !Array.isArray(treeData.tree)) {
      throw fault(404, '仓库指定提交中未找到文件树');
    }
    if (treeData.truncated === true) {
      throw fault(400, '仓库文件过多，无法完整读取该 Skill 目录');
    }
    const prefix = subdir ? subdir + '/' : '';
    // 根目录本身也可能是成员。嵌套的其他 Skill 始终由自己的安装单处理。
    const nested = treeData.tree.filter(e => e.type === 'blob' && e.path?.startsWith(prefix) &&
      e.path.slice(prefix.length).endsWith('/SKILL.md')).map(e => e.path.slice(0, -'SKILL.md'.length));
    const blobs = treeData.tree.filter(e => {
      if (nested.some(dir => e.path?.startsWith(dir))) return false;
      if (e?.type !== 'blob' || typeof e.path !== 'string') return false;
      if (prefix) return e.path.startsWith(prefix);
      return true;
    });
    if (!blobs.length) throw fault(404, '仓库指定提交中未找到 Skill 文件');
    if (blobs.length > tools.MAX_SKILL_FILES) {
      throw fault(400, `Skill 文件数量超过上限（最多 ${tools.MAX_SKILL_FILES} 个，当前 ${blobs.length} 个）`);
    }

    let predictedTotal = 0;
    const targets = [];
    for (const blob of blobs) {
      const rel = prefix ? blob.path.slice(prefix.length) : blob.path;
      if (!rel || rel.split('/').some(seg => !seg || seg === '.' || seg === '..') || rel === '.vpsc-meta.json') {
        throw fault(400, 'Skill 文件路径无效：' + rel);
      }
      if (Number.isFinite(blob.size)) {
        if (blob.size > tools.MAX_SKILL_FILE_BYTES) {
          throw fault(400, `Skill 单个文件超过 1 MB 上限：${rel}`);
        }
        predictedTotal += blob.size;
        if (predictedTotal > tools.MAX_SKILL_TOTAL_BYTES) {
          throw fault(400, 'Skill 总大小超过 5 MB 上限');
        }
      }
      targets.push({ rel, fullPath: blob.path, sha: blob.sha || '' });
    }
    if (!targets.some(t => t.rel === 'SKILL.md')) {
      throw fault(404, '仓库指定提交中未找到 SKILL.md');
    }
    return { targets, owner, repoName, cleanCommit };
  }

  // 窗口独立向锁定提交查树，不信控制面或请求传来的清单，也不用再下载一遍文件。
  async function fetchSkillManifest(spec) {
    const { targets } = await skillTargets(spec);
    return targets.map(({ rel, sha }) => {
      if (!SHA40_RE.test(sha)) throw fault(502, '缺少 Skill 文件的 Git 对象标识');
      return [rel, sha.toLowerCase()];
    });
  }

  async function fetchSkillBundle(spec) {
    const { targets, owner, repoName, cleanCommit } = await skillTargets(spec);
    const out = [];
    let actualTotal = 0;
    for (const t of targets) {
      const buf = await ghRawFile(owner, repoName, t.fullPath, cleanCommit, t.sha);
      if (buf === null) {
        throw fault(502, `无法读取 Skill 文件：${t.rel}`);
      }
      if (buf.length > tools.MAX_SKILL_FILE_BYTES) {
        throw fault(400, `Skill 单个文件超过 1 MB 上限：${t.rel}`);
      }
      actualTotal += buf.length;
      if (actualTotal > tools.MAX_SKILL_TOTAL_BYTES) {
        throw fault(400, 'Skill 总大小超过 5 MB 上限');
      }
      out.push({ path: t.rel, contentBase64: buf.toString('base64') });
    }
    return out;
  }

  return {
    getCatalog, store,
    getItem: async (id, { forNode = false, legacyNode = false } = {}) => {
      await store.ready();
      const items = legacyNode ? store.current().items : store.allItems({ forNode });
      let entry = items.find(e => e.id === id);
      if (!entry) return undefined;
      if (legacyNode && entry.channel === 'nominated') entry = { ...entry, channel: 'pro' };
      if (!entry.members || translationsEnabled()) return entry;
      return { ...entry, members: entry.members.map(({descriptionZh, ...member}) => member) };
    },
    inspectGithubRepo,
    fetchSkillBundle, fetchSkillManifest,
    resolveTrust,
    validateInstallSpec: validateSpec,
    curated,
  };
}

module.exports = {
  DEFAULT_REGISTRY_URL,
  DEFAULT_GITHUB_API,
  CACHE_TTL_MS,
  loadCurated,
  isPinnedVersion,
  resolveTrustWithLists,
  validateInstallSpec,
  parseGithubUrl,
  extractEnvKeysFromReadme,
  createCatalog, normalizeRegistryServer,
};
