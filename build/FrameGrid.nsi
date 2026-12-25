; FrameGrid installer. It is also the updater: FrameGrid runs it silently to replace itself.
; Built by build/make-installer.mjs:
;   makensis -DSRC=<app folder> -DOUT=<setup.exe> -DVERSION=2.4.0 FrameGrid.nsi   (-DFAST=zlib: quick, bigger)
;
; FrameGrid is installed for the current user (%LOCALAPPDATA%\Programs\FrameGrid), because updates in
; Program Files would stop at a Windows permission prompt on every PC. Permission is asked once, at the
; first install, for the firewall rules and to remove a copy in Program Files (version 2.3 and older).
;
;   Setup.exe                     normal install
;   Setup.exe /S /UPDATE /D=dir   update the copy in dir and start it again (/SHOW: with its window)
;
; New files are unpacked next to the old ones and the two folders are swapped at the end, so a full disk
; or a power cut leaves a working FrameGrid.
Unicode true
ManifestDPIAware true

!ifndef VERSION
  !error "VERSION is missing"
!endif
!define APP "FrameGrid"
!define EXE "FrameGrid.exe"
!define UNINST "Uninstall FrameGrid.exe"
!define UKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FrameGrid"
!define AKEY "Software\FrameGrid"

Name "${APP} ${VERSION}"
Caption "Installing ${APP}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${APP}"
RequestExecutionLevel user
!ifdef FAST
  SetCompressor ${FAST}
!else
  SetCompressor /SOLID lzma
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
!include "FileFunc.nsh"

Page instfiles
UninstPage instfiles

Var IsUpdate ; "1": started by FrameGrid itself
Var ShowIt   ; "1": open the window after the update
Var Try

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "FrameGrid needs 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/ADMINSTEP=" $R1
  ${IfNot} ${Errors}
    Call AdminStep
    Quit
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/UPDATE" $R1
  ${IfNot} ${Errors}
    StrCpy $IsUpdate "1"
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/SHOW" $R1
  ${IfNot} ${Errors}
    StrCpy $ShowIt "1"
  ${EndIf}
  ClearErrors
FunctionEnd

; Runs with administrator rights. $R1: the folder FrameGrid was just installed in.
Function AdminStep
  ReadRegStr $0 HKLM "${UKEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} $0 != $R1
  ${AndIf} ${FileExists} "$0\${EXE}"
  ${AndIf} ${FileExists} "$0\${UNINST}"
    ExecWait '"$0\${UNINST}" /S _?=$0'
    Delete "$0\${UNINST}"
    RMDir "$0"
  ${EndIf}
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid discovery"'
  nsExec::Exec 'netsh advfirewall firewall add rule name="FrameGrid" dir=in action=allow program="$R1\${EXE}" enable=yes profile=any'
  nsExec::Exec 'netsh advfirewall firewall add rule name="FrameGrid discovery" dir=in action=allow protocol=UDP localport=47801 profile=any'
FunctionEnd

; Wait until FrameGrid.exe in the install folder is closed (a running program cannot be opened for writing).
Function WaitForExit
  StrCpy $Try 0
  ${Do}
    ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
      ${Break}
    ${EndIf}
    ClearErrors
    FileOpen $0 "$INSTDIR\${EXE}" a
    ${IfNot} ${Errors}
      FileClose $0
      ${Break}
    ${EndIf}
    ${If} $Try = 60 ; 30 seconds: it hangs
      nsExec::Exec 'taskkill /IM "${EXE}" /F'
    ${EndIf}
    IntOp $Try $Try + 1
    Sleep 500
  ${LoopUntil} $Try > 90
  ClearErrors
FunctionEnd

Function StartApp
  ${If} $IsUpdate == "1"
    ${If} $ShowIt == "1"
      Exec '"$INSTDIR\${EXE}"'
    ${Else}
      Exec '"$INSTDIR\${EXE}" --hidden'
    ${EndIf}
  ${ElseIfNot} ${Silent}
    ; through Explorer, so it never runs with administrator rights
    Exec '"$WINDIR\explorer.exe" "$INSTDIR\${EXE}"'
  ${EndIf}
FunctionEnd

; Something went wrong before the swap: the old version is untouched, start it again.
Function GiveUp
  SetOutPath "$TEMP"
  RMDir /r "$INSTDIR.new"
  ${If} ${FileExists} "$INSTDIR\${EXE}"
    Call StartApp
  ${EndIf}
  SetErrorLevel 3
FunctionEnd

Function .onInstFailed
  Call GiveUp
FunctionEnd

Section "FrameGrid"
  ; a power cut during an earlier swap
  ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
  ${AndIf} ${FileExists} "$INSTDIR.old\${EXE}"
    RMDir "$INSTDIR"
    Rename "$INSTDIR.old" "$INSTDIR"
  ${EndIf}

  ; 1. unpack next to the installed version
  DetailPrint "Unpacking"
  RMDir /r "$INSTDIR.new"
  ClearErrors
  SetOverwrite try
  SetOutPath "$INSTDIR.new"
  File /r "${SRC}\*.*"
  ${If} ${Errors}
  ${OrIfNot} ${FileExists} "$INSTDIR.new\${EXE}"
  ${OrIfNot} ${FileExists} "$INSTDIR.new\resources\app.asar"
    MessageBox MB_ICONSTOP "FrameGrid could not be unpacked. Is there 1 GB of free space on this drive?$\n$\nNothing was changed." /SD IDOK
    Abort
  ${EndIf}
  ; a copy that was never installed (portable) stays that way
  ${If} $IsUpdate != "1"
  ${OrIf} ${FileExists} "$INSTDIR\${UNINST}"
    WriteUninstaller "$INSTDIR.new\${UNINST}"
  ${EndIf}
  SetOutPath "$TEMP" ; or this program itself would hold the folder

  ; 2. swap
  DetailPrint "Closing FrameGrid"
  ${If} $IsUpdate != "1"
    nsExec::Exec 'taskkill /IM "${EXE}" /F'
  ${EndIf}
  Call WaitForExit
  ${If} ${FileExists} "$INSTDIR\*.*"
    RMDir /r "$INSTDIR.old"
    StrCpy $Try 0
    ${Do}
      ClearErrors
      Rename "$INSTDIR" "$INSTDIR.old"
      ${IfNot} ${Errors}
        ${Break}
      ${EndIf}
      IntOp $Try $Try + 1
      Sleep 500
    ${LoopUntil} $Try > 40
    ${If} ${Errors}
      MessageBox MB_ICONSTOP "The FrameGrid folder is in use:$\n$INSTDIR$\n$\nClose programs and Explorer windows that use it and try again. Nothing was changed." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  ClearErrors
  Rename "$INSTDIR.new" "$INSTDIR"
  ${If} ${Errors}
    Rename "$INSTDIR.old" "$INSTDIR"
    MessageBox MB_ICONSTOP "FrameGrid could not be updated. The old version is still there." /SD IDOK
    Abort
  ${EndIf}

  ; 3. files somebody else put in the folder move along
  FindFirst $0 $1 "$INSTDIR.old\*.*"
  ${DoWhile} $1 != ""
    ${If} $1 != "."
    ${AndIf} $1 != ".."
    ${AndIfNot} ${FileExists} "$INSTDIR\$1"
      Rename "$INSTDIR.old\$1" "$INSTDIR\$1"
    ${EndIf}
    FindNext $0 $1
  ${Loop}
  FindClose $0
  RMDir /r "$INSTDIR.old"
  ClearErrors

  ; 4. shortcuts, list of apps, firewall
  ${If} ${FileExists} "$INSTDIR\${UNINST}"
    WriteRegStr HKCU "${UKEY}" "DisplayName" "${APP}"
    WriteRegStr HKCU "${UKEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${UKEY}" "Publisher" "${APP}"
    WriteRegStr HKCU "${UKEY}" "DisplayIcon" "$INSTDIR\${EXE}"
    WriteRegStr HKCU "${UKEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UKEY}" "UninstallString" '"$INSTDIR\${UNINST}"'
    WriteRegStr HKCU "${UKEY}" "QuietUninstallString" '"$INSTDIR\${UNINST}" /S'
    WriteRegDWORD HKCU "${UKEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UKEY}" "NoRepair" 1
    WriteRegDWORD HKCU "${UKEY}" "EstimatedSize" 460000
  ${EndIf}
  ${If} $IsUpdate != "1"
    ReadRegStr $1 HKCU "${AKEY}" "FirewallFor"
    ReadRegStr $2 HKLM "${UKEY}" "InstallLocation"
    ${IfNot} ${Silent}
      ${If} $1 != $INSTDIR
      ${OrIf} $2 != ""
        DetailPrint "Allowing FrameGrid through Windows Firewall"
        ClearErrors
        ExecShellWait "runas" "$EXEPATH" '/ADMINSTEP=$INSTDIR' SW_HIDE
        ${IfNot} ${Errors}
          WriteRegStr HKCU "${AKEY}" "FirewallFor" "$INSTDIR"
        ${EndIf}
        ClearErrors
      ${EndIf}
    ${EndIf}
    ; after the step above: removing an old copy also removes the shortcuts it made
    CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
    CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\${EXE}" 0
  ${EndIf}
  Call StartApp
SectionEnd

Function un.onInit
  SetRegView 64
FunctionEnd

!macro UNCONTEXT EXT
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid"
!macroend

Section "Uninstall"
  ${IfNot} ${FileExists} "$INSTDIR\${EXE}"
    Abort
  ${EndIf}
  nsExec::Exec 'taskkill /IM "${EXE}" /F'
  Sleep 1000
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}.lnk"
  !insertmacro UNCONTEXT ".aep"
  !insertmacro UNCONTEXT ".blend"
  !insertmacro UNCONTEXT ".max"
  !insertmacro UNCONTEXT ".uproject"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.framegrid.renderfarm"
  DeleteRegKey HKCU "${UKEY}"
  DeleteRegKey HKCU "${AKEY}"
  RMDir /r "$INSTDIR"
SectionEnd
