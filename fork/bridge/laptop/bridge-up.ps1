# Starts the laptop's DSH because the shared chat needs it. Run by the desktop over SSH.
#
# It is the same DSH, with the same page, that the human starts from Desktop Controls. One that a chat has started
# stops by itself after half an hour without work. See llm-control\phone-services.ps1.
$ErrorActionPreference = 'Stop'
$port = 4101
function Test-Bridge { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

if (Test-Bridge) { 'already running'; exit 0 }
& '__LAPTOP_HOME__\llm-control\phone-services.ps1' start dsh -ForChat
if ($LASTEXITCODE) { exit $LASTEXITCODE }
for ($i = 0; $i -lt 60; $i++) {
    if (Test-Bridge) { 'started'; exit 0 }
    Start-Sleep -Milliseconds 500
}
[Console]::Error.WriteLine("DSH runs on the laptop, but its end of the chat did not open port $port. See the newest dsh-web-phone files in llm-control\logs there.")
exit 1
