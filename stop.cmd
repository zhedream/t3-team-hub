@echo off
chcp 65001 >nul
cd /d "%~dp0"
node dist\cli.js stop
if errorlevel 1 pause
