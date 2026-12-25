# Activeledger node dashboard installer for Windows: configuration only.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Config <base64> -ConfigSha256 <hex> [-DryRun]
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Uninstall [-DryRun]
#
# It checks the config from the install wizard and writes agent.json (and,
# with the updater, update.json) under $env:ProgramData\Activeledger, readable
# by Administrators and SYSTEM only, with a manifest of what it made.
#
# It does NOT install packages or register services. The agent's start checks
# (users, groups, capabilities, file modes) are written for Unix, and running
# the agent or the updater as Windows services is not supported or tested in
# this release.
#
# UNTESTED: this script has never been run on a real Windows host. It was
# only checked by reading it and by static tests on Linux (no PowerShell there).
[CmdletBinding()]
param(
  [string]$Config = '',
  [string]$ConfigSha256 = '',
  [switch]$DryRun,
  [switch]$Uninstall
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# RELEASE-PINS-BEGIN
$AlReleaseVersion = '0.0.0'
# RELEASE-PINS-END

function Fail([string]$m) { throw "activeledger installer: $m" }
function Step([string]$m) {
  $t = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  if ($DryRun) { Write-Output "+ $t would $m" } else { Write-Output "+ $t $m" }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  if (-not $DryRun) { Fail 'run as Administrator' }
  Write-Warning 'not Administrator: a dry run only'
}

$Dir = Join-Path $env:ProgramData 'Activeledger'
$Manifest = Join-Path $Dir 'dashboard-install.manifest'
$Known = @('agent.json', 'update.json', 'setup.json')

if ($Uninstall) {
  if ($Config -ne '' -or $ConfigSha256 -ne '') { Fail '-Uninstall takes no config' }
  if (-not (Test-Path -LiteralPath $Manifest -PathType Leaf)) { Write-Output 'Nothing is recorded, so nothing is removed.'; return }
  foreach ($line in Get-Content -LiteralPath $Manifest) {
    if ($Known -notcontains $line) { Write-Warning "manifest line not understood, left alone: $line"; continue }
    $f = Join-Path $Dir $line
    if (Test-Path -LiteralPath $f -PathType Leaf) {
      Step "remove file $f"
      if (-not $DryRun) { Remove-Item -LiteralPath $f -Force }
    }
  }
  if (-not $DryRun) { Remove-Item -LiteralPath $Manifest -Force }
  Write-Output "Kept: $Dir itself and anything this script did not make."
  return
}

# The config: base64, then the sha256 of its bytes
if ($Config -eq '' -or $ConfigSha256 -eq '') { Fail '-Config and -ConfigSha256 are both needed' }
if ($Config -notmatch '^[A-Za-z0-9+/=]+$' -or $Config.Length -gt 65536) { Fail 'the config is not base64 (damaged paste?)' }
if ($ConfigSha256 -cnotmatch '^[0-9a-f]{64}$') { Fail '-ConfigSha256 must be 64 lower-case hex characters' }
try { $bytes = [Convert]::FromBase64String($Config) } catch { Fail 'the config is not valid base64 (damaged paste?)' }
$sha = [Security.Cryptography.SHA256]::Create()
$got = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
if ($got -ne $ConfigSha256) { Fail "config hash mismatch: the config's sha256 is $got, the command says $ConfigSha256" }
Write-Output "config sha256 $got"
Write-Output 'Compare it with the one the wizard showed before you go on.'

try { $text = (New-Object Text.UTF8Encoding($false, $true)).GetString($bytes) } catch { Fail 'the config is not UTF-8' }
try { $c = $text | ConvertFrom-Json } catch { Fail 'the config is not JSON' }

$keys = @('v', 'release', 'os', 'expires', 'expectHost', 'nodeDir', 'nodeUser', 'name', 'ownerLabel', 'components', 'claimHash', 'listen', 'tls', 'windows', 'thresholds', 'updates', 'profile', 'setup')
$have = @($c.PSObject.Properties.Name)
foreach ($k in $have) { if ($keys -cnotcontains $k) { Fail "unknown key config.$k" } }
foreach ($k in $keys) { if ($have -cnotcontains $k) { Fail "missing config.$k" } }
if ($c.v -ne 1) { Fail 'config v must be 1' }
if ($c.os -cne 'windows') { Fail 'this config is not for windows' }
if ($c.release -cnotmatch '^\d+\.\d+\.\d+$') { Fail 'config release must be x.y.z' }
if ($AlReleaseVersion -eq '0.0.0') {
  if (-not $DryRun) { Fail 'this installer is not a stamped release, so it only does dry runs' }
  Write-Warning 'this installer is not a stamped release: a preview, and the release check is skipped'
} elseif ($c.release -cne $AlReleaseVersion) { Fail "this config is for release $($c.release), this installer is $AlReleaseVersion" }

# Expiry: in the future, at most 30 days ahead
if ($c.expires -cnotmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$') { Fail 'expires must be an ISO time in UTC' }
$exp = [DateTime]::Parse($c.expires, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal)
$now = [DateTime]::UtcNow
if ($exp -le $now) { Fail 'this config has expired: make a new one in the wizard' }
if ($exp -gt $now.AddDays(30)) { Fail 'this config expires more than 30 days ahead, which is refused' }

# Host name: the full name or its first label, case-insensitive
$hostRe = '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'
# An address in four parts passes $hostRe, but is not a name
$ipv4Re = '^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$'
if ($c.expectHost -ne '') {
  if ($c.expectHost -cmatch $ipv4Re -or $c.expectHost -cnotmatch $hostRe -or $c.expectHost.Length -gt 253) { Fail 'expectHost is not a lower-case host name' }
  $h = ([Net.Dns]::GetHostName()).ToLowerInvariant()
  if ($h -ne $c.expectHost -and $h.Split('.')[0] -ne $c.expectHost) { Fail "this config is for host $($c.expectHost), this host is $h" }
}

# Fields
$labelRe = '^[\p{L}\p{N} ._-]{1,64}$'
if ($c.name -cnotmatch $labelRe) { Fail 'name has characters that are not allowed' }
if ($c.ownerLabel -cnotmatch $labelRe) { Fail 'ownerLabel has characters that are not allowed' }
$comps = (@($c.components) -join ',')
if (@('agent', 'agent,updater', 'updater') -cnotcontains $comps) { Fail 'components must be [agent], [agent, updater] or [updater]' }
$wantAgent = $comps.StartsWith('agent'); $wantUpdater = $comps.EndsWith('updater')
if ($wantAgent -and $c.claimHash -cnotmatch '^[0-9a-f]{64}$') { Fail 'claimHash must be 64 lower-case hex characters' }
$port = $c.listen.port
if (-not ($port -is [int] -or $port -is [long]) -or $port -lt 1 -or $port -gt 65535) { Fail 'listen.port must be a whole number from 1 to 65535' }
$listenHost = [string]$c.listen.host
$loop = ($listenHost -eq '127.0.0.1' -or $listenHost -eq '::1')
$private = $listenHost -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)' -or $listenHost -match '^f[cd][0-9a-f]{0,2}:'
if (-not ($loop -or $private)) { Fail 'listen.host must be 127.0.0.1, ::1 or a private address' }
# Asked before anything is written: the agent cannot start on an address the host does not have
if ($wantAgent -and -not $loop) {
  $want = $null
  if (-not [Net.IPAddress]::TryParse($listenHost, [ref]$want)) { Fail 'listen.host is not an IP address' }
  $here = @([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object { $_.GetIPProperties().UnicastAddresses } | ForEach-Object { $_.Address })
  if (@($here | Where-Object { $_.Equals($want) }).Count -eq 0) { Fail "listen.host $listenHost is not an address of this host now: make a new command in the wizard with one that is" }
}
$mode = [string]$c.tls.mode
if (@('off', 'local-ca', 'self-signed', 'files') -cnotcontains $mode) { Fail 'tls.mode must be off, local-ca, self-signed or files' }
foreach ($hn in @($c.tls.hostnames)) { if ($hn -cmatch $ipv4Re -or $hn -cnotmatch $hostRe) { Fail 'tls.hostnames holds a name that is not a lower-case host name' } }
if ($mode -eq 'off' -and -not $loop) { Fail 'with tls off the agent must listen on 127.0.0.1 or ::1' }
if ($mode -ne 'off' -and @($c.tls.hostnames).Count -lt 1) { Fail 'tls needs at least one host name' }
if (@('one', 'two') -cnotcontains $c.thresholds) { Fail 'thresholds must be one or two' }
if ($wantUpdater -ne ($null -ne $c.updates)) { Fail 'updates must be set exactly when the updater is a component' }
if ($null -ne $c.updates -and (([string]$c.updates.catalogUrl) -cnotmatch '^https://[A-Za-z0-9._~:/?#\[\]@!&()*+,;=%-]+$' -or ([string]$c.updates.catalogUrl).Length -gt 512)) { Fail 'updates.catalogUrl must be an https URL' }
# Windows paths: a drive path, no doubled backslash, no . or .. segment, no trailing backslash
function Test-WinPath([string]$p) {
  if ($p.Length -gt 200 -or $p -cnotmatch '^[A-Za-z]:\\[A-Za-z0-9._\\-]+$' -or $p.Contains('\\') -or $p.EndsWith('\')) { return $false }
  foreach ($seg in $p.Substring(3).Split([char]'\')) { if ($seg -eq '.' -or $seg -eq '..') { return $false } }
  return $true
}
if (-not (Test-WinPath ([string]$c.nodeDir))) { Fail 'nodeDir is not a plain drive path such as C:\activeledger\node' }
if ($mode -eq 'files' -and -not ((Test-WinPath ([string]$c.tls.certFile)) -and (Test-WinPath ([string]$c.tls.keyFile)))) { Fail 'tls.certFile and tls.keyFile must be plain drive paths' }
if (@($c.tls.hostnames).Count -gt 20 -or @($c.tls.addresses).Count -gt 20) { Fail 'at most 20 host names and 20 addresses' }
if ($mode -eq 'off' -and (@($c.tls.hostnames).Count -gt 0 -or @($c.tls.addresses).Count -gt 0)) { Fail 'tls is off, so hostnames and addresses must be empty' }

# What to write
$n = 1; if ($c.thresholds -eq 'two') { $n = 2 }
$files = @{}
if ($wantAgent) {
  $tls = [ordered]@{ mode = $mode; hostnames = @($c.tls.hostnames); addresses = @($c.tls.addresses) }
  if ($mode -eq 'files') { $tls.certFile = $c.tls.certFile; $tls.keyFile = $c.tls.keyFile }
  $a = [ordered]@{ enabled = $true; name = $c.name; nodeDir = $c.nodeDir; host = $listenHost; port = $port; allowPrivateBind = (-not $loop); claimHash = $c.claimHash; tls = $tls }
  if ($mode -eq 'off') { $a.rpId = 'localhost'; $a.origins = @("http://localhost:$port") }
  if ($null -ne $c.windows) { $a.actionWindows = $c.windows }
  if ($n -eq 2) { $a.approvalThresholds = [ordered]@{ update = 2; rollback = 2; 'build.raise' = 2; 'config.change' = 2 } } else { $a.approvalThresholds = @{} }
  $files['agent.json'] = ($a | ConvertTo-Json -Depth 8)
}
if ($wantUpdater) {
  $signers = @($c.updates.signers | ForEach-Object { [ordered]@{ id = $_.id; publicPem = "-----BEGIN PUBLIC KEY-----`n$($_.key)`n-----END PUBLIC KEY-----`n" } })
  $u = [ordered]@{
    enabled = $false; nodeId = ''
    firstInstall = @(); components = [ordered]@{ engine = [ordered]@{ package = '@activeledger/activeledger' } }
    catalog = [ordered]@{ url = $c.updates.catalogUrl; signers = $signers; threshold = $c.updates.threshold; minVersions = [ordered]@{ engine = $c.release } }
    approvals = [ordered]@{ approvers = @(); thresholds = [ordered]@{ update = $n; rollback = $n } }
  }
  if ($c.updates.firstInstall) { $u.firstInstall = @('engine') }
  $files['update.json'] = ($u | ConvertTo-Json -Depth 8)
}

if ($null -ne $c.setup) {
  if ($c.setup.v -ne 1 -or $c.setup.kind -cne 'activeledger.config-change') { Fail 'setup is not a config change file' }
  $files['setup.json'] = ($c.setup | ConvertTo-Json -Depth 8)
}

# Folders and files are created with their final ACL: Administrators and
# SYSTEM only, nothing inherited. Nothing is written before that ACL is set.
# This uses the .NET Framework overloads of Windows PowerShell 5.1.
$Admins = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
$System = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
function New-DirSecurity {
  $s = New-Object Security.AccessControl.DirectorySecurity
  $s.SetAccessRuleProtection($true, $false)
  $s.SetOwner($Admins)
  foreach ($id in @($Admins, $System)) {
    $s.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  }
  return $s
}
function New-FileSecurity {
  $s = New-Object Security.AccessControl.FileSecurity
  $s.SetAccessRuleProtection($true, $false)
  $s.SetOwner($Admins)
  foreach ($id in @($Admins, $System)) {
    $s.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'Allow')))
  }
  return $s
}
# An existing folder or file must be owned by Administrators or SYSTEM, not
# inherit, and grant access to nobody else, or it is refused.
function Assert-AdminOnly([string]$p) {
  $item = Get-Item -LiteralPath $p -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Fail "$p is a link or junction; refused" }
  $acl = Get-Acl -LiteralPath $p
  $owner = (New-Object Security.Principal.NTAccount($acl.Owner)).Translate([Security.Principal.SecurityIdentifier])
  if ($owner -ne $Admins -and $owner -ne $System) { Fail "$p is owned by $($acl.Owner), not Administrators or SYSTEM; refused" }
  if (-not $acl.AreAccessRulesProtected) { Fail "$p inherits access from its parent; refused" }
  foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference -ne $Admins -and $r.IdentityReference -ne $System) { Fail "$p grants access to $($r.IdentityReference); refused" }
  }
}

if (Test-Path -LiteralPath $Dir) {
  if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { Fail "$Dir exists and is not a folder" }
  Assert-AdminOnly $Dir
} else {
  Step "create folder $Dir (Administrators and SYSTEM only)"
  if (-not $DryRun) { [IO.Directory]::CreateDirectory($Dir, (New-DirSecurity)) | Out-Null; Assert-AdminOnly $Dir }
}
$made = @()
if (Test-Path -LiteralPath $Manifest -PathType Leaf) { Assert-AdminOnly $Manifest; $made = @(Get-Content -LiteralPath $Manifest) }
# Writes a temp file created with the ACL, then moves it into place
function Write-Protected([string]$f, [string]$body) {
  $tmp = "$f.tmp-$([Guid]::NewGuid().ToString('N'))"
  $stream = [IO.File]::Create($tmp, 4096, [IO.FileOptions]::None, (New-FileSecurity))
  try {
    $b = (New-Object Text.UTF8Encoding($false)).GetBytes($body)
    $stream.Write($b, 0, $b.Length)
  } finally { $stream.Dispose() }
  Move-Item -LiteralPath $tmp -Destination $f -Force
  Assert-AdminOnly $f
}
foreach ($name in $files.Keys) {
  $f = Join-Path $Dir $name
  $body = $files[$name] + "`n"
  if (Test-Path -LiteralPath $f) {
    Assert-AdminOnly $f
    if ((Get-Content -LiteralPath $f -Raw) -ceq $body) { Write-Output "+ unchanged file $f"; continue }
    $stamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
    Step "replace file $f (old one kept as $f.bak-$stamp)"
    if (-not $DryRun) { Copy-Item -LiteralPath $f -Destination "$f.bak-$stamp" }
  } else {
    Step "create file $f (Administrators and SYSTEM only)"
    if ($made -notcontains $name) { $made += $name }
  }
  if ($DryRun) { Write-Output $body; continue }
  Write-Protected $f $body
}
if (-not $DryRun) { Write-Protected $Manifest (($made -join "`n") + "`n") }

Write-Output ''
Write-Output 'Next steps'
Write-Output "Only the configuration was written, in $Dir. No package was installed and no service registered:"
Write-Output 'running the agent or the updater as a Windows service is not supported or tested in this release.'
Write-Output 'Run the dashboard agent on a Linux host (see the guide: Turn it on), or by hand at your own risk.'
if ($null -ne $c.setup) {
  Write-Output 'To give the node its address and settings: copy setup.json to the node folder, then there, as the node''s own user, run'
  Write-Output '  activeledger --setup-only'
  Write-Output '  activeledger config apply --setup setup.json'
  Write-Output 'activeledger config is supported on Linux only; it is not tested on Windows.'
}
Write-Output "Node $($c.name). config sha256 $got, expires $($c.expires)"
