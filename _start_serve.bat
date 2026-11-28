@echo off
cd /d "D:\android-xml-canvas\repo"
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":3100 " ^| findstr LISTENING') do taskkill /F /PID %%p ^>nul 2^>^&1
echo [axv-serve] starting static server on port 3100 ...
D:\webService\php\php.exe -S 0.0.0.0:3100 -t out 1> serve.log 2^>^&1
