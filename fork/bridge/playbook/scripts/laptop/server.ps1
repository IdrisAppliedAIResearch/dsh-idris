# Runs on the laptop. Starts a second model server with the model's own settings, taken from its scheduled task, plus the
# few things under test; runs measure.py against it; and stops it again. The usual model must be unloaded first.
#
#   -Task      the scheduled task whose settings are used     -Command   or its command line:  & 'server.exe' options
#   -Port      a port nobody uses                             -Context   another context size
#   -Engine    another server program                         -Add       more options, for example an image tower
#   -Python    a python.exe                                   -Measure   what measure.py should do: text, or picture files
param([string]$Task, [string]$Command, [int]$Port, [int]$Context, [string]$Engine, [string]$Add, [string]$Python, [string]$Measure)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
if (-not $Command) { $Command = (Get-ScheduledTask $Task).Actions[0].Arguments }
$parts = [regex]::Match($Command, "& '([^']+)' (.*?)`"?$")
if (-not $parts.Success) { throw "cannot read the server's command line from the task $Task" }
$options = $parts.Groups[2].Value -replace ' --log-file \S+', '' -replace "'", '"' -replace '(?<=--port )\d+', $Port
if ($Context) { $options = $options -replace '(?<=(^| )(-c|--ctx) )\d+', $Context }
$log = Join-Path $PSScriptRoot 'server.log'
$info = New-Object Diagnostics.ProcessStartInfo $(if ($Engine) { $Engine } else { $parts.Groups[1].Value }), "$options $Add --log-file `"$log`""
$info.UseShellExecute = $false; $info.CreateNoWindow = $true
$began = Get-Date
$server = [Diagnostics.Process]::Start($info)
try {
    for ($i = 0; $i -lt 300; $i++) {
        try { if ((Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2).status -eq 'ok') { break } } catch { }
        if ($server.HasExited) { throw 'the server did not start: ' + ((Get-Content $log -Tail 5 -ErrorAction SilentlyContinue) -replace '\x1b\[[0-9;]*m', '' -join ' / ') }
        Start-Sleep -Milliseconds 500
    }
    "loaded in $([int]((Get-Date) - $began).TotalSeconds) s"
    & $Python "$PSScriptRoot\measure.py" "http://127.0.0.1:$Port" @($Measure -split ' ')
    if ($LASTEXITCODE) { throw 'the measurement failed' }
} finally {
    # A launcher such as serve.py starts the real server, so both have to go.
    $ids = @((Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue).OwningProcess) + $server.Id | Select-Object -Unique
    foreach ($id in $ids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 40 -and (Get-Process -Id $ids -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }
    Start-Sleep 2                                                # until the graphics driver has its memory back
}
