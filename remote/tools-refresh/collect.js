'use strict';

const { parsePinnedInstallSpec, isValidNpmPackageName, isValidPypiPackageName, isSafeRepoName } = require('../tools.js');
const { installSpec } = require('./generate.js');
const { repoOf } = require('./discover.js');
const { day, digest } = require('./network.js');
const { cmpVer, licOk, licenseType, scanText, SCRIPT_RE, frontmatter } = require('./scan.js');
const { wheelEntryPoints, consoleScripts } = require('./wheel.js');
const { guessCat } = require('../tools-taxonomy.js');
const seeds = require('./seeds.json');
const { params, lockedPin, hits } = require('../tools-policy.js');
const { reviewKey } = require('../tools-overrides.js');
const immutable = {
  ttl: 90 * day
};
const stable = v => /^\d+\.\d+\.\d+$/.test(v);
// OSV 的 CVSS v3 常以向量返回，特别是没有 GitHub 文本严重度的公告。
function highScore(score) {
  if (Number.isFinite(Number(score))) return Number(score) >= 7;
  if (!/^CVSS:3\.[01]\//.test(score)) return false;
  const m = Object.fromEntries(score.split('/').slice(1).map(pair => pair.split(':')));
  const cia = { H: .56, L: .22, N: 0 };
  const impactBase = 1 - (1 - cia[m.C]) * (1 - cia[m.I]) * (1 - cia[m.A]);
  const changed = m.S === 'C';
  const impact = changed ? 7.52 * (impactBase - .029) - 3.25 * (impactBase - .02) ** 15 : 6.42 * impactBase;
  const exploitability = 8.22 * ({ N: .85, A: .62, L: .55, P: .2 })[m.AV] * ({ L: .77, H: .44 })[m.AC]
    * ({ N: .85, L: changed ? .68 : .62, H: changed ? .5 : .27 })[m.PR] * ({ N: .85, R: .62 })[m.UI];
  return impact > 0 && Math.ceil(10 * (changed ? 1.08 : 1) * (impact + exploitability)) >= 70;
}
function high(v) {
  return [v, ...(v.affected || [])].some(record => /^(HIGH|CRITICAL)$/i.test(record.database_specific?.severity) ||
    record.severity?.some(s => highScore(s.score)));
}
const ghMal = a => a.type === 'malware' && !a.withdrawn_at;
function packageOf(e) {
  if (!e.command) return;
  const p = parsePinnedInstallSpec(installSpec(e));
  return {
    name: p.packageName,
    ecosystem: p.runner === 'npx' ? 'npm' : 'PyPI'
  };
}
async function osv(io, query) {
  let token;
  const vulns=[];
  do {
    const body={...query,...(token && {page_token:token})};
    const page=await io.get('https://api.osv.dev/v1/query',{body});
    vulns.push(...(page.vulns || []).filter(v=>!v.withdrawn));
    token=page.next_page_token;
  } while(token);
  return vulns;
}
async function security(io, pkg, version, recheckGithub = false) {
  const vulns=await osv(io,{package:pkg,version});
  const params = new URLSearchParams({
    type: 'malware',
    ecosystem: pkg.ecosystem === 'PyPI' ? 'pip' : 'npm',
    affects: pkg.name + '@' + version
  });
  const osvMal = vulns.filter(v => /^MAL-/.test(v.id)).map(v => v.id);
  // 已由 OSV 确认恶意时立即处理，不等第二个数据源。
  const gh = osvMal.length && !recheckGithub ? [] : await io.gh('/advisories?' + params);
  return {
    mal: [...osvMal, ...gh.filter(ghMal).map(a => a.ghsa_id)],
    high: vulns.filter(high).map(v => v.id),
    count: vulns.length
  };
}
function registryData(io, pkg) {
  const name = encodeURIComponent(pkg.name);
  return io.get(pkg.ecosystem === 'npm' ? 'https://registry.npmjs.org/' + name : 'https://pypi.org/pypi/' + name + '/json', { optional: true });
}
async function packageData(io, pkg, previous, check) {
  const npm = pkg.ecosystem === 'npm', n = encodeURIComponent(pkg.name);
  const j = await registryData(io, pkg);
  if (!j) return {
    missing: true
  };
  const versions = Object.entries(npm ? j.versions : j.releases).map(([pin, meta]) => ({
    pin,
    at: npm ? j.time?.[pin] : meta.filter(f => !f.yanked).map(f => f.upload_time_iso_8601).sort()[0],
    withdrawn: npm ? !!meta.deprecated : !meta.some(f => !f.yanked)
  }));
  const maintainers = npm ? (j.maintainers || []).map(m => m.name || m.email).sort() :
    j.ownership?.roles?.map(r => r.user).sort() || [j.info.maintainer, j.info.author];
  const fingerprint = digest(JSON.stringify(maintainers));
  if (previous && (!versions.some(v => v.pin === previous.pin && !v.withdrawn) ||
      previous.fingerprint?.maintainers && previous.fingerprint.maintainers !== fingerprint)) {
    return { versions, maintainers: fingerprint };
  }

  const eligible = versions.filter(v => stable(v.pin) && !v.withdrawn &&
    Date.parse(v.at) <= io.now() - params.pinCoolDays * day).sort((a, b) => cmpVer(b.pin, a.pin));
  let latest = eligible[0], held = false;
  for (const candidate of eligible) {
    latest = candidate;
    if (previous && cmpVer(candidate.pin, previous.pin) <= 0) break;
    const verdict = await check(candidate.pin);
    if (!verdict.count && !verdict.mal.length) break;
    held = true;
  }

  // 新候选只有近期版本时，仍核对来源、可执行命令等硬条件，交给年龄规则决定复查日期。
  const immature = !previous && !latest;
  if (immature) latest = versions.filter(v => stable(v.pin) && !v.withdrawn &&
    Date.parse(v.at) > io.now() - params.pinCoolDays * day).sort((a, b) => cmpVer(b.pin, a.pin))[0];
  let info = npm ? j.versions[latest?.pin] || {} : j.info;
  if (!npm && latest && j.info.version && latest.pin !== j.info.version) {
    const pinned = await io.get('https://pypi.org/pypi/' + n + '/' + latest.pin + '/json');
    info = pinned.info;
  }
  // 文档链接不能替代包自己声明的源码仓库。
  const urls = Object.entries(info.project_urls || {});
  const sourceUrls = urls.filter(([label]) => /^(source( code)?|repository|code|github)$/i.test(label));
  const repos = npm ? [info.repository || j.repository].map(r => repoOf(r?.url || r)) :
    (sourceUrls.length ? sourceUrls : urls).map(([, url]) => repoOf(url)).filter(Boolean);
  const declaredRepo = repos[0];
  let runnable = false;
  if (latest && npm) {
    const bins = typeof info.bin === 'string' ? [pkg.name.split('/').pop()] : Object.keys(info.bin || {});
    runnable = bins.length === 1 || bins.includes(pkg.name.split('/').pop());
  } else if (latest) {
    const wheel = j.releases[latest.pin].find(f => !f.yanked && f.packagetype === 'bdist_wheel' && new URL(f.url).origin === 'https://files.pythonhosted.org');
    if (wheel) {
      const text = await wheelEntryPoints(wheel.url, wheel.size, (url, a, b) => {
        if (b - a > 1048576 || a < 0) throw Error('wheel 索引过大');
        return io.get(url, {
          range: [a, Math.min(wheel.size - 1, b)],
          ...immutable
        });
      });
      runnable = consoleScripts(text).includes(pkg.name);
    }
  }
  return {
    versions,
    latest, held, immature,
    repo: repos.every(r => r?.toLowerCase() === declaredRepo?.toLowerCase()) ? declaredRepo : undefined,
    runnable,
    license: info.license_expression || info.license?.type || info.license || info.classifiers?.find(c => c.startsWith('License ::'))?.split(' :: ').pop(),
    maintainers: fingerprint,
    lastRelease: versions.map(v => v.at).filter(Boolean).sort().pop()
  };
}
async function skillFiles(io, e, commit, rootLicense, reviews = new Set()) {
  const tree = await io.gh('/repos/' + e.repo + '/git/trees/' + commit + '?recursive=1', immutable);
  // 超出扫描上限（目录树被截断、单个文件过大、脚本太多）不再整条抛错：能扫的照扫，记 partial，由调用方决定保留还是进待看。
  // 以前一抛错，这个仓库的归档、转手、改写检查也跟着全丢，条目却一直挂着。
  let partial = !!tree.truncated;
  const blocked = Object.keys(seeds.blocklist).filter(k => k.startsWith(e.repo.toLowerCase() + '/')).map(k => k.slice(e.repo.length + 1) + '/');
  const files = tree.tree.filter(f => f.type === 'blob' && !blocked.some(prefix => f.path.toLowerCase().startsWith(prefix)));
  const read = f => {
    if (f.size > params.maxScriptBytes || f.path.split('/').some(s => !s || s === '..' || s === '.')) { partial = true; return null; }
    return io.get('https://raw.githubusercontent.com/' + e.repo + '/' + commit + '/' + f.path.split('/').map(encodeURIComponent).join('/'), {
      raw: true,
      ...immutable
    });
  };
  const seedEntry = require('../tools-directory.js').seed.find(row => row.id === e.id && row.repo === e.repo);
  const reviewed = new Map((seedEntry?.scripts || []).filter(s => s.flagged?.length).map(s => [(seedEntry.subdir ? seedEntry.subdir + '/' : '') + s.file, s.flagged]));
  let reviewedBlobs;
  async function reviewedHit(file, pattern) {
    // 维护者在控制台窗口逐处签过「已看」的：按文件内容指纹（blob）认，文件一变就不算
    if (file.sha && reviews.has(reviewKey(e.repo, file.path, file.sha, pattern))) return true;
    if (!reviewed.get(file.path)?.includes(pattern)) return false;
    if (commit === seedEntry.commit) return true;
    if (!reviewedBlobs) {
      const tree = await io.gh('/repos/' + e.repo + '/git/trees/' + seedEntry.commit + '?recursive=1', immutable);
      reviewedBlobs = new Map(tree.tree.map(f => [f.path, f.sha]));
    }
    return !!file.sha && reviewedBlobs.get(file.path) === file.sha;
  }
  const docs = files.filter(f => /(^|\/)SKILL\.md$/.test(f.path) && !/(^|\/)(evals?|tests?|fixtures|examples?|templates?)\//i.test(f.path));
  const dirs = new Set(),
    members = [],
    licenses = [],
    scripts = [],
    hits = [];
  let suspicious = false,
    cookie = false;
  for (const f of docs) {
    const subdir = f.path.replace(/\/?SKILL\.md$/, '');
    if (e.kind === 'skill' && (e.commit || e.subdir) && subdir !== (e.subdir || '')) continue;
    const dirName = subdir.split('/').pop() || e.repo.split('/')[1];
    const doc = await read(f);
    if (doc == null) continue;
    const fm = frontmatter(doc);
    const member = {
      name: fm.name || dirName,
      dirName,
      subdir,
      description: fm.description || '',
      // 种子里人工 / 重算过的成员分类优先，其次沿用上一份快照，都没有才按关键词猜
      cat: seedEntry?.repo === e.repo && seedEntry.members?.find(m => m.subdir === subdir)?.cat || e.members?.find(m => m.subdir === subdir)?.cat || guessCat(dirName + ' ' + (fm.description || ''), e.cat)
    };
    parsePinnedInstallSpec(installSpec({
      ...e,
      commit
    }, member));
    members.push(member);
    dirs.add(subdir);
    if (!rootLicense || ['NOASSERTION', 'OTHER'].includes(rootLicense)) {
      const prefix = subdir && subdir + '/';
      const lic = files.find(x => x.path.startsWith(prefix) && /^(LICENSE|LICENCE|COPYING)(\.\w+)?$/i.test(x.path.slice(prefix.length)));
      const text = lic ? await read(lic) : null;
      licenses.push(text == null ? '' : licenseType(text));
    }
  }
  for (const f of files) {
    if (!SCRIPT_RE.test(f.path) || ![...dirs].some(d => !d || f.path.startsWith(d + '/'))) continue;
    if (scripts.length >= params.maxScriptsPerRepo) { partial = true; break; }
    scripts.push({
      file: f.path
    });
    const body = await read(f);
    if (body == null) continue;
    for (const hit of scanText(body, f.path)) {
      if (hit.p === 'cookie') cookie = true;else if (!(await reviewedHit(f, hit.p))) {
        suspicious = true;
        if (hits.length < params.scanHitsPerEntry && f.sha) hits.push({ commit, file: f.path, blob: f.sha, line: hit.line, p: hit.p, text: hit.text });
      }
    }
  }
  return {
    members,
    scripts,
    suspicious,
    hits,
    cookie,
    partial,
    license: licenses.length ? licenses.every(licOk) ? licenses[0] : '' : rootLicense
  };
}
// 使用调研的 GraphQL 聚合查询，避免热仓库的提交总数被 REST 单页截到 100。
async function repositoryActivity(io, repo, gh, cut) {
  const metrics = {
    stars: gh.stargazers_count,
    forks: gh.forks_count,
    ageMonths: (io.now() - Date.parse(gh.created_at)) / (30 * day)
  };
  if (io.authenticated) {
    const [owner, name] = repo.split('/'),
      search = 'repo:' + repo + ' is:issue ';
    const variables = {
      owner,
      name,
      cut,
      opened: search + 'created:>=' + cut.slice(0, 10),
      closed: search + 'closed:>=' + cut.slice(0, 10),
      resolved: search + 'created:>=' + cut.slice(0, 10) + ' is:closed'
    };
    const query = `query($owner:String!,$name:String!,$cut:GitTimestamp!,$opened:String!,$closed:String!,$resolved:String!) {
      repository(owner:$owner,name:$name) {
        issues(states:OPEN){totalCount} releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{isDraft publishedAt}}
        defaultBranchRef{target{... on Commit{oid committedDate history(first:100,since:$cut){totalCount nodes{author{user{login}}}}}}}
      }
      opened:search(query:$opened,type:ISSUE,first:0){issueCount} closed:search(query:$closed,type:ISSUE,first:0){issueCount}
      resolved:search(query:$resolved,type:ISSUE,first:0){issueCount}
    }`;
    const response = await io.gh('/graphql', {
      body: {
        query,
        variables
      }
    });
    if (response.errors?.some(err => err.type === 'RATE_LIMITED')) {
      throw Object.assign(Error('GitHub GraphQL 额度用完'), { limited: true });
    }
    if (response.errors?.length || !response.data?.repository) throw Error('GitHub 仓库指标暂时不可用');
    const {
        repository,
        opened,
        closed,
        resolved
      } = response.data,
      commit = repository.defaultBranchRef?.target;
    const releases = repository.releases.nodes.filter(r => !r.isDraft && r.publishedAt).map(r => r.publishedAt).sort();
    Object.assign(metrics, {
      openIssues: repository.issues.totalCount,
      openedIssues6m: opened.issueCount,
      closedIssues6m: closed.issueCount,
      openedClosed6m: resolved.issueCount,
      commits6m: commit?.history.totalCount || 0,
      contributors6m: new Set((commit?.history.nodes || []).map(c => c.author?.user?.login).filter(h => h && !h.endsWith('[bot]'))).size,
      lastCommit: commit?.committedDate,
      lastRelease: releases.at(-1),
      releases6m: releases.filter(at => at >= cut).length
    });
    return {
      metrics,
      head: commit?.oid
    };
  }
  const base = '/repos/' + repo;
  const commits = await io.gh(base + '/commits?since=' + cut + '&per_page=100');
  const releases = await io.gh(base + '/releases?per_page=100');
  const countIssues = async field => (await io.gh('/search/issues?' + new URLSearchParams({
    q: 'repo:' + repo + ' is:issue ' + field,
    per_page: 1
  }))).total_count;
  const since = ':>=' + cut.slice(0, 10);
  Object.assign(metrics, {
    openIssues: gh.open_issues_count,
    openedIssues6m: await countIssues('created' + since),
    closedIssues6m: await countIssues('closed' + since),
    openedClosed6m: await countIssues('created' + since + ' is:closed'),
    commits6m: commits.length,
    contributors6m: new Set(commits.map(c => c.author?.login).filter(s => s && !s.endsWith('[bot]'))).size,
    lastCommit: commits[0]?.commit.committer.date || gh.pushed_at,
    lastRelease: releases.filter(r => !r.draft).map(r => r.published_at).sort().pop(),
    releases6m: releases.filter(r => !r.draft && r.published_at >= cut).length
  });
  return {
    metrics,
    head: commits[0]?.sha
  };
}
async function collectCatalog(io, source, existing, reviews) {
  const history = source.pinHistory || [];
  let e = {
    ...source,
    metrics: {
      ...source.metrics
    },
    flags: (source.flags || []).filter(f => f !== 'cookie')
  };
  const facts = {
    malicious: [],
    review: [],
    metrics: e.metrics,
    notes: []
  };
  function note(group, rule, reason) {
    (facts[group] ||= []).push(reason);
    facts.notes.push({ rules: [rule], reason });
  }
  // 已停用项也保留受影响版本，直到公告撤销。Skill 以完整提交号查询 OSV。
  if (e.kind !== 'mcp') {
    for (const commit of new Set([e.commit, ...history].filter(pin => /^[0-9a-f]{40}$/i.test(pin)))) {
      try {
        const vulns = await osv(io, {commit});
        if (commit === e.commit) facts.high = vulns.filter(high).map(v => v.id);
        for (const v of vulns) if (/^MAL-/.test(v.id)) facts.malicious.push({pin: commit, advisory: v.id});
      } catch (err) {
        if (!facts.malicious.length) throw err;
        facts.malicious.push(...(source.malicious || []).filter(m => m.pin === commit));
        note('review', 'H-SAFE', '提交 ' + commit + ' 的安全公告暂时不可读');
      }
    }
    if (facts.malicious.length) return {
      e,
      facts
    };
  }
  let pkg = packageOf(e);
  if (!pkg && !e.url && e.kind === 'mcp' && isSafeRepoName(e.repo)) {
    const base = 'https://raw.githubusercontent.com/' + e.repo + '/HEAD/';
    const manifest = await io.get(base + 'package.json', {
      optional: true
    });
    if (manifest && !manifest.private && isValidNpmPackageName(manifest.name)) pkg = {
      name: manifest.name,
      ecosystem: 'npm'
    };else {
      const py = await io.get(base + 'pyproject.toml', {
        raw: true,
        optional: true
      });
      const n = py?.match(/^\[project\]\s*\n([^[]+)/m)?.[1].match(/^name\s*=\s*["']([^"']+)/m)?.[1];
      if (n && isValidPypiPackageName(n)) pkg = {
        name: n,
        ecosystem: 'PyPI'
      };
    }
    if (!pkg) note('review', 'H-PIN', '没有可锁定的包');
  }
  if (pkg) {
    const pins = [...new Set([...(existing ? [e.pin] : []), ...history].filter(stable))];
    const checks = new Map();
    async function check(pin) {
      if (!checks.has(pin)) checks.set(pin, await security(io, pkg, pin));
      return checks.get(pin);
    }
    for (const pin of pins) {
      try {
        const verdict = await check(pin);
        facts.malicious.push(...verdict.mal.map(advisory => ({
          pin,
          advisory
        })));
        if (pin === e.pin && verdict.high.length) facts.high = verdict.high;
      } catch (err) {
        if (!facts.malicious.length) throw err;
        // 已确认的恶意立即处置，其余版本继续沿用上次确认的事实，等下轮重核。
        facts.malicious.push(...(source.malicious || []).filter(m => m.pin === pin));
        note('review', 'H-SAFE', '版本 ' + pin + ' 的安全公告暂时不可读');
      }
    }
    if (facts.malicious.length) return {
      e,
      facts
    };
    const p = await packageData(io, pkg, existing ? e : null, check);
    facts.withdrawn = p.missing || existing && !p.versions?.some(v => v.pin === e.pin && !v.withdrawn);
    if (facts.withdrawn) return {
      e,
      facts
    };
    facts.maintainers = p.maintainers;
    if (e.fingerprint?.maintainers && e.fingerprint.maintainers !== p.maintainers) return {
      e,
      facts
    };
    if (e.repo && (!p.repo || p.repo.toLowerCase() !== e.repo.toLowerCase())) note('review', 'H-SOURCE', '包声明的仓库与候选仓库不符');
    if (!e.repo && p.repo) e.repo = p.repo;
    if (!p.runnable && (!existing || p.latest?.pin === source.pin)) note('review', 'H-PIN', '包命令未核实');
    facts.license = p.license;
    facts.lastRelease = p.lastRelease;
    if (p.held) note('held', 'H-SAFE', '跳过有安全公告的候选版本');
    if (!p.latest || p.immature) note('review', 'H-AGE', '没有发布满 ' + params.pinCoolDays + ' 天的正式版');
    if (p.latest) {
      const pin = p.latest.pin,
        v = await check(pin);
      const blockedUpgrade = v.count || v.mal.length || !p.runnable;
      if (blockedUpgrade && !existing) note('review', 'H-SAFE', '候选版本 OSV、命令或安全公告未通过');
      if (blockedUpgrade && existing && pin !== source.pin) note('held', !p.runnable ? 'H-PIN' : 'H-SAFE', '候选新版检查未通过，保留当前锁定版本');
      const npm = pkg.ecosystem === 'npm';
      if (!blockedUpgrade && pin !== source.pin) delete facts.high;
      if (!blockedUpgrade || !existing || pin === source.pin) e = {
        ...e,
        pin,
        pinPublished: p.latest.at,
        transport: 'stdio',
        command: npm ? 'npx' : 'uvx',
        args: npm ? ['-y', pkg.name + '@' + pin, ...(e.args || []).slice(2)] : [pkg.name + '==' + pin, ...(e.args || []).slice(1)],
        osv: {
          count: v.count,
          malicious: !!v.mal.length,
          malIds: v.mal,
          affectingPin: v.high
        }
      };
      if (!existing && v.mal.length) facts.malicious = v.mal.map(advisory => ({
        pin,
        advisory
      }));
      const downloads = await io.get(npm ? 'https://api.npmjs.org/downloads/point/last-month/' + pkg.name : 'https://pypistats.org/api/packages/' + pkg.name + '/recent', {
        optional: true
      });
      e.metrics.downloads30d = npm ? downloads?.downloads : downloads?.data?.last_month;
    }
    if (!existing) {
      const history = await osv(io,{package:pkg});
      if (history.some(v=>/^MAL-/.test(v.id))) note('review', 'H-SAFE', '包存在恶意发布历史');
    }
    facts.blocked = seeds.blocklist[(pkg.ecosystem.toLowerCase() + ':' + pkg.name).toLowerCase()];
  }
  if (e.repo) {
    if (!isSafeRepoName(e.repo)) throw Error('仓库名无效');
    const base = '/repos/' + e.repo;
    const gh = await io.gh(base, {
      optional: true
    });
    if (!gh) {
      facts.missing = true;
      return {
        e,
        facts
      };
    }
    if (gh.private) {
      facts.missing = true;
      return {
        e,
        facts
      };
    }
    facts.owner = gh.owner.login;
    facts.repoId = gh.id;
    facts.archived = gh.archived;
    const owner = e.fingerprint?.owner || e.repo.split('/')[0];
    if (gh.owner.login.toLowerCase() !== owner.toLowerCase() || e.fingerprint?.repoId && e.fingerprint.repoId !== gh.id) return {
      e,
      facts
    };
    facts.license ||= gh.license?.spdx_id;
    const hourIso = (ms) => new Date(Math.floor(ms / 3600000) * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const cut = hourIso(io.now() - params.activeDays * day);
    const activity = await repositoryActivity(io, e.repo, gh, cut);
    Object.assign(e.metrics, activity.metrics);
    e.metrics.lastRelease = [facts.lastRelease, activity.metrics.lastRelease].filter(Boolean).sort().pop();
    if (e.kind !== 'mcp') {
      let pin = (await io.gh(base + '/commits?per_page=1&until=' + hourIso(io.now() - params.pinCoolDays * day)))[0];
      if (!pin) {
        note('review', 'H-AGE', '没有满 ' + params.pinCoolDays + ' 天的提交');
        if (!existing && activity.head) pin = { sha: activity.head, commit: { committer: { date: activity.metrics.lastCommit } } };
      }
      if (pin) {
        let locked;
        if (pin.sha !== e.commit) {
          const vulns=await osv(io,{commit:pin.sha});
          locked = e.commit && await io.gh(base + '/commits/' + e.commit, {optional: true});
          if (e.commit && !locked) facts.withdrawn = true;
          if (!vulns.length) delete facts.high;
          else if (existing && locked) {
            note('held', 'H-SAFE', '候选提交有安全公告，保留当前锁定提交');
            pin = locked;
          } else note('review', 'H-SAFE', '候选锁定提交有 OSV 记录');
        }
        let scanned = await skillFiles(io, e, pin.sha, facts.license, reviews);
        // 新提交的脚本有没人看过的可疑写法：模式匹配只说明「值得人看一眼」，不是恶意证据（恶意只认公开公告）。
        // 已有条目不升级，退回当前锁定提交再扫——用户实际装到的是它，条目该不该提示只看它。
        // 以前连仓库最新提交也扫、命中就整条下架：注释、测试数据、提示文字里一句 `>> ~/.bashrc` 就能下架一个锁定版本没问题的条目（12-09 第一次真实刷新误伤 9 条）。
        if (scanned.suspicious && existing && locked && pin.sha !== locked.sha) {
          note('held', 'H-SCAN', '新提交的脚本有待人工看的写法，保留当前锁定提交');
          // 记下新提交上没人看过的每处命中：维护者逐处看过、签了「已看」，下次刷新就能升级
          facts.scanHits = scanned.hits.map(h => ({ ...h, held: true }));
          pin = locked;
          scanned = await skillFiles(io, e, pin.sha, facts.license, reviews);
        }
        // 没扫全：已有条目原样保留——成员、脚本、锁定提交都不动，不把没扫全的新提交锁进目录；新条目进待看
        const keep = scanned.partial && existing && !!e.commit;
        if (scanned.partial && !keep) note('review', 'H-SCAN', '脚本超出扫描上限，没有扫全');
        if (keep && pin.sha !== e.commit) note('held', 'H-SCAN', '新提交超出扫描上限，保留当前锁定提交');
        facts.license = keep ? e.license || facts.license : scanned.license;
        facts.suspicious = scanned.suspicious;
        if (scanned.suspicious) (facts.scanHits ||= []).push(...scanned.hits);
        // 新提交没扫全、留在锁定提交时，扫到的是新提交的一部分，说明不了锁定提交：补扫锁定提交，条目该不该提示只看它
        if (keep && locked && pin.sha !== locked.sha) {
          const lockedScan = await skillFiles(io, e, locked.sha, facts.license, reviews);
          facts.suspicious = lockedScan.suspicious;
          facts.scanHits = lockedScan.suspicious ? lockedScan.hits : [];
        }
        if (scanned.cookie && !e.flags.includes('cookie')) e.flags.push('cookie');
        if (keep) { /* 原样保留 */ } else if (!scanned.members.length) note('review', 'H-PIN', '缺少 Skill 成员');else if (scanned.members.length > 1 || e.kind === 'set') Object.assign(e, {
          kind: 'set',
          members: scanned.members
        });else if (existing) Object.assign(e, {
          // 已有的单个 Skill：名字、简介、分类是目录里核过、写成中文的，刷新只跟目录位置，不拿上游 SKILL.md 的原文盖掉
          dirName: scanned.members[0].dirName,
          subdir: scanned.members[0].subdir,
          kind: 'skill'
        });else Object.assign(e, scanned.members[0], {
          kind: 'skill'
        });
        if (!keep) Object.assign(e, {
          commit: pin.sha,
          pin: pin.sha.slice(0, 12),
          pinPublished: pin.commit.committer.date,
          scripts: scanned.scripts
        });
      }
    }
  }
  e.license = facts.license || '';
  facts.blocked ||= seeds.blocklist[e.repo?.toLowerCase()] || e.url && seeds.blocklist['host:' + new URL(e.url).hostname];
  return {
    e,
    facts
  };
}
async function collect(io, source, { installed = [], existing = true, reportIO = io, reviews } = {}) {
  let result;
  try { result = await collectCatalog(io, source, existing, reviews); }
  catch (err) {
    // 锁版本白名单会返回 400；抓取超时、额度和登记处暂不可读仍留到下轮重试。
    if (err.status === 400) err.rules = ['H-PIN'];
    throw err;
  }
  const owned = new Set([lockedPin(source), ...(source.pinHistory || [])]);
  const selected = [...new Set(installed)].filter(pin => !owned.has(pin)).slice(0, params.roundPins);
  // 老快照的 malicious 也含已核过公告的上报版本。未轮到的继续保留，下次再查是否撤销。
  const prior = hits(source).filter(m => !owned.has(m.pin));
  const facts = result.facts;
  facts.advisories = [...prior];
  if (!selected.length) return result;
  const pkg = packageOf(source);
  for (const [index, pin] of selected.entries()) {
    try {
      const known = prior.filter(m => m.pin === pin);
      let malicious;
      if (pkg && stable(pin)) {
        // npm 和 PyPI 会撤下恶意版本，按包和版本直接查公告。
        malicious = (await security(reportIO, pkg, pin, known.some(m => m.advisory.startsWith('GHSA-')))).mal;
      } else if (source.kind !== 'mcp' && /^[0-9a-f]{40}$/.test(pin) && isSafeRepoName(source.repo)) {
        if (!known.length) {
          const commit = await reportIO.gh('/repos/' + source.repo + '/commits/' + pin, { optional: 'reportedCommit' });
          if (commit?.sha !== pin) continue;
        }
        malicious = (await osv(reportIO, { commit: pin })).map(v => v.id).filter(id => /^MAL-/.test(id));
      } else continue;
      facts.advisories = facts.advisories.filter(m => m.pin !== pin)
        .concat(malicious.map(advisory => ({ advisory, pin })));
    } catch (err) {
      facts.reportFailure = err.message;
      if (err.limited) {
        facts.reportRetry = selected.slice(index);
        break;
      }
    }
  }
  return result;
}
module.exports = {
  collect,
  security,
  skillFiles,
  packageOf
};
