@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "SERVER_SCRIPT=%SCRIPT_DIR%..\mcp\huntian-external-mcp-server.cjs"
set "APP_EXE="

if defined HUNTIAN_CLI_ELECTRON_EXEC_PATH if exist "%HUNTIAN_CLI_ELECTRON_EXEC_PATH%" set "APP_EXE=%HUNTIAN_CLI_ELECTRON_EXEC_PATH%"
if not defined APP_EXE if exist "%SCRIPT_DIR%..\..\..\..\Huntian.exe" set "APP_EXE=%SCRIPT_DIR%..\..\..\..\Huntian.exe"
if not defined APP_EXE if exist "%SCRIPT_DIR%..\..\..\..\huntian.exe" set "APP_EXE=%SCRIPT_DIR%..\..\..\..\huntian.exe"

if defined APP_EXE (
  set "ELECTRON_RUN_AS_NODE=1"
  "%APP_EXE%" "%SERVER_SCRIPT%" %*
  exit /b %ERRORLEVEL%
)

where node >nul 2>nul
if not errorlevel 1 (
  node "%SERVER_SCRIPT%" %*
  exit /b %ERRORLEVEL%
)

echo Failed to locate the bundled Huntian runtime for huntian-external-mcp. 1>&2
exit /b 1
