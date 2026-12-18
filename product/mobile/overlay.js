#!/usr/bin/env node
'use strict';
// 安卓工程是每次构建时由 `cargo tauri android init` 现生成的（src-tauri/gen/android，不进仓库）。
// 这个脚本在生成之后把我们自己的几处改动补上：应用名、家里直连权限、签名。找不到要改的位置就直接失败，
// 免得 Tauri 升级后模板变了、我们的改动悄悄没生效。
//   node product/mobile/overlay.js            （在仓库任意位置跑都行）
// 签名从环境变量取：ANDROID_KEYSTORE（.jks 路径）、ANDROID_KEY_ALIAS、ANDROID_KEY_PASSWORD。
const fs = require('fs');
const path = require('path');

const GEN = path.join(__dirname, 'src-tauri', 'gen', 'android');
const APP_NAME = '回环';

function patch(rel, edits, root = GEN) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) throw Error('没有这个文件（先跑 cargo tauri android init）：' + rel);
  let text = fs.readFileSync(file, 'utf8');
  for (const [what, from, to] of edits) {
    if (typeof to === 'string' && text.includes(to)) continue; // 已经改过
    const next = text.replace(from, to);
    if (next === text) throw Error(rel + '：找不到要改的位置（' + what + '），模板可能变了');
    text = next;
  }
  fs.writeFileSync(file, text);
  console.log('已改', rel);
}

// 安卓 17 起，目标 SDK 37 的 App 还要声明本地网络权限。只在原生端核对过直连清单后才申请。
function directPermission(root) {
  const internet = '<uses-permission android:name="android.permission.INTERNET" />';
  patch('app/src/main/AndroidManifest.xml', [
    ['家里直连', internet, internet + '\n    <uses-permission android:name="android.permission.ACCESS_LOCAL_NETWORK" />'],
  ], root);
}
module.exports = { directPermission };
if (require.main !== module) return;
directPermission(GEN);

// 1. 应用名：工程名用英文（中文工程名在 Gradle / Xcode 里容易出问题），桌面图标下显示「回环」
patch('app/src/main/res/values/strings.xml', [
  ['应用名', /(<string name="app_name">)[^<]*(<\/string>)/, '$1' + APP_NAME + '$2'],
  ['窗口标题', /(<string name="main_activity_title">)[^<]*(<\/string>)/, '$1' + APP_NAME + '$2'],
]);

// 2. 签名：照 Tauri 官方文档的写法，密钥信息放 keystore.properties（不进仓库）
const { ANDROID_KEYSTORE: store, ANDROID_KEY_ALIAS: alias, ANDROID_KEY_PASSWORD: password } = process.env;
if (!store || !alias || !password) throw Error('缺签名环境变量 ANDROID_KEYSTORE / ANDROID_KEY_ALIAS / ANDROID_KEY_PASSWORD');
if (!fs.existsSync(store)) throw Error('签名文件不存在：' + store);
fs.writeFileSync(path.join(GEN, 'keystore.properties'),
  ['password=' + password, 'keyAlias=' + alias, 'storeFile=' + store.replace(/\\/g, '/'), ''].join('\n'), { mode: 0o600 });

const SIGNING = `    signingConfigs {
        create("release") {
            val keystorePropertiesFile = rootProject.file("keystore.properties")
            val keystoreProperties = Properties()
            keystoreProperties.load(FileInputStream(keystorePropertiesFile))
            keyAlias = keystoreProperties["keyAlias"] as String
            keyPassword = keystoreProperties["password"] as String
            storeFile = file(keystoreProperties["storeFile"] as String)
            storePassword = keystoreProperties["password"] as String
        }
    }
`;
patch('app/build.gradle.kts', [
  ['文件头的 import', /^(import java\.util\.Properties\r?\n)/m, '$1import java.io.FileInputStream\n'],
  ['buildTypes 之前', /^( {4}buildTypes \{\r?\n)/m, SIGNING + '$1'],
  ['release 构建类型', /(getByName\("release"\) \{\r?\n)/, '$1            signingConfig = signingConfigs.getByName("release")\n'],
  // 3. 正式包不做 R8 压缩 / 改名：扫码插件和 Tauri 的权限处理靠反射读注解和方法名，Tauri 自带的保留规则不全，
  //    压缩后一点「扫一扫」就报 getClass() on a null object reference（12-14 真机）。外壳代码很少，不压只大几 MB。
  ['release 关 R8', /(optimization \{\r?\n\s*enable = )true/, '$1false'],
]);
console.log('签名已配置（别名 ' + alias + '）');
