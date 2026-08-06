@echo off
REM Convenience launcher. The tool now creates its own directories, so this only
REM forwards arguments and keeps a log. A cross-platform entrypoint is planned.

if not exist log.txt (
  echo. > log.txt
  echo created log.txt
)

echo == %date% - %time% >> log.txt
echo.

REM %* forwards every argument, not just the first, and 2>&1 keeps errors in the
REM log instead of discarding them.
npm start -- %* >> log.txt 2>&1
