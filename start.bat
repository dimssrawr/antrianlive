@echo off
title Antrian Live + SociaBuzz
cd /d "%~dp0"
echo Menyalakan server Antrian Live...
start "" http://localhost:3000/admin
node server.js
pause
