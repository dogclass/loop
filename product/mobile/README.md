# 回环手机版外壳（安卓先做）

手机 App 只是**同一套界面外面的薄壳**：界面由电脑经加密通道发过来，能不能做某件事也只由电脑判断。外壳补的是网页做不好的几样：扫码、密钥放系统安全存储、常驻通知栏的「正在值守」、不受微信内置浏览器限制。

## 目录

| 路径 | 是什么 |
| --- | --- |
| `src-tauri/` | Tauri 2 移动版工程（Rust 入口、配置、给界面开放的本机能力清单） |
| `shell/` | 手机页外壳 `m.*` / `sw.js` / `m-icons/`：网页版（云端 `/m`）和 App 共用这一份 |
| `web/app.js` | App 专用的一小段：用 App 自带的扫码配对（只认打包时写死的云端）、收走提醒令牌入口。界面本身不在这里 |
| `web/boot.js` | 启动页脚本（跟着安装包走，在线更新换不掉）：挑用哪包界面、装界面、后台查在线更新、新安装包的下载提示 |
| `build-web.js` | 生成 `dist/`（不进仓库）：启动页（`index.html` + `app-boot.js` 写死云端地址和版本 + `boot.js`）和随包的一包界面 `dist/shell/`（手机壳 `product/mobile/shell/m.*` 原样拷，只改两处：网页推送换成 `app.js`、配对页加「扫一扫」；外加 `manifest.json`）；另写 `tauri.build.json`（版本号 + 换好云端的 CSP，构建时 `--config` 合进去，不进仓库） |
| `icon.png` | App 图标，`node tools/make-icon.js --mobile` 从 `local/public/icon.svg` 生成 |
| `overlay.js` | 安卓工程生成后补上我们的改动（应用名、签名）；找不到要改的位置就失败 |

`src-tauri/gen/`（安卓 / iOS 工程）和 `src-tauri/icons/` 是构建时现生成的，不进仓库。

## 怎么构建

本机不用装 JDK 和 Android SDK，全部在 GitHub 云端构建：[.github/workflows/mobile.yml](../../.github/workflows/mobile.yml)。改了 `product/mobile/` 下的文件推上去就会跑，也可以在 Actions 页手动点。产物在那次运行的「loop-android」里：APK + `SHA256SUMS`。

- **安卓**：`build-web.js` → `cargo tauri android init` → `overlay.js` → `cargo tauri android build --apk`，64 位和 32 位 ARM 合在一个包里。
- **iOS**：只在云端 macOS 上编模拟器版，证明工程是通的。macOS 是云端最贵的一档，所以不随推送跑，只在 Actions 页手动点并勾上 ios 时编（发版前勾一次；命令行：`gh workflow run mobile.yml --ref <分支> -f ios=true`）。真机、推送、上架都要苹果开发者账号，等 M3。
- 对外版本号取仓库根目录的 `VERSION`；`Cargo.toml` 里的版本不用跟着改。Tauri 和命令行工具的版本都钉死，要升级就同时改 `Cargo.toml`、`Cargo.lock` 和流水线里的 `TAURI_CLI_VERSION`。

**换云端地址**（自己部署了云端）：构建时设环境变量 `VPSC_CLOUD_BASE`（和电脑端回环换云端是同一个变量），或 `node build-web.js --base https://你的域名`；不配就用官方地址（默认值只写在 `remote/cloud-account.js` 的 `OFFICIAL_BASE`）。`build-web.js` 会把它写进 `app-boot.js`，并在 `tauri.build.json` 里把 `tauri.conf.json` CSP 的 `https://loop.dogclass.cn/v1/relay/` 换成你的地址；流水线构建时用 `--config ../tauri.build.json` 合进去（`tauri.conf.json` 本身保持官方默认值）。

手机壳和网页版是同一份代码：App 的页面在 `http://tauri.localhost`（iOS 是 `tauri://localhost`）上，云端只给这几个来源、只在手机一侧的 `/v1/relay/claim|feed|send` 放行跨域。官方云端的代码不在本仓库里；换成自己的中转时，它要对这几个来源放行同样的跨域。

## 发版与签名

官方 App 的在线更新和安卓正式签名由维护者按内部流程发布。自己构建时没配签名 Secrets，流水线会用临时钥匙签（产物名带 `testkey`），只适合自己试装。
