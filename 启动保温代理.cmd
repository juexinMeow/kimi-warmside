@echo off
setlocal EnableExtensions DisableDelayedExpansion
"%SystemRoot%\System32\chcp.com" 65001 >nul
set "NODE=node.exe"
if exist "%~dp0runtime\" (
  set "NODE=%~dp0runtime\node.exe"
  if not exist "%~dp0runtime\node.exe" (
    echo Missing bundled node.exe. Extract the complete ZIP.
    if /i not "%~1"=="--no-pause" pause
    exit /b 1
  )
)
pushd "%~dp0" || exit /b 1
"%NODE%" src\index.js
set "RESULT=%ERRORLEVEL%"
popd
if not "%RESULT%"=="0" if /i not "%~1"=="--no-pause" pause
exit /b %RESULT%
