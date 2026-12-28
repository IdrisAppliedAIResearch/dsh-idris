# Dot-source this in a launcher, before it starts anything:  . __LAPTOP_HOME__\bin\full-speed.ps1
#
# Windows runs programs without a window at about a quarter speed (measured 2026-12-27: the same
# Python work took 2.1 s, and 0.5 s one priority step higher). Priority does not pass from a
# program to those it starts, so this puts the launcher in a job that sets it for all of them.
# It changes no Windows setting and is gone when the last of them ends.
# Compiling this now and then leaves an empty folder in the temporary folder, so it gets one of its own.
$env:TMP = (New-Item -ItemType Directory -Force "$env:TEMP\agent-native-$PID").FullName
Add-Type -Namespace Native -Name Job -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr security, string name);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
'@
Remove-Item $env:TMP -Recurse -Force -ErrorAction SilentlyContinue
$env:TMP = $env:TEMP
$limits = New-Object byte[] 64                                   # JOBOBJECT_BASIC_LIMIT_INFORMATION
[BitConverter]::GetBytes([uint32]0x20).CopyTo($limits, 16)       # LimitFlags: priority class
[BitConverter]::GetBytes([uint32]0x8000).CopyTo($limits, 56)     # above normal
$job = [Native.Job]::CreateJobObject([IntPtr]::Zero, $null)
if (-not ([Native.Job]::SetInformationJobObject($job, 2, $limits, 64) -and
          [Native.Job]::AssignProcessToJobObject($job, [Native.Job]::GetCurrentProcess()))) {
    Write-Warning 'Full speed is not available; continuing at normal background speed.'
}
