param([switch]$SkipLaptop)

$arguments = @()
if ($SkipLaptop) { $arguments += '--skip-laptop' }
& __HOME__\AppData\Local\Programs\Python\Python313\python.exe __HOME__\agent-channel\chat_lifecycle.py on @arguments
exit $LASTEXITCODE
