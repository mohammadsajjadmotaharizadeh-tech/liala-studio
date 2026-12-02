@echo off
title LiAla Studio 24/7 Autopilot
cd /d "e:\agent sajjad"
:loop
echo [%date% %time%] Starting LiAla Studio 24/7 Server...
node src/server.js
echo [%date% %time%] Server exited. Restarting in 5 seconds...
timeout /t 5 /nobreak > nul
goto loop
