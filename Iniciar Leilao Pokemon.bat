@echo off
setlocal
title Leilao Pokemon - Bot WhatsApp
echo Sincronizando o horario do Windows...
w32tm.exe /resync >nul 2>&1
if errorlevel 1 (
  powershell.exe -NoProfile -Command "try { $sync = Start-Process -FilePath ($env:SystemRoot + '\System32\cmd.exe') -ArgumentList '/d /c net start w32time >nul 2>&1 & w32tm.exe /resync >nul 2>&1' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ErrorAction Stop; exit $sync.ExitCode } catch { exit 1 }"
  if errorlevel 1 (
    echo Nao foi possivel sincronizar o horario. O bot vai iniciar mesmo assim.
  ) else (
    echo Horario sincronizado.
  )
) else (
  echo Horario sincronizado.
)
cd /d "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js nao encontrado. Instale o Node.js 24 ou superior.
  pause
  exit /b 1
)
node.exe "scripts\open-bot.mjs"
if errorlevel 1 (
  echo.
  echo O bot nao iniciou corretamente. Leia o aviso acima.
  pause
  exit /b 1
)
endlocal
