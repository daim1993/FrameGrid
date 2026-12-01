; FrameGrid installer additions:
;  - opens Windows Firewall for FrameGrid so PCs find each other without any setup
;  - adds "Render with FrameGrid" to the Explorer right-click menu of .aep .blend .max .uproject files

!macro FG_ADD_CONTEXT EXT
  WriteRegStr HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid" "" "Render with FrameGrid"
  WriteRegStr HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro FG_DEL_CONTEXT EXT
  DeleteRegKey HKLM "Software\Classes\SystemFileAssociations\${EXT}\shell\FrameGrid"
!macroend

!macro customInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid discovery"'
  nsExec::Exec 'netsh advfirewall firewall add rule name="FrameGrid" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" enable=yes profile=any'
  nsExec::Exec 'netsh advfirewall firewall add rule name="FrameGrid discovery" dir=in action=allow protocol=UDP localport=47801 profile=any'
  !insertmacro FG_ADD_CONTEXT ".aep"
  !insertmacro FG_ADD_CONTEXT ".blend"
  !insertmacro FG_ADD_CONTEXT ".max"
  !insertmacro FG_ADD_CONTEXT ".uproject"
!macroend

!macro customUnInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid"'
  nsExec::Exec 'netsh advfirewall firewall delete rule name="FrameGrid discovery"'
  !insertmacro FG_DEL_CONTEXT ".aep"
  !insertmacro FG_DEL_CONTEXT ".blend"
  !insertmacro FG_DEL_CONTEXT ".max"
  !insertmacro FG_DEL_CONTEXT ".uproject"
!macroend
