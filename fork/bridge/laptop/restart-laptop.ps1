# Restarts this laptop for the agent of a shared chat, which goes on afterwards (its tool restart_laptop).
#
#   restart-laptop.ps1          refuses while somebody is signed in and the screen is not locked
#   restart-laptop.ps1 force    the human has agreed to that
#   restart-laptop.ps1 abort    takes it back during the countdown
param([ValidateSet('', 'force', 'abort')][string]$What = '')
if ($What -eq 'abort') { shutdown.exe /a 2>$null; exit 0 }
# Somebody who works here must not lose anything. A locked screen counts as nobody.
$here = @(Get-Process explorer -ErrorAction SilentlyContinue).Count -gt 0
$locked = @(Get-Process LogonUI -ErrorAction SilentlyContinue).Count -gt 0
if ($What -ne 'force' -and $here -and -not $locked) {
    [Console]::Error.WriteLine('Somebody is signed in on this laptop and its screen is not locked, so unsaved work could be lost. Ask the human with message_human whether it may restart anyway, and end your turn. If they agree, call restart_laptop again with signed_in_ok.')
    exit 1
}
# The countdown lets the desktop hear of it first.
shutdown.exe /r /t 12 /d p:0:0 /c "Restart asked for in the shared chat. The agent goes on afterwards."
exit $LASTEXITCODE
