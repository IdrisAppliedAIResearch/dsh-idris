# Withdraws what DSH's Windows sandbox left on a folder it was once confined to:
#   - the Low integrity label, which makes every program in the folder start with Low integrity
#   - its own allow entry (S-1-4-...) and the deny entry for Everyone that came with it
#
#   withdraw-sandbox-label.ps1 -Folder <path>                    only reports, changes nothing
#   withdraw-sandbox-label.ps1 -Folder <path> -Apply             saves the permissions, withdraws, checks
#   withdraw-sandbox-label.ps1 -Folder <path> -Restore <file>    puts the saved permissions back
#
# Run elevated on the laptop, with the agent and the model stopped: a program that is already
# running with Low integrity loses write access to the folder.
# Only the folder itself is edited. Windows then recalculates what everything below it inherits, so
# labels and entries set directly on something below, such as Favorites or AppData\LocalLow, stay.
param([Parameter(Mandatory)][string]$Folder, [switch]$Apply, [string]$Restore, [int]$Sample = 1500)
$ErrorActionPreference = 'Stop'
$module = '__LAPTOP_HOME__\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-sandbox-windows-acl\lib\index.js'
if (Test-Path __LAPTOP_HOME__\bin\full-speed.ps1) { . __LAPTOP_HOME__\bin\full-speed.ps1 }

Add-Type -Namespace Native -Name Permissions -MemberDefinition @'
[DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int GetNamedSecurityInfoW(string path, int type, int what, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern int SetNamedSecurityInfoW(string path, int type, int what, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetFileSecurityW(string path, int what, IntPtr descriptor);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr descriptor, int revision, int what, out IntPtr text, IntPtr length);
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, int revision, out IntPtr descriptor, IntPtr size);
[DllImport("advapi32.dll")] static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool present, out IntPtr acl, out bool defaulted);
[DllImport("advapi32.dll")] static extern bool GetSecurityDescriptorSacl(IntPtr descriptor, out bool present, out IntPtr acl, out bool defaulted);
[DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
const int Entries = 0x4, Label = 0x10;

// Entries and label of one file or folder, as SDDL text.
public static string Read(string path) {
    IntPtr descriptor, text;
    int error = GetNamedSecurityInfoW(path, 1, Entries | Label, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor);
    if (error != 0) throw new System.ComponentModel.Win32Exception(error, "reading " + path);
    try {
        if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, Entries | Label, out text, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
        string result = Marshal.PtrToStringUni(text); LocalFree(text); return result;
    } finally { LocalFree(descriptor); }
}
// Sets them on one folder. With inherit, Windows recalculates everything below it as well.
public static void Write(string path, string sddl, bool inherit) {
    IntPtr descriptor, dacl, sacl; bool present, defaulted;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
    try {
        if (!inherit) { if (!SetFileSecurityW(path, Entries, descriptor)) throw new System.ComponentModel.Win32Exception(); return; }
        GetSecurityDescriptorDacl(descriptor, out present, out dacl, out defaulted);
        GetSecurityDescriptorSacl(descriptor, out present, out sacl, out defaulted); if (!present) sacl = IntPtr.Zero;
        int open = sddl.Contains("S:P") ? 0 : 0x10000000;       // withdrawing marks the label field as protected; this undoes it
        int error = SetNamedSecurityInfoW(path, 1, Entries | Label | open, IntPtr.Zero, IntPtr.Zero, dacl, sacl);
        if (error != 0) throw new System.ComponentModel.Win32Exception(error, "writing " + path);
    } finally { LocalFree(descriptor); }
}
'@

$Folder = (Get-Item -LiteralPath $Folder -Force).FullName.TrimEnd('\')
$bytes = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($Folder))
$part = { param($at) ([BitConverter]::ToUInt32($bytes, $at) % ([uint32]([math]::Pow(2, 30) - 1))) + 1 }
$sid = "S-1-4-$(& $part 0)-$(& $part 4)"                       # how DSH names a folder's grant (workspace-sid.ts)
$deny = '\(D;CI;(DT|0x40);;;WD\)'                              # Everyone may not delete through the parent folder
$rootLabel = '\(ML;OICI;NW;;;LW\)'
$inherited = "\((A|D|ML);[A-Z]*ID[A-Z]*;[^)]*;($([regex]::Escape($sid))|LW)\)|\(D;[A-Z]*ID[A-Z]*;(DT|0x40);;;WD\)"

function Get-Grant([string]$text) {
    [pscustomobject]@{ label = $text -match $rootLabel; allow = $text -match "\(A;OICI;[^)]*;$([regex]::Escape($sid))\)"; deny = $text -match $deny }
}

# Random walks from the folder down, so that every part of it has a chance to be looked at.
function Test-Below([int]$walks) {
    $seen = @{}; $left = @()
    for ($i = 0; $i -lt $walks; $i++) {
        $at = $Folder; $ownLabel = $false
        while ($true) {
            try { $below = [IO.Directory]::GetFileSystemEntries($at) } catch { break }
            if (-not $below.Count) { break }
            $at = $below[(Get-Random -Maximum $below.Count)]
            try { $attributes = [IO.File]::GetAttributes($at); $text = [Native.Permissions]::Read($at) } catch { break }
            if ($attributes -band [IO.FileAttributes]::ReparsePoint) { break }
            if ($text -match '\(ML;(?![A-Z]*ID)[A-Z]*;') { $ownLabel = $true }     # its own label, so what follows inherits that one
            if (-not $seen.ContainsKey($at)) {
                $seen[$at] = $true
                $found = @([regex]::Matches($text, $inherited) | Where-Object { -not ($ownLabel -and $_.Value -match '^\(ML') })
                if ($found.Count) { $left += "$at  $($found.Value -join ' ')" }
            }
            if (-not ($attributes -band [IO.FileAttributes]::Directory)) { break }
        }
    }
    [pscustomobject]@{ looked = $seen.Count; left = $left }
}

$now = [Native.Permissions]::Read($Folder)
$grant = Get-Grant $now
"$Folder`n  Low label: $($grant.label)   allow $sid : $($grant.allow)   deny Everyone: $($grant.deny)"

if ($Restore) {
    $saved = Get-Content -LiteralPath $Restore -Raw | ConvertFrom-Json
    if ($saved.folder -ne $Folder) { throw "that file belongs to $($saved.folder)" }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    [Native.Permissions]::Write($Folder, $saved.permissions, $true)
    "put back in $([math]::Round($clock.Elapsed.TotalSeconds)) s; identical to the saved state: $([Native.Permissions]::Read($Folder) -eq $saved.permissions)"
    return
}
if (-not $Apply) { 'Nothing was changed.'; return }

if ($grant.label -or $grant.allow -or $grant.deny) {
    if (-not ($grant.label -and $grant.allow)) { throw 'this is not the complete grant DSH leaves behind; look at it by hand' }
    $backup = "C:\agent-tools\permissions-before-$(Get-Date -Format yyyyMMdd-HHmmss).json"
    @{ folder = $Folder; saved = (Get-Date -Format o); permissions = $now } | ConvertTo-Json | Set-Content -LiteralPath $backup -Encoding utf8
    "  saved: $backup"
    $clock = [Diagnostics.Stopwatch]::StartNew()
    # The deny entry first and only on the folder itself. DSH's own revoke leaves it, but it then makes
    # Windows recalculate everything below, which takes the inherited copies along in the same pass.
    [Native.Permissions]::Write($Folder, ($now -replace $deny), $false)
    $env:TEMP = $env:TMP = 'C:\agent-tools\tmp'; New-Item -ItemType Directory -Force $env:TEMP | Out-Null
    @'
import { pathToFileURL } from 'node:url'
const [library, folder] = process.argv.slice(2)
const { AclWriteGrant, workspaceWriteSid } = await import(pathToFileURL(library).href)
const grant = AclWriteGrant.create(workspaceWriteSid(folder))
// add() would grant again before withdrawing, so the folder goes straight onto the list to withdraw.
if (!Array.isArray(grant.revocablePaths)) throw new Error('this DSH release keeps its grants differently')
grant.revocablePaths.push(folder)
grant.dispose()
'@ | & 'C:\Program Files\nodejs\node.exe' --input-type=module - $module $Folder
    $failed = $LASTEXITCODE
    Remove-Item -LiteralPath "$env:TEMP\dsh-acl-locks" -Recurse -Force -ErrorAction SilentlyContinue
    if ($failed) { throw "DSH could not withdraw the grant; put the folder back with -Restore '$backup'" }
    "  withdrawn in $([math]::Round($clock.Elapsed.TotalSeconds)) s"
}
$check = Test-Below $Sample
if ($check.left.Count) {
    "  $($check.left.Count) of $($check.looked) things below still carry a copy; recalculating once more"
    [Native.Permissions]::Write($Folder, [Native.Permissions]::Read($Folder), $true)
    $check = Test-Below $Sample
}
$after = Get-Grant ([Native.Permissions]::Read($Folder))
"  now  Low label: $($after.label)   allow: $($after.allow)   deny: $($after.deny)"
"  looked at $($check.looked) files and folders below; still carrying a copy: $($check.left.Count)"
$check.left | Select-Object -First 10

# A program that did not start with Low integrity: the browser that Playwright keeps in the home folder.
$browser = Get-ChildItem "$Folder\AppData\Local\ms-playwright\chromium_headless_shell-*\*\chrome-headless-shell.exe" -ErrorAction SilentlyContinue | Select-Object -Last 1
if ($browser) {
    $profileFolder = 'C:\agent-tools\tmp\label-browser'
    New-Item -ItemType Directory -Force $profileFolder | Out-Null
    Push-Location $profileFolder
    $page = & $browser.FullName --headless --disable-gpu "--user-data-dir=$profileFolder" --dump-dom 'data:text/html,<p>started</p>' 2>$null | Out-String
    Pop-Location
    "  browser from this folder: $(if ($page -match 'started') { 'starts' } else { "does not start (exit $LASTEXITCODE)" })"
    Start-Sleep -Seconds 1
    Remove-Item -LiteralPath $profileFolder -Recurse -Force -ErrorAction SilentlyContinue
}
