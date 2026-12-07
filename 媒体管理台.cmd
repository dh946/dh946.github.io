@echo off
chcp 65001 >nul
set "PATH=E:\DevTools\Node24\PFiles64\nodejs;E:\software\Git\cmd;%PATH%"
cd /d "%~dp0"
start "" "http://127.0.0.1:4100"
node tools/media-studio.cjs
pause
