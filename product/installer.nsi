; ============================================================================
; VPS 控制台发行版安装包（NSIS，由 tools/build-product.js 调用，不要直接编译）
;   装到 %LOCALAPPDATA%\Programs\VPSConsole（当前用户，不要管理员权限）
;   本机数据（服务器列表、登录密钥）在 %APPDATA%\VPSConsole，升级不动，卸载时询问
; ============================================================================
Unicode true
ManifestDPIAware true
SetCompressor /SOLID lzma
RequestExecutionLevel user

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APPNAME
  !define APPNAME "VPS 控制台"
  !define APPDIR "VPSConsole"
  !define DATAFOLDER "VPSConsole"
  !define NODEEXE "vpsc-node.exe"
  !define UIEXE "vpsc-ui.exe"
!endif
!define UNINST "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APPDIR}"
!ifndef VERSION
  !error "要用 tools/build-product.js 打包"
!endif

; 代码签名（tools/build-product.js 配了证书才会定义 SIGNCMD）：安装包和卸载程序生成后各签一次
!ifdef SIGNCMD
  !finalize '"${SIGNCMD}" "%1"' = 0
  !uninstfinalize '"${SIGNCMD}" "%1"' = 0
!endif

Name "${APPNAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\${APPDIR}"
InstallDirRegKey HKCU "Software\${APPDIR}" "InstallDir"
BrandingText "${APPNAME} ${VERSION}"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${APPNAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APPNAME} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${VERSION}"

!define MUI_ICON "${STAGE}\app.ico"
!define MUI_UNICON "${STAGE}\app.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 ${APPNAME} ${VERSION}"
!ifdef LOOP_EDITION
!define MUI_WELCOMEPAGE_TEXT "在这台电脑上打开看板和工作流。"
!else
!define MUI_WELCOMEPAGE_TEXT "把一台 Linux 服务器（Debian / Ubuntu）变成你的云端工作站：远程桌面、网页终端、Claude / Codex 工作台。$\r$\n$\r$\n打开后用服务器 IP、用户名和密码登录，按向导一步步自动搭好。$\r$\n$\r$\n本程序只通过 SSH 连接服务器，不需要管理员权限安装。"
!endif
!define MUI_FINISHPAGE_RUN "$INSTDIR\vps-console.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即打开 ${APPNAME}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

; 只结束发行版自己的 Node 和它开的 ssh（/T 整个进程树；个人版和其它程序用的 node.exe 不受影响）
!macro StopApp
  nsExec::Exec 'taskkill /F /T /IM ${NODEEXE}'
  Pop $0
  ; 程序窗口（vpsc-ui.exe，个人版的叫 vpsc-window.exe，不受影响）
  nsExec::Exec 'taskkill /F /IM ${UIEXE}'
  Pop $0
  Sleep 600
!macroend

Section "Install"
  !insertmacro StopApp
  SetOutPath "$INSTDIR"
  ; 在线更新（只换程序文件）和上次没装完留下的目录
  RMDir /r "$INSTDIR\app.new"
  RMDir /r "$INSTDIR\app.old"
  RMDir /r "$INSTDIR\app.bad"
  RMDir /r "$INSTDIR\app.inst"
  RMDir /r "$INSTDIR\runtime.inst"
  RMDir /r "$INSTDIR\app.prev"
  RMDir /r "$INSTDIR\runtime.prev"
  ; 升级不再「先删旧的再解新的」：先把新程序完整解到 .inst 暂存目录、核对齐了，再用改名一次换上；
  ; 中途被杀或文件被占，旧版原样留着，不会留下新旧混着的半套程序（台账 #16）
  SetOutPath "$INSTDIR\app.inst"
  File /r "${STAGE}\app\*"
  SetOutPath "$INSTDIR\runtime.inst"
  File /r "${STAGE}\runtime\*"
  SetOutPath "$INSTDIR" ; 改名前离开暂存目录（当前目录被占着改不了名）
  IfFileExists "$INSTDIR\app.inst\VERSION" 0 bad_stage
  IfFileExists "$INSTDIR\app.inst\local\server.js" 0 bad_stage
  IfFileExists "$INSTDIR\runtime.inst\${NODEEXE}" 0 bad_stage
  ; 换上：旧的先改名留着，新的就位；任一步失败就把旧的换回来
  ClearErrors
  IfFileExists "$INSTDIR\app\*.*" 0 +2
    Rename "$INSTDIR\app" "$INSTDIR\app.prev"
  IfErrors bad_swap
  IfFileExists "$INSTDIR\runtime\*.*" 0 +2
    Rename "$INSTDIR\runtime" "$INSTDIR\runtime.prev"
  IfErrors bad_swap
  Rename "$INSTDIR\app.inst" "$INSTDIR\app"
  IfErrors bad_swap
  Rename "$INSTDIR\runtime.inst" "$INSTDIR\runtime"
  IfErrors bad_swap
  RMDir /r "$INSTDIR\app.prev"
  RMDir /r "$INSTDIR\runtime.prev"
  ; 顶层文件（启动器、窗口程序、图标）
  File /r /x app /x runtime "${STAGE}\*"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  Goto installed

  bad_swap:
    ; 换到一半：没就位的新目录删掉，旧的改回原名
    IfFileExists "$INSTDIR\app.prev\*.*" 0 +3
      RMDir /r "$INSTDIR\app"
      Rename "$INSTDIR\app.prev" "$INSTDIR\app"
    IfFileExists "$INSTDIR\runtime.prev\*.*" 0 +3
      RMDir /r "$INSTDIR\runtime"
      Rename "$INSTDIR\runtime.prev" "$INSTDIR\runtime"
  bad_stage:
    RMDir /r "$INSTDIR\app.inst"
    RMDir /r "$INSTDIR\runtime.inst"
    ; 在线更新（/RELAUNCH）时旧程序已被关掉：没装上也把旧版本重新打开
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "/RELAUNCH" $R1
    IfErrors +2
      Exec '"$INSTDIR\vps-console.exe"'
    MessageBox MB_ICONSTOP "${APPNAME} 没装上：程序文件被占用或解压不完整，旧版本原样保留。关掉 ${APPNAME} 后重新运行安装包。" /SD IDOK
    Abort "没装上，旧版本原样保留"

  installed:

  CreateShortCut "$SMPROGRAMS\${APPNAME}.lnk" "$INSTDIR\vps-console.exe" "" "$INSTDIR\app.ico" 0
  CreateShortCut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\vps-console.exe" "" "$INSTDIR\app.ico" 0

  WriteRegStr HKCU "Software\${APPDIR}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINST}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${UNINST}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST}" "DisplayIcon" "$INSTDIR\app.ico"
  WriteRegStr HKCU "${UNINST}" "Publisher" "${APPNAME}"
  WriteRegStr HKCU "${UNINST}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINST}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST}" "EstimatedSize" "$0"
SectionEnd

; 在线更新时程序会带 /S /RELAUNCH 运行安装包：装完自动把程序再打开（更新前窗口已关，这里重新开窗口）
Function .onInstSuccess
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/RELAUNCH" $R1
  IfErrors +2
    Exec '"$INSTDIR\vps-console.exe"'
FunctionEnd

Section "Uninstall"
  !insertmacro StopApp
  Delete "$SMPROGRAMS\${APPNAME}.lnk"
  Delete "$DESKTOP\${APPNAME}.lnk"
  ; 只删自己装的东西，不对安装目录整个递归删除（防止用户把它装进了别的目录）
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\app.new"
  RMDir /r "$INSTDIR\app.old"
  RMDir /r "$INSTDIR\app.bad"
  RMDir /r "$INSTDIR\app.inst"
  RMDir /r "$INSTDIR\runtime.inst"
  RMDir /r "$INSTDIR\app.prev"
  RMDir /r "$INSTDIR\runtime.prev"
  Delete "$INSTDIR\update.log"
  Delete "$INSTDIR\update-failed.json"
  Delete "$INSTDIR\${UIEXE}"
  Delete "$INSTDIR\vps-console.exe"
  Delete "$INSTDIR\app.ico"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINST}"
  DeleteRegKey HKCU "Software\${APPDIR}"
!ifdef LOOP_EDITION
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除本机数据？$\r$\n（看板、工作流记录、账本和日志，在 $APPDATA\${DATAFOLDER}；各 AI 账号的登录在你的用户目录里，不会删）$\r$\n$\r$\n不确定就选「否」。" /SD IDNO IDNO keep
!else
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除本机数据？$\r$\n（已保存的服务器列表、登录密钥、日志，在 $APPDATA\${DATAFOLDER}）$\r$\n$\r$\n如果服务器已关闭密码登录，删掉密钥后就只能去服务商面板救援。不确定就选「否」。" /SD IDNO IDNO keep
!endif
    RMDir /r "$APPDATA\${DATAFOLDER}"
  keep:
SectionEnd
