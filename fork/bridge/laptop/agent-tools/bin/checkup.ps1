# checkup: what is outdated, unprotected or failing on this laptop. It only reads and changes nothing.
#
#   checkup                     everything, about half a minute
#   checkup programs errors     only these parts
#
# Parts: windows, updates, programs, tools, drivers, security, disk, battery, errors, startup
if ($PSVersionTable.PSVersion.Major -lt 7) { & "$PSScriptRoot\..\pwsh\pwsh.exe" -NoLogo -NoProfile -File $PSCommandPath @args; exit $LASTEXITCODE }
$parts = [ordered]@{
    windows = {
        $os = Get-CimInstance Win32_OperatingSystem
        $release = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
        "$($os.Caption) $($release.DisplayVersion), build $($release.CurrentBuild).$($release.UBR), installed $($os.InstallDate.ToString('yyyy-MM-dd')), last started $($os.LastBootUpTime.ToString('yyyy-MM-dd HH:mm'))"
        $waiting = @(if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { 'Windows components' }
            if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { 'Windows Update' }
            if ((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager').PendingFileRenameOperations) { 'files to be replaced at the next start' })
        if ($waiting) { "Restart pending for: $($waiting -join ', ')" } else { 'No restart pending' }
    }
    updates = {
        $searcher = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
        $open = @($searcher.Search('IsInstalled=0 and IsHidden=0').Updates)
        "$($open.Count) waiting"
        $open | ForEach-Object { "  $($_.Title)$(if ($_.Type -eq 2) { ' (driver)' })$(if ($_.BrowseOnly) { ' (optional)' })" }
        $done = @($searcher.QueryHistory(0, 40) | Where-Object { $_.Operation -eq 1 -and $_.Title -notmatch 'Security Intelligence|Antivirus' })
        'Last installed:'; $done | Where-Object ResultCode -eq 2 | Select-Object -First 3 | ForEach-Object { "  $($_.Date.ToLocalTime().ToString('yyyy-MM-dd')) $($_.Title)" }
        $failed = @($done | Where-Object ResultCode -in 4, 5 | Select-Object -First 3)
        if ($failed) { 'Failed recently:'; $failed | ForEach-Object { "  $($_.Date.ToLocalTime().ToString('yyyy-MM-dd')) $($_.Title) (0x$('{0:X8}' -f $_.HResult))" } }
    }
    programs = {
        $rows = @(& "$here\winget.ps1" upgrade --include-unknown)
        $head = $rows | Where-Object { $_ -match '^Name\s+Id\s+Version\s+Available' } | Select-Object -First 1
        if (-not $head) { $rows | Select-Object -Last 3; return }
        $at = 'Id', 'Version', 'Available', 'Source' | ForEach-Object { $head.IndexOf($_) }
        $list = foreach ($row in $rows[($rows.IndexOf($head) + 1)..($rows.Count - 1)]) {
            if ($row.Length -le $at[2] -or $row -match '^-+$') { continue }
            $end = if ($at[3] -gt 0 -and $row.Length -gt $at[3]) { $at[3] } else { $row.Length }
            "  $($row.Substring(0, $at[0]).Trim()) [$($row.Substring($at[0], $at[1] - $at[0]).Trim())] $($row.Substring($at[1], $at[2] - $at[1]).Trim()) -> $($row.Substring($at[2], $end - $at[2]).Trim())"
        }
        "$(@($list).Count) with a newer version (winget)"; $list
    }
    tools = {
        foreach ($tool in @(@('git', '--version'), @('node', '--version'), @('npm', '--version'), @('C:\Python313\python.exe', '--version'), @('gh', '--version'), @('choco', '--version'), @('wsl', '--version'))) {
            if (Get-Command $tool[0] -ErrorAction Ignore) { "  $([IO.Path]::GetFileName($tool[0])): $(((& $tool[0] $tool[1] 2>&1 | Select-Object -First 1) -replace "`0").Trim())" }
        }
        $old = npm outdated -g --json 2>$null | Out-String | ConvertFrom-Json -AsHashtable
        if ($old.Count) { '  npm packages with a newer version:'; $old.Keys | ForEach-Object { "    $_ $($old[$_].current) -> $($old[$_].latest)" } }
    }
    drivers = {
        $bios = Get-CimInstance Win32_BIOS
        "  BIOS $($bios.SMBIOSBIOSVersion), $($bios.ReleaseDate.ToString('yyyy-MM-dd'))"
        Get-CimInstance Win32_PnPSignedDriver | Where-Object { $_.DeviceClass -in 'DISPLAY', 'NET', 'BLUETOOTH', 'MEDIA' -and $_.DriverProviderName -ne 'Microsoft' -and $_.DeviceName } |
            Sort-Object DeviceClass, DeviceName -Unique | ForEach-Object { "  $($_.DeviceName) $($_.DriverVersion), $($_.DriverDate.ToString('yyyy-MM-dd'))" }
        $bad = @(Get-CimInstance Win32_PnPEntity -Filter 'ConfigManagerErrorCode <> 0' | Where-Object Name)
        if ($bad) { "Devices with a problem: $(($bad | ForEach-Object { "$($_.Name) (code $($_.ConfigManagerErrorCode))" }) -join ', ')" } else { 'No device reports a problem' }
    }
    security = {
        $defender = Get-CimInstance -Namespace root/Microsoft/Windows/Defender -ClassName MSFT_MpComputerStatus
        "Defender: antivirus $(('OFF', 'on')[[bool]$defender.AntivirusEnabled]), real-time protection $(('OFF', 'on')[[bool]$defender.RealTimeProtectionEnabled]), definitions $($defender.AntivirusSignatureAge) days old"
        $wall = 'HKLM:\SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy'
        'Firewall: ' + (([ordered]@{ private = 'StandardProfile'; public = 'PublicProfile'; domain = 'DomainProfile' }).GetEnumerator().ForEach({ "$($_.Key) $(('OFF', 'on')[[bool](Get-ItemProperty "$wall\$($_.Value)").EnableFirewall])" }) -join ', ')
        Get-CimInstance -Namespace root/cimv2/Security/MicrosoftVolumeEncryption -ClassName Win32_EncryptableVolume | ForEach-Object { "BitLocker $($_.DriveLetter) $(('off', 'on', 'unknown')[$_.ProtectionStatus])" }
        "Secure Boot $(('OFF', 'on')[[bool](Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\SecureBoot\State').UEFISecureBootEnabled]), administrator prompts (UAC) $(('OFF', 'on')[[bool](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System').EnableLUA])"
    }
    disk = {
        Get-PhysicalDisk | ForEach-Object {
            $wear = $_ | Get-StorageReliabilityCounter
            "$($_.FriendlyName) $([math]::Round($_.Size / 1e9)) GB: $($_.HealthStatus)$(if ($null -ne $wear.Wear) { ", $($wear.Wear)% worn" })$(if ($wear.Temperature) { ", $($wear.Temperature) C" })$(if ($wear.PowerOnHours) { ", $($wear.PowerOnHours) hours in use" })"
        }
        Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { "$($_.DeviceID) $([math]::Round($_.FreeSpace / 1GB)) GB free of $([math]::Round($_.Size / 1GB)) GB ($([math]::Round(100 * (1 - $_.FreeSpace / $_.Size)))% used)" }
    }
    battery = {
        $file = "$env:TEMP\battery-$PID-$(Get-Random).xml"
        powercfg /batteryreport /xml /output $file | Out-Null
        ([xml](Get-Content $file -Raw)).BatteryReport.Batteries.Battery | ForEach-Object { "$($_.Id): holds $([math]::Round(100 * $_.FullChargeCapacity / $_.DesignCapacity))% of its original charge ($([math]::Round($_.FullChargeCapacity / 1000)) of $([math]::Round($_.DesignCapacity / 1000)) Wh), $($_.CycleCount) cycles" }
        Remove-Item $file
    }
    errors = {
        $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'System', 'Application'; Level = 1, 2; StartTime = (Get-Date).AddDays(-7) } -ErrorAction Ignore)
        "$($events.Count) errors in the last 7 days (System and Application log)"
        $events | Group-Object ProviderName, Id | Sort-Object Count -Descending | Select-Object -First 10 | ForEach-Object {
            $last = $_.Group[0]
            $text = ("$($last.Message)" -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 2 | ForEach-Object Trim) -join ' '
            "  {0,3}x {1} {2}, last {3}: {4}" -f $_.Count, $last.ProviderName, $last.Id, $last.TimeCreated.ToString('MM-dd HH:mm'), $text.Substring(0, [math]::Min(170, $text.Length))
        }
    }
    startup = {
        $names = foreach ($hive in 'HKCU:', 'HKLM:') {
            foreach ($key in 'SOFTWARE\Microsoft\Windows\CurrentVersion\Run', 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run') {
                $entries = Get-Item "$hive\$key" -ErrorAction Ignore
                $approved = Get-Item "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run$(if ($key -match 'WOW') { '32' })" -ErrorAction Ignore
                foreach ($name in $entries.Property) { $state = if ($approved) { $approved.GetValue($name) }; if (-not ($state -and ($state[0] -band 1))) { $name } }
            }
        }
        "Programs that start when someone signs in: $(@($names | Sort-Object -Unique) -join ', ')"
    }
}
$wanted = @($args | ForEach-Object { "$_".Trim('-').ToLower() })
$unknown = @($wanted | Where-Object { $_ -notin $parts.Keys })
if ($unknown) { "There is no part called $($unknown -join ', '). Parts: $($parts.Keys -join ', ')"; exit 1 }
$chosen = @($parts.Keys | Where-Object { -not $wanted -or $_ -in $wanted })
$found = [hashtable]::Synchronized(@{})
$chosen | ForEach-Object -ThrottleLimit 10 -Parallel {
    $ProgressPreference = 'SilentlyContinue'
    $here = $using:PSScriptRoot
    $read = [scriptblock]::Create(($using:parts)[$_].ToString())
    try { ($using:found)[$_] = @(. $read 2>&1 | ForEach-Object { "$_" }) } catch { ($using:found)[$_] = @("could not be read: $($_.Exception.Message)") }
}
foreach ($name in $chosen) { "== $name"; $found[$name]; '' }
exit 0
