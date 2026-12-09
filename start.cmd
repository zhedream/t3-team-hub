@echo off
chcp 65001 >nul
cd /d "%~dp0"
if exist "dist\cli.js" (
  node dist\cli.js start --host 0.0.0.0 --open
) else (
  echo dist\cli.js not found. Please run "pnpm build" first.
  pause
  exit /b 1
)
if errorlevel 1 pause
