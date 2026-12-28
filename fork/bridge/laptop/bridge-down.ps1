# Stops the laptop's DSH, and with it the laptop's end of the shared chat.
#
# In a process of its own, because DSH itself runs this after half an hour without work, and ends in the middle of it.
$ErrorActionPreference = 'Stop'
$port = 4101
$made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File __LAPTOP_HOME__\llm-control\phone-services.ps1 stop dsh' }
if ($made.ReturnValue) { [Console]::Error.WriteLine("the stop could not be started (error $($made.ReturnValue))"); exit 1 }
for ($i = 0; $i -lt 60; $i++) {
    if (-not (Get-Process -Id $made.ProcessId -ErrorAction SilentlyContinue) -and
        -not (Get-NetTCPConnection -LocalPort $port, 3092 -State Listen -ErrorAction SilentlyContinue)) { 'stopped'; exit 0 }
    Start-Sleep -Milliseconds 500
}
[Console]::Error.WriteLine("port $port is still in use")
exit 1
