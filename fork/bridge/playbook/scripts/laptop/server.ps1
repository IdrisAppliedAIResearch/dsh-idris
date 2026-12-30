# Runs on the laptop. Starts a second model server with the model's own settings, taken from its Strata profile or its
# scheduled task, plus the few things under test; runs measure.py against it; and stops it again. The usual model must be
# unloaded first.
#
#   -Profile   the Strata profile whose settings are used     -Strata    the folder of the Strata terminal program
#   -Task      or a scheduled task of a llama-server          -Command   or its command line:  & 'server.exe' options
#   -Port      a port nobody uses                             -Context   another context size
#   -Cache     another format of the cache (--kv), Strata only
#   -Engine    another server program                         -Add       more options, for example an image tower
#   -Python    a python.exe                                   -Measure   what measure.py should do: text, or picture files
param([string]$Profile, [string]$Strata, [string]$Task, [string]$Command, [int]$Port, [int]$Context, [string]$Cache, [string]$Engine,
      [string]$Add, [string]$Python, [string]$Measure)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$log = Join-Path $PSScriptRoot 'server.log'
if ($Profile) {
    # The profile names a run config. A copy of it is changed; the profile itself is not touched.
    $env:PYTHONUTF8 = '1'; $env:PYTHONNOUSERSITE = '1'
    $config = & "$Strata\python\python.exe" "$Strata\strata.py" profile show $Profile | Out-String | ConvertFrom-Json
    $config = Get-Content $config.profile.source_config -Raw -Encoding UTF8 | ConvertFrom-Json
    $config.log = Join-Path $PSScriptRoot 'engine.log'
    foreach ($list in 'args', 'args_written', 'args_derived' | Where-Object { $config.$_ }) {
        $all = [Collections.ArrayList]@($config.$list)
        foreach ($change in @('--ctx', $Context), @('--max-context', $Context), @('--kv', $Cache)) {
            $at = $all.IndexOf($change[0])
            if ($change[1] -and $at -ge 0) { $all[$at + 1] = "$($change[1])" }
        }
        if ($Add) { $all.AddRange(@($Add -split ' ')) }
        $config.$list = @($all)
    }
    $copy = Join-Path $PSScriptRoot 'run.json'
    [IO.File]::WriteAllText($copy, ($config | ConvertTo-Json -Depth 30))
    $info = New-Object Diagnostics.ProcessStartInfo "$Strata\python\python.exe", "`"$Strata\strata.py`" serve --profile `"$copy`" --host 127.0.0.1 --port $Port --quiet"
} else {
    if (-not $Command) { $Command = (Get-ScheduledTask $Task).Actions[0].Arguments }
    $parts = [regex]::Match($Command, "& '([^']+)' (.*?)`"?$")
    if (-not $parts.Success) { throw "cannot read the server's command line from the task $Task" }
    $options = $parts.Groups[2].Value -replace ' --log-file \S+', '' -replace "'", '"' -replace '(?<=--port )\d+', $Port
    if ($Context) { $options = $options -replace '(?<=(^| )(-c|--ctx) )\d+', $Context }
    $info = New-Object Diagnostics.ProcessStartInfo $(if ($Engine) { $Engine } else { $parts.Groups[1].Value }), "$options $Add --log-file `"$log`""
}
$info.UseShellExecute = $false; $info.CreateNoWindow = $true
$began = Get-Date
$server = [Diagnostics.Process]::Start($info)
try {
    for ($i = 0; $i -lt 300; $i++) {
        try { if ((Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2).status -eq 'ok') { break } } catch { }
        if ($server.HasExited) { throw 'the server did not start: ' + ((Get-Content $log, "$PSScriptRoot\engine.log" -Tail 5 -ErrorAction SilentlyContinue) -replace '\x1b\[[0-9;]*m', '' -join ' / ') }
        Start-Sleep -Milliseconds 500
    }
    "loaded in $([int]((Get-Date) - $began).TotalSeconds) s"
    if ($Profile) { Get-Content (Join-Path $PSScriptRoot 'engine.log') | Where-Object { $_ -match 'ready.*kv|KV cache|kv.*resident|expert cache.*(GiB|MiB|slots)' } | Select-Object -Last 4 }
    & $Python "$PSScriptRoot\measure.py" "http://127.0.0.1:$Port" @($Measure -split ' ')
    if ($LASTEXITCODE) { throw 'the measurement failed' }
} finally {
    # The program on the port may have been started by a launcher, and may have started the engine itself: all have to go.
    $ids = @(@((Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue).OwningProcess) + $server.Id | Select-Object -Unique)
    $ids += @(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -in $ids } | ForEach-Object { $_.ProcessId })
    foreach ($id in $ids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 40 -and (Get-Process -Id $ids -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }
    Start-Sleep 2                                                # until the graphics driver has its memory back
}
