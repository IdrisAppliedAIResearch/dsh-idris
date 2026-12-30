# switch-local-model.ps1 - loads one of the laptop's models, or none.
# Usage: .\switch-local-model.ps1 qwen4 | muse | off | default | address
#   default: what a chat asks for that needs any model. The one that is loaded or just being loaded, otherwise Muse.
#   address: only llama-swap, without a model. DSH and OpenCode ask for that when they start.
# The models are behind llama-swap, http://127.0.0.1:8000/v1 (llm-control\llama-swap.yaml): a request loads the model
# that it names. "off" unloads the model. While DSH or OpenCode runs, llama-swap itself stays, so that the next choice
# of a model there works; otherwise it ends as well. After a change to a model's settings: off, then the model.
# Nothing starts at boot. Source: agent-channel\laptop on the desktop, copied here by deploy_bridge.py.
param([Parameter(Mandatory = $true)][ValidateSet('qwen4', 'muse', 'off', 'default', 'address')]$Model)

$ErrorActionPreference = 'Continue'
$Swap = 'http://127.0.0.1:8000'
$Root = '__LAPTOP_HOME__\llm-control'
$Log = "$Root\logs\switch-local-model.log"
$Paused = "$Root\logs\llama-swap.paused"
$Ids = @{ muse = 'glimmer-gsq-rco-iq3_xxs'; qwen4 = 'qwen4-35b-a3b-ud-q4_k_xl' }
$Strata = '__LAPTOP_HOME__\strata\strata-control-0.1.98\bin\strata.cmd'

function Say($m) {
    $line = '[' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '] ' + $m
    try { Add-Content -LiteralPath $Log -Value $line -Encoding utf8 } catch {}
    Write-Host $line
}
function Test-Swap { try { $null = Invoke-RestMethod "$Swap/running" -TimeoutSec 3; $true } catch { $false } }
function Get-Entry { (Invoke-RestMethod "$Swap/running" -TimeoutSec 5).running }
function Test-Ready([string]$Id) { [bool](Get-Entry | Where-Object { $_.model -eq $Id -and $_.state -eq 'ready' }) }
function Get-Launcher {
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match '-File\s+\S*serve-swap\.ps1' }
}
function Get-Open([int[]]$Ports) { @(Get-NetTCPConnection -LocalPort $Ports -State Listen -ErrorAction SilentlyContinue) }
function Get-GpuUsed { try { [int]((nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits).Trim()) } catch { -1 } }
function Test-Working {
    # An agent asks again within seconds of its last answer. A model that is being loaded was asked for by somebody.
    foreach ($port in 8080, 8081) {
        try { if (@(Invoke-RestMethod "http://127.0.0.1:$port/slots" -TimeoutSec 3) | Where-Object { $_.is_processing }) { return $true } } catch { }
    }
    try {
        $last = @((Invoke-RestMethod "$Swap/api/metrics/activity?limit=1" -TimeoutSec 3).data)[0]
        return [bool]($last -and ((Get-Date) - [datetime]$last.timestamp).TotalSeconds -lt 10)
    } catch { return $false }
}
function Stop-Model {
    if ((Test-Swap) -and (Get-Open 3091, 3092, 4096)) {
        # Stopped means stopped, also for an agent that is at work: it would load the model again with its next step. So
        # llama-swap refuses requests until that agent has given up; serve-swap.ps1 ends that after four minutes.
        $how = 'unload'
        if (Test-Working) { $how = 'pause'; New-Item -ItemType File -Force $Paused | Out-Null }
        $null = Invoke-RestMethod "$Swap/api/models/$how" -Method Post -TimeoutSec 60
        # With no model loaded, serve-swap.ps1 reads new settings within seconds. The next model has to find them.
        for ($i = 0; $i -lt 30 -and (Get-FileHash "$Root\llama-swap.yaml").Hash -ne (Get-Content "$Root\logs\llama-swap.settings" -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
    } else {
        try { $null = Invoke-RestMethod "$Swap/api/models/unload" -Method Post -TimeoutSec 30 } catch {}   # the gentle way first
        Get-Launcher | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }   # takes the rest with it
        for ($i = 0; $i -lt 20 -and (Get-Open 8000); $i++) { Start-Sleep -Milliseconds 500 }
    }
    for ($i = 0; $i -lt 20 -and (Get-Open 8080, 8081); $i++) { Start-Sleep -Milliseconds 500 }
    if (Get-Open 8080, 8081) {
        # Started past llama-swap, as a background service of Strata, for example by `strata launch`.
        Get-ChildItem "$env:LOCALAPPDATA\Strata\runtime\*.json" | Where-Object { $_.BaseName -notlike '*.*' } | ForEach-Object {
            $null = & $Strata runtime stop --profile $_.BaseName --wait 60 2>&1
        }
        for ($i = 0; $i -lt 60 -and (Get-Open 8080, 8081); $i++) { Start-Sleep -Milliseconds 500 }
        if ($still = Get-Open 8080, 8081) { throw ("port {0} on the laptop is still in use" -f $still[0].LocalPort) }
    }
    for ($i = 0; $i -lt 20 -and (Get-GpuUsed) -ge 1000; $i++) { Start-Sleep -Milliseconds 500 }           # until the driver has it back
    # What an engine that was ended leaves behind: an empty folder per start, and its memory of long chats, which is gigabytes.
    Remove-Item "$env:TEMP\strata-vision-*", "$env:LOCALAPPDATA\Strata\Strata-data\conversation-spill\*" -Recurse -Force -ErrorAction SilentlyContinue
}
function Start-Swap {
    if (Test-Swap) { return }
    if (Get-Launcher) {                                          # it has died just now, and its launcher brings it back
        for ($i = 0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 500; if (Test-Swap) { return } }
        Get-Launcher | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    }
    Say 'starting llama-swap'
    # Through WMI, outside of whoever calls this: Windows ends everything a remote connection or an agent's shell has
    # started as soon as that closes, so the model was gone right after the phone page had started it (2026-12-30).
    $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CurrentDirectory = $Root
        CommandLine = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File $Root\serve-swap.ps1" }
    if ($made.ReturnValue) { throw "llama-swap could not be started (Windows error $($made.ReturnValue))" }
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-Swap) { return }
        if (-not (Get-Launcher)) { break }                       # not necessarily this one: somebody else may have been quicker
    }
    throw "llama-swap did not start: see $Root\logs\llama-swap.err.log"
}
function Start-Model([string]$Id) {
    for ($i = 0; $i -lt 30 -and -not (Test-Swap); $i++) { Start-Sleep -Milliseconds 500 }
    if (Test-Path $Paused) { $null = Invoke-RestMethod "$Swap/api/models/resume" -Method Post -TimeoutSec 10; Remove-Item $Paused -ErrorAction SilentlyContinue }
    if (Test-Ready $Id) { Say "$Id is already loaded"; return }
    # None of these models is there to make room, so somebody else has the memory. phone-laptop.py knows this sentence.
    if (-not (Get-Entry) -and ($used = Get-GpuUsed) -gt 2048) { throw "VRAM not freed (used $used MiB)" }
    Say "loading $Id"
    $t0 = Get-Date
    foreach ($try in 1, 2) {
        try { $null = Invoke-WebRequest "$Swap/upstream/$Id/health" -UseBasicParsing -TimeoutSec 600; break } catch { $why = $_.Exception.Message }
        if (Test-Swap) { break }
        for ($i = 0; $i -lt 30 -and -not (Test-Swap); $i++) { Start-Sleep -Milliseconds 500 }   # serve-swap.ps1 has it back in seconds
    }
    if (-not (Test-Ready $Id)) {
        $tail = (Get-Content "$Root\logs\llama-swap.log", "$Root\logs\llama-swap.err.log" -Tail 6 -ErrorAction SilentlyContinue) -join ' | '
        throw "$Id did not load: $why $tail"
    }
    Say ('{0} is ready after {1:N0} s' -f $Id, ((Get-Date) - $t0).TotalSeconds)
}

Say "switch requested: $Model"
try {
    if ($Model -eq 'off') { Stop-Model; Say 'All local models stopped.'; exit 0 }
    Start-Swap
    if ($Model -eq 'address') { exit 0 }
    $id = $Ids[$Model]
    if ($Model -eq 'default') { $id = @(Get-Entry | ForEach-Object { $_.model }) + $Ids.muse | Select-Object -First 1 }
    Start-Model $id
    exit 0
} catch {
    [Console]::Error.WriteLine("$_"); Say "failed: $_"
    exit 1
}
