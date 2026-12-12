@echo off
setlocal

set "BOT_DIR=%~dp0"
set "BACKEND_HOST=%~1"
set "BACKEND_PORT=%~2"
if "%BACKEND_HOST%"=="" set /p "BACKEND_HOST=IP del servidor: "
if "%BACKEND_HOST%"=="" (
  echo Error: debes ingresar una IP o dominio de servidor.
  exit /b 1
)
if "%BACKEND_PORT%"=="" set /p "BACKEND_PORT=Puerto (Enter = 25565): "
if "%BACKEND_PORT%"=="" set "BACKEND_PORT=25565"

echo Iniciando ViaProxy (26.1 ^<-^> %BACKEND_HOST%:%BACKEND_PORT%)...
start "ViaProxy" /D "%BOT_DIR%viaproxy" java -jar ViaProxy-3.5.0.jar cli --bind-address 127.0.0.1:25568 --backend-address %BACKEND_HOST%:%BACKEND_PORT% --auth-method NONE --chat-signing false

timeout /t 6 /nobreak >nul

echo Iniciando GrannyMinner (modo solo terminal)...
cd /D "%BOT_DIR%"
node granny-swarm.js
