# Dot-source this in a launcher, before it starts anything:  . __LAPTOP_HOME__\bin\stay-awake.ps1
#
# Keeps the laptop from falling asleep on its own while the launcher runs. Choosing Sleep still works.
#
# The hard part is a laptop that was woken over the network. With nobody at the keyboard, Windows sends it back to
# sleep after two minutes (its hidden "System unattended sleep timeout"), even in the middle of work, and ignores
# programs that ask it to stay on (seen 2026-12-27: "Sleep Reason: System Idle"). So this switches that timeout off,
# on mains power only, for as long as a launcher runs. A watcher of its own switches it on again when the last one
# has ended, however it ended. From then on Windows decides as always, and a laptop that was woken for a chat goes
# back to sleep.
param([switch]$Watch)

$launchers = '__LAPTOP_HOME__\AppData\Local\agent-stay-awake'    # one file per running launcher
if ($Watch) {
    $one = New-Object Threading.Mutex($false, 'Global\AgentStayAwake')
    try { if (-not $one.WaitOne(15000)) { exit } } catch [Threading.AbandonedMutexException] { }   # another one watches already
    function Set-UnattendedSleep([int]$seconds) {
        powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP UNATTENDSLEEP $seconds
        powercfg /setactive SCHEME_CURRENT
    }
    do {
        Set-UnattendedSleep 0
        # A minute's grace. Nobody has touched the laptop for long, so Windows sends it to sleep at the very moment in which
        # it may, and somebody who still thinks of something would hit it falling asleep.
        for ($quiet = 0; $quiet -lt 12; $quiet++) { if (Test-Path "$launchers\*") { $quiet = -1 }; Start-Sleep 5 }
        Set-UnattendedSleep 120                                  # what Windows comes with
    } while (Test-Path "$launchers\*")
    exit
}

New-Item -ItemType Directory -Force $launchers | Out-Null
# Windows deletes this file when the launcher ends, also when it is killed.
$running = New-Object IO.FileStream("$launchers\$PID", [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
# Started through WMI, so that it does not end together with the launcher.
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File __LAPTOP_HOME__\bin\stay-awake.ps1 -Watch' } | Out-Null

# This covers the ordinary "sleep after", and shows in `powercfg /requests` what keeps the laptop on.
# Compiling this now and then leaves an empty folder in the temporary folder, so it gets one of its own.
$env:TMP = (New-Item -ItemType Directory -Force "$env:TEMP\agent-native-$PID").FullName
Add-Type -Namespace Native -Name Power -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct Reason { public uint Version; public uint Flags; public string Text; }
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr PowerCreateRequest(ref Reason reason);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool PowerSetRequest(IntPtr request, int kind);
'@
Remove-Item $env:TMP -Recurse -Force -ErrorAction SilentlyContinue
$env:TMP = $env:TEMP
$reason = New-Object Native.Power+Reason
$reason.Flags = 1                                                # a plain text reason
$reason.Text = 'An agent service is running'
if (-not [Native.Power]::PowerSetRequest([Native.Power]::PowerCreateRequest([ref]$reason), 1)) {   # 1: system required
    Write-Warning 'The laptop may fall asleep while this runs.'
}
