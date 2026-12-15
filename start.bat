@echo off
setlocal EnableDelayedExpansion
title LinkHub One-Click Launcher

rem ===========================================================================
rem  LinkHub one-click launcher for Windows.
rem
rem  ASCII-only on purpose: cmd.exe reads .bat with the OEM code page, so
rem  non-ASCII text here gets garbled on some locales. Chinese instructions
rem  live in README.md (section: Windows one-click start).
rem
rem    start.bat                  local mode : backend port from .env SERVER_PORT
rem                               (default 3001) + frontend :5173
rem    start.bat mock             isolated demo using Mock connectors and rules
rem    start.bat accounts         open unimsg-connector\.env for editing
rem    start.bat doctor           read-only account / credential self-check
rem    start.bat docker           Docker mode: one container, host port from HOST_PORT (default 3001)
rem    start.bat stop             stop this checkout's local LinkHub services
rem    start.bat stopdocker       docker compose down
rem    start.bat restart          stop LinkHub's OWN old instance (never other
rem                               programs), then start local mode again
rem    start.bat ports            read-only: report who owns backend port / 5173
rem    start-docker.bat           double-click shortcut for Docker mode
rem    setup-accounts.bat         double-click shortcut for account setup
rem
rem  Backend port = SERVER_PORT in unimsg-connector\.env, default 3001.
rem  Frontend port stays 5173 (Vite default).
rem  "restart" only stops processes proven to belong to this repository:
rem  scripts\port-owner.mjs reads the command line / parent chain of whoever
rem  listens on the port. "stop" uses the same ownership check as "restart".
rem
rem  Double-click = local mode. No admin rights, no global pnpm required.
rem  Set LINKHUB_NO_BROWSER=1 to skip opening the browser (automation / tests).
rem  NOTE: .env is git-ignored on purpose. Cloning/syncing the repo never
rem  brings platform credentials over - copy .env manually when switching
rem  machines, or run "start.bat accounts" to create/fill it.
rem ===========================================================================

set "ROOT=%~dp0"
set "APP=%ROOT%unimsg-connector"

if not exist "%APP%\package.json" (
  echo [ERROR] Cannot find unimsg-connector\package.json next to this script.
  echo         Keep start.bat in the repository root folder.
  goto :fail
)

rem Backend port follows SERVER_PORT in unimsg-connector\.env (default 3001).
rem Resolved HERE, before the mode dispatch, so every entry point sees it:
rem :LOCAL and a direct "start.bat stop". Demo uses its own port pair.
rem scripts\env-read.mjs mirrors dotenv semantics (BOM / spaces / inline # comments /
rem quotes / case), and invalid ports fall back to 3001 instead of leaking "abc".
set "BACKEND_PORT=3001"
set "WEB_PORT=5173"
set "DEMO_BACKEND_PORT=3101"
set "DEMO_WEB_PORT=5273"
set "DOCKER_PORT=3001"
set "ENV_TOKEN="
set "ENV_ACCT="
if /i "%~1"=="mock" goto :MOCK
where node >nul 2>nul
if not errorlevel 1 (
  for /f "usebackq tokens=1,* delims==" %%A in (`node "%APP%\scripts\env-read.mjs" all`) do (
    if "%%A"=="PORT"      set "BACKEND_PORT=%%B"
    if "%%A"=="HOST_PORT" set "DOCKER_PORT=%%B"
    if "%%A"=="TOKEN"     set "ENV_TOKEN=%%B"
    if "%%A"=="ACCOUNTS"  set "ENV_ACCT=%%B"
  )
)
if not defined ENV_TOKEN set "ENV_TOKEN=dev-token"
if not defined ENV_ACCT set "ENV_ACCT=0"

set "MODE=%~1"
if "%MODE%"=="" set "MODE=local"
if /i "%MODE%"=="local"       goto :LOCAL
if /i "%MODE%"=="accounts"    goto :ACCOUNTS
if /i "%MODE%"=="doctor"      goto :DOCTOR
if /i "%MODE%"=="docker"      goto :DOCKER
if /i "%MODE%"=="stop"        goto :STOP
if /i "%MODE%"=="stopdocker"  goto :STOPDOCKER
if /i "%MODE%"=="restart"     goto :RESTART
if /i "%MODE%"=="ports"       goto :PORTS
echo [ERROR] Unknown mode: %MODE%
echo         Use: local / mock / accounts / doctor / docker / stop / stopdocker
echo              restart / ports
goto :fail


rem ---------------------------------------------------------------------------
:LOCAL
rem ---------------------------------------------------------------------------
echo.
echo  LinkHub - local mode  ^(backend :%BACKEND_PORT% + frontend :%WEB_PORT%^)
echo  ---------------------------------------------------------------

call :CHECK_NODE
if errorlevel 1 goto :fail

rem Refuse to start twice, but first ask WHO owns the busy ports.
rem scripts\port-owner.mjs reads the command line / parent chain of the
rem listening processes, so a leftover LinkHub instance is reused instead of
rem being reported as "another program":
rem   0 = both ports free
rem   2 = both ports held by LinkHub itself (previous run still alive)
rem   4 = only one of them held by LinkHub (stale instance)
rem   3 = another program / unknown owner (keep the conservative message)
node "%APP%\scripts\port-owner.mjs" check %BACKEND_PORT% %WEB_PORT%
if errorlevel 4 goto :PORT_PARTIAL
if errorlevel 3 goto :PORT_FOREIGN
if errorlevel 2 goto :ALREADY_RUNNING
if errorlevel 1 goto :PORT_CHECK_FAILED
echo [env ] ports %BACKEND_PORT% / %WEB_PORT% are free.

rem [1/4] dependencies -------------------------------------------------------
if exist "%APP%\packages\server\node_modules\tsx\package.json" if exist "%APP%\packages\web\node_modules\vite\bin\vite.js" goto :DEPS_READY
set "PNPM=corepack pnpm"
where pnpm >nul 2>nul
if not errorlevel 1 for /f "tokens=1 delims=." %%V in ('pnpm --version') do if "%%V"=="9" set "PNPM=pnpm"
if "%PNPM%"=="corepack pnpm" (
  where corepack >nul 2>nul
  if errorlevel 1 (
    echo [ERROR] Install pnpm 9.15.9 with npm install -g pnpm@9.15.9, then reopen the terminal.
    goto :fail
  )
)
echo [1/4] Installing dependencies ^(first run only, please wait^) ...
pushd "%APP%"
call %PNPM% install --frozen-lockfile
if errorlevel 1 (
  popd
  echo [ERROR] Dependency install failed. Check your connection and use pnpm 9.15.9.
  goto :fail
)
popd
goto :DEPS_DONE
:DEPS_READY
echo [1/4] Dependencies already installed - skip.
:DEPS_DONE

rem [2/4] account status + point the frontend at the local backend ----------
rem Counts come from scripts\env-read.mjs (same uppercase MAIL_<KEY>_AUTH_CODE
rem rule as the server). Credential VALUES are never printed.
set "DEMO_TOKEN=%ENV_TOKEN%"
set "ACCT=%ENV_ACCT%"
if defined FORCED_MOCK (
  set "DEMO_TOKEN=dev-token"
  echo [acct] Isolated demo data and Mock connectors.
) else (
  if "%ACCT%"=="0" (
    echo [acct] No platform credentials found in .env.
    echo        Run "start.bat accounts" to configure real platform accounts.
  ) else (
    echo [acct] %ACCT% credential group^(s^) found in .env - real/auto channel.
    echo        Verify anytime with "start.bat doctor".
  )
)

rem Pass the local connection to Vite through the child process environment.
rem An explicit custom base in the env file is only used in regular mode.
set "WEBENV=%APP%\packages\web\.env"
set "CUSTOM_WEBENV="
if not defined FORCED_MOCK if exist "%WEBENV%" (
  findstr /i /r /c:"^VITE_API_BASE=http://127\.0\.0\.1:[0-9][0-9]*" "%WEBENV%" >nul
  if errorlevel 1 (
    findstr /i /r /c:"^VITE_API_BASE=." "%WEBENV%" >nul
    if not errorlevel 1 set "CUSTOM_WEBENV=1"
  )
)
if defined CUSTOM_WEBENV (
  echo [2/4] Using the custom backend from packages\web\.env.
) else (
  if not defined FORCED_MOCK if defined API_TOKEN set "DEMO_TOKEN=!API_TOKEN!"
  set "VITE_API_BASE=http://127.0.0.1:%BACKEND_PORT%"
  set "VITE_API_TOKEN=!DEMO_TOKEN!"
  if defined FORCED_MOCK set "VITE_SESSION_ONLY=false"
  echo [2/4] Using the local backend on port %BACKEND_PORT%.
)

rem [3/4] backend ------------------------------------------------------------
rem Pin SERVER_PORT to the validated value so a malformed .env cannot make the
rem server bind a different port than the health check / Web URL below.
set "SERVER_PORT=%BACKEND_PORT%"
echo [3/4] Starting backend on :%BACKEND_PORT% ...
start "LinkHub Server :%BACKEND_PORT%" /D "%APP%\packages\server" cmd /k node --import tsx "%APP%\packages\server\src\index.ts"

set "READY="
for /L %%i in (1,1,40) do (
  if not defined READY (
    curl -sf http://127.0.0.1:%BACKEND_PORT%/api/health >nul 2>nul
    if not errorlevel 1 set "READY=1"
    if not defined READY ping -n 2 127.0.0.1 >nul
  )
)
if not defined READY (
  echo [ERROR] Backend did not answer. Check the "LinkHub Server" window and run start.bat ports.
  goto :fail
) else (
  echo       Backend ready.
)

rem [4/4] frontend -----------------------------------------------------------
echo [4/4] Starting frontend on :%WEB_PORT% ...
start "LinkHub Web :%WEB_PORT%" /D "%APP%\packages\web" cmd /k node "%APP%\packages\web\node_modules\vite\bin\vite.js" --port %WEB_PORT% --strictPort

set "READY="
for /L %%i in (1,1,40) do (
  if not defined READY (
    curl -sf http://127.0.0.1:%WEB_PORT%/ >nul 2>nul
    if not errorlevel 1 set "READY=1"
    if not defined READY ping -n 2 127.0.0.1 >nul
  )
)
if not defined READY (
  echo [ERROR] Frontend did not answer. Check the "LinkHub Web" window and run start.bat ports.
  goto :fail
) else (
  echo       Frontend ready - opening browser ...
  if not "%LINKHUB_NO_BROWSER%"=="1" start "" http://127.0.0.1:%WEB_PORT%
)

echo.
echo  ===============================================================
echo   LinkHub is running
echo     Web      http://127.0.0.1:%WEB_PORT%
echo     API      http://127.0.0.1:%BACKEND_PORT%/api/health
if defined FORCED_MOCK echo     Mode     Isolated demo
echo.
echo   Accounts: start.bat accounts   ^|   Self-check: start.bat doctor
echo   Two console windows stay open (server + web).
echo   Close them, or run "start.bat stop", to stop everything.
echo  ===============================================================
echo.
echo Press any key to close THIS launcher window (services keep running).
pause >nul
exit /b 0


rem ---------------------------------------------------------------------------
:ALREADY_RUNNING
rem ---------------------------------------------------------------------------
rem Both ports are held by LinkHub itself: a previous run is still alive (most
rem often the two "LinkHub Server" / "LinkHub Web" console windows were left
rem open). Starting a second copy would only fail, so open the existing UI.
echo.
echo  LinkHub is already running  ^(backend :%BACKEND_PORT% / web :%WEB_PORT%^).
echo  Opening the web UI - no second instance was started.
if not "%LINKHUB_NO_BROWSER%"=="1" start "" http://127.0.0.1:%WEB_PORT%
echo.
if defined FORCED_MOCK (
  echo  To reload the demo: close its two windows and run start.bat mock.
) else (
  echo  To reload code / .env:  start.bat restart
)
echo  To stop normally:       close the "LinkHub Server" / "LinkHub Web" windows,
echo                          or run "start.bat stop".
echo.
echo Press any key to close THIS launcher window.
pause >nul
exit /b 0


rem ---------------------------------------------------------------------------
:PORT_PARTIAL
rem ---------------------------------------------------------------------------
echo.
echo [ERROR] LinkHub is only partly running: one of the ports is still held
echo         by a leftover LinkHub process while the other one is free.
echo.
if defined FORCED_MOCK (
  echo         Close the remaining LinkHub demo window on port %BACKEND_PORT% or %WEB_PORT%.
  echo         Then try start.bat mock again.
  goto :fail
)
echo         Run "start.bat restart" to stop the stale instance and start fresh,
echo         or close the leftover "LinkHub Server" / "LinkHub Web" window.
goto :fail


rem ---------------------------------------------------------------------------
:PORT_FOREIGN
rem ---------------------------------------------------------------------------
echo.
echo [ERROR] Port %BACKEND_PORT% or %WEB_PORT% is already in use by another program.
if defined FORCED_MOCK (
  echo         Run start.bat ports to identify the program using the demo port.
  echo         After closing that program, try start.bat mock again.
  goto :fail
)
echo         Edit SERVER_PORT in unimsg-connector\.env to use a different
echo         backend port, or close the program that owns it.
echo         Use start.bat ports to identify the program using the port.
echo         Read-only diagnosis:  start.bat ports
echo         LinkHub leaves other programs running.
goto :fail


rem ---------------------------------------------------------------------------
:PORT_CHECK_FAILED
rem ---------------------------------------------------------------------------
echo.
echo [ERROR] Could not verify whether ports %BACKEND_PORT% / %WEB_PORT% are free.
echo         Run "start.bat ports" for a read-only diagnosis.
echo         Close any leftover LinkHub window for this mode and retry.
goto :fail


rem ---------------------------------------------------------------------------
:MOCK
rem ---------------------------------------------------------------------------
rem Use an isolated data directory and bypass the saved platform configuration.
set "BACKEND_PORT=%DEMO_BACKEND_PORT%"
set "WEB_PORT=%DEMO_WEB_PORT%"
set "LINKHUB_SKIP_ENV_FILE=true"
set "DATA_DIR=%APP%\.tmp\launcher-demo"
set "DATA_FILE=none"
set "USERS_FILE=%DATA_DIR%\users.json"
set "FEISHU_USER_TOKEN_FILE=%DATA_DIR%\feishu-user-token.json"
set "FEISHU_USER_STATE_FILE=%DATA_DIR%\feishu-user-receive.json"
set "API_TOKEN=dev-token"
set "NODE_ENV=development"
set "AUTH_REQUIRE_LOGIN=auto"
set "SERVER_HOST=127.0.0.1"
set "FEISHU_MODE=mock"
set "DINGTALK_MODE=mock"
set "WECHAT_MODE=mock"
set "MAIL_MODE=mock"
set "LLM_PROVIDER=mock"
set "OCR_PROVIDER=mock"
set "DINGTALK_STREAM=false"
set "MAIL_ENABLED=false"
set "FORCED_MOCK=1"
echo [env ] Demo mode for all five platforms.
goto :LOCAL


rem ---------------------------------------------------------------------------
:ACCOUNTS
rem ---------------------------------------------------------------------------
echo.
echo  LinkHub - platform account setup
echo  ---------------------------------------------------------------
if not exist "%APP%\.env" (
  copy /y "%APP%\.env.example" "%APP%\.env" >nul
  echo [1/2] Created unimsg-connector\.env from the template.
) else (
  echo [1/2] Existing .env found - kept untouched.
)
echo [2/2] Fill in the settings for your platform and save.
echo.
echo  IMPORTANT: .env is git-ignored on purpose. Cloning or syncing the repo
echo  will NOT bring credentials over. Copy the file manually when you switch
echo  machines or workspaces, otherwise the app silently falls back to MOCK.
echo.
echo  Guide: docs\swap-accounts.md    Self-check: start.bat doctor
if not "%LINKHUB_NO_EDITOR%"=="1" start "" notepad "%APP%\.env"
echo.
echo Press any key to close this window after saving the file.
pause >nul
exit /b 0


rem ---------------------------------------------------------------------------
:DOCTOR
rem ---------------------------------------------------------------------------
echo.
echo  LinkHub - read-only account self-check
echo  ---------------------------------------------------------------
set "PNPM=pnpm"
where pnpm >nul 2>nul
if errorlevel 1 set "PNPM=corepack pnpm"
pushd "%APP%"
call %PNPM% --filter @unimsg/server run doctor
set "DOC_RC=!ERRORLEVEL!"
popd
echo.
echo Doctor exit code: %DOC_RC%  ^(0 = all checks passed^)
echo Press any key to close this window.
pause >nul
exit /b %DOC_RC%


rem ---------------------------------------------------------------------------
:DOCKER
rem ---------------------------------------------------------------------------
echo.
echo  LinkHub - Docker mode  ^(single container, host port %DOCKER_PORT%^)
echo  ---------------------------------------------------------------
where docker >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Docker not found. Install Docker Desktop and start its engine.
  goto :fail
)
pushd "%APP%"
docker compose up -d --build
if errorlevel 1 (
  popd
  echo [ERROR] docker compose failed. Is the Docker engine running?
  echo         See docs\deploy.md for offline docker save/load instructions.
  goto :fail
)
docker compose ps
popd
echo.
echo   Web      http://127.0.0.1:%DOCKER_PORT%
echo   Account  Register or sign in through the browser.
echo   Stop     start.bat stopdocker   or   docker compose down
start "" http://127.0.0.1:%DOCKER_PORT%
echo.
echo Press any key to close THIS launcher window (container keeps running).
pause >nul
exit /b 0


rem ---------------------------------------------------------------------------
:STOP
rem ---------------------------------------------------------------------------
echo.
echo  Stopping this checkout's local and demo services ...
call :CHECK_NODE
if errorlevel 1 exit /b 1
node "%APP%\scripts\port-owner.mjs" stop %BACKEND_PORT% 5173 %DEMO_BACKEND_PORT% %DEMO_WEB_PORT%
exit /b %ERRORLEVEL%


rem ---------------------------------------------------------------------------
:RESTART
rem ---------------------------------------------------------------------------
rem Safe recycle: stop only the listeners that scripts\port-owner.mjs proves
rem belong to this repository, then fall through to the normal local launch.
echo.
echo  LinkHub - restart (stop LinkHub's own old processes, then start again)
echo  ---------------------------------------------------------------
call :CHECK_NODE
if errorlevel 1 goto :fail
node "%APP%\scripts\port-owner.mjs" stop %BACKEND_PORT% 5173
if errorlevel 2 (
  echo.
  echo [ERROR] Some ports are held by programs that are NOT LinkHub; they were
  echo         left untouched. Close them ^(or change SERVER_PORT in .env^) and
  echo         run "start.bat" again.
  goto :fail
)
if errorlevel 1 (
  echo.
  echo [ERROR] Could not stop the old LinkHub processes.
  echo         Close the "LinkHub Server" / "LinkHub Web" windows manually, then retry.
  goto :fail
)
echo  Old LinkHub instance stopped (if one was running).
echo  If the old "LinkHub Server" / "LinkHub Web" windows are still open,
echo  close them - fresh ones are opened below.
echo.
goto :LOCAL


rem ---------------------------------------------------------------------------
:PORTS
rem ---------------------------------------------------------------------------
echo.
echo  LinkHub - port owner check (read-only, nothing is stopped)
echo  ---------------------------------------------------------------
call :CHECK_NODE
if errorlevel 1 goto :fail
node "%APP%\scripts\port-owner.mjs" check %BACKEND_PORT% 5173
set "PORT_STATE=%ERRORLEVEL%"
echo.
if "%PORT_STATE%"=="0" echo  Both ports are free - "start.bat" will start LinkHub.
if "%PORT_STATE%"=="2" echo  LinkHub is already running on both ports - just open the web UI.
if "%PORT_STATE%"=="3" echo  At least one port is held by a program that is NOT LinkHub.
if "%PORT_STATE%"=="4" echo  A leftover LinkHub process still holds one port - "start.bat restart" cleans it.
echo.
echo  Demo ports:
node "%APP%\scripts\port-owner.mjs" check %DEMO_BACKEND_PORT% %DEMO_WEB_PORT%
echo.
echo Press any key to close this window.
pause >nul
exit /b 0


rem ---------------------------------------------------------------------------
:STOPDOCKER
rem ---------------------------------------------------------------------------
echo.
echo  Stopping Docker stack ...
pushd "%APP%"
docker compose down
popd
exit /b 0


rem ---------------------------------------------------------------------------
:CHECK_NODE
rem ---------------------------------------------------------------------------
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js 22.13+ from https://nodejs.org
  exit /b 1
)
node -e "require('node:sqlite')" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] LinkHub requires Node.js 22.13+ with built-in SQLite. Upgrade Node.js and reopen the terminal.
  exit /b 1
)
exit /b 0


rem ---------------------------------------------------------------------------
:fail
rem ---------------------------------------------------------------------------
echo.
echo  Launch failed. See the messages above.
echo  Docs: README.md  /  docs\quickstart.md  /  docs\deploy.md
echo.
pause
exit /b 1
