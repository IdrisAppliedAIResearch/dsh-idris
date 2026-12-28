# Idempotent laptop setup for the shared chat. Run elevated on the laptop.
#   - adds a bridge task that works with nobody signed in
#   - lets the Muse model run on battery and with nobody signed in
#   - runs the agent, everything it starts, and the models at full speed (see full-speed.ps1)
#   - keeps the laptop awake while the agent runs (see stay-awake.ps1)
#   - keeps every one of these tasks on demand: no boot or logon triggers
$ErrorActionPreference = 'Stop'
$user = "$env:COMPUTERNAME\__LAPTOP_USER__"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$settings.IdleSettings.StopOnIdleEnd = $false

$bridge = Get-ScheduledTask -TaskName 'HarnessBridgeLaptop'
$encoded = [regex]::Match($bridge.Actions[0].Arguments, '(?<=-EncodedCommand )\S+').Value
$launcher = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
foreach ($helper in 'stay-awake', 'full-speed') {
    $line = ". '__LAPTOP_HOME__\bin\$helper.ps1'`n"
    if (-not $launcher.Contains($line)) { $launcher = $line + $launcher }
}
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($launcher))
$bridge.Actions[0].Arguments = $bridge.Actions[0].Arguments -replace '(?<=-EncodedCommand )\S+', $encoded
Set-ScheduledTask -TaskName 'HarnessBridgeLaptop' -Action $bridge.Actions -Settings $settings | Out-Null
$headless = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Highest
Register-ScheduledTask -TaskName 'HarnessBridgeLaptopHeadless' -Action $bridge.Actions -Principal $headless -Settings $settings `
    -Description 'On-demand laptop agent harness for when nobody is signed in' -Force | Out-Null

# Largest context at which Muse Glimmer stays entirely in the 12 GB of GPU memory, measured
# 2026-12-27 by loading it and reading a 10,000-token prompt. One step more (219,136) spills into
# system RAM, and at 245,760 reading drops from about 1,300 to 320 tokens/s. The spill only shows
# while it reads, not when idle. Keep contextWindow in harness.cordis.patch.yml equal to this.
$museContext = 218112

# What each model gets besides its own settings: the log from which the phone UI reads its exact speed, and its
# picture tower. The GPU has no room for Muse Glimmer's, so that one stays in system memory and needs up to half a
# minute per picture. Muse Glimmer also has an official llama.cpp build of its own (b13735), because the engine that
# Qwen needs is older than the support for its tower.
$files = '__LAPTOP_HOME__\local-models'; $logs = '__LAPTOP_HOME__\llm-control\logs'
$added = @{
    MuseStrata  = "--mmproj $files\muse-glimmer-1.5-30b\mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf --no-mmproj-offload --log-file $logs\model-muse.log"
    Qwen4Strata = "--mmproj $files\qwen4-35b-a3b\mmproj-BF16.gguf --log-file $logs\model-qwen4.log"
}
$museEngine = '__LAPTOP_HOME__\strata\llama-b13735\llama-server.exe'

foreach ($name in $added.Keys) {
    $action = (Get-ScheduledTask -TaskName $name).Actions[0]
    # The whole server command is one quoted argument, so additions go before its closing quote.
    $quote = if ($action.Arguments.EndsWith('"')) { '"' } else { '' }
    $arguments = $action.Arguments.TrimEnd('"') -replace ' --(log-file|mmproj) \S+| --no-mmproj-offload', ''
    # Muse Glimmer loads in 25 s from the disk and 7 s from Windows' file cache, instead of 57 and 19. Its answers are as fast as before.
    $arguments = $arguments -replace '(?<=-Command ")(\. \S+\\full-speed\.ps1; )?', '. __LAPTOP_HOME__\bin\full-speed.ps1; '
    if ($name -eq 'MuseStrata') {
        $arguments = $arguments -replace '(?<= )-c \d+(?= )', "-c $museContext" -replace "(?<=& ')[^']+llama-server\.exe(?=')", $museEngine
    }
    Register-ScheduledTask -TaskName $name -Action (New-ScheduledTaskAction -Execute $action.Execute -Argument "$arguments $($added[$name])$quote") `
        -Principal $headless -Settings $settings -Description 'On-demand local model' -Force | Out-Null
}
foreach ($name in 'HarnessBridgeLaptop', 'HarnessBridgeLaptopHeadless', 'MuseStrata', 'Qwen4Strata') {
    $task = Get-ScheduledTask -TaskName $name
    '{0}: logon={1} triggers={2} battery-start-blocked={3} battery-stop={4} state={5}' -f $name, $task.Principal.LogonType,
        @($task.Triggers | Where-Object { $_ }).Count, $task.Settings.DisallowStartIfOnBatteries, $task.Settings.StopIfGoingOnBatteries, $task.State
}
'MuseStrata context: ' + [regex]::Match((Get-ScheduledTask MuseStrata).Actions[0].Arguments, '(?<= )-c \d+').Value
