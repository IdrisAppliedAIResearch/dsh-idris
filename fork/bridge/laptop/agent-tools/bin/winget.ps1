# winget for a session without a window: found although it is not on the PATH there, never waits for
# an answer, prints no progress bars, and gives up on an installer that hangs.
# What changes a program runs outside the agent. An installer may end every program that uses what it
# replaces, also the agent (Node does that). As its child it would then end halfway, with nothing installed.
if ($PSVersionTable.PSVersion.Major -lt 7) { & "$PSScriptRoot\..\pwsh\pwsh.exe" -NoLogo -NoProfile -File $PSCommandPath @args; exit $LASTEXITCODE }
$real = "$env:LOCALAPPDATA\Microsoft\WindowsApps\winget.exe"
if (-not (Test-Path $real)) { [Console]::Error.WriteLine('winget is not installed for this user'); exit 1 }
# Installers must not start from the home folder: programs there run with Low integrity and hang.
if ($env:TEMP -like "$env:USERPROFILE\*") { $env:TEMP = $env:TMP = 'C:\agent-tools\tmp'; New-Item -ItemType Directory -Force $env:TEMP | Out-Null }

$words = @($args | ForEach-Object { "$_" })
$job = $null
if ($words.Count -eq 2 -and $words[0] -eq '--outside') { $job = $words[1]; $words = @(Get-Content "$job\words.json" -Raw | ConvertFrom-Json) }     # this is the part outside
$verb = $words | Where-Object { $_ -notlike '-*' } | Select-Object -First 1
# Without a program named, "winget upgrade" only lists what is available, and must stay that way.
$named = [bool](@($words | Select-Object -Skip 1 | Where-Object { $_ -notlike '-*' }).Count -or $words -match '^(--all|-r|--recurse)$')
$changes = $named -and $verb -in 'install', 'add', 'uninstall', 'remove', 'rm', 'upgrade', 'update', 'import'
$add = @()
if ($verb -and $verb -notin 'settings', 'features', 'hash', 'validate', 'pin', 'source', 'configure') { $add += '--accept-source-agreements', '--disable-interactivity' }
if ($changes -or $verb -eq 'download') {
    if ($verb -notin 'uninstall', 'remove', 'rm') { $add += '--accept-package-agreements' }
    if ($verb -notin 'import', 'download' -and -not ($words -match '^(--silent|-h|--interactive|-i)$')) { $add += '--silent' }
}

$jobs = 'C:\agent-tools\tmp\winget-calls'
if (-not $job) {
    # What ended after its agent did. Whoever calls next learns how.
    foreach ($old in Get-ChildItem $jobs -Directory -ErrorAction SilentlyContinue) {
        if (-not (Test-Path "$($old.FullName)\code.txt") -or (Get-Process -Id (Get-Content "$($old.FullName)\caller.txt") -ErrorAction SilentlyContinue)) { continue }
        "An earlier call finished although its agent was stopped meanwhile: winget $((Get-Content "$($old.FullName)\words.json" -Raw | ConvertFrom-Json) -join ' ')"
        Get-Content "$($old.FullName)\out.txt" -Tail 3 | ForEach-Object { "    $_" }
        "    exit code $(Get-Content "$($old.FullName)\code.txt")", ''
        Remove-Item $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
    }
}
if ($changes -and -not $job) {
    $job = "$jobs\$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    New-Item -ItemType Directory -Force $job | Out-Null
    ConvertTo-Json -Compress -InputObject $words | Set-Content "$job\words.json" -Encoding utf8NoBOM
    Set-Content "$job\caller.txt" $PID
    New-Item -ItemType File "$job\out.txt" | Out-Null
    $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = "`"$((Get-Process -Id $PID).Path)`" -NoLogo -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" --outside `"$job`""; CurrentDirectory = (Get-Location).ProviderPath }
    if ($made.ReturnValue -ne 0) { [Console]::Error.WriteLine("winget could not be started outside the agent ($($made.ReturnValue)). Nothing was changed."); exit 1 }
    $reader = [IO.StreamReader]::new([IO.File]::Open("$job\out.txt", 'Open', 'Read', 'ReadWrite, Delete'))
    while ($true) {
        $done = (Test-Path "$job\code.txt") -or -not (Get-Process -Id $made.ProcessId -ErrorAction SilentlyContinue)
        while ($null -ne ($line = $reader.ReadLine())) { $line }
        if ($done) { break }
        Start-Sleep -Milliseconds 300
    }
    $reader.Dispose()
    $code = if (Test-Path "$job\code.txt") { [int](Get-Content "$job\code.txt") } else { [Console]::Error.WriteLine('winget ended without a result'); 1 }
    Remove-Item $job -Recurse -Force -ErrorAction SilentlyContinue
    exit $code
}
# How long the installer and everything it has started have worked so far, in seconds. An installer that waits for a window stands still.
function Get-Work {
    $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, KernelModeTime, UserModeTime
    $tree = [Collections.Generic.HashSet[uint32]]::new([uint32[]]$process.Id)
    do { $before = $tree.Count; foreach ($one in $all) { if ($tree.Contains($one.ParentProcessId)) { [void]$tree.Add($one.ProcessId) } } } while ($tree.Count -gt $before)
    ($all | Where-Object { $tree.Contains($_.ProcessId) -or $_.Name -in 'msiexec.exe', 'TrustedInstaller.exe', 'TiWorker.exe' } | ForEach-Object { ($_.KernelModeTime + $_.UserModeTime) / 1e7 } | Measure-Object -Sum).Sum
}
function Say([string]$line) { if ($job) { [IO.File]::AppendAllText("$job\out.txt", "$line`n") } else { $line } }
function Stop-With([int]$code) { if ($job) { Set-Content "$job\code.txt" $code }; exit $code }

$start = [Diagnostics.ProcessStartInfo]::new($real)
foreach ($word in $words + ($add | Where-Object { $_ -notin $words })) { $start.ArgumentList.Add($word) }
$start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.Encoding]::UTF8
$process = [Diagnostics.Process]::Start($start)
$deadline = [DateTime]::UtcNow.AddMinutes($(if ($changes) { 30 } else { 5 }))
$last = $null
$work = 0; $moved = [DateTime]::UtcNow; $patience = [TimeSpan]::FromMinutes(6)
while ($true) {
    $next = $process.StandardOutput.ReadLineAsync()
    while (-not $next.Wait(15000)) {
        $now = Get-Work
        if ([Math]::Abs($now - $work) -gt 0.5) { $work = $now; $moved = [DateTime]::UtcNow }
        $still = [DateTime]::UtcNow - $moved -gt $patience
        if (-not $still -and [DateTime]::UtcNow -lt $deadline) { continue }
        $process.Kill($true)
        Say "winget was stopped: $(if ($still) { "for $([int]$patience.TotalMinutes) minutes the installer did nothing" } else { 'it did not finish in time' }). It probably waits for a window that nobody can see."
        Stop-With 124
    }
    if ($null -eq $next.Result) { break }
    $line = ($next.Result -split "`r")[-1].TrimEnd()
    if ($line -match '[\u2588\u2592]|^\s*[-\\|/]?\s*$' -or $line -eq $last) { continue }     # bars, spinners, repeats
    $last = $line; $moved = [DateTime]::UtcNow
    Say $line
}
$process.WaitForExit()
Stop-With $process.ExitCode
