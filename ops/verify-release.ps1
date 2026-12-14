<#
.SYNOPSIS
  Check a release folder before anything is installed from it: every file against SHA256SUMS, and the mark of the web.

.DESCRIPTION
  Each line of SHA256SUMS ("<sha256>  <name>") is checked with Get-FileHash. A file whose hash differs, a listed file that
  is missing, or a missing list is a failure. Every file (mmp.exe and the scripts) is also checked for the mark of the web
  (Zone.Identifier): Windows marks what was downloaded, PowerShell refuses to run a marked script under the default policy
  and a security product may treat a marked executable differently. Nothing is unblocked here: unblock the downloaded zip
  (Properties -> Unblock, or Unblock-File) BEFORE extracting it, so nothing inside is marked.
  Exit 0 all good - 2 a hash differs - 3 a file or the list is missing - 4 a file carries the mark of the web.

.EXAMPLE
  .\ops\verify-release.ps1 -Folder D:\mmp-0.2.0
#>
[CmdletBinding()]
param(
  [string]$Folder = (Split-Path -Parent $PSScriptRoot),
  [switch]$NoShare
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$Folder = (Resolve-Path -LiteralPath $Folder).Path.TrimEnd('\', '/')
$share = New-MmpShare 'verify'
Set-MmpShareVersion $share (Get-MmpBuild $Folder)
$exit = 0
$list = Join-Path $Folder 'SHA256SUMS'
if (-not (Test-Path -LiteralPath $list)) {
  Write-Host "no SHA256SUMS in $Folder"
  Add-MmpStep $share 'verify' 'fail' 'list_missing'; $exit = 3
} else {
  $bad = 0; $missing = 0; $n = 0; $malformed = 0; $listed = @{}
  foreach ($raw in (Get-Content -LiteralPath $list)) {
    $line = $raw.TrimStart([char]0xFEFF)   # a list saved with a byte-order mark
    if (-not $line.Trim()) { continue }
    if ($line -notmatch '^([0-9a-f]{64}) [ *](.+)$') { $malformed++; continue }
    $want = $Matches[1]; $name = $Matches[2]; $n++; $listed[($name -replace '\\', '/').ToLowerInvariant()] = $true
    $f = Join-Path $Folder ($name -replace '/', '\')
    if (-not (Test-Path -LiteralPath $f)) { Write-Host "missing: $name"; $missing++; continue }
    $got = (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($got -ne $want) { Write-Host "hash differs: $name"; $bad++ }
  }
  # every file the installer would copy must be in the list (an empty or cut list proves nothing)
  $unlisted = @()
  foreach ($f in Get-ChildItem -LiteralPath $Folder -Recurse -File) {
    $rel = $f.FullName.Substring($Folder.TrimEnd('\', '/').Length).TrimStart('\', '/')
    if ($rel -ieq 'SHA256SUMS') { continue }
    if (-not $listed.ContainsKey(($rel -replace '\\', '/').ToLowerInvariant())) { $unlisted += $rel }
  }
  Write-Host "checked $n files: $bad differ, $missing missing, $($unlisted.Count) not in the list, $malformed lines not understood"
  if ($unlisted.Count) { Write-Host "not in SHA256SUMS: $($unlisted -join ', ')" }
  if ($bad) { Add-MmpStep $share 'verify' 'fail' 'sha_mismatch'; $exit = 2 }
  elseif ($missing -or $unlisted.Count) { Add-MmpStep $share 'verify' 'fail' 'file_missing'; $exit = 3 }
  elseif ($malformed -or $n -eq 0 -or -not $listed.ContainsKey('mmp.exe')) { Add-MmpStep $share 'verify' 'fail' 'list_missing'; $exit = 3 }
  else { Add-MmpStep $share 'verify' 'ok' }
}
# the mark of the web, on every file of the folder (the stream exists or not; its zone number is printed locally)
$marked = @()
foreach ($f in Get-ChildItem -LiteralPath $Folder -Recurse -File) {
  $z = $null; try { $z = Get-Item -LiteralPath $f.FullName -Stream 'Zone.Identifier' -ErrorAction SilentlyContinue } catch { $z = $null }   # (no streams off NTFS)
  if ($z) { $marked += $f.FullName.Substring($Folder.Length).TrimStart('\', '/') }
}
if ($marked.Count) {
  Write-Host "marked as downloaded ($($marked.Count)): $($marked -join ', ')"
  Write-Host 'unblock the zip you downloaded (Properties -> Unblock) and extract it again; this script does not unblock anything'
  Add-MmpStep $share 'motw' 'fail' 'motw_blocked'; if (-not $exit) { $exit = 4 }
} else { Add-MmpStep $share 'motw' 'ok' }
if (-not $NoShare) { Write-MmpShare $share $exit }
exit $exit
