<#
.SYNOPSIS
    Installs the /implement skill into Claude Code's user skills folder.

.DESCRIPTION
    Link mode (default) creates a directory junction  ~\.claude\skills\implement  that points at this
    repository, so a "git pull" here updates the skill immediately. A junction needs no administrator
    rights and no Developer Mode. Copy mode copies only the three files the skill needs.

    Nothing outside the target folder is changed. Existing folders are never deleted unless this
    installer created them; with -Force a foreign folder is renamed to a .bak-<timestamp> copy instead.

.PARAMETER Mode
    Link (default) or Copy.

.PARAMETER Target
    Where to install. Default: ~\.claude\skills\implement

.PARAMETER Uninstall
    Remove what this installer created. A link is removed without touching this repository.

.PARAMETER Force
    Replace a link that points somewhere else, or move a foreign folder out of the way.

.PARAMETER InstallSpecialists
    Also install the Claude Code plugins that provide the skills the specialist passes use
    (listed in specialist-plugins.txt). Without this switch the script only REPORTS which are
    installed. Needs the claude CLI. Shows each plugin and its source, then asks before installing.

.PARAMETER Yes
    With -InstallSpecialists: do not ask for confirmation. Required when not running interactively.

.PARAMETER ClaudeCli
    Path to the claude executable, if it is not on PATH. Only used for the specialist plugins.

.EXAMPLE
    .\install.ps1

.EXAMPLE
    .\install.ps1 -InstallSpecialists

.EXAMPLE
    .\install.ps1 -Mode Copy

.EXAMPLE
    .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [ValidateSet('Link', 'Copy')] [string] $Mode = 'Link',
    [string] $Target = (Join-Path $HOME '.claude\skills\implement'),
    [switch] $Uninstall,
    [switch] $Force,
    [switch] $InstallSpecialists,
    [switch] $Yes,
    [string] $ClaudeCli
)

$ErrorActionPreference = 'Stop'
$Source  = $PSScriptRoot
$Marker  = '.implement-skill-install'
$Payload = @('SKILL.md', 'implement-idea.js', 'README.md')

function Say([string] $m)   { Write-Host $m }
function Warn([string] $m)  { Write-Host ('WARNING: ' + $m) -ForegroundColor Yellow }
function Norm([string] $p)  { [IO.Path]::GetFullPath($p).TrimEnd('\', '/') }
function Exists([string] $p) { $null -ne (Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue) }
function IsLink([string] $p) {
    $i = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    return ($null -ne $i) -and (($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
}
function LinkTarget([string] $p) {
    $t = (Get-Item -LiteralPath $p -Force).Target
    if ($t -is [array]) { $t = $t[0] }
    return $t
}
# Directory.Delete without -Recurse removes the junction itself and never the folder it points at.
function RemoveLink([string] $p) { [IO.Directory]::Delete($p) }

foreach ($f in @('SKILL.md', 'implement-idea.js')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Source $f))) {
        throw "Run this script from the repository: $f was not found in $Source"
    }
}

# ---------------------------------------------------------------- uninstall
if ($Uninstall) {
    if (-not (Exists $Target)) { Say "Nothing to remove: $Target does not exist."; return }
    if (IsLink $Target) {
        RemoveLink $Target
        Say "Removed the link $Target. The repository was not touched."
        return
    }
    if (Test-Path -LiteralPath (Join-Path $Target $Marker)) {
        Remove-Item -LiteralPath $Target -Recurse -Force
        Say "Removed the copy at $Target."
        return
    }
    throw "$Target was not created by this installer, so it was left alone. Remove it yourself if you are sure."
}

# ---------------------------------------------------------------- install
$parent = Split-Path -Parent $Target
if (-not (Exists $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }

$alreadyLinked = $false
if (Exists $Target) {
    if (IsLink $Target) {
        $current = LinkTarget $Target
        if ($current -and ((Norm $current) -eq (Norm $Source))) {
            Say "Already installed: $Target -> $Source"
            $alreadyLinked = $true
        }
        elseif ($Force) { RemoveLink $Target; Say "Replaced the link that pointed at $current" }
        else { throw "$Target is a link to $current. Use -Force to replace it." }
    }
    elseif (Test-Path -LiteralPath (Join-Path $Target $Marker)) {
        Remove-Item -LiteralPath $Target -Recurse -Force
        Say 'Replaced the previous copy.'
    }
    elseif ($Force) {
        $backup = $Target + '.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
        Move-Item -LiteralPath $Target -Destination $backup
        Say "Moved the existing folder to $backup"
    }
    else { throw "$Target already exists and was not created by this installer. Use -Force to move it aside." }
}

function InstallCopy {
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    foreach ($f in $Payload) {
        $p = Join-Path $Source $f
        if (Test-Path -LiteralPath $p) { Copy-Item -LiteralPath $p -Destination (Join-Path $Target $f) -Force }
    }
    Set-Content -LiteralPath (Join-Path $Target $Marker) -Value ("copied from " + $Source) -Encoding ASCII
    Say "Copied the skill to $Target (re-run this script after a git pull to update it)."
}

if (-not $alreadyLinked) {
    if ($Mode -eq 'Link') {
        try {
            New-Item -ItemType Junction -Path $Target -Value $Source | Out-Null
            Say "Linked $Target -> $Source"
        }
        catch {
            Warn ('Could not create a junction (' + $_.Exception.Message + '). Falling back to a copy.')
            InstallCopy
        }
    }
    else { InstallCopy }
}

foreach ($f in @('SKILL.md', 'implement-idea.js')) {
    if (-not (Test-Path -LiteralPath (Join-Path $Target $f))) { throw "Install check failed: $f is missing from $Target" }
}
Say 'Install check passed: SKILL.md and implement-idea.js are in place.'

# ---------------------------------------------------------------- specialist skills
# The pipeline works without any of these: a specialist pass whose skills are missing uses a
# built-in checklist. They make the passes better, so we report coverage every time and install
# only when asked.
function Read-Registry {
    $file = Join-Path $Source 'specialist-plugins.txt'
    $rows = @()
    if (-not (Test-Path -LiteralPath $file)) { return $rows }
    foreach ($line in Get-Content -LiteralPath $file) {
        $t = $line.Trim()
        if ($t -eq '' -or $t.StartsWith('#')) { continue }
        $p = $t.Split('|')
        if ($p.Count -lt 4) { continue }
        $rows += [pscustomobject]@{
            Plugin      = $p[0].Trim()
            Marketplace = $p[1].Trim()
            Source      = $p[2].Trim()
            Skills      = @($p[3].Trim() -split '\s+' | Where-Object { $_ })
        }
    }
    return $rows
}

function Find-Claude {
    if ($ClaudeCli) {
        if (Test-Path -LiteralPath $ClaudeCli) { return (Resolve-Path -LiteralPath $ClaudeCli).Path }
        Warn "-ClaudeCli $ClaudeCli does not exist."
        return $null
    }
    $c = Get-Command claude -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    return $null
}

# Plugin NAMES that are available, whatever marketplace they came from. Two sources are combined:
#   1. `claude plugin list --json`, which lists plugins installed through the CLI.
#   2. Plugins synced from your claude.ai account, kept in ~\.claude\plugins\synced. They are
#      loaded in every session but `plugin list` does NOT report them (checked against CLI 2.1.325,
#      which answered [] while four of them were active), so they are always read from disk.
# If the CLI is missing or fails, every plugin.json under ~\.claude\plugins is read instead,
# except marketplace clones, which hold a plugin.json for every plugin on offer.
function Get-InstalledPluginNames([string] $cli) {
    $names = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $ok = $false
    if ($cli) {
        try {
            $ErrorActionPreference = 'Continue'
            $out = & $cli plugin list --json 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) {
                $text = ($out | Out-String)
                $json = $text.Substring($text.IndexOf('[')) | ConvertFrom-Json
                foreach ($p in @($json)) { if ($p.id) { [void]$names.Add(($p.id -split '@')[0]) } }
                $ok = $true
            }
        } catch { $ok = $false }
    }
    $dir = Join-Path $HOME '.claude\plugins'
    if (Test-Path -LiteralPath $dir) {
        $manifests = @()
        if ($ok) {
            # synced\<account>\<plugin>\.claude-plugin\plugin.json
            $synced = Join-Path $dir 'synced'
            if (Test-Path -LiteralPath $synced) {
                foreach ($acct in @(Get-ChildItem -LiteralPath $synced -Directory -ErrorAction SilentlyContinue)) {
                    foreach ($pl in @(Get-ChildItem -LiteralPath $acct.FullName -Directory -ErrorAction SilentlyContinue)) {
                        $m = Join-Path $pl.FullName '.claude-plugin\plugin.json'
                        if (Test-Path -LiteralPath $m) { $manifests += Get-Item -LiteralPath $m }
                    }
                }
            }
        } else {
            $manifests = @(Get-ChildItem -LiteralPath $dir -Recurse -Filter plugin.json -File -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -notmatch '\\(\.staging|\.trash|marketplaces)\\' })
        }
        foreach ($f in $manifests) {
            try { $n = (Get-Content -LiteralPath $f.FullName -Raw | ConvertFrom-Json).name; if ($n) { [void]$names.Add($n) } } catch { }
        }
    }
    return ,$names
}

function Show-ManualCommands($missing) {
    foreach ($src in ($missing | Select-Object -ExpandProperty Source -Unique)) { Say ('      /plugin marketplace add ' + $src) }
    foreach ($r in $missing) { Say ('      /plugin install ' + $r.Plugin + '@' + $r.Marketplace) }
}

function Invoke-Specialists {
    $rows = @(Read-Registry)
    if ($rows.Count -eq 0) { Warn 'specialist-plugins.txt is missing or empty, so the specialist skills were not checked.'; return 0 }
    $cli = Find-Claude
    $have = Get-InstalledPluginNames $cli

    Say ''
    Say 'Specialist skills (optional: a pass without its skills uses a built-in checklist)'
    $missing = @()
    foreach ($r in $rows) {
        if ($r.Plugin -eq '@builtin') { Say ('  {0,-30} {1,-10} {2}' -f 'built into Claude Code', 'ok', ($r.Skills -join ' ')); continue }
        $state = if ($have.Contains($r.Plugin)) { 'installed' } else { 'MISSING' }
        if ($state -eq 'MISSING') { $missing += $r }
        $shown = ($r.Skills | Select-Object -First 5) -join ' '
        if ($r.Skills.Count -gt 5) { $shown += ' (+' + ($r.Skills.Count - 5) + ' more)' }
        Say ('  {0,-30} {1,-10} {2}' -f $r.Plugin, $state, $shown)
    }
    if ($missing.Count -eq 0) { Say '  Every specialist skill is available.'; return 0 }

    if (-not $InstallSpecialists) {
        Say ''
        Say ('  ' + $missing.Count + ' plugin(s) missing. To install them, run:  .\install.ps1 -InstallSpecialists')
        Say '  or, inside Claude Code:'
        Show-ManualCommands $missing
        return 0
    }

    Say ''
    if (-not $cli) {
        Warn 'The claude command was not found, so nothing could be installed automatically.'
        Say '  Use -ClaudeCli <path to claude>, or run these inside Claude Code:'
        Show-ManualCommands $missing
        return 1
    }
    Say 'About to install, from these sources (third-party code that runs with your permissions):'
    foreach ($r in $missing) { Say ('  {0,-30} from {1}  (marketplace {2})' -f $r.Plugin, $r.Source, $r.Marketplace) }
    Say '  Each plugin adds its skills to every Claude Code session (about 150 skills in total,'
    Say '  each costing a one-line description of context). Review the sources before you accept.'
    if (-not $Yes) {
        $interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
        if (-not $interactive) {
            Warn 'Not running interactively, so nothing was installed. Re-run with -Yes to confirm without a prompt.'
            return 0
        }
        $a = Read-Host ('Install ' + $missing.Count + ' plugin(s) now? [y/N]')
        if ($a -notmatch '^(y|yes)$') { Say 'Skipped. Nothing was installed.'; return 0 }
    }

    $ErrorActionPreference = 'Continue'
    $marketOk = @{}
    foreach ($src in ($missing | Select-Object -ExpandProperty Source -Unique)) {
        Say ('  adding marketplace ' + $src)
        & $cli plugin marketplace add $src | Out-Host
        $marketOk[$src] = ($LASTEXITCODE -eq 0)
    }
    $failed = @()
    foreach ($r in $missing) {
        if (-not $marketOk[$r.Source]) { $failed += $r; continue }
        $id = $r.Plugin + '@' + $r.Marketplace
        Say ('  installing ' + $id)
        & $cli plugin install $id | Out-Host
        if ($LASTEXITCODE -ne 0) { $failed += $r }
    }
    Say ''
    $done = $missing.Count - $failed.Count
    if ($done -gt 0) { Say ("  Installed or already present: $done of " + $missing.Count + '. Restart Claude Code so it loads them.') }
    if ($failed.Count -gt 0) {
        Warn ($failed.Count.ToString() + ' plugin(s) could not be installed: ' + (($failed | ForEach-Object { $_.Plugin }) -join ', '))
        Say '  Try these inside Claude Code and read its error message:'
        Show-ManualCommands $failed
        return 1
    }
    return 0
}

$specialistStatus = 0
if (-not $Uninstall) { $specialistStatus = Invoke-Specialists }

# ---------------------------------------------------------------- environment report
Say ''
Say 'Environment'
function Has([string] $c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }

if (Has 'git') { Say '  git   found (required)' } else { Warn 'git was not found. The skill needs it to branch, commit and push.' }
if (Has 'gh')  { Say '  gh    found (opens the pull request)' }
else { Say '  gh    not found (optional): without it the branch is pushed but no pull request is opened. See https://cli.github.com' }

$flag = $env:CLAUDE_CODE_WORKFLOWS
if (-not $flag) {
    $settings = Join-Path $HOME '.claude\settings.json'
    if (Test-Path -LiteralPath $settings) {
        try { $flag = (Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json).env.CLAUDE_CODE_WORKFLOWS } catch { $flag = $null }
    }
}
if ($flag -eq '1') { Say '  CLAUDE_CODE_WORKFLOWS=1 found' }
else {
    Warn 'CLAUDE_CODE_WORKFLOWS is not set to 1. The skill needs the Workflow tool.'
    Say '  Add this to ~\.claude\settings.json (merge it into the existing "env" object if there is one):'
    Say '      { "env": { "CLAUDE_CODE_WORKFLOWS": "1" } }'
    Say '  or run once:  setx CLAUDE_CODE_WORKFLOWS 1'
}

Say ''
Say 'Done. Start a NEW Claude Code session so it picks the skill up, then try:'
Say '  /implement --stop-before-ship <a small idea>'
if ($InstallSpecialists -and $specialistStatus -ne 0) { exit 2 }
