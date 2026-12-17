@echo off
cd /d "%~dp0"
if not exist ".env" (
  echo [!] Create .env from .env.example first and set TELEGRAM_BOT_TOKEN.
  pause
  exit /b 1
)
npm run start
if errorlevel 1 pause
