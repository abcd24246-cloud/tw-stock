@echo off
chcp 65001 >nul
title 一鍵同步選股器到手機雲端
cd /d "%~dp0"

set "GIT_EXE=git"
where git >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\Git\cmd\git.exe" (
    set "GIT_EXE=C:\Program Files\Git\cmd\git.exe"
  )
)

echo ====================================================
echo 🚀 正在把最新的【台股無腦紅綠燈選股器】上傳到手機雲端...
echo ====================================================

"%GIT_EXE%" add -A
"%GIT_EXE%" commit -m "更新台股選股器功能"
"%GIT_EXE%" push

echo.
echo ====================================================
echo ✅ 同步完成！請等約 1 分鐘讓雲端主機自動換上新版，
echo    接著拿手機重新整理網頁就是最新畫面囉！
echo ====================================================
pause
