# biggest: what takes up space. It only reads.
#
#   biggest <folder>             the 20 largest folders and files directly inside it
#   biggest <folder> files       the 20 largest files anywhere below it
#   biggest <folder> files 1GB   every file of at least that size
param([Parameter(Mandatory)][string]$Folder, [ValidateSet('', 'files')][string]$What = '', [string]$AtLeast = '')
if ($PSVersionTable.PSVersion.Major -lt 7) { & "$PSScriptRoot\..\pwsh\pwsh.exe" -NoLogo -NoProfile -File $PSCommandPath @(@($Folder, $What, $AtLeast) | Where-Object { $_ }); exit $LASTEXITCODE }
$Folder = (Resolve-Path -LiteralPath $Folder).Path
$watch = [Diagnostics.Stopwatch]::StartNew()
$options = @('--no-progress', '--output-json', '--output-format', 'b', '--full-paths')
$options += if ($What) { '--only-file' } else { '--depth', '1' }
$options += '--number-of-lines', $(if ($AtLeast) { 5000 } else { 21 })
if ($AtLeast) { $options += '--min-size', ($AtLeast -replace '(?i)^([\d.]+)\s*([KMGT])I?B?$', '$1$2') }
$tree = & "$PSScriptRoot\dust.exe" @options $Folder 2>$null | ConvertFrom-Json -Depth 100
if (-not $tree) { [Console]::Error.WriteLine("nothing could be read in $Folder"); exit 1 }
$bytes = { param($text) [double]("$text" -replace '[^\d.]') }
$size = { param($number) if ($number -ge 1GB) { '{0,8:n1} GB' -f ($number / 1GB) } else { '{0,8:n0} MB' -f ($number / 1MB) } }
$rows = @($tree.children | ForEach-Object { [pscustomobject]@{ bytes = & $bytes $_.size; path = $_.name -replace '\\\\', '\' } } | Sort-Object bytes -Descending)
"$(& $size (& $bytes $tree.size)) in all of $Folder ($([math]::Round($watch.Elapsed.TotalSeconds)) s)"
if (-not $rows) { "no $(if ($What) { 'files' } else { 'folders' })$(if ($AtLeast) { " of $AtLeast or more" })" }
$rows | ForEach-Object { "$(& $size $_.bytes)  $($_.path)" }
exit 0
