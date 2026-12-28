# Runs on the laptop, for sleep_test.py.
#   arm <minutes>      a one-time task that wakes the laptop if nothing else does; says whether Windows really set the timer
#   report <minutes>   what put it to sleep and what woke it
#   disarm             removes the task
param([Parameter(Mandatory)][ValidateSet('arm', 'report', 'disarm')][string]$Do, [int]$Minutes = 15)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$name = 'PlaybookWakeTest'
if ($Do -eq 'arm') {
    $settings = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $account = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$env:USERNAME" -LogonType S4U
    Register-ScheduledTask -TaskName $name -Force -Settings $settings -Principal $account `
        -Trigger (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes($Minutes)) -Action (New-ScheduledTaskAction -Execute cmd.exe -Argument '/c exit') | Out-Null
    for ($i = 0; $i -lt 10 -and -not ($set = [bool]((powercfg /waketimers) -match $name)); $i++) { Start-Sleep 1 }
    "wake timer set: $set"
    'may wake it: ' + ((powercfg /devicequery wake_armed) -join '; ')
    'sleeps by itself after, plugged in: ' + [Convert]::ToInt32(((powercfg /q SCHEME_CURRENT SUB_SLEEP STANDBYIDLE) -match 'Current AC')[0].Split(':')[1].Trim(), 16) + ' s (0 is never)'
    'after a wake with nobody there: ' + [Convert]::ToInt32(((powercfg /qh SCHEME_CURRENT SUB_SLEEP UNATTENDSLEEP) -match 'Current AC')[0].Split(':')[1].Trim(), 16) + ' s'
}
if ($Do -eq 'report') {
    $events = @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power', 'Microsoft-Windows-Power-Troubleshooter'; Id = 1, 42; StartTime = (Get-Date).AddMinutes(-$Minutes) }
    foreach ($event in @(Get-WinEvent -FilterHashtable $events -ErrorAction SilentlyContinue | Sort-Object TimeCreated)) {
        $text = $event.Message -replace '\s+', ' '
        if ($event.Id -eq 42) { '{0:HH:mm:ss} asleep, {1}' -f $event.TimeCreated, [regex]::Match($text, 'Sleep Reason: .*').Value }
        else { '{0:HH:mm:ss} awake, {1}' -f $event.TimeCreated, [regex]::Match($text, 'Wake Source: .*').Value }
    }
}
if ($Do -eq 'disarm') {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
    'wake task left: ' + [bool](Get-ScheduledTask $name -ErrorAction SilentlyContinue)
}
