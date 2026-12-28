# Installs the laptop agent's own tools into C:\agent-tools. Run elevated on the laptop; safe to run again.
#
# Everything is in that one folder: no services, no startup entries, nothing on the system PATH, and
# the user's own Python, Node, Git and browsers are not touched. To remove it all, take the agent-tools
# and pwsh-sandbox rows out of cordis.patch.yml, delete C:\agent-tools, and restart the agent.
#
# It is not in the home folder because programs in there are started with Low integrity, which breaks
# the browser and installers (see withdraw-sandbox-label.ps1).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = 'C:\agent-tools'
$tmp = "$root\tmp\install"
if (Test-Path __LAPTOP_HOME__\bin\full-speed.ps1) { . __LAPTOP_HOME__\bin\full-speed.ps1 }

# Official GitHub releases. The hashes are GitHub's digests of the release files.
$github = 'https://github.com'
$tools = @(
    @{ name = 'pwsh';    version = '7.7.1';  into = 'pwsh'; hash = '8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48'
       url = "$github/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-x64.zip" }
    @{ name = 'rg';      version = '16.0.0'; pick = 'rg.exe'; hash = 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931'
       url = "$github/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-x86_64-pc-windows-msvc.zip" }
    @{ name = 'fd';      version = '10.5.2'; pick = 'fd.exe'; hash = '7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6'
       url = "$github/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-x86_64-pc-windows-msvc.zip" }
    @{ name = 'dust';    version = '1.2.8';  pick = 'dust.exe'; hash = 'adfbdab0765c72e5e3a8c43ae9e92f4076cdb30c6364b68817301fb85fe44ecd'
       url = "$github/bootandy/dust/releases/download/v1.2.8/dust-v1.2.8-x86_64-pc-windows-msvc.zip" }
    @{ name = 'scc';     version = '4.1.0';  pick = 'scc.exe'; hash = '4a433984f45ff29c94eeb3af6db5b511c58f5bf74063dccedafcbf473cb8ff31'
       url = "$github/boyter/scc/releases/download/v4.1.0/scc_Windows_x86_64.zip" }
    @{ name = 'jq';      version = '1.8.2';  file = 'jq.exe'; hash = 'a6fc67fedaf9128a3309a1e2ebb8b986aeccf70122ee46d2cb4849e423f0c627'
       url = "$github/jqlang/jq/releases/download/jq-1.8.2/jq-windows-amd64.exe" }
    @{ name = 'uv';      version = '0.14.0'; pick = 'uv.exe', 'uvx.exe'; hash = '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f'
       url = "$github/astral-sh/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip" }
    @{ name = 'pandoc';  version = '3.15';   pick = 'pandoc.exe'; hash = 'e2a4ef90759932b574f4e4afcf624b7f8b9b14cbba8744e86266a9096d351247'
       url = "$github/jgm/pandoc/releases/download/3.15/pandoc-3.15-windows-x86_64.zip" }
    @{ name = 'typst';   version = '0.15.1'; pick = 'typst.exe'; hash = '19ce3551153c2fe7ee9fa2f95208310c8f4d3209fedb699e0333faf8913f6736'
       url = "$github/typst/typst/releases/download/v0.15.1/typst-x86_64-pc-windows-msvc.zip" }
    @{ name = '7zr';     version = '26.06';  file = '7zr.exe'; temporary = $true; hash = 'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc'
       url = "$github/ip7z/7zip/releases/download/26.06/7zr.exe" }
    @{ name = '7z';      version = '26.06';  pick = '7z.exe', '7z.dll'; with7zr = $true; hash = '9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec'
       url = "$github/ip7z/7zip/releases/download/26.06/7z2606-x64.exe" }
)
$python = '3.13'

# The agent runs elevated from here, so only administrators may change it.
if (-not (Test-Path $root)) { New-Item -ItemType Directory $root | Out-Null }
icacls $root /inheritance:r /remove:g __LAPTOP_USER__ /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
icacls $root /setowner '*S-1-5-32-544' | Out-Null

New-Item -ItemType Directory -Force "$root\bin", $tmp | Out-Null
$env:TEMP = $env:TMP = $tmp      # nothing of this is left in the user's Temp folder
$ledger = "$root\installed.json"
$installed = @{}
if (Test-Path $ledger) { (Get-Content $ledger -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $installed[$_.Name] = $_.Value } }

try {
    $need7z = $installed['7z'] -ne '26.06'
    foreach ($tool in $tools) {
        if ($installed[$tool.name] -eq $tool.version -or ($tool.temporary -and -not $need7z)) { "unchanged  $($tool.name) $($tool.version)"; continue }
        $download = "$tmp\" + [IO.Path]::GetFileName($tool.url)
        & curl.exe -sSfL --retry 3 -o $download $tool.url
        if ($LASTEXITCODE) { throw "download of $($tool.name) failed" }
        if ((Get-FileHash $download -Algorithm SHA256).Hash -ne $tool.hash) { throw "$($tool.name): the file does not match its checksum" }
        if ($tool.temporary) { continue }
        if ($tool.file) { Copy-Item $download "$root\bin\$($tool.file)" -Force }
        else {
            $unpacked = "$tmp\$($tool.name)"
            if ($tool.with7zr) { & "$tmp\7zr.exe" x -y "-o$unpacked" $download | Out-Null } else { Expand-Archive $download $unpacked -Force }
            if ($tool.into) {
                if (Test-Path "$root\$($tool.into)") { Remove-Item -LiteralPath "$root\$($tool.into)" -Recurse -Force }
                Move-Item $unpacked "$root\$($tool.into)"
            }
            foreach ($name in $tool.pick) { Copy-Item (Get-ChildItem $unpacked -Recurse -Filter $name | Select-Object -First 1).FullName "$root\bin\$name" -Force }
        }
        $installed[$tool.name] = $tool.version
        "installed  $($tool.name) $($tool.version)"
    }
    $signature = Get-AuthenticodeSignature "$root\pwsh\pwsh.exe"
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation') { throw 'pwsh.exe is not signed by Microsoft' }

    # One Python for the agent, separate from the user's. uv checks every package against PyPI's hashes.
    $env:UV_CACHE_DIR = "$tmp\uv"
    $env:UV_PYTHON_INSTALL_DIR = "$tmp\python"
    $packages = "$PSScriptRoot\python-packages.txt"
    $wanted = (Get-FileHash $packages -Algorithm SHA256).Hash
    if (-not (Test-Path "$root\python\python.exe")) {
        & "$root\bin\uv.exe" python install $python --no-bin --no-registry --quiet
        if ($LASTEXITCODE) { throw 'Python could not be installed' }
        Move-Item (Get-ChildItem "$tmp\python" -Directory -Filter "cpython-$python.*" | Where-Object { -not $_.LinkType } | Select-Object -First 1).FullName "$root\python"
        Get-ChildItem "$root\python" -Recurse -Filter EXTERNALLY-MANAGED | Remove-Item     # it is the agent's own, so pip may use it
        $installed['python-packages'] = ''
    }
    if ($installed['python-packages'] -ne $wanted) {
        & "$root\bin\uv.exe" pip install --python "$root\python\python.exe" --quiet -r $packages
        if ($LASTEXITCODE) { throw 'Python packages could not be installed' }
        $installed['python-packages'] = $wanted
        'installed  Python packages'
    } else { 'unchanged  Python packages' }
    $installed['python'] = (& "$root\python\python.exe" -c 'import platform; print(platform.python_version())')

    # The browser the browser_* tools use, in the version their Playwright expects.
    $env:PLAYWRIGHT_BROWSERS_PATH = "$root\browsers"
    $playwright = '__LAPTOP_HOME__\llm-control\browser-tools\node_modules\playwright-core'
    & 'C:\Program Files\nodejs\node.exe' "$playwright\cli.js" install chromium-headless-shell | Out-Null
    if ($LASTEXITCODE) { throw 'the browser could not be installed' }
    $installed['browser'] = (Get-ChildItem "$root\browsers" -Directory -Filter 'chromium_headless_shell-*').Name -join ', '
    "ready      browser $($installed['browser'])"
} finally {
    [pscustomobject]$installed | ConvertTo-Json | Set-Content $ledger -Encoding utf8
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
