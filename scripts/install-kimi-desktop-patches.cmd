@echo off
setlocal EnableExtensions DisableDelayedExpansion
"%SystemRoot%\System32\chcp.com" 65001 >nul
set "NODE=node.exe"
if exist "%~dp0..\runtime\" (
  set "NODE=%~dp0..\runtime\node.exe"
  if not exist "%~dp0..\runtime\node.exe" (
    echo Missing bundled node.exe. Extract the complete ZIP.
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
  )
)
set "PATH=%SystemRoot%\System32;%SystemRoot%\System32\WindowsPowerShell\v1.0;%PATH%"
"%NODE%" "%~dp0desktop-patches.cjs" --interactive %*
set "EXIT_CODE=%ERRORLEVEL%"
:args
if "%~1"=="" goto :end
if /i "%~1"=="--no-pause" exit /b %EXIT_CODE%
shift
goto :args
:end
pause
exit /b %EXIT_CODE%
