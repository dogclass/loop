# 从源码构建和运行（Windows）

回环的程序本体是零依赖的 Node.js 代码（`local/`、`remote/`），不用 `npm install`。只有打安装包时才需要 Rust 和 NSIS。

## 1. 准备

**运行和开发**（只想从源码跑起来，装这些就够）：

| 软件 | 版本 | 说明 |
|---|---|---|
| Windows | 10 / 11，64 位 | 目前只支持 Windows。 |
| [Node.js](https://nodejs.org/) | **22.12 或更新**（22.x LTS 即可） | 读 OpenCode 凭据要用只读打开的 `node:sqlite`，22.12 以前的版本不行。启动时出现 `SQLite is an experimental feature` 警告是正常的。 |
| [Git for Windows](https://git-scm.com/download/win) | 任意较新版本 | 改动记录、副本、恢复都靠它，测试里也会用到。 |
| Microsoft Edge 或 Chrome | — | 没编原生窗口时，用它开应用窗口。Windows 10 / 11 自带 Edge。 |

**打安装包**（另外需要）：

| 软件 | 说明 |
|---|---|
| [Rust](https://rustup.rs/)（stable，`x86_64-pc-windows-msvc`） | 编启动器 `product/launcher` 和程序窗口 `product/window`。MSVC 工具链要先装 Visual Studio Build Tools 的「使用 C++ 的桌面开发」。 |
| [NSIS 3](https://nsis.sourceforge.io/) | 打安装包。打包脚本按顺序找：环境变量 `MAKENSIS` → `%LOCALAPPDATA%\tauri\NSIS\makensis.exe`（装过 Tauri 打包工具时会有）→ `C:\Program Files (x86)\NSIS\makensis.exe`。只用了 NSIS 自带插件。 |

桌面版**不需要 Tauri**。只有手机 App（`product/mobile/`）用 Tauri 2，做法见 `product/mobile/README.md`。

## 2. 取代码

```powershell
git clone <本仓库地址> loop
cd loop
```

不用 `npm install`：根目录 `package.json` 只有测试命令，没有依赖。

## 3. 开发模式：从源码跑起来

```powershell
# 用单独的数据目录，不碰已安装回环的数据（推荐）
$env:VPSC_DATA = "$env:TEMP\loop-dev"
node local/server.js --loop --open
```

- `--loop`：以回环版启动（控制面在本机）。
- `--open`：起来后打开程序窗口。关掉窗口，程序随之退出；在终端里按 Ctrl+C 也能退出。
- 不带 `--open` 只起后台。页面要用启动链接打开，直接访问 `http://127.0.0.1:3920/` 的接口会回 401。这时再运行一次带 `--open` 的命令，它会通知已经在跑的实例开窗口。
- 窗口：编过 `product/window`（`cd product/window; cargo build --release`）就用原生 WebView2 窗口，否则退回 Edge / Chrome 的应用窗口，功能一样。

**数据目录和端口**：

- 不设 `VPSC_DATA` 时，数据放在 `%APPDATA%\VPSCLoop`，**和安装版回环是同一个目录**。所以开发时建议像上面那样设一个单独的目录。
- 默认界面端口 `3920`、本机控制面端口 `37690`，也和安装版相同。安装版正在运行时，先退出它，或在数据目录里放一份 `config.json` 换端口：

  ```json
  { "uiPort": 3941, "local": { "agent": 37791 } }
  ```

  端口冲突时，终端会提示「端口 … 被别的程序占用」。

## 4. 跑测试

```powershell
npm test                                  # 守卫规则 + 全部单元测试
node tools/guard.js                       # 只跑守卫规则
node --test remote/test/abort-timeout.test.js  # 只跑一个文件（换成你改到的测试）
```

- Windows 上全量测试比 Linux 慢很多（几十分钟），平时只跑改到的文件，提交前再跑全量。
- 设了 `VPSC_TEST_TMP=<目录>` 时，测试的临时文件放到那里。把这个目录加进杀毒软件的排除项，能快很多。

## 5. 打安装包

```powershell
node tools/build-product.js --edition loop
```

产物：

- `dist\回环-安装包-<版本>.exe`：安装包。装在当前用户下（`%LOCALAPPDATA%\Programs\回环`），不要管理员。
- `dist\update-loop\`：在线更新用的 `latest.json`（带签名）、安装包和程序包，整个目录传到你的更新源。

脚本依次做：拷 `local/`、`remote/`（不含测试）→ 内置 Node（就是运行脚本的这个 `node.exe`，或设 `NODE_EXE`）→ `cargo build` 启动器 → `cargo build --offline` 程序窗口 → 签名（可选）→ NSIS。版本号读仓库根的 `VERSION`；更新说明写在 `product/notes/loop/<版本>.txt`。

**第一次打包前**：

1. **先下载 Rust 依赖**。程序窗口用 `--offline` 编，第一次要联网取一次：

   ```powershell
   cd product/window; cargo fetch; cd ../..
   ```

2. **换成你自己的更新签名钥匙**。`product/update-pubkey.pem` 是官方的更新公钥，对应的私钥不公开。打包脚本发现有公钥、找不到私钥时会停下。自己打包时：

   ```powershell
   Remove-Item product/update-pubkey.pem
   $env:VPSC_SIGN_KEY = "$HOME\.loop-release\update_ed25519.pem"   # 不设时默认 ~/.vpsc-release/update_ed25519.pem
   ```

   下次打包会在 `VPSC_SIGN_KEY` 生成一对新钥匙，并写回 `product/update-pubkey.pem`。**备份这把私钥**：丢了以后，装了你这个版本的人收不到你后面发的更新。

3. **换掉更新源**。`product/update.json` 的 `loopFeed` 是官方更新源。改成你自己的地址；不想检查更新就留空：

   ```json
   { "feed": "", "loopFeed": "" }
   ```

   打包时也可以用环境变量 `VPSC_UPDATE_FEED` 临时指定。

**其他**：

- `node tools/build-product.js --edition loop --stage-only`：只拼出 `dist\loop-stage\app`，不编 Rust、不打包、不要签名钥匙，适合快速检查拷了哪些文件。
- 打包会把 `product/launcher`、`product/window` 两处 `Cargo.toml` 的 `version`（连带各自的 `Cargo.lock`）改成 `VERSION` 里的版本，不发版时别提交这些改动。
- 代码签名（可选）：设 `VPSC_SIGN_PFX` + `VPSC_SIGN_PASS`，或 `VPSC_SIGN_THUMB`（证书在「当前用户\个人」里），会用 Windows SDK 的 `signtool` 签启动器、程序窗口、安装包和卸载程序。没签名的安装包第一次运行会被 SmartScreen 拦一下。
- 发布衍生版：「回环」名称和图标不随 Apache-2.0 授出（见 [NOTICE](NOTICE)）。请换掉 `product/loop.ico`，并改 `remote/features.js` 里的 `loopBrand`（名称、数据目录名、进程名）。手机接力默认连官方云端，云端地址可以在「设置 → 高级 → 云端账号」里改。
