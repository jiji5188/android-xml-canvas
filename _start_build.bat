@echo off
cd /d "D:\android-xml-canvas\repo"
echo [axv-build] running next build (takes ~2 min) ...
npx next build 1> build.log 2^>^&1
echo EXIT=%ERRORLEVEL% ^>^> build.log
pause
