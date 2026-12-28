# Stops the laptop agent's harness. Other DSH windows on the laptop are left alone.
$ErrorActionPreference = 'Stop'
$port = 4101
$owner = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
$process = if ($owner) {
    Get-CimInstance Win32_Process -Filter "ProcessId=$($owner.OwningProcess)" | Where-Object { $_.CommandLine -match '--profile\s+bridge-laptop' }
}
# DSH removes its temporary folders only when it may end by itself.
if ($process) {
    Start-Process 'C:\Program Files\nodejs\node.exe' -ArgumentList '__LAPTOP_HOME__\bin\stop-node.mjs', $process.ProcessId, 8 -Wait -WindowStyle Hidden
}
foreach ($name in 'HarnessBridgeLaptop', 'HarnessBridgeLaptopHeadless') { Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue }
if ($process) { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }
for ($i = 0; $i -lt 20; $i++) {
    if (-not (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) { 'stopped'; exit 0 }
    Start-Sleep -Milliseconds 500
}
[Console]::Error.WriteLine("port $port is still in use")
exit 1
