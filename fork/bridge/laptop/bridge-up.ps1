# Starts the laptop agent's harness on demand. Run by the desktop over SSH.
#
# With someone signed in it runs in their session, so the agent can use the
# visible browser and desktop. With nobody signed in it runs without a desktop.
$ErrorActionPreference = 'Stop'
$port = 4101
function Test-Bridge { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

if (Test-Bridge) { 'already running'; exit 0 }
$task = if (Get-Process explorer -ErrorAction SilentlyContinue) { 'HarnessBridgeLaptop' } else { 'HarnessBridgeLaptopHeadless' }
foreach ($name in 'HarnessBridgeLaptop', 'HarnessBridgeLaptopHeadless') { Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName $task
for ($i = 0; $i -lt 90; $i++) {
    if (Test-Bridge) { "started $task"; exit 0 }
    Start-Sleep -Milliseconds 500
}
$info = Get-ScheduledTaskInfo -TaskName $task
[Console]::Error.WriteLine(("{0} did not open port {1} within 45 seconds (last result 0x{2:X})" -f $task, $port, $info.LastTaskResult))
exit 1
