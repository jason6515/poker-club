@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0.."

set BRANCH=%1
if "%BRANCH%"=="" for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD') do set BRANCH=%%b
if "%BRANCH%"=="HEAD" (
  echo 当前处于游离 HEAD，请指定分支名：scripts\push-all.bat main
  exit /b 1
)

set FAIL=0
echo ==^> push %BRANCH% -^> github
git push github %BRANCH%:%BRANCH% || set FAIL=1
echo ==^> push %BRANCH% -^> gitee
git push gitee %BRANCH%:%BRANCH% || set FAIL=1

if not "%FAIL%"=="0" (
  echo 同步未全部成功，请检查上面的错误
  exit /b 1
)
echo GitHub 与 Gitee 均已更新
