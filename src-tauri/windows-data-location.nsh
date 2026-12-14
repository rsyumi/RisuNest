; The data location page and link step shared by the RisuNest and RisuNest Sync installers.
;
; The product hook file defines, before the template includes this file:
;   DATA_LOCATION_LEAF, DATA_LOCATION_LIMIT, the DataLocationSubtitle and
;   DataLocationText strings, and the macros DataLocationCheck and
;   DataLocationLink, which run the product's command and leave its exit code
;   in $0 (they may change $1).
; Optional product macros: DataLocationInstallDir (the effective installation
; folder in $1) and DataLocationInstallClean (sets $2 to 0 when the folder in
; $1 holds files of an earlier installation).
!ifndef RISUNEST_DATA_LOCATION
!define RISUNEST_DATA_LOCATION
!include WordFunc.nsh

!ifndef DATA_LOCATION_ROOT
  !define DATA_LOCATION_ROOT "$LOCALAPPDATA"
!endif
!define DATA_LOCATION_INPUT_VARIABLE "RISUNEST_DATA_FOLDER"
!define DATA_LOCATION_INSTALL_VARIABLE "RISUNEST_DATA_INSTALL_DIR"
; A check that accepts a new folder leaves its anchor in this file, and the
; link of the same choice refuses a folder that no longer matches it.
!define DATA_LOCATION_ANCHOR_VARIABLE "RISUNEST_DATA_ANCHOR"
!define DATA_LOCATION_ANCHOR_FILE "$PLUGINSDIR\data-location.anchor"

Var DataLocationDefault
Var DataLocationInput
Var DataLocationRequested
Var DataLocationOptionError
Var DataLocationPending
Var DataLocationRegistered
Var DataLocationField
Var DataLocationSpace
Var DataLocationDirectoryText
Var DataLocationCommandLine

LangString DataLocationTitle 1033 "Choose Data Location"
LangString DataLocationTitle 1042 "데이터 저장 위치 선택"
LangString DataLocationGroup 1033 "Data folder"
LangString DataLocationGroup 1042 "데이터 폴더"
LangString DataLocationInvalidPath 1033 "The data folder path is not valid. Enter a full path."
LangString DataLocationInvalidPath 1042 "데이터 폴더 경로가 올바르지 않습니다. 전체 경로를 입력하세요."
LangString DataLocationNetwork 1033 "Data can't be stored on a network location. Choose a folder on a local drive."
LangString DataLocationNetwork 1042 "네트워크 위치에는 데이터를 저장할 수 없습니다. 로컬 드라이브의 폴더를 선택하세요."
LangString DataLocationDriveMissing 1033 "The drive can't be found. Choose a folder on a connected drive."
LangString DataLocationDriveMissing 1042 "드라이브를 찾을 수 없습니다. 연결된 드라이브의 폴더를 선택하세요."
LangString DataLocationFileSystem 1033 "Data can't be stored on this drive's file system. Choose a folder on an NTFS or ReFS drive."
LangString DataLocationFileSystem 1042 "이 드라이브의 파일 시스템에는 데이터를 저장할 수 없습니다. NTFS 또는 ReFS 드라이브의 폴더를 선택하세요."
LangString DataLocationTooLong 1033 "The data folder path is too long. Use a path of ${DATA_LOCATION_LIMIT} characters or fewer."
LangString DataLocationTooLong 1042 "데이터 폴더 경로가 너무 깁니다. ${DATA_LOCATION_LIMIT}자 이하의 경로를 입력하세요."
LangString DataLocationUnusable 1033 "Data can't be stored in the selected location. Choose another folder."
LangString DataLocationUnusable 1042 "선택한 위치에는 데이터를 저장할 수 없습니다. 다른 폴더를 선택하세요."
LangString DataLocationInstallFolder 1033 "The data folder can't overlap the installation folder. Choose another folder."
LangString DataLocationInstallFolder 1042 "설치 폴더와 겹치는 폴더에는 데이터를 저장할 수 없습니다. 다른 폴더를 선택하세요."
LangString DataLocationNotEmpty 1033 "The selected folder isn't empty. Choose an empty or new folder."
LangString DataLocationNotEmpty 1042 "선택한 폴더가 비어 있지 않습니다. 비어 있는 폴더나 새 폴더를 선택하세요."
LangString DataLocationAccess 1033 "Data can't be stored securely in this folder. Choose another folder."
LangString DataLocationAccess 1042 "선택한 폴더에 데이터를 안전하게 저장할 수 없습니다. 다른 폴더를 선택하세요."
LangString DataLocationRetry 1033 "Data can't be saved in the selected folder."
LangString DataLocationRetry 1042 "선택한 폴더에 데이터를 저장할 수 없습니다."
LangString DataLocationRetryDetail 1033 "Selected folder: $DataLocationInput$\r$\nDefault location: $DataLocationDefault"
LangString DataLocationRetryDetail 1042 "선택한 폴더: $DataLocationInput$\r$\n기본 위치: $DataLocationDefault"
LangString DataLocationRetryButton 1033 "Retry"
LangString DataLocationRetryButton 1042 "다시 시도"
LangString DataLocationUseDefault 1033 "Use Default Location"
LangString DataLocationUseDefault 1042 "기본 위치 사용"
LangString DataLocationFallback 1033 "The selected data folder couldn't be used, so data will be stored in the default location.$\r$\nData folder: $DataLocationDefault"
LangString DataLocationFallback 1042 "선택한 데이터 폴더를 사용할 수 없어 기본 위치에 데이터를 저장합니다.$\r$\n데이터 폴더: $DataLocationDefault"
LangString DataLocationRecovery 1033 "Installation stopped because the data folder couldn't be verified. Check the folder and try again.$\r$\nData folder: $DataLocationDefault"
LangString DataLocationRecovery 1042 "데이터 폴더를 확인할 수 없어 설치를 중단했습니다. 데이터 폴더를 확인한 후 다시 시도하세요.$\r$\n데이터 폴더: $DataLocationDefault"

!ifmacrondef DataLocationInstallDir
  !macro DataLocationInstallDir
    StrCpy $1 $INSTDIR
  !macroend
!endif

; Runs a product command without a window. Leaves its exit code in $0, or 2
; when it could not run, and logs the code word it prints.
!macro DataLocationExec COMMAND
  nsExec::ExecToStack '${COMMAND}'
  Pop $0
  Pop $1
  ${If} $0 == "error"
  ${OrIf} $0 == "timeout"
    StrCpy $0 2
  ${EndIf}
  DetailPrint "$1"
!macroend

; Asks whether to retry the link or use the default location; leaves 1 in $0
; to retry, 0 for the default and 2 to stop. The dialog has no cancel button,
; so closing it never picks the default.
!ifmacrondef DataLocationAskRetry
  !macro DataLocationAskRetry
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    StrCpy $1 "$(DataLocationRetryButton)"
    StrCpy $2 "$(DataLocationUseDefault)"
    System::Call '*(i 1000, w r1, i 1001, w r2) p .r3'
    StrCpy $1 "$(^SetupCaption)"
    StrCpy $2 "$(DataLocationRetry)"
    StrCpy $4 "$(DataLocationRetryDetail)"
    ; TASKDIALOGCONFIG: TDF_POSITION_RELATIVE_TO_WINDOW, TD_WARNING_ICON, two buttons.
    System::Call '*(i 96, p $HWNDPARENT, p 0, i 0x1000, i 0, w r1, i 65535, w r2, w r4, i 2, p r3, i 1000, i 0, p 0, i 0, p 0, p 0, p 0, p 0, p 0, p 0, p 0, p 0, i 0) p .r5'
    System::Call 'comctl32::TaskDialogIndirect(p r5, *i 0 r1, p 0, p 0) i .r2'
    System::Free $5
    System::Free $3
    ; A failed call leaves "error" rather than an HRESULT.
    ${If} $2 == 0
    ${AndIf} $1 = 1000
      StrCpy $0 1
    ${ElseIf} $2 == 0
    ${AndIf} $1 = 1001
      StrCpy $0 0
    ${Else}
      ; Without the dialog only a retry or a stop is offered, so the default
      ; is never chosen for the user.
      StrCpy $0 2
      ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(DataLocationRetry)$\r$\n$(DataLocationRetryDetail)" IDRETRY`
        StrCpy $0 1
      ${EndIf}
    ${EndIf}
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
  !macroend
!endif

Function DataLocationSetDefault
  StrCpy $DataLocationDefault "${DATA_LOCATION_ROOT}\${DATA_LOCATION_LEAF}"
FunctionEnd

; Takes a refusal exit code in $0 and leaves its message in $1.
Function DataLocationMessage
  ${Select} $0
    ${Case} 20
      StrCpy $1 "$(DataLocationInvalidPath)"
    ${Case} 21
      StrCpy $1 "$(DataLocationNetwork)"
    ${Case} 22
      StrCpy $1 "$(DataLocationDriveMissing)"
    ${Case} 23
      StrCpy $1 "$(DataLocationFileSystem)"
    ${Case} 24
      StrCpy $1 "$(DataLocationTooLong)"
    ${Case} 26
      StrCpy $1 "$(DataLocationInstallFolder)"
    ${Case} 27
      StrCpy $1 "$(DataLocationNotEmpty)"
    ${Case} 28
      StrCpy $1 "$(DataLocationAccess)"
    ${CaseElse}
      StrCpy $1 "$(DataLocationUnusable)"
  ${EndSelect}
FunctionEnd

; Reads /DATADIR= and the mode switches as whole arguments, stopping at NSIS's
; /D=, so a quoted value cannot change the install mode.
Function DataLocationParseCommandLine
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  StrCpy $DataLocationRequested 0
  StrCpy $DataLocationOptionError 0
  StrCpy $DataLocationInput ""
  StrCpy $DataLocationCommandLine $CMDLINE
  StrCpy $9 $CMDLINE
  System::Call 'shell32::CommandLineToArgvW(w r9, *i 0 r8) p .r7'
  ${If} $7 P<> 0
    StrCpy $6 1
    StrCpy $5 0
    StrCpy $4 0
    StrCpy $3 0
    StrCpy $2 0
    ${DoWhile} $6 < $8
      IntOp $1 $6 * ${NSIS_PTR_SIZE}
      IntPtrOp $1 $7 + $1
      System::Call '*$1(p .r1)'
      System::Call 'kernel32::lstrcpynW(w .r0, p r1, i ${NSIS_MAX_STRLEN})'
      StrCpy $1 $0 3
      ${If} $1 S== "/D="
        ${Break}
      ${EndIf}
      StrCpy $1 $0 9
      ${If} $0 == "/P"
        StrCpy $5 1
      ${ElseIf} $0 == "/NS"
        StrCpy $4 1
      ${ElseIf} $0 == "/UPDATE"
        StrCpy $3 1
      ${ElseIf} $0 == "/DATADIR"
        StrCpy $2 1
        StrCpy $DataLocationOptionError 1
      ${ElseIf} $1 == "/DATADIR="
        StrCpy $2 1
        ${IfThen} $DataLocationRequested = 1 ${|} StrCpy $DataLocationOptionError 1 ${|}
        StrCpy $DataLocationRequested 1
        StrCpy $DataLocationInput $0 "" 9
        ${IfThen} $DataLocationInput == "" ${|} StrCpy $DataLocationOptionError 1 ${|}
        ; A quote left in the value means the quoting was malformed.
        StrCpy $0 0
        ${Do}
          StrCpy $1 $DataLocationInput 1 $0
          ${IfThen} $1 == "" ${|} ${Break} ${|}
          ${IfThen} $1 == '"' ${|} StrCpy $DataLocationOptionError 1 ${|}
          IntOp $0 $0 + 1
        ${Loop}
      ${EndIf}
      IntOp $6 $6 + 1
    ${Loop}
    System::Call 'kernel32::LocalFree(p r7)'
    ${If} $2 = 1
      StrCpy $PassiveMode $5
      StrCpy $NoShortcutMode $4
      StrCpy $UpdateMode $3
      ; An unterminated quote makes the value swallow the arguments after it.
      StrCpy $0 0
      StrCpy $3 0
      ${Do}
        StrCpy $1 $9 1 $0
        ${IfThen} $1 == "" ${|} ${Break} ${|}
        StrCpy $4 $9 4 $0
        ${IfThen} $4 S== " /D=" ${|} ${Break} ${|}
        ${IfThen} $1 == '"' ${|} IntOp $3 $3 + 1 ${|}
        IntOp $0 $0 + 1
      ${Loop}
      IntOp $3 $3 % 2
      ${IfThen} $3 = 1 ${|} StrCpy $DataLocationOptionError 1 ${|}
      ; Options read after installation, such as /R, come from the command
      ; line without this argument, whose value may contain their names.
      StrCpy $DataLocationCommandLine ""
      StrCpy $0 0
      ${Do}
        StrCpy $1 $9 1 $0
        ${IfThen} $1 == "" ${|} ${Break} ${|}
        ${If} $1 == " "
        ${OrIf} $1 == "$\t"
          StrCpy $DataLocationCommandLine "$DataLocationCommandLine$1"
          IntOp $0 $0 + 1
          ${Continue}
        ${EndIf}
        StrCpy $1 $9 3 $0
        ${If} $1 S== "/D="
          StrCpy $1 $9 "" $0
          StrCpy $DataLocationCommandLine "$DataLocationCommandLine$1"
          ${Break}
        ${EndIf}
        ; One argument, split as CommandLineToArgvW splits it: whitespace in
        ; quotes belongs to it, and a quote after an odd run of backslashes
        ; is literal. $5 keeps the start of its unquoted text.
        StrCpy $2 $0
        StrCpy $3 0
        StrCpy $4 0
        StrCpy $5 ""
        ${Do}
          StrCpy $1 $9 1 $0
          ${IfThen} $1 == "" ${|} ${Break} ${|}
          ${If} $3 = 0
            ${IfThen} $1 == " " ${|} ${Break} ${|}
            ${IfThen} $1 == "$\t" ${|} ${Break} ${|}
          ${EndIf}
          ${If} $1 == '"'
            IntOp $6 $4 % 2
            ${If} $6 = 0
              IntOp $3 1 - $3
              StrCpy $1 ""
            ${EndIf}
          ${EndIf}
          ${If} $1 == "\"
            IntOp $4 $4 + 1
          ${Else}
            StrCpy $4 0
          ${EndIf}
          StrLen $6 $5
          ${IfThen} $6 < 9 ${|} StrCpy $5 "$5$1" ${|}
          IntOp $0 $0 + 1
        ${Loop}
        ${If} $5 != "/DATADIR="
          IntOp $6 $0 - $2
          StrCpy $1 $9 $6 $2
          StrCpy $DataLocationCommandLine "$DataLocationCommandLine$1"
        ${EndIf}
      ${Loop}
    ${EndIf}
  ${EndIf}
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; Leaves 1 in $0 when the default entry is absent or an empty real directory.
; The entry itself is inspected, so a link, even a broken one, never counts.
Function DataLocationEntryUnused
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $0 0
  Call DataLocationSetDefault
  StrCpy $1 $DataLocationDefault
  System::Call 'kernel32::GetFileAttributesW(w r1) i .r2 ?e'
  Pop $3
  ${If} $2 = -1
    ${If} $3 = 2
    ${OrIf} $3 = 3
      StrCpy $0 1
    ${EndIf}
  ${Else}
    IntOp $4 $2 & 0x410
    ${If} $4 = 0x10
      ClearErrors
      FindFirst $3 $4 "$1\*"
      ${IfNot} ${Errors}
        StrCpy $0 1
        ${DoWhile} $4 != ""
          ${If} $4 != "."
          ${AndIf} $4 != ".."
            StrCpy $0 0
            ${Break}
          ${EndIf}
          FindNext $3 $4
        ${Loop}
        FindClose $3
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $4
  Pop $3
  Pop $2
  Pop $1
FunctionEnd

; Leaves 1 in $0 when this run is a new install that may choose a data
; location: no installation of the product is registered, the installation
; folder holds none of its files, and the default entry is unused.
Function DataLocationEligible
  Push $1
  Push $2
  StrCpy $0 0
  ${If} $DataLocationRegistered <> 1
  ${AndIf} $WixMode <> 1
  ${AndIf} $ExistingLocationUnavailable <> 1
    StrCpy $2 1
    !ifmacrodef DataLocationInstallClean
      !insertmacro DataLocationInstallDir
      !insertmacro DataLocationInstallClean
    !endif
    ${If} $2 = 1
      Call DataLocationEntryUnused
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
FunctionEnd

; Runs the product's read-only check on $DataLocationInput and leaves its exit
; code in $0. The values travel in the environment, never on a command line.
Function DataLocationRunCheck
  Push $1
  Push $2
  Push $3
  Push $4
  InitPluginsDir
  !insertmacro DataLocationInstallDir
  StrCpy $2 $DataLocationInput
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INPUT_VARIABLE}", w r2)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INSTALL_VARIABLE}", w r1)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_ANCHOR_VARIABLE}", w "${DATA_LOCATION_ANCHOR_FILE}")'
  System::Call 'user32::LoadCursorW(p 0, p 32514) p .r3'
  System::Call 'user32::SetCursor(p r3) p .r4'
  !ifmacrodef DataLocationCheck
    !insertmacro DataLocationCheck
  !else
    StrCpy $0 25
  !endif
  System::Call 'user32::SetCursor(p r4)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INPUT_VARIABLE}", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INSTALL_VARIABLE}", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_ANCHOR_VARIABLE}", p 0)'
  Pop $4
  Pop $3
  Pop $2
  Pop $1
FunctionEnd

; Takes the message in $1.
Function DataLocationFail
  StrCpy $InstallFailureMessage $1
  Call InitializationFailure
FunctionEnd

; Applies /DATADIR= at the end of .onInit. An unattended run checks the folder
; here, before anything is installed; an interactive run fills the page.
Function DataLocationInit
  Push $0
  Push $1
  Call DataLocationSetDefault
  StrCpy $DataLocationPending 0
  ${If} $UpdateMode = 1
    StrCpy $DataLocationRequested 0
    StrCpy $DataLocationOptionError 0
    StrCpy $DataLocationInput ""
  ${EndIf}
  ${If} $DataLocationRequested <> 1
  ${AndIf} $DataLocationOptionError <> 1
    Goto data_location_init_done
  ${EndIf}
  ${If} $DataLocationOptionError = 1
    StrCpy $1 "$(DataLocationInvalidPath)"
    Call DataLocationFail
  ${EndIf}
  !ifmacrondef DataLocationCheck
    StrCpy $1 "$(DataLocationUnusable)"
    Call DataLocationFail
  !endif
  Call DataLocationEligible
  ${If} $0 = 1
    ${IfNot} ${Silent}
    ${AndIf} $PassiveMode <> 1
      Goto data_location_init_done
    ${EndIf}
    Call DataLocationRunCheck
    ${If} $0 = 0
      StrCpy $DataLocationPending 1
    ${ElseIf} $0 <> 10
    ${AndIf} $0 <> 11
      Call DataLocationMessage
      Call DataLocationFail
    ${EndIf}
  ${Else}
    ; Only an existing link to the requested folder may continue.
    Call DataLocationRunCheck
    ${If} $0 <> 11
      ${If} $0 = 0
      ${OrIf} $0 = 10
        StrCpy $0 29
      ${EndIf}
      Call DataLocationMessage
      Call DataLocationFail
    ${EndIf}
  ${EndIf}
  data_location_init_done:
  Pop $1
  Pop $0
FunctionEnd

Function DataLocationSpaceUpdate
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $3 ""
  StrCpy $0 $DataLocationInput
  ; Only a drive path names a volume.
  StrCpy $1 $0 2 1
  ${If} $1 == ":\"
  ${OrIf} $1 == ":/"
    ${Do}
      System::Call 'kernel32::GetFileAttributesW(w r0) i .r1'
      ${IfThen} $1 <> -1 ${|} ${Break} ${|}
      ${GetParent} $0 $2
      ${IfThen} $2 == $0 ${|} StrCpy $2 "" ${|}
      StrCpy $0 $2
    ${LoopUntil} $0 == ""
    ${If} $0 != ""
      System::Call 'kernel32::GetDiskFreeSpaceExW(w r0, *l .r1, p 0, p 0) i .r2'
      ${If} $2 <> 0
        System::Int64Op $1 / 1048576
        Pop $1
        ${If} $1 >= 1024
          IntOp $1 $1 * 10
          IntOp $1 $1 / 1024
          IntOp $2 $1 % 10
          IntOp $1 $1 / 10
          StrCpy $3 "$(^SpaceAvailable)$1.$2$(^Giga)$(^Byte)"
        ${Else}
          StrCpy $3 "$(^SpaceAvailable)$1$(^Mega)$(^Byte)"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${NSD_SetText} $DataLocationSpace $3
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function DataLocationBrowse
  Pop $0
  Push $1
  Push $2
  nsDialogs::SelectFolderDialog "$(DataLocationSubtitle)" $DataLocationInput
  Pop $0
  ${If} $0 != "error"
  ${AndIf} $0 != ""
    ${GetFileName} $0 $1
    System::Call 'kernel32::CompareStringOrdinal(w r1, i -1, w "${DATA_LOCATION_LEAF}", i -1, i 1) i .r2'
    ${If} $2 <> 2
      StrCpy $1 $0 1 -1
      ${If} $1 == "\"
        StrCpy $0 "$0${DATA_LOCATION_LEAF}"
      ${Else}
        StrCpy $0 "$0\${DATA_LOCATION_LEAF}"
      ${EndIf}
    ${EndIf}
    ${NSD_SetText} $DataLocationField $0
  ${EndIf}
  Pop $2
  Pop $1
FunctionEnd

Function DataLocationFieldChanged
  Pop $0
  ${NSD_GetText} $DataLocationField $DataLocationInput
  Call DataLocationSpaceUpdate
FunctionEnd

; Leaves 1 in $0 when the data location page will appear.
Function DataLocationPageVisible
  StrCpy $0 0
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
    !ifmacrodef DataLocationCheck
      Call DataLocationEligible
    !endif
  ${EndIf}
FunctionEnd

; The installation folder page was built to lead to the data location page.
; When that page will not appear, it offers to install as before. Sync decides
; from the folder, so the page follows every change to it.
Function DataLocationDirectoryShow
  Push $0
  Push $1
  Push $2
  FindWindow $1 "#32770" "" $HWNDPARENT
  GetDlgItem $1 $1 1006
  ${If} $DataLocationDirectoryText == ""
    System::Call 'user32::GetWindowTextW(p r1, w .r2, i ${NSIS_MAX_STRLEN})'
    StrCpy $DataLocationDirectoryText $2
  ${EndIf}
  StrCpy $2 $DataLocationDirectoryText
  Call DataLocationPageVisible
  ${If} $0 = 1
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^NextBtn)"
  ${Else}
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
    ${WordReplace} $2 "$(^ClickNext)" "$(^ClickInstall)" "+" $2
  ${EndIf}
  SendMessage $1 ${WM_SETTEXT} 0 "STR:$2"
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!ifmacrodef DataLocationInstallClean
  Function .onVerifyInstDir
    ${IfNot} ${Silent}
    ${AndIf} $DataLocationDirectoryText != ""
      Push $0
      FindWindow $0 "#32770" "" $HWNDPARENT
      GetDlgItem $0 $0 1019
      ${IfThen} $0 <> 0 ${|} Call DataLocationDirectoryShow ${|}
      Pop $0
    ${EndIf}
  FunctionEnd
!endif

; A requested location that the data page no longer applies to is checked as
; at startup, so a conflict is reported instead of installing at the default.
Function DataLocationDirectoryLeave
  ${If} $DataLocationRequested = 1
    Call DataLocationPageVisible
    ${If} $0 <> 1
      Call DataLocationRunCheck
      ${If} $0 <> 11
        ${If} $0 = 0
        ${OrIf} $0 = 10
          StrCpy $0 29
        ${EndIf}
        Call DataLocationMessage
        MessageBox MB_OK|MB_ICONEXCLAMATION "$1"
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

Function DataLocationPage
  Call DataLocationPageVisible
  ${IfThen} $0 <> 1 ${|} Abort ${|}
  ${IfThen} $DataLocationInput == "" ${|} StrCpy $DataLocationInput $DataLocationDefault ${|}
  !insertmacro MUI_HEADER_TEXT "$(DataLocationTitle)" "$(DataLocationSubtitle)"
  nsDialogs::Create 1018
  Pop $0
  ${IfThen} $(^RTL) = 1 ${|} nsDialogs::SetRTL $(^RTL) ${|}
  ${NSD_CreateLabel} 0 0 100% 30u "$(DataLocationText) $(^ClickInstall)"
  Pop $0
  ${NSD_CreateGroupBox} 0 70u 100% 34u "$(DataLocationGroup)"
  Pop $0
  ${NSD_CreateDirRequest} 10u 84u 210u 12u "$DataLocationInput"
  Pop $DataLocationField
  ${NSD_CreateBrowseButton} 228u 83u 62u 14u "$(^BrowseBtn)"
  Pop $0
  ${NSD_OnClick} $0 DataLocationBrowse
  ${NSD_CreateLabel} 0 122u 100% 10u ""
  Pop $DataLocationSpace
  Call DataLocationSpaceUpdate
  ${NSD_OnChange} $DataLocationField DataLocationFieldChanged
  ${NSD_SetFocus} $DataLocationField
  nsDialogs::Show
FunctionEnd

Function DataLocationPageLeave
  ${NSD_GetText} $DataLocationField $DataLocationInput
  StrCpy $DataLocationPending 0
  StrCpy $0 $DataLocationInput
  StrCpy $1 $DataLocationDefault
  System::Call 'kernel32::CompareStringOrdinal(w r0, i -1, w r1, i -1, i 1) i .r3'
  ${IfThen} $3 = 2 ${|} Return ${|}
  Call DataLocationEligible
  StrCpy $2 $0
  Call DataLocationRunCheck
  ${If} $0 = 10
  ${OrIf} $0 = 11
    Return
  ${EndIf}
  ${If} $0 = 0
    ${If} $2 = 1
      StrCpy $DataLocationPending 1
      Return
    ${EndIf}
    ; Data or a link appeared, or an installation was registered, since the
    ; page opened. Only the default location remains.
    StrCpy $0 29
  ${EndIf}
  Call DataLocationMessage
  MessageBox MB_OK|MB_ICONEXCLAMATION "$1"
  Abort
FunctionEnd

; Links the default entry to the chosen folder after the files are copied and
; before anything can initialize the product's store. The product's
; NSIS_HOOK_POSTINSTALL calls it.
Function DataLocationApply
  ${If} $DataLocationPending <> 1
    Return
  ${EndIf}
  Push $0
  Push $1
  Push $2
  data_location_apply:
  !insertmacro DataLocationInstallDir
  StrCpy $2 $DataLocationInput
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INPUT_VARIABLE}", w r2)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INSTALL_VARIABLE}", w r1)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_ANCHOR_VARIABLE}", w "${DATA_LOCATION_ANCHOR_FILE}")'
  !insertmacro DataLocationLink
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INPUT_VARIABLE}", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_INSTALL_VARIABLE}", p 0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "${DATA_LOCATION_ANCHOR_VARIABLE}", p 0)'
  ${If} $0 = 0
  ${OrIf} $0 = 10
  ${OrIf} $0 = 11
    Goto data_location_apply_done
  ${EndIf}
  ; Exit codes other than a refusal or a verified rollback leave the default
  ; entry in an unknown state.
  ${If} $0 <> 40
    ${If} $0 < 20
    ${OrIf} $0 > 29
      Goto data_location_apply_recovery
    ${EndIf}
  ${EndIf}
  ; The product may start only when the default entry is back as it was.
  Call DataLocationEntryUnused
  ${IfThen} $0 <> 1 ${|} Goto data_location_apply_recovery ${|}
  ${If} ${Silent}
    SetErrorLevel 1
  ${ElseIf} $PassiveMode = 1
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(DataLocationFallback)"
  ${Else}
    !insertmacro DataLocationAskRetry
    ${IfThen} $0 = 1 ${|} Goto data_location_apply ${|}
    ${IfThen} $0 = 2 ${|} Goto data_location_apply_recovery ${|}
  ${EndIf}
  DetailPrint "$(DataLocationFallback)"
  Goto data_location_apply_done
  data_location_apply_recovery:
  StrCpy $DataLocationPending 0
  StrCpy $InstallFailureMessage "$(DataLocationRecovery)"
  DetailPrint "$InstallFailureMessage"
  ${IfNot} ${Silent}
    MessageBox MB_OK|MB_ICONSTOP "$InstallFailureMessage"
  ${EndIf}
  SetErrorLevel 1
  Pop $2
  Pop $1
  Pop $0
  Abort "$InstallFailureMessage"
  data_location_apply_done:
  StrCpy $DataLocationPending 0
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!endif
