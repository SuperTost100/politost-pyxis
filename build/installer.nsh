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

; The study data is in %APPDATA%\politost-pyxis, and removing the app leaves it there. A person who uninstalls Pyxis is asked
; whether it goes too, with "No" on Enter. An update runs this uninstaller with /S and --updated: it never asks and always
; keeps the data, and so does any other silent run. electron-builder has already made this run silent when the macro
; starts, so the command line is what tells the two apart.
!macro customUnInit
  Var /GLOBAL pyxisDeleteData
  StrCpy $pyxisDeleteData "no"
  ; A folder that is a link to another one: rd would remove the link and leave the data on its other side.
  StrCpy $R2 0
  ${if} ${FileExists} "$APPDATA\politost-pyxis\workspace\pyxis.db"
    System::Call 'kernel32::GetFileAttributes(t "$APPDATA\politost-pyxis") i .R2'
    System::Call 'kernel32::GetFileAttributes(t "$APPDATA\politost-pyxis\workspace") i .R3'
    IntOp $R2 $R2 | $R3
    IntOp $R2 $R2 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
  ${endif}
  ; The folder Pyxis opens is written in config.json, on the second of its three lines (saveWorkspacePath). After a move an
  ; old database can be left here, and the folder in use can even be inside this one. The data counts as the one in use
  ; only when that line ends with the default folder. One that can't be read gives no question.
  StrCpy $R4 ""
  ClearErrors
  FileOpen $R3 "$APPDATA\politost-pyxis\config.json" r
  ${ifNot} ${Errors}
    FileRead $R3 $R4
    FileRead $R3 $R4
    FileClose $R3
    StrCpy $R4 $R4 "" -29
  ${endif}
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/S" $R1
  ${if} ${Errors}
  ${andIfNot} ${isUpdated}
  ; Data kept in another folder, moved there from Settings or through a link, is the student's own: it is left alone.
  ${andIf} ${FileExists} "$APPDATA\politost-pyxis\workspace\pyxis.db"
  ${andIf} $R2 = 0
  ${andIf} $R4 == '\\politost-pyxis\\workspace"$\n'
    ${if} $LANGUAGE == 1040
      StrCpy $R1 "Vuoi eliminare anche i tuoi dati di studio?$\r$\n$\r$\nEsami, fonti, flashcard e chat sono in questo computer, nella cartella $APPDATA\politost-pyxis. Se li tieni, li ritrovi quando reinstalli Pyxis.$\r$\n$\r$\nLe copie di sicurezza, se le hai attivate, restano nella loro cartella (di solito Documenti\Pyxis backups).$\r$\n$\r$\nSì: elimina i dati. No: tienili."
    ${else}
      StrCpy $R1 "Do you want to delete your study data too?$\r$\n$\r$\nExams, sources, flashcards and chats are on this computer, in the folder $APPDATA\politost-pyxis. If you keep them, you find them again when you reinstall Pyxis.$\r$\n$\r$\nBackups, if you turned them on, stay in their folder (usually Documents\Pyxis backups).$\r$\n$\r$\nYes: delete the data. No: keep it."
    ${endif}
    ${if} ${Cmd} `MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$R1" IDYES`
      StrCpy $pyxisDeleteData "yes"
    ${endif}
  ${endif}
!macroend

!macro customUnInstall
  !insertmacro pyxisRemoveInstallerCopy
  ${if} $pyxisDeleteData == "yes"
    ; Not RMDir /r, which goes through a linked folder and deletes the files on its other side. rd removes only the link.
    ; The path goes through a variable: written in the command, a % in it would be read as one. /v:off does the same for "!".
    System::Call 'kernel32::SetEnvironmentVariable(t "PYXIS_DATA", t "$APPDATA\politost-pyxis")'
    nsExec::Exec '"$SYSDIR\cmd.exe" /d /v:off /c rd /s /q "%PYXIS_DATA%"'
    Pop $R0
    ${if} ${FileExists} "$APPDATA\politost-pyxis\*.*"
      ${if} $LANGUAGE == 1040
        MessageBox MB_OK|MB_ICONEXCLAMATION "Alcuni dati di studio sono ancora in $APPDATA\politost-pyxis, perché un altro programma li sta usando. Puoi eliminare tu la cartella."
      ${else}
        MessageBox MB_OK|MB_ICONEXCLAMATION "Some study data is still in $APPDATA\politost-pyxis, because another program is using it. You can delete the folder yourself."
      ${endif}
    ${endif}
  ${endif}
!macroend
