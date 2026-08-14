@echo off
chcp 65001 >nul
cd /d "%~dp0"

findstr /C:"2026-08-13-go2" src\version.ts >nul
if errorlevel 1 (
  echo.
  echo  ==============================================
  echo   YANLIS KLASOR. Bu src ESKI.
  echo   version.ts icinde 2026-08-13-go2 YOK.
  echo   Zip'i BOS bir klasore ac. (27) (28) KULLANMA.
  echo  ==============================================
  echo.
  pause
  exit /b 1
)

if not exist .env (
  echo .env yok. Eski .env dosyani BURAYA kopyala.
  echo cp .env.example .env  YAPMA.
  pause
  exit /b 1
)

if not exist node_modules (
  echo npm install...
  call npm install
)

echo.
echo  VERSION 2026-08-13-go2  WS-BINARY-GO
echo.
call npm run live
pause
