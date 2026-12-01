; FrameGrid one-click installer (used when building on Linux/macOS; Windows builds use electron-builder's NSIS with installer.nsh).
; makensis -DSRC=<win-unpacked dir> -DOUT=<setup.exe> -DVERSION=2.0.0 FrameGrid.nsi
; add -DFAST=zlib for a quick build (bigger file) instead of solid LZMA
Unicode true
ManifestDPIAware true

!ifndef VERSION
  !define VERSION "2.0.0"
!endif
!define APP "FrameGrid"
!define EXE "FrameGrid.exe"
!define UNINST "Uninstall FrameGrid.exe"
!define UKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FrameGrid"

Name "${APP} ${VERSION}"
Caption "Installing ${APP}"
OutFile "${OUT}"
InstallDir "$PROGRAMFILES64\${APP}"
RequestExecutionLevel admin
!ifdef FAST
  SetCompressor ${FAST}
!else
  SetCompressor /SOLID lzma
!endif
!ifndef FAST
  SetCompressorDictSize 64
!endif
Icon "icon.ico"
UninstallIcon "icon.ico"
BrandingText "${APP} ${VERSION}"
ShowInstDetails nevershow
ShowUninstDetails nevershow
AutoCloseWindow true
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "FileDescription" "${APP} render farm installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "${APP}"

!include "x64.nsh"
!include "LogicLib.nsh"

Page instfiles
UninstPage instfiles

!macro CONTEXT EXT
  WriteRegStr HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid" "" "Render with FrameGrid"
  WriteRegStr HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid" "Icon" "$INSTDIR\${EXE},0"
  WriteRegStr HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid\command" "" '"$INSTDIR\${EXE}" "%1"'
!macroend
!macro UNCONTEXT EXT
  DeleteRegKey HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid"
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "FrameGrid needs 64-bit Windows."
    Abort
  ${EndIf}
  SetRegView 64
FunctionEnd

Section "FrameGrid"
  DetailPrint "Closing FrameGrid if it is running"
  nsExec::Exec 'taskkill /IM "${EXE}" /F'
  Sleep 1000
  SetOutPath "$INSTDIR"
  File /r "${SRC}\*.*"
  WriteUninstaller "$INSTDIR\${UNINST}"

  SetShellVarContext all
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0

  DetailPrint "Allowing FrameGrid through Windows Firewall"
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid discovery"'
  nsExec::Exec 'netsh advfirewall firewall add rule name="FrameGrid" dir=in action=allow program="$INSTDIR\${EXE}" enable=yes profile=any'
  nsExec::Exec 'netsh advfirewall firewall add rule name="FrameGrid discovery" dir=in action=allow protocol=UDP localport=47801 profile=any'

  !insertmacro CONTEXT ".aep"
  !insertmacro CONTEXT ".blend"
  !insertmacro CONTEXT ".max"
  !insertmacro CONTEXT ".uproject"

  WriteRegStr HKLM "${UKEY}" "DisplayName" "${APP}"
  WriteRegStr HKLM "${UKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UKEY}" "Publisher" "${APP}"
  WriteRegStr HKLM "${UKEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKLM "${UKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UKEY}" "UninstallString" '"$INSTDIR\${UNINST}"'
  WriteRegStr HKLM "${UKEY}" "QuietUninstallString" '"$INSTDIR\${UNINST}" /S'
  WriteRegDWORD HKLM "${UKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UKEY}" "NoRepair" 1
  WriteRegDWORD HKLM "${UKEY}" "EstimatedSize" 460000

  ; start FrameGrid as the normal (not elevated) user
  ${IfNot} ${Silent}
    Exec '"$WINDIR\explorer.exe" "$INSTDIR\${EXE}"'
  ${EndIf}
SectionEnd

Function un.onInit
  SetRegView 64
FunctionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /IM "${EXE}" /F'
  Sleep 1000
  SetShellVarContext all
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}.lnk"
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid discovery"'
  !insertmacro UNCONTEXT ".aep"
  !insertmacro UNCONTEXT ".blend"
  !insertmacro UNCONTEXT ".max"
  !insertmacro UNCONTEXT ".uproject"
  DeleteRegKey HKLM "${UKEY}"
  RMDir /r "$INSTDIR"
SectionEnd
