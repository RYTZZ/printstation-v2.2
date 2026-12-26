@echo off
cd /d %~dp0
where cloudflared >nul 2>nul || if not exist cloudflared.exe winget install --id Cloudflare.cloudflared
call npm install
node server.js
pause
