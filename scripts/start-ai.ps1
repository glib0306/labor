# Starts the local ILWMS AI engine (Python 3.7+, standard library only, CPU only).
# Listens on 127.0.0.1:5051 (pass -- --port N to change it; then set AI_ENGINE_URL for the backend).
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..\ai-engine')
try { python server.py @args; exit $LASTEXITCODE } finally { Pop-Location }
