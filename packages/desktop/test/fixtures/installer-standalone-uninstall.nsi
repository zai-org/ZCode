Unicode true
Name "ZCode standalone uninstall smoke"
OutFile "${OUTPUT_FILE}"
RequestExecutionLevel user
SilentInstall silent
SilentUnInstall silent

!addincludedir "${NSIS_INCLUDE_DIR}"
!addincludedir "${ELECTRON_BUILDER_NSIS_INCLUDE_DIR}"
!include "LogicLib.nsh"
!addplugindir /x86-unicode "${NSIS_PLUGIN_DIR}"
!include "StdUtils.nsh"
!include "${NSIS_UPDATED_FLAG_INCLUDE}"

!define APP_EXECUTABLE_FILENAME "fixture.exe"
!include "${ZCODE_INSTALLER_NSH}"
; 与 electron-builder 保持相同的常量定义顺序。
!define UNINSTALL_FILENAME "uninstaller.exe"

Section
  WriteUninstaller "${UNINSTALLER_OUTPUT}"
SectionEnd

Function un.onInit
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "--lock-fixture" $1
  ${IfNot} ${Errors}
    StrCpy $3 "locked.txt"
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "--lock-uninstaller" $1
  ${IfNot} ${Errors}
    StrCpy $3 "${UNINSTALL_FILENAME}"
  ${EndIf}
  ${If} $3 != ""
    ; 句柄必须保持到进程退出，才能复现 Windows 拒绝删除。
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\$3", i 0x80000000, i 1, p 0, i 3, i 0, p 0) p.r2'
    ${If} $2 == -1
      SetErrorLevel 91
      Quit
    ${EndIf}
  ${EndIf}
FunctionEnd

Section Uninstall
  SetOutPath "$INSTDIR"
  !insertmacro customRemoveFiles
SectionEnd
