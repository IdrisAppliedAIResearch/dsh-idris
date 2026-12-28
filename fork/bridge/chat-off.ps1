param([switch]$KeepLaptop, [switch]$StopDesktopModel)

$arguments = @()
if ($KeepLaptop) { $arguments += '--keep-laptop' }
if ($StopDesktopModel) { $arguments += '--stop-desktop-model' }
& __HOME__\AppData\Local\Programs\Python\Python313\python.exe __HOME__\agent-channel\chat_lifecycle.py off @arguments
exit $LASTEXITCODE
