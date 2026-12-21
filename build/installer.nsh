; electron-builder's installer copies itself to %LOCALAPPDATA%\politost-pyxis-updater\installer.exe (APP_INSTALLER_STORE_FILE)
; for electron-updater's differential updates, and its uninstaller leaves the copy behind. Pyxis never reads it: its own
; updater downloads the whole installer into the app's user data (src/main/update-install.ts). So the installer removes
; the copy as soon as it has made it, and the uninstaller removes one that an older installer left.
!macro pyxisRemoveInstallerCopy
  !ifdef APP_INSTALLER_STORE_FILE
    ; electron-builder writes the copy under the current user's local app data, even when it installs for all users.
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endif}
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    ; Removed only when empty, so nothing else in the folder is touched.
    RMDir "$LOCALAPPDATA\politost-pyxis-updater"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
  !endif
!macroend

!macro customInstall
  !insertmacro pyxisRemoveInstallerCopy
!macroend

!macro customUnInstall
  !insertmacro pyxisRemoveInstallerCopy
!macroend
