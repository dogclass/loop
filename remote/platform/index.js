'use strict';
const paths = require('./paths.js');
function select(platform) {
  const impl = platform === 'win32' ? require('./win32.js') : require('./linux.js');
  const api = ['win32', 'linux', 'darwin'].includes(platform) && { ...paths, ...impl };
  if (!api) throw Error('不支持这个平台');
  return new Proxy(api, { get(impl, key) {
    if (!Object.hasOwn(impl, key)) throw Error('平台未实现 ' + String(key));
    return impl[key];
  } });
}
module.exports = select(process.platform);
