'use strict';
// 只在控制面加载。与节点共用 flow-verify 的路径、HEAD、改名和报错判定。
module.exports = ({ lockPaths, missingLock, lockedFiles, lockResult }) => ({
  lockPaths, missingLock, lockedFiles,
  verify({ job, files, base }) {
    const failure = lockResult(job.lock, files, base);
    const summary = failure?.out || '';
    const failures = failure ? lockedFiles(job.lock, files).map(file => ({ file, why: '改了锁定的验收文件' })) : [];
    return { ok: !failure, failures, summary };
  },
});
