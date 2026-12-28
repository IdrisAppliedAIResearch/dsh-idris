# winget for a session without a window: found although it is not on the PATH there, never waits for
# an answer, prints no progress bars, and gives up on an installer that hangs.
if ($PSVersionTable.PSVersion.Major -lt 7) { & "$PSScriptRoot\..\pwsh\pwsh.exe" -NoLogo -NoProfile -File $PSCommandPath @args; exit $LASTEXITCODE }
$real = "$env:LOCALAPPDATA\Microsoft\WindowsApps\winget.exe"
if (-not (Test-Path $real)) { [Console]::Error.WriteLine('winget is not installed for this user'); exit 1 }
# Installers must not start from the home folder: programs there run with Low integrity and hang.
if ($env:TEMP -like "$env:USERPROFILE\*") { $env:TEMP = $env:TMP = 'C:\agent-tools\tmp'; New-Item -ItemType Directory -Force $env:TEMP | Out-Null }

$words = @($args | ForEach-Object { "$_" })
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

$start = [Diagnostics.ProcessStartInfo]::new($real)
foreach ($word in $words + ($add | Where-Object { $_ -notin $words })) { $start.ArgumentList.Add($word) }
$start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.Encoding]::UTF8
$process = [Diagnostics.Process]::Start($start)
$deadline = [DateTime]::UtcNow.AddMinutes($(if ($changes) { 30 } else { 5 }))
$last = $null
while ($true) {
    $next = $process.StandardOutput.ReadLineAsync()
    $left = $deadline - [DateTime]::UtcNow
    if ($left -le [TimeSpan]::Zero -or -not $next.Wait($left)) {
        $process.Kill($true)
        "winget was stopped: it did not finish in time. The installer probably waits for a window that nobody can see."
        exit 124
    }
    if ($null -eq $next.Result) { break }
    $line = ($next.Result -split "`r")[-1].TrimEnd()
    if ($line -match '[\u2588\u2592]|^\s*[-\\|/]?\s*$' -or $line -eq $last) { continue }     # bars, spinners, repeats
    $last = $line
    $line
}
$process.WaitForExit()
exit $process.ExitCode
