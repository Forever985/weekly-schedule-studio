@echo off
setlocal
REM ===================================================================
REM  Package for distribution   (intentionally pure ASCII)
REM
REM  Usage:  package.bat
REM
REM  All Chinese filenames live in tools\make_zip.py, not here.
REM  A .bat that contains Chinese breaks on some code pages (936/65001),
REM  so this file stays ASCII-only and just calls python.
REM
REM  What gets produced:
REM    dist\release\<ChineseName>.exe   renamed copy for end users
REM    dist\<ChineseName>-v1.0.zip      what you send to someone
REM ===================================================================
set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"

if not exist "%ROOT%\dist\WeeklyScheduleStudio.exe" (
  echo ERROR: dist\WeeklyScheduleStudio.exe not found. Run build.bat first.
  exit /b 1
)

echo [1/2] building package ...
python "%ROOT%\tools\make_zip.py" "%ROOT%"
if errorlevel 1 (
  echo ERROR: package failed
  exit /b 1
)

echo [2/2] done.
echo.
echo   Receiver needs the WebView2 runtime. Win11 and recent Win10
echo   already have it. If missing, the app shows a dialog with a
echo   download link instead of crashing.
echo.
pause
endlocal & exit /b 0