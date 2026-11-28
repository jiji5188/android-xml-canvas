@echo off
setlocal
cd /d "D:\android-xml-canvas\repo"
set DEV_PORT=3000
set SERVE_PORT=3100
set APK_DIR=D:\webService\htdocs\app_new

if "%~1"=="" goto menu
if /i "%~1"=="dev"    goto run_dev
if /i "%~1"=="build"  goto run_build
if /i "%~1"=="serve"  goto run_serve
if /i "%~1"=="deploy" goto do_deploy
if /i "%~1"=="stop"   goto do_stop
if /i "%~1"=="?"      goto menu
goto unknown

:menu
echo.
echo  ============ axv start server ============
echo   [1] dev     local dev server  http://127.0.0.1:3000
echo   [2] build   build static out/
echo   [3] serve   local static view http://127.0.0.1:3100
echo   [4] deploy  build + publish to 8080 app_new/
echo   [5] stop    stop 3000/3100 services
echo   [0] exit
echo  ===========================================
set /p c="choose: "
if "%c%"=="1" goto run_dev
if "%c%"=="2" goto run_build
if "%c%"=="3" goto run_serve
if "%c%"=="4" goto do_deploy
if "%c%"=="5" goto do_stop
if "%c%"=="0" exit /b 0
goto menu

:run_dev
echo [dev] start next dev -^> http://127.0.0.1:%DEV_PORT%  (log: dev.log)
start "axv-dev" /min "%~dp0_start_dev.bat"
timeout /t 2 /nobreak >nul
echo     started. open http://127.0.0.1:%DEV_PORT%  in browser.
goto end

:run_build
echo [build] next build in background (~2 min, log build.log)
start "axv-build" /min "%~dp0_start_build.bat"
echo     building. check build.log when done.
goto end

:run_serve
if not exist "out\index.html" (
   echo [serve] no out/ - build first
   call :do_build_fg
   if errorlevel 1 goto end
)
echo [serve] start static server -^> http://127.0.0.1:%SERVE_PORT%  (out/)
start "axv-serve" /min "%~dp0_start_serve.bat"
timeout /t 2 /nobreak >nul
echo     started. open http://127.0.0.1:%SERVE_PORT%
goto end

:do_deploy
echo [deploy] build then publish to %APK_DIR%
call :do_build_fg
if errorlevel 1 (
   echo [deploy] build failed - see build.log
   goto end
)
echo [deploy] copy out/ to %APK_DIR% ...
if not exist "%APK_DIR%" mkdir "%APK_DIR%"
robocopy out "%APK_DIR%" /E /XD .git /NFL /NDL /NJH /NJS
echo     published. online: http://jiji5188.vicp.io:8080/app_new/
goto end

:do_build_fg
npx next build > build.log 2> build_err.log
findstr /R /C:"Compiled successfully" /C:"Compiled in" build.log >nul 2>&1
if %ERRORLEVEL% equ 0 (set BUILD_RC=0) else (set BUILD_RC=1)
if %BUILD_RC% neq 0 ( echo [build] not detected success - see build.log / build_err.log )
exit /b %BUILD_RC%

:do_stop
echo [stop] stop 3000 / 3100
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3000 " ^| findstr "LISTENING"') do ( echo     3000 PID=%%a & taskkill /F /PID %%a >nul 2>&1 )
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3100 " ^| findstr "LISTENING"') do ( echo     3100 PID=%%a & taskkill /F /PID %%a >nul 2>&1 )
echo     stopped
goto end

:unknown
echo unknown command: %~1
goto menu

:end
echo.
pause
endlocal
