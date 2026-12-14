<#
.SYNOPSIS
  Put a secret into (or take one out of) the MMP secrets file: a DPAPI-protected file that opens on this machine only,
  for the account MMP runs as and for administrators.

.DESCRIPTION
  Run in an elevated PowerShell (an administrator). The task's account does not have to log on for this.
    .\set-secret.ps1 -Name MMP_DB_PASSWORD -Account 'SVR\mmp-svc'
  The value is typed (not shown, not on the command line, not in the history), or comes from the pipeline, or
  (-FromStdin) is one line on standard input.

  The file holds JSON { "v": 1, "values": { NAME: value } }, protected as a whole with the machine's key (DPAPI,
  LocalMachine): a copy of it, or of a backup that contains it, cannot be opened on another machine. On this machine
  it can be opened by whoever may read it, so it lives in a folder of its own whose permissions are set here and not
  inherited: Administrators and SYSTEM full control, the -Account read. Nobody else can read, replace or add a file.
  -Account writes these permissions (also over what an existing folder had, and in place of an account named before);
  without it an existing folder is checked and refused when it is open to anybody else.
  (A full system image of this server contains the machine key too: whoever can restore such an image can open the file.)
  Each run opens the file, changes one name, protects it again and replaces the file (one run at a time).

  MMP reads the file once at start (machine variable MMP_SECRETS_FILE = this path, set by install-task.ps1
  -SecretsFile): after a change, stop and start MMP.
  Names MMP reads from it: MMP_DB_PASSWORD, MMP_TLS_PFX_PASSWORD and the collectors' MMP_SRC_<NAME>.
  Only names are printed, never values.

.EXAMPLE
  .\set-secret.ps1 -Name MMP_DB_PASSWORD -Account 'SVR\mmp-svc'
  .\set-secret.ps1 -Name MMP_SRC_READER_PASSWORD
  .\set-secret.ps1 -Name MMP_SRC_OLD_TOKEN -Remove
  .\set-secret.ps1 -List
  .\set-secret.ps1 -Account 'SVR\new-svc'      # the task account changed: permissions only
#>
[CmdletBinding()]
param(
  [string]$Name,
  [string]$File,   # (omitted: the installation's MMP_SECRETS_FILE setting, else C:\ProgramData\MMP\secrets\secrets.bin)
  [string]$Account,
  [switch]$Remove,
  [switch]$List,
  [switch]$FromStdin,
  [Parameter(ValueFromPipeline = $true)][string]$Value
)
begin { $piped = $null }
process { if ($PSBoundParameters.ContainsKey('Value')) { $piped = $Value } }
end {
  $ErrorActionPreference = 'Stop'
  . (Join-Path $PSScriptRoot 'common.ps1')
  if (-not $File) { $File = Get-MmpSetting 'MMP_SECRETS_FILE' 'C:\ProgramData\MMP\secrets\secrets.bin' }
  [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
  $utf8 = New-Object Text.UTF8Encoding($false)
  $File = [IO.Path]::GetFullPath($File)
  $dir = [IO.Path]::GetDirectoryName($File)

  $mutex = New-Object Threading.Mutex($false, 'Global\mmp-set-secret')
  [void]$mutex.WaitOne()
  try {
    # The folder's permissions are exactly: Administrators and SYSTEM full control, the task account read - not
    # inherited, owned by Administrators. With -Account they are written so (a folder that exists is put right, and an
    # account named before is replaced by this one). Without -Account an existing folder is only checked.
    $admins = New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'
    $system = New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $rule = { param($who, $right) New-Object Security.AccessControl.FileSystemAccessRule($who, $right, $inherit, 'None', 'Allow') }
    $exists = [IO.Directory]::Exists($dir)
    if ($Account -or -not $exists) {
      $acl = New-Object Security.AccessControl.DirectorySecurity
      $acl.SetAccessRuleProtection($true, $false)
      $acl.SetOwner($admins)
      $acl.AddAccessRule((& $rule $admins 'FullControl')); $acl.AddAccessRule((& $rule $system 'FullControl'))
      if ($Account) { $acl.AddAccessRule((& $rule ((New-Object Security.Principal.NTAccount $Account).Translate([Security.Principal.SecurityIdentifier])) 'ReadAndExecute')) }
      if ($exists) { [IO.Directory]::SetAccessControl($dir, $acl) } else { [void][IO.Directory]::CreateDirectory($dir, $acl) }
      Write-Host "${dir}: Administrators, SYSTEM$(if ($Account) { ", $Account (read)" } else { ' (no task account yet: run again with -Account)' })"
    }
    # checked every time: not inherited, nobody but Administrators and SYSTEM may write, no group of ordinary users at all
    $have = [IO.Directory]::GetAccessControl($dir, 'Access')
    if (-not $have.AreAccessRulesProtected) { throw "$dir inherits permissions from its parent. Run again with -Account <the task account>: that sets the folder's permissions." }
    foreach ($a in $have.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($a.AccessControlType -ne 'Allow') { continue }
      $sid = $a.IdentityReference.Value
      if (@('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4', 'S-1-5-7') -contains $sid) { throw "$dir can be read by ordinary users ($sid). Run again with -Account <the task account>." }
      if (($sid -ne 'S-1-5-32-544') -and ($sid -ne 'S-1-5-18') -and ([int64]$a.FileSystemRights -band 0xD0156)) { throw "$dir can be written by $sid. Run again with -Account <the task account>." }
    }

    # -Account alone: the permissions were what was asked for
    if (-not $Name -and -not $List) { if ($Account) { return }; throw 'say what to do: -Name <name> (set), -Name <name> -Remove, -List, or -Account <the task account> alone (permissions only)' }

    # what is in the file now (nothing when there is no file)
    $values = [ordered]@{}
    if ([IO.File]::Exists($File)) {
      try { $clear = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($File), $null, 'LocalMachine') }
      catch { throw "cannot open ${File}: it was written on another machine or is damaged. Delete it and enter every secret again." }
      $doc = $utf8.GetString($clear) | ConvertFrom-Json
      if ($doc.v -ne 1) { throw 'unknown secrets file version' }
      foreach ($p in $doc.values.PSObject.Properties) { $values[$p.Name] = [string]$p.Value }
    }
    if ($List) { Write-Host "${File} ($($values.Count) name(s))"; foreach ($k in $values.Keys) { Write-Host "  $k" }; return }

    if ($Name -cnotmatch '^(MMP_DB_PASSWORD|MMP_TLS_PFX_PASSWORD|MMP_SRC_[A-Z0-9_]{1,64})$') { throw '-Name must be MMP_DB_PASSWORD, MMP_TLS_PFX_PASSWORD or MMP_SRC_<NAME> (A-Z, 0-9, _)' }
    if ($Remove) {
      if (-not $values.Contains($Name)) { Write-Host "$Name is not in ${File}"; return }
      $values.Remove($Name)
    } else {
      if ($FromStdin) { $plain = [Console]::In.ReadLine() }   # for a caller that is not PowerShell: one line on standard input
      elseif ($null -ne $piped) { $plain = $piped }
      else {
        $s = Read-Host "$Name" -AsSecureString
        $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
        try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
      }
      if (-not $plain -or $plain.Length -gt 4096) { throw 'the value must be 1 to 4096 characters' }
      $values[$Name] = $plain; $plain = $null
    }

    $json = [ordered]@{ v = 1; values = $values } | ConvertTo-Json -Compress -Depth 3
    if ($utf8.GetByteCount($json) -gt 262144) { throw 'the secrets file would be larger than MMP reads (256 KB): remove names that are no longer used' }
    $blob = [Security.Cryptography.ProtectedData]::Protect($utf8.GetBytes($json), $null, 'LocalMachine')
    $json = $null
    # written beside the file (inside the protected folder, so with its permissions) and moved over it: MMP never reads half a file
    $tmp = "$File.$PID.tmp"
    [IO.File]::WriteAllBytes($tmp, $blob)
    if ([IO.File]::Exists($File)) { [IO.File]::Replace($tmp, $File, [NullString]::Value) } else { [IO.File]::Move($tmp, $File) }
    # the file carries the folder's permissions and nothing of its own (a replaced file keeps what the old one had)
    $fa = New-Object Security.AccessControl.FileSecurity
    $fa.SetAccessRuleProtection($false, $false)
    [IO.File]::SetAccessControl($File, $fa)
    Write-Host "${File}: $(if ($Remove) { 'removed' } else { 'set' }) $Name ($($values.Count) name(s) in the file). Stop and start MMP to use it."
  } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
}
