# Validates the Strata runtime profiles used by switch-local-model.ps1.
# Strata models are background runtime profiles, not scheduled tasks.
$ErrorActionPreference = 'Stop'
$Strata = '__LAPTOP_HOME__\strata\strata-control-0.1.98\bin\strata.cmd'
foreach ($name in 'laptop-muse-strata','laptop-qwen4-strata') {
    & $Strata profile validate $name
    if ($LASTEXITCODE -ne 0) { throw "Strata profile validation failed: $name" }
    Write-Host "$name valid"
}
Write-Host 'No scheduled model tasks are required; switch-local-model.ps1 manages the Strata runtime profiles.'
