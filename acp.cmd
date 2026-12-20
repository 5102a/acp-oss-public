@echo off
setlocal
set "ACP_ENTRY=acp.cmd"
set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
"%NODE_EXE%" --import tsx "%~dp0packages\cli\src\index.ts" %*
exit /b %ERRORLEVEL%
