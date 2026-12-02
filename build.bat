@echo off
setlocal enabledelayedexpansion
REM ===================================================================
REM  Weekly Schedule Studio - build script   (intentionally pure ASCII)
REM
REM  Usage:  build.bat          build dist\WeeklyScheduleStudio.exe
REM          build.bat run      build then launch
REM          build.bat clean    remove .build and dist
REM
REM  No vcvars64.bat is used on purpose: it shells out to reg.exe, which
REM  some locked-down machines block. We assemble PATH/INCLUDE/LIB by hand.
REM ===================================================================
set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"
set "SRC=%ROOT%\src"
set "OUT=%ROOT%\dist"
set "OBJ=%ROOT%\.build\obj"
set "WV2=%ROOT%\.build\wv2"
set "WV2VER=1.0.4370.26"

if /i "%~1"=="clean" (
  if exist "%ROOT%\.build" rmdir /s /q "%ROOT%\.build"
  if exist "%OUT%" rmdir /s /q "%OUT%"
  echo cleaned.
  endlocal & exit /b 0
)

REM ---------------------------------------------------------------- 1. WebView2 SDK
if not exist "%WV2%\build\native\include\WebView2.h" (
  echo [1/5] fetching WebView2 SDK %WV2VER% ...
  if not exist "%ROOT%\.build" mkdir "%ROOT%\.build"
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';" ^
    "$z=Join-Path '%ROOT%\.build' 'wv2.zip';" ^
    "Invoke-WebRequest -UseBasicParsing -Uri 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/%WV2VER%' -OutFile $z;" ^
    "Expand-Archive -LiteralPath $z -DestinationPath '%WV2%' -Force"
  if errorlevel 1 ( echo ERROR: could not fetch WebView2 SDK & exit /b 1 )
  if not exist "%WV2%\build\native\include\WebView2.h" (
    echo ERROR: SDK layout unexpected, WebView2.h missing & exit /b 1
  )
) else (
  echo [1/5] WebView2 SDK present.
)

REM ---------------------------------------------------------------- 2. locate MSVC
echo [2/5] locating MSVC toolchain ...
set "VSDIR="
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" (
  for /f "usebackq tokens=*" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2^>nul`) do set "VSDIR=%%i"
)
if not defined VSDIR (
  for %%d in (
    "%ProgramFiles%\Microsoft Visual Studio\2022\Enterprise"
    "%ProgramFiles%\Microsoft Visual Studio\2022\Professional"
    "%ProgramFiles%\Microsoft Visual Studio\2022\Community"
    "%ProgramFiles%\Microsoft Visual Studio\2022\BuildTools"
    "%ProgramFiles(x86)%\Microsoft Visual Studio\2022\BuildTools"
    "%ProgramFiles(x86)%\Microsoft Visual Studio\2019\BuildTools"
  ) do (
    if not defined VSDIR if exist "%%~d\VC\Tools\MSVC" set "VSDIR=%%~d"
  )
)
if not defined VSDIR ( echo ERROR: no Visual Studio with C++ tools found & exit /b 1 )
echo        VS      : %VSDIR%

set "MSVCROOT="
for /f "delims=" %%i in ('dir /b /ad /o-n "%VSDIR%\VC\Tools\MSVC" 2^>nul') do (
  if not defined MSVCROOT set "MSVCROOT=%VSDIR%\VC\Tools\MSVC\%%i"
)
if not defined MSVCROOT ( echo ERROR: MSVC toolset directory missing & exit /b 1 )
echo        toolset : %MSVCROOT%

REM ---------------------------------------------------------------- 3. locate Win SDK
REM  layout: %SDKBASE%\Include\<ver>\um
REM          %SDKBASE%\Lib\<ver>\um\x64
REM          %SDKBASE%\bin\<ver>\x64\rc.exe
set "SDKBASE=%ProgramFiles(x86)%\Windows Kits\10"
set "SDKVER="
for /f "delims=" %%i in ('dir /b /ad /o-n "%SDKBASE%\Include" 2^>nul') do (
  if not defined SDKVER if exist "%SDKBASE%\Lib\%%i\um\x64" set "SDKVER=%%i"
)
if not defined SDKVER ( echo ERROR: Windows 10/11 SDK not found & exit /b 1 )
set "SDKROOT=%SDKBASE%\Include\%SDKVER%"
echo        sdk     : %SDKVER%

REM ---------------------------------------------------------------- 4. env
set "PATH=%MSVCROOT%\bin\Hostx64\x64;%SDKBASE%\bin\%SDKVER%\x64;%PATH%"
set "INCLUDE=%MSVCROOT%\include;%SDKROOT%\um;%SDKROOT%\shared;%SDKROOT%\ucrt;%SDKROOT%\winrt;%WV2%\build\native\include"
set "LIB=%MSVCROOT%\lib\x64;%SDKBASE%\Lib\%SDKVER%\um\x64;%SDKBASE%\Lib\%SDKVER%\ucrt\x64;%WV2%\build\native\x64"

if not exist "%OUT%" mkdir "%OUT%"
if not exist "%OBJ%" mkdir "%OBJ%"

REM ---------------------------------------------------------------- 5. build
echo [3/5] compiling resources ...
pushd "%ROOT%"
rc /nologo /fo "%OBJ%\app.res" /I "%SRC%" "%SRC%\app.rc"
if errorlevel 1 ( echo ERROR: rc failed & popd & exit /b 1 )
popd

echo [4/5] compiling and linking ...
cl /nologo /std:c++17 /EHsc /O2 /MT /GS /W3 /utf-8 ^
   /DUNICODE /D_UNICODE /DNOMINMAX /DWIN32_LEAN_AND_MEAN ^
   /I "%WV2%\build\native\include" /I "%SRC%" ^
   /Fo"%OBJ%\\" /Fd"%OBJ%\\" ^
   "%SRC%\main.cpp" ^
   /link /SUBSYSTEM:WINDOWS /OUT:"%OUT%\WeeklyScheduleStudio.exe" ^
   /MANIFEST:EMBED /MANIFESTINPUT:"%SRC%\app.manifest" ^
   "%OBJ%\app.res" ^
   "%WV2%\build\native\x64\WebView2LoaderStatic.lib"
if errorlevel 1 ( echo ERROR: build failed & exit /b 1 )

echo [5/5] done.
echo.
for %%f in ("%OUT%\WeeklyScheduleStudio.exe") do echo   BUILD OK  %%~zf bytes  -^>  %OUT%\WeeklyScheduleStudio.exe
echo.
echo   NOTE: web\ resources are embedded into the exe as RCDATA.
echo         Any edit to web\*.html / *.css / js\*.js REQUIRES a rebuild,
echo         otherwise the exe still serves the OLD code and tests will lie.
echo         (node tools/verify.js runs the exe, not the source files.)

if /i "%~1"=="run" start "" "%OUT%\WeeklyScheduleStudio.exe"
endlocal
exit /b 0