@echo off
cd /d "D:\android-xml-canvas\repo"
rem kill leftover next dev on 3000 + clear .next lock
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":3000 " ^| findstr LISTENING') do taskkill /F /PID %%p >nul 2>&1
if exist ".next\dev.lock" del /q ".next\dev.lock" >nul 2>&1
echo [axv-dev] starting next dev on port 3000 ...
npx next dev -p 3000 1>dev.log 2>&1
