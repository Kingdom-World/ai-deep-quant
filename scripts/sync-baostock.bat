@echo off
rem Daily Baostock sync (calendar + kline archive + PIT finance snapshot).
rem Scheduled by schtasks "AIQuant-BaostockSync" daily 06:00. Log appended to logs\baostock-sync.log
rem 2026-11-02 FIX: this file MUST stay CRLF + ASCII-only. On 2026-10-29 it was
rem   accidentally rewritten with LF-only endings + UTF-8 Chinese comments, which broke
rem   cmd parsing - every scheduled run since then failed instantly (lastResult=1,
rem   no log line, no python process). Do NOT reintroduce non-ASCII or LF endings here.
setlocal
set ROOT=%~dp0..
cd /d "%ROOT%"
if not exist logs mkdir logs
echo ===== %date% %time% ===== >> logs\baostock-sync.log
rem -u disables output buffering: with redirection Python buffers in 4KB chunks,
rem   so a long run looks like "nothing happened" in the log (bit us on 2026-10-29).
python -u scripts\sync_baostock.py %* >> logs\baostock-sync.log 2>&1
if errorlevel 1 (
  echo [sync] FAILED with code %errorlevel% >> logs\baostock-sync.log
  exit /b 1
)
rem keep log under ~2MB
powershell -NoProfile -Command "$f='logs\baostock-sync.log'; if ((Get-Item $f -ErrorAction SilentlyContinue).Length -gt 2MB) { Get-Content $f -Tail 2000 | Set-Content $f }"
endlocal
