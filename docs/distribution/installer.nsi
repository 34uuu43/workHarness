; workHarness 安装器（当前用户级，不需要管理员）。
; 由 scripts/package.mjs 在 out/ 目录里调用，`app/` 与 `data/` 已经在旁边。
Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"

!define APPNAME "workHarness"
!define VERSION "__VERSION__"

Name "${APPNAME} ${VERSION}"
OutFile "workHarness-${VERSION}-win32-x64-setup.exe"
InstallDir "$LOCALAPPDATA\workHarness"
InstallDirRegKey HKCU "Software\workHarness" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show
BrandingText "${APPNAME} ${VERSION}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN_TEXT "跑一次 harness doctor 自检"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION LaunchDoctor
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Function LaunchDoctor
  ExecShell "open" "cmd.exe" "/c $\"$INSTDIR\app\bin\harness.cmd$\" doctor & pause"
FunctionEnd

Function .onInit
  ; 已经装过就按旧路径覆盖，别让用户装出两份。
  ReadRegStr $0 HKCU "Software\workHarness" "InstallDir"
  ${If} $0 != ""
    StrCpy $INSTDIR $0
  ${EndIf}
FunctionEnd

Section "安装" Install
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "app"

  CreateDirectory "$INSTDIR\data"
  CreateDirectory "$INSTDIR\data\runs"
  CreateDirectory "$INSTDIR\data\cas"
  CreateDirectory "$INSTDIR\data\graphs"
  CreateDirectory "$INSTDIR\data\providers"
  CreateDirectory "$INSTDIR\data\logs"

  WriteRegStr HKCU "Software\workHarness" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\workHarness" "Version" "${VERSION}"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  CreateDirectory "$SMPROGRAMS\workHarness"
  CreateShortCut "$SMPROGRAMS\workHarness\workHarness doctor.lnk" "$INSTDIR\app\bin\harness.cmd" "doctor"
  CreateShortCut "$SMPROGRAMS\workHarness\卸载 workHarness.lnk" "$INSTDIR\uninstall.exe"

  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\app\bin\path-user.ps1" -Dir "$INSTDIR\app\bin"'
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ; 先撤 PATH，再删脚本。卸载器本身在 $INSTDIR 里，先把自己要用的脚本挪到 TEMP。
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\app\bin\path-user.ps1" -Dir "$INSTDIR\app\bin" -Remove'
  CopyFiles "$INSTDIR\app\bin\uninstall-app.ps1" "$TEMP\wh-uninstall.ps1"

  Delete "$SMPROGRAMS\workHarness\*.lnk"
  RMDir "$SMPROGRAMS\workHarness"
  DeleteRegKey HKCU "Software\workHarness"

  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$TEMP\wh-uninstall.ps1" -Dir "$INSTDIR\app"'
  Delete "$TEMP\wh-uninstall.ps1"
  RMDir /r "$INSTDIR\app"
  IfFileExists "$INSTDIR\app\runtime\node.exe" 0 appGone
  Delete /REBOOTOK "$INSTDIR\app\runtime\node.exe"
  appGone:

  Delete "$INSTDIR\uninstall.exe"

  IfFileExists "$INSTDIR\data" 0 noData
  MessageBox MB_YESNO|MB_ICONQUESTION "保留 data 目录（运行记录与自建图）？" /SD IDYES IDYES keepData
  RMDir /r "$INSTDIR\data"
  RMDir "$INSTDIR"
  Goto done
  keepData:
  RMDir "$INSTDIR"
  Goto done
  noData:
  RMDir "$INSTDIR"
  done:
SectionEnd
