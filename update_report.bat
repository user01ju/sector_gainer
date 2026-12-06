@echo off
cd /d "%~dp0"

echo === [0/6] Sync with remote (CI also commits data) ===
git pull --ff-only
if errorlevel 1 (
  echo *** local diverged from remote - resolve manually before running ***
  goto :fail
)

echo === [1/6] Fetch daily quotes (last 7 days, skip existing/holidays) ===
node scripts\fetch_daily.mjs --backfill 7
if errorlevel 1 goto :fail

echo === [2/6] Fetch ex-rights reference prices ===
node scripts\fetch_exrights.mjs --backfill 7
if errorlevel 1 goto :fail

echo === [3/6] Fetch market indices ===
node scripts\fetch_index.mjs
if errorlevel 1 goto :fail

echo === [4/6] Fetch stock futures list (failure keeps old list) ===
node scripts\fetch_futures.mjs

echo === [4b/6] Fetch foreign TX open interest (failure keeps old file) ===
node scripts\fetch_taifex_oi.mjs

echo === [4c/6] Fetch margin ratio (failure keeps old file) ===
node scripts\fetch_margin.mjs

echo === [4d/6] Fetch VIXTWN (failure keeps old file) ===
node scripts\fetch_vix.mjs

echo === [4e/6] Fetch monthly revenue (failure keeps old file) ===
node scripts\fetch_revenue.mjs

echo === [5/6] Build report ===
node scripts\build_report.mjs
if errorlevel 1 goto :fail

echo Done. Opening report...
start "" "%~dp0docs\index.html"

echo === [6/6] Commit and push ===
git add data docs README.md
git diff --cached --quiet
if not errorlevel 1 (
  echo No changes to commit.
) else (
  git commit -m "Daily update (manual)"
  git push
  if errorlevel 1 (
    echo *** push failed - run "git push" manually later ***
    pause
  )
)
pause
exit /b 0


:fail
echo.
echo *** FAILED - see error above ***
pause
exit /b 1
