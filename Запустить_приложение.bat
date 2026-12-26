@echo off
chcp 65001 >nul
cd /d "%~dp0"

where py >nul 2>nul
if not errorlevel 1 (
    py -3 serve.py
    goto :end
)

where python >nul 2>nul
if not errorlevel 1 (
    python serve.py
    goto :end
)

echo Не найден Python 3. Установите его с https://www.python.org/downloads/
pause
:end
