@echo off
chcp 65001 >nul
title 台股 10 分鐘波段選股器
cd /d "%~dp0"
echo ====================================================
echo 正在啟動【台股 10 分鐘波段選股器】...
echo 請勿關閉此黑色視窗，瀏覽器將自動開啟看盤畫面！
echo ====================================================
start "" "http://localhost:3888"
node --watch src/server.mjs
pause
