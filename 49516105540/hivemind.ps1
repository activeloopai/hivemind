# Hivemind installer — https://deeplake.ai/hivemind.ps1
#
# Windows counterpart of https://deeplake.ai/hivemind.sh.
#
# Installs the standalone hivemind executable (it carries its own Node; no Node
# or npm needed) to %USERPROFILE%\.hivemind\bin, then wires Hivemind into every
# AI assistant it detects on your machine (Claude Code, OpenClaw, Codex, Cursor,
# Hermes, pi) and opens your browser once for SSO.
#
# Usage:
#   irm https://deeplake.ai/hivemind.ps1 | iex
#
#   # Install for a single assistant (forwarded to the CLI). `iex` cannot take
#   # arguments, so build a script block instead:
#   & ([scriptblock]::Create((irm https://deeplake.ai/hivemind.ps1))) claude install
#
#   # Headless / CI — set the token first; it is inherited by this session:
#   $env:HIVEMIND_TOKEN = '<your-token>'; irm https://deeplake.ai/hivemind.ps1 | iex
#
#   # Scope captures to a workspace:
#   $env:HIVEMIND_WORKSPACE_ID = 'payments-service'; irm https://deeplake.ai/hivemind.ps1 | iex
#
#   # Install with npm instead of the standalone executable:
#   & ([scriptblock]::Create((irm https://deeplake.ai/hivemind.ps1))) --npm
#
#   # Unattended: with --npm, install Node too, if it is missing. With no console the
#   # installer will not download a runtime unless you ask for it here.
#   & ([scriptblock]::Create((irm https://deeplake.ai/hivemind.ps1))) --npm install --install-node
#
# Execution policy:
#   `irm | iex` evaluates this script as text in the current session, so the
#   policy that governs .ps1 *files* never applies to it — that is why it is the
#   documented route. If you saved this file instead, an unsigned script on the
#   default RemoteSigned policy fails with UnauthorizedAccess. Run it as:
#     powershell -ExecutionPolicy Bypass -File .\hivemind.ps1
#
# Telemetry:
#   This installer reports which stage it reached — and which one it died on —
#   so failures that happen before the CLI exists are visible to us at all. It
#   sends the Node/npm version, OS, architecture, PowerShell edition and a
#   numeric exit code. It never sends command output, paths, your username,
#   hostname, or anything from your environment.
#
#   Opt out:  $env:HIVEMIND_NO_TELEMETRY = '1'; irm https://deeplake.ai/hivemind.ps1 | iex

param([Parameter(ValueFromRemainingArguments = $true)] [string[]] $CliArgs)

# `iex` evaluates this text inside the caller's own session, so anything set
# here outlives the install and changes how their later commands behave. Saved
# and restored rather than left behind. (Under `-File` it is a fresh process and
# the restore is a no-op.)
$PrevErrorActionPreference = $ErrorActionPreference
$ErrorActionPreference = 'Stop'

# Empty rather than $null, so the .Count below is safe even under a caller's
# Set-StrictMode. Setting strict mode off here would be another leak.
if (-not $CliArgs) { $CliArgs = @() }

# Non-empty only when this text was run as a real .ps1 file. `exit` inside
# `irm | iex` does not end a script — it ends the caller's PowerShell session,
# usually closing their terminal. So every failure path routes through
# Stop-Install, which exits only when there is a process of our own to exit.
$RunningAsFile = [bool] $PSCommandPath

$PKG = '@deeplake/hivemind'
$SCRIPT_VERSION = 'ps-4'

$HELP_URL = 'https://deeplake.ai/hivemind/help'

# The Node the installer downloads when the machine has none, pinned by version
# AND by hash. Fetching nodejs.org's SHASUMS256.txt at install time would prove
# only that the download was not truncated: the same server serves both, so
# anyone able to swap one can swap the other. These constants are the trust
# anchor, and they are only as good as how they were produced.
#
# BUMP PROCEDURE — a deliberate release step, kept in step with hivemind.sh:
#   1. curl -fsSLO https://nodejs.org/dist/vX.Y.Z/SHASUMS256.txt
#   2. curl -fsSLO https://nodejs.org/dist/vX.Y.Z/SHASUMS256.txt.sig
#   3. gpgv --keyring ./nodejs-keyring.kbx SHASUMS256.txt.sig SHASUMS256.txt
#   4. copy the hash below FROM THE VERIFIED FILE, never from a mirror
#   5. bump NODE_BOOTSTRAP_VERSION in hivemind.ps1 AND hivemind.sh together
$NODE_BOOTSTRAP_VERSION = '22.20.0'
$NODE_SHA256_win_x64 = 'bb819d6eb8f5bfda294bbc83a7e4ec6539da67c4233d54b0d655b9248b15e29d'

# Node version the published package declares in "engines". Below this npm only
# prints an EBADENGINE warning and installs anyway, so the run is reported and
# then allowed to continue — the histogram of what people actually run on is
# the point, and a hard stop here would block installs that work today.
$MIN_NODE_MAJOR = 22

$BEACON_URL = if ($env:HIVEMIND_BEACON_URL) { $env:HIVEMIND_BEACON_URL }
              else { 'https://api.deeplake.ai/telemetry/install-beacon' }

# Windows PowerShell 5.1 — the default shell on every Windows box — negotiates
# TLS 1.0 unless told otherwise, and api.deeplake.ai does not accept it. Without
# this every beacon fails at the handshake on exactly the edition most users are
# running, which would read as "Windows sends no telemetry" rather than "the
# telemetry could not connect".
try {
    [Net.ServicePointManager]::SecurityProtocol =
        [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

# ---------------------------------------------------------------------------
# Output
#
# Write-Host -ForegroundColor rather than ANSI escapes: Windows PowerShell 5.1
# on Windows 10 builds without VT processing prints raw escape sequences as
# literal garbage, and it is the edition most likely to be running this.
# ---------------------------------------------------------------------------

function Say { param([string] $Text = '', [string] $Color) 
    if ($Color) { Write-Host $Text -ForegroundColor $Color } else { Write-Host $Text }
}
function Err { param([string] $Text) Write-Host "error: $Text" -ForegroundColor Red }

# ---------------------------------------------------------------------------
# Telemetry
#
# Every call is bounded at 2 seconds and swallowed: an installer that is slower,
# or that fails, because our analytics are down would cost more than the numbers
# are worth.
# ---------------------------------------------------------------------------

$Stopwatch = [Diagnostics.Stopwatch]::StartNew()

# Distinguishes two genuine attempts on one machine from one attempt retried by
# the transport: the server namespaces this per install_id and per step, so a
# re-run counts and a transport retry does not.
$RUN_TOKEN = -join ((1..4) | ForEach-Object { '{0:x2}' -f (Get-Random -Minimum 0 -Maximum 256) })

# npm's own machine-readable failure code, filled in by Install-Package. Empty
# until npm actually fails. Without it a Windows npm_failed cannot be told apart
# from EPERM, ENOTFOUND or E404 — the POSIX script has sent it since it was
# instrumented, and the field has been allowlisted server-side the whole time.
$script:NpmCode = ''

# Set by --install-node. With no console the installer will not download a
# runtime unless this says so.
$script:InstallNode = $false

# Set when this run downloaded its own Node, so the launcher is written only for
# the runs that need one.
$script:NodeWasBootstrapped = $false

# When we bootstrapped, the package MUST land beside the runtime we downloaded.
# Setting $script:NpmPrefix does not configure npm -- npm resolves its global
# prefix from its own config, so a `prefix=` in the user's npmrc or an
# npm_config_prefix in the environment wins over the runtime's default. The
# package would install elsewhere while Write-HivemindLauncher looks beside the
# runtime, find nothing, and return without writing a launcher: an install that
# reports success and leaves no working command. A --prefix on the command line
# outranks both config sources.
$script:NpmPrefixArgs = @()

# Mirrors the check in install-id.ts and in the endpoint's installIDPattern.
# Uppercase fails both, so anything minted here is lowercased before it is
# tested — a UUID that fails this is treated as corrupt and rotated, which
# silently breaks the join between the install and the signup.
$UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

function Test-Uuid { param([string] $Value)
    return ($null -ne $Value) -and ($Value -match $UUID_PATTERN)
}

function Get-HomeDir {
    # node's os.homedir() reads USERPROFILE on Windows, and the CLI resolves
    # ~/.deeplake through it. Matching that exactly is what keeps both halves
    # pointing at one file.
    if ($env:USERPROFILE) { return $env:USERPROFILE }
    $p = [Environment]::GetFolderPath('UserProfile')
    if ($p) { return $p }
    return $HOME
}

# The CLI reads ~/.deeplake/install-id and adopts any valid UUID it finds there
# (src/commands/install-id.ts). Writing it here first is what makes one key span
# download -> install -> login, so the shell-phase events and signup_intent land
# on the same person instead of two halves that cannot be joined.
function Resolve-InstallId {
    $home_dir = Get-HomeDir
    if (-not $home_dir) { return '' }
    $dir = Join-Path $home_dir '.deeplake'
    $idFile = Join-Path $dir 'install-id'

    if (Test-Path -LiteralPath $idFile -PathType Leaf) {
        $existing = ''
        try { $existing = ([IO.File]::ReadAllText($idFile)).Trim() } catch { $existing = '' }
        if (Test-Uuid $existing) { return $existing }
    }

    $newId = ([guid]::NewGuid()).ToString().ToLowerInvariant()
    if (-not (Test-Uuid $newId)) { return '' }

    # Written as raw ASCII bytes, not Set-Content or Out-File: on Windows
    # PowerShell 5.1 those append a line terminator and can prepend a BOM, and
    # both make the file fail install-id.ts's regex. The CLI would then treat it
    # as corrupt and rotate it, breaking the join this file exists to create.
    try {
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        [IO.File]::WriteAllBytes($idFile, [Text.Encoding]::ASCII.GetBytes($newId))
    } catch { }

    # An ID we could not persist is worse than no ID: the CLI would mint its own
    # on the next run, so this one identifies a single beacon burst and nothing
    # else — a PostHog person that can never be joined to a signup and inflates
    # the denominator forever. install-id.ts returns an empty string for the
    # same reason. Read it back rather than trusting the write.
    $written = ''
    try { $written = ([IO.File]::ReadAllText($idFile)).Trim() } catch { $written = '' }
    if ($written -ceq $newId) { return $newId }
    return ''
}

# $InstallId is empty when the user opted out, so the opt-out is enforced in one
# place instead of being re-checked at every call site.
function Test-TelemetryEnabled { return -not [string]::IsNullOrEmpty($script:InstallId) }

# [long], not [int]: the cast is evaluated while Send-Beacon builds its body,
# before the try that swallows transport failures, so an overflow here does not
# lose a beacon — it ends the install. [int] overflows at 24.9 days, which the
# cli_exited beacon can reach because the CLI it times is an interactive session
# the user can leave open. The server accepts twelve digits.
function Get-ElapsedMs { return [long] $Stopwatch.Elapsed.TotalMilliseconds }

# Send-Beacon <step> [exitCode]
#
# The body is escaped field by field with EscapeDataString rather than handed to
# Invoke-WebRequest as a hashtable: a version string or a --ref code with an
# unexpected character would otherwise corrupt the body and silently drop the
# event we are trying to record.
function Send-Beacon {
    param([string] $Step, [string] $Code = '')
    if (-not (Test-TelemetryEnabled)) { return }

    $fields = [ordered]@{
        step            = $Step
        script_version  = $SCRIPT_VERSION
        node            = $script:EnvNode
        npm             = $script:EnvNpm
        os              = $script:EnvOs
        arch            = $script:EnvArch
        shell           = $script:EnvShell
        ci              = $script:EnvCi
        tty             = $script:EnvTty
        prefix_writable = $script:EnvPrefixWritable
        ref             = $script:RefCode
        code            = $Code
        npm_code        = $script:NpmCode
        ms              = (Get-ElapsedMs)
        idem            = $RUN_TOKEN
    }
    $pairs = foreach ($k in $fields.Keys) {
        '{0}={1}' -f $k, [Uri]::EscapeDataString([string] $fields[$k])
    }
    $body = $pairs -join '&'

    try {
        Invoke-WebRequest -Uri $BEACON_URL -Method Post -TimeoutSec 2 -UseBasicParsing `
            -Headers @{
                'X-Hivemind-Install-Id' = $script:InstallId
                'X-Deeplake-Client'     = "hivemind-installer/$SCRIPT_VERSION"
            } `
            -ContentType 'application/x-www-form-urlencoded' `
            -Body $body | Out-Null
    } catch { }
    # -UseBasicParsing: without it, 5.1 hands the response to the Internet
    # Explorer engine, which is absent or unconfigured on Server Core and on any
    # box where IE first-run was never completed, and the call throws there.
}

# Everything here is a bounded enumeration or a number. Nothing derived from a
# path, a username, a hostname, or command output goes into these.
# `node -v` is trusted to print a version, and normally does. But a PATH shim, a
# wrapper script or a broken install can print anything at all — a path, an
# error carrying the username — and it would go straight into the beacon body,
# which is exactly what the privacy contract says never happens. So the value is
# only accepted if it has the shape of a version, and a non-zero exit is treated
# as no answer rather than as data.
function Read-VersionOutput {
    param([string] $Exe, [string[]] $VersionArgs = @('-v'))
    $raw = $null
    $code = $null
    # NOT `... | Select-Object -First 1`: -First stops the pipeline as soon as it
    # has its one object, and a short-circuited pipeline leaves $LASTEXITCODE
    # unset. The exit-code check below then compares against $null, is true for
    # every probe including the healthy ones, and every version is reported as
    # 'none'. Collect first, take the first line after.
    try {
        $raw = & $Exe @VersionArgs 2>$null
        $code = $LASTEXITCODE
    } catch { return 'none' }
    # A native command that fails does not throw, on either edition, whatever
    # $ErrorActionPreference says — so the code has to be read explicitly or a
    # failed probe's stdout reads as a successful answer.
    if ($code -ne 0) { return 'none' }
    $out = @($raw) | Select-Object -First 1
    if ($null -eq $out) { return 'none' }
    $out = ([string] $out).Trim()
    if ($out -match '^v?[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.-]{1,24})?$') { return $out }
    return 'unknown'
}

function Get-InstallEnv {
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
    if ($node) { $script:EnvNode = Read-VersionOutput $node.Source }
    if (-not $script:EnvNode) { $script:EnvNode = 'none' }

    $script:NpmCommand = Resolve-NpmCommand
    if ($script:NpmCommand) { $script:EnvNpm = Read-VersionOutput $script:NpmCommand }
    if (-not $script:EnvNpm) { $script:EnvNpm = 'none' }

    # uname does not exist here. `Windows` is a value no `uname -s` ever
    # produces, so it slots into the same PostHog breakdown as Linux and Darwin
    # without colliding with either.
    $script:EnvOs = 'Windows'

    # Mapped onto the `uname -m` vocabulary the POSIX script sends, so one arch
    # breakdown covers all three platforms instead of x64/X64/x86_64 splitting
    # the same machines across three rows.
    # RuntimeInformation.OSArchitecture only exists on .NET Framework 4.7.1+, and
    # Windows PowerShell 5.1 can be hosted on an older 4.x. Uncaught, the missing
    # type ends the run inside this function — before the `started` beacon, with
    # no message — on precisely the old machines worth measuring.
    # PROCESSOR_ARCHITECTURE has been set by Windows since NT and is the fallback.
    $rawArch = ''
    try {
        $rawArch = [string] [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    } catch {
        $rawArch = switch ("$env:PROCESSOR_ARCHITEW6432 $env:PROCESSOR_ARCHITECTURE") {
            { $_ -match 'ARM64' } { 'Arm64' }
            { $_ -match 'AMD64'  } { 'X64' }
            { $_ -match 'ARM'    } { 'Arm' }
            { $_ -match 'x86'    } { 'X86' }
            default { '' }
        }
    }
    $script:EnvArch = ConvertTo-UnameArch $rawArch

    # The POSIX field is the basename of $SHELL. The equivalent distinction here
    # is the edition: `powershell` is Windows PowerShell 5.1, which ships with
    # Windows and behaves differently enough (TLS defaults, Out-File encodings,
    # no VT) that a failure histogram split by it is worth having.
    $script:EnvShell = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh' } else { 'powershell' }

    $script:EnvCi = if ($env:CI) { '1' } else { '0' }

    # There is no /dev/tty to open. Measured on pwsh 7.4.6: [Environment]::
    # UserInteractive returns True both inside a pty and under setsid with
    # redirected stdio, and $Host.UI.RawUI.WindowSize throws in neither — so
    # neither of those is the test. IsInputRedirected is the one that actually
    # discriminates (False in a pty, True when redirected), and it is what
    # answers the question the field exists for: could this run have shown the
    # SSO prompt, or is a missing signup_intent the legitimate outcome?
    #
    # Note the shape of `irm | iex` differs from `curl | sh` here: iex evaluates
    # the script text inside the user's own session, so stdin is still their
    # console. There is no pipe to fight, and no /dev/tty redirect to replace.
    try {
        $script:EnvTty = if ([Console]::IsInputRedirected) { '0' } else { '1' }
    } catch { $script:EnvTty = '0' }

    # Predicts an EPERM before it happens — the Windows spelling of the EACCES
    # the POSIX script is watching for. Probed with a real file create because
    # there is no `test -w`: an ACL that denies writes is invisible to Test-Path.
    $script:EnvPrefixWritable = '0'
    if ($script:NpmCommand) {
        $prefix = ''
        try {
            $prefix = (& $script:NpmCommand config get prefix 2>$null | Select-Object -First 1)
            if ($LASTEXITCODE -ne 0) { $prefix = '' }
        } catch { $prefix = '' }
        $script:NpmPrefix = $prefix
        if ($prefix -and (Test-Path -LiteralPath $prefix -PathType Container)) {
            $probe = Join-Path $prefix (".hivemind-write-probe-" + $RUN_TOKEN)
            try {
                [IO.File]::WriteAllBytes($probe, [byte[]]@())
                Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
                $script:EnvPrefixWritable = '1'
            } catch { $script:EnvPrefixWritable = '0' }
        }
    }
}

# npm on Windows is npm.cmd, npm.ps1 and a bare npm shell script sitting in one
# directory. -CommandType Application selects the .cmd and skips the .ps1 on
# purpose: a .ps1 is subject to the execution policy, so under Restricted — the
# default on Windows Server — resolving npm to it makes the install fail with
# UnauthorizedAccess on a machine where npm is installed and working.
function Resolve-NpmCommand {
    $c = Get-Command npm -CommandType Application -ErrorAction SilentlyContinue |
         Select-Object -First 1
    if ($c) { return $c.Source }
    $c = Get-Command npm -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    return ''
}

# npm prints its machine-readable failure code on a line of its own — "npm error
# code EPERM" on npm 10+, "npm ERR! code EPERM" on 9 and earlier. That line
# carries no path and no username, unlike every line around it, which is why it
# is the one piece of npm's output this script is allowed to forward. Both
# spellings are matched because a Windows box running an old bundled npm is
# exactly the population this measurement exists for.
function Read-NpmErrorCode {
    param([string] $Output)
    if (-not $Output) { return '' }
    # Anchored to a whole line: npm repeats its summary at the end of a failed
    # run, and an unanchored match would also pick up the word "code" out of a
    # package name or a registry URL.
    $m = [regex]::Matches($Output, '(?m)^npm (?:error|ERR!) code ([A-Z0-9]{2,20})\s*$')
    if ($m.Count -eq 0) { return '' }
    $code = $m[0].Groups[1].Value
    # The server's allowlist shape is ^E[A-Z0-9]{2,20}$; anything else would be
    # dropped there anyway, so it is dropped here where it is visible.
    if ($code -notmatch '^E[A-Z0-9]{1,19}$') { return '' }
    return $code
}

# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# Architecture vocabulary.
#
# There are exactly TWO vocabularies in this script and they are defined here,
# together, because keeping them apart is what broke the Windows bootstrap: the
# beacon normalised x64 to the `uname -m` spelling `x86_64` while Install-Node
# still tested for `x64`, so every Windows x64 machine — the overwhelming
# majority — silently refused to bootstrap Node, with or without --install-node.
# The accept-list and the normaliser must not be able to drift apart again, so
# neither is written out at its use site: ConvertTo-UnameArch is the only thing
# that produces a value, ConvertTo-NodeArch is the only thing that consumes one,
# and installer-tests/arch.test.ps1 fails if any output of the first is unknown
# to the second.
#
# 1. The `uname -m` vocabulary, which the beacon sends so one PostHog arch
#    breakdown covers Linux, macOS and Windows instead of splitting the same
#    machines across x64 / X64 / x86_64.
# 2. Node's own download vocabulary, which is what nodejs.org names its files.
function ConvertTo-UnameArch {
    param([string] $RawArch)
    switch ($RawArch) {
        'X64'   { 'x86_64' }
        'X86'   { 'i686' }
        'Arm64' { 'arm64' }
        'Arm'   { 'armv7l' }
        default { 'unknown' }
    }
}

# The Node download arch for a uname-vocabulary value, or '' when we publish no
# verified build for it. '' is the honest answer for i686 and armv7l: nodejs.org
# ships no win-x86 or win-arm build we have pinned a hash for, so those fall
# through to the instructions rather than to a 404 mid-download.
function ConvertTo-NodeArch {
    param([string] $UnameArch)
    switch ($UnameArch) {
        'x86_64' { 'x64' }
        'arm64'  { 'arm64' }
        default  { '' }
    }
}

# A recursive delete that refuses anything not shaped like our own directory.
#
# Every path this script removes is assembled from $env:LOCALAPPDATA, which the
# script does not choose, and -Recurse -Force without -LiteralPath treats that
# path as a WILDCARD: a legitimate `C:\Users\a[1]\AppData\Local` would retarget
# the delete at a sibling. The single-file case had the same bug and it is worse
# here, so the literal-path handling and the shape check live in one place that
# every caller goes through.
function Remove-HivemindTree {
    param([string] $Path)
    if (-not $Path) { return }
    # Ours looks like ...\hivemind\node\<something>, optionally with the
    # .incoming.<pid> staging suffix. Anything else is refused.
    if ($Path -notmatch '[\\/]hivemind[\\/]node[\\/][^\\/]+$') { return }
    # A final segment of . or .. satisfies the pattern above and then resolves
    # UPWARD: ...\hivemind\node\.. is ...\hivemind, so a -Recurse -Force here
    # would take the parent tree. Not reachable today, because Get-NodePrefix
    # builds the last segment from a hardcoded version plus .incoming.<pid>, but
    # this function exists to be paranoid about paths and a guard that accepts ..
    # is not paranoid. Rejected explicitly rather than relied upon to be
    # unreachable.
    $leaf = ($Path -split '[\\/]')[-1]
    if ($leaf -eq '.' -or $leaf -eq '..') { return }
    Remove-Item -Recurse -Force -LiteralPath $Path -ErrorAction SilentlyContinue
}

# Where a private Node lives. Under LOCALAPPDATA, versioned, owned entirely by
# us: removing that one directory puts the machine back exactly as it was.
# Nothing here needs Administrator and nothing touches a system path.
function Get-NodePrefix {
    $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path (Get-HomeDir) 'AppData\Local' }
    return (Join-Path $base "hivemind\node\$NODE_BOOTSTRAP_VERSION")
}

# The launcher lives in its own directory, deliberately NOT the runtime prefix:
# an npm reinstall rewrites shims inside the prefix, and a launcher sitting there
# would be overwritten by the very thing it exists to wrap.
function Get-LauncherDir {
    $base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path (Get-HomeDir) 'AppData\Local' }
    return (Join-Path $base 'hivemind\bin')
}

function Say-NodeInstructions {
    Say
    Say "Install Node.js $MIN_NODE_MAJOR+ and re-run this installer:"
    Say '  winget:  winget install OpenJS.NodeJS.LTS' 'Blue'
    Say '  scoop:   scoop install nodejs-lts' 'Blue'
    Say '  or:      https://nodejs.org' 'Blue'
    Say
    Say 'Then open a NEW terminal - an installer that just edited PATH cannot'
    Say 'change the PATH of a window that was already open.'
    Say
    Say 'Or let this installer do it, without touching anything system-wide:'
    Say '  & ([scriptblock]::Create((irm https://deeplake.ai/hivemind.ps1))) install --install-node' 'Blue'
    Say
    Say "More help: $HELP_URL#troubleshooting-node" 'Blue'
}

# Downloads Node into the private prefix and puts it on PATH for this process.
# Returns $true only when a runnable node.exe ended up in place.
function Install-Node {
    # The accept test goes through ConvertTo-NodeArch rather than comparing
    # spellings here. Comparing here is exactly what broke: this line used to
    # test for 'x64', which Get-InstallEnv never produces.
    $nodeArch = ConvertTo-NodeArch $script:EnvArch
    if (-not $nodeArch) {
        # No verified hash for this architecture. Falling through to the
        # instructions beats downloading something we cannot check.
        return $false
    }
    # Only win-x64 has a pinned hash today, so anything else is refused above the
    # download rather than 404ing halfway through it.
    if ($nodeArch -ne 'x64') { return $false }
    $prefix  = Get-NodePrefix
    $zipName = "node-v$NODE_BOOTSTRAP_VERSION-win-$nodeArch.zip"
    $staging = "$prefix.incoming.$PID"

    Send-Beacon 'node_install_started'
    Say "Downloading Node $NODE_BOOTSTRAP_VERSION (about 30 MB) ..." 'Blue'
    try {
        # Staged beside the prefix and moved into place only once verified, so an
        # interrupted download cannot leave a partial runtime a later run would
        # mistake for a good one.
        # [IO.Directory]::CreateDirectory, not New-Item. New-Item has NO
        # -LiteralPath parameter at all, so passing one throws a parameter-binding
        # error that Install-Node's catch turns into "bootstrap failed" -- on every
        # Windows machine, before anything is downloaded. The .NET API takes a
        # literal path by nature, which is what was wanted here, and creates
        # intermediate directories the way -Force does.
        $null = [IO.Directory]::CreateDirectory($staging)
        $zipPath = Join-Path $staging $zipName
        Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NODE_BOOTSTRAP_VERSION/$zipName" `
            -OutFile $zipPath -UseBasicParsing -ErrorAction Stop

        $actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
        if ($actual -ne $NODE_SHA256_win_x64) {
            # Wrong bytes. We cannot say this is Node, so we do not run it.
            Remove-HivemindTree $staging
            return $false
        }

        Expand-Archive -LiteralPath $zipPath -DestinationPath $staging -Force -ErrorAction Stop
        $extracted = Join-Path $staging "node-v$NODE_BOOTSTRAP_VERSION-win-$nodeArch"
        if (-not (Test-Path -LiteralPath (Join-Path $extracted 'node.exe'))) {
            Remove-HivemindTree $staging
            return $false
        }

        $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $prefix))
        if (Test-Path -LiteralPath $prefix) { Remove-HivemindTree $prefix }
        Move-Item -LiteralPath $extracted -Destination $prefix -ErrorAction Stop
        Remove-HivemindTree $staging
    } catch {
        Remove-HivemindTree $staging
        return $false
    }

    # For the rest of this process. The launcher written after a successful
    # install is what makes it work in the user's NEXT terminal.
    $env:PATH = "$prefix;$env:PATH"
    $script:NpmPrefix  = $prefix
    $script:NpmCommand = (Join-Path $prefix 'npm.cmd')
    # Pin npm's global prefix to the runtime we just downloaded.
    $script:NpmPrefixArgs = @("--prefix=$prefix")
    $script:NodeWasBootstrapped = $true
    return $true
}

# A .cmd, never a .ps1: a .ps1 is subject to the execution policy and would
# reintroduce on the launcher the exact failure this release removes from npm's
# generated shim. The target is quoted, arguments are forwarded with %*, and the
# child's status is preserved with `exit /b`.
function Write-HivemindLauncher {
    $prefix = Get-NodePrefix
    $target = Join-Path $prefix 'hivemind.cmd'
    if (-not (Test-Path -LiteralPath $target)) { return }

    $dir = Get-LauncherDir
    try {
        $null = [IO.Directory]::CreateDirectory($dir)
    } catch { return }
    $launcher = Join-Path $dir 'hivemind.cmd'

    if ((Test-Path -LiteralPath $launcher) -and
        -not ((Get-Content -Raw -LiteralPath $launcher -ErrorAction SilentlyContinue) -match 'hivemind private-runtime launcher')) {
        Say "note: $launcher already exists and was left alone." 'Yellow'
        return
    }

    $body = @"
@echo off
rem hivemind private-runtime launcher - written by the hivemind installer.
rem Remove this file and $prefix to undo it.
set "PATH=$prefix;%PATH%"
"$target" %*
exit /b %ERRORLEVEL%
"@
    try {
        # NOT ASCII: the body embeds absolute paths derived from LOCALAPPDATA, and
        # a profile like C:\Users\Jose with an accent becomes C:\Users\Jos? under
        # ASCII -- a launcher that cannot find its own runtime, which is a silent
        # bootstrap failure for every user whose name is not ASCII.
        #
        # Oem, not UTF8: cmd.exe reads a .cmd in the console's OEM codepage, and a
        # UTF-8 file (with or without BOM) is misread there. Oem is the encoding
        # the interpreter of this file actually uses.
        # -LiteralPath, like every other path operation here. With -Path a
        # bracket in LOCALAPPDATA makes this a wildcard: measured, writing to
        # `a[1]\hivemind.cmd` landed in the sibling `a1\hivemind.cmd` and the
        # intended file was never created. The catch below then returns silently,
        # leaving a successful bootstrap with no persistent command.
        Set-Content -LiteralPath $launcher -Value $body -Encoding Oem -ErrorAction Stop
    } catch { return }

    # The user PATH, not the machine PATH: no elevation, and it survives the
    # window closing. The process PATH is updated too so the handover below finds
    # it without opening a new terminal.
    try {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not $userPath) { $userPath = '' }
        if (($userPath -split ';') -notcontains $dir) {
            $joined = if ($userPath.TrimEnd(';')) { $userPath.TrimEnd(';') + ';' + $dir } else { $dir }
            [Environment]::SetEnvironmentVariable('Path', $joined, 'User')
        }
        if (($env:PATH -split ';') -notcontains $dir) { $env:PATH = "$env:PATH;$dir" }
        Say "hivemind is on your PATH via $launcher" 'Green'
        Say 'Open a NEW terminal for that to take effect in other windows.'
    } catch {
        Say
        Say 'One more step. hivemind was installed to:' 'Yellow'
        Say "  $launcher" 'Blue'
        Say 'which is not on your PATH yet. Add that directory to PATH.'
    }
}

function Assert-Node {
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
    if (-not $node) {
        Send-Beacon 'node_missing'
        # A console separates the person this installer exists for - someone who
        # pasted a command and is watching - from a CI step. We ask the first and
        # never surprise the second with a download it did not request;
        # --install-node is how the second one asks.
        if ($script:EnvTty -eq '1' -or $script:InstallNode) {
            $wantNode = $script:InstallNode
            if (-not $wantNode) {
                Send-Beacon 'node_install_prompted'
                Say
                Say "Hivemind needs Node.js $MIN_NODE_MAJOR+, which this machine does not have."
                Say 'I can install a private copy just for hivemind - no Administrator,'
                Say 'nothing system-wide, removable by deleting one directory:'
                Say "  $(Get-NodePrefix)" 'Blue'
                Say
                # Read-Host works here where it cannot on Unix: `irm | iex` and the
                # call operator both run in the caller's own console, so there is
                # no pipe standing in for stdin.
                $answer = Read-Host 'Press Enter to install, or type n to skip'
                $wantNode = ($answer -eq '' -or $answer -match '^[Yy]')
            }
            if ($wantNode) {
                if (Install-Node) {
                    Send-Beacon 'node_install_ok'
                    Say "Node $NODE_BOOTSTRAP_VERSION installed." 'Green'
                } else {
                    Send-Beacon 'node_install_failed'
                    Err 'Could not install Node.js automatically.'
                    Say-NodeInstructions
                    Stop-Install 1
                    return
                }
            } else {
                Send-Beacon 'node_install_declined'
                Say-NodeInstructions
                Stop-Install 1
                return
            }
        } else {
            Err 'Node.js is required but was not found.'
            Say-NodeInstructions
            Stop-Install 1
            return
        }
    }
    if (-not $script:NpmCommand) {
        Send-Beacon 'node_missing'
        Err 'npm is required but was not found.'
        Say
        Say 'npm ships with the official Node.js installer for Windows. If you have'
        Say 'Node but not npm, you are probably on a runtime-only build — reinstall'
        Say 'Node from https://nodejs.org'
        Stop-Install 1
        return
    }

    # `node -v` prints e.g. v20.20.2; take the major.
    $major = 0
    if ($script:EnvNode -match '^v?(\d+)\.') { $major = [int] $Matches[1] }
    if ($major -eq 0) { return }   # unparseable — do not guess, let npm decide
    if ($major -lt $MIN_NODE_MAJOR) {
        Send-Beacon 'node_too_old'
        Say "note: $PKG declares Node $MIN_NODE_MAJOR+, you are on $($script:EnvNode)." 'Yellow'
        Say '      Not a blocker on its own - the installer carries on below and npm'
        Say '      normally installs it anyway. Upgrade Node if the CLI then'
        Say "      misbehaves:  $HELP_URL#troubleshooting-node"
    }
}

function Install-Package {
    Say "Installing $PKG ..." 'Blue'

    # --workspaces=false is passed for the same reason it is on Unix: npm
    # refuses a global install outright when the user's npm config turns
    # workspaces on ("Workspaces not supported for global packages"), and npm
    # config is cross-platform, so a %USERPROFILE%\.npmrc carrying
    # `workspaces=true` fails here identically. A command-line flag outranks
    # both the config file and npm_config_* in the environment.
    #
    # npm's output is captured as well as shown so the workspaces refusal can be
    # recognised below: it carries no `npm error code` line, so nothing else in
    # this script can tell it apart from a permissions failure.
    $npmCode = 0
    $npmOutput = ''
    # Initialized before the pipeline and read in `finally`, so a terminating
    # error inside Tee-Object or Out-Host still leaves whatever npm managed to
    # print available to the detection below instead of nothing.
    $npmLines = @()
    # Cleared first: if the pipeline below throws before npm runs, the catch
    # would otherwise read whatever the previous native command left behind.
    $global:LASTEXITCODE = 0
    # 2>&1 turns npm's stderr into error records, and on Windows PowerShell 5.1
    # the first one raises NativeCommandError while $ErrorActionPreference is
    # 'Stop'. npm writes warnings to stderr on perfectly good installs, so under
    # 'Stop' the capture ends at the first warning: $npmLines holds a prefix,
    # Read-NpmErrorCode below never sees the `npm error code` line, and a healthy
    # install can take the failure branch. Lowered for the pipeline only and
    # restored immediately — npm's own exit status is read explicitly two lines
    # down, so nothing here depends on a stderr write being fatal.
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $script:NpmCommand install -g --workspaces=false @script:NpmPrefixArgs $PKG 2>&1 |
            Tee-Object -Variable npmLines | Out-Host
        # $global:, not a bare read. A native command's status is written to the
        # global scope, but an unqualified read resolves to the nearest
        # enclosing scope first — and `irm | iex` evaluates this text inside the
        # caller's session, so a caller function holding its own $LASTEXITCODE
        # shadows ours. Measured: a caller-local 42 is what a bare read returns
        # after npm exits 1.
        $npmCode = $global:LASTEXITCODE
    } catch {
        $npmCode = if ($global:LASTEXITCODE) { $global:LASTEXITCODE } else { 1 }
    } finally {
        $ErrorActionPreference = $prevEap
        $npmOutput = ($npmLines | Out-String)
    }
    if ($npmCode -eq 0) {
        # The step that was missing. Without it a Windows run reports `started`
        # and `cli_launched` and nothing else, so a successful install and an
        # install that died inside npm produce the same two events and the
        # funnel cannot tell them apart. Sent before the CLI is resolved, so it
        # means what it says: npm finished, whatever PATH does next.
        Send-Beacon 'npm_ok'
        # Before the CLI is resolved, so the bare name the user types later
        # cannot resolve to a file the execution policy blocks.
        Remove-NpmPowerShellShim
        return
    }

    # Set before any failure beacon fires, so npm_workspaces_config and
    # npm_failed both carry it.
    $script:NpmCode = Read-NpmErrorCode $npmOutput

    # A config that names a workspace (`workspace=<name>`) is the case the flag
    # above cannot override — npm rejects the two together — so it still lands
    # here, and so does a machine-wide npmrc. There is no elevation story that
    # changes an npm setting, so this reports the real fix and stops.
    # The second pattern drops its opening words deliberately: npm 10.9.8 prints
    # "Can not use --no-workspaces ...", npm 11.11.0 prints "Cannot use ...", and
    # matching either spelling alone misses half the installs.
    if ($npmOutput -match 'Workspaces not supported for global packages' -or
        $npmOutput -match 'no-workspaces and --workspace at the same time') {
        # The two refusals are counted apart because their remediation differs:
        # a config that NAMES a workspace is the one --workspaces=false cannot
        # override, so the user has to delete that line themselves. Its count is
        # also what would reopen the filtered-npmrc option, validated and
        # deliberately not built; it has fired zero times since telemetry began
        # working on 2026-09-03.
        $named = $npmOutput -match 'no-workspaces and --workspace at the same time'
        $step = if ($named) { 'npm_workspaces_named' } else { 'npm_workspaces_config' }
        Send-Beacon $step "$npmCode"
        Err "npm is configured to use workspaces, and npm cannot install a global package that way."
        Say "This is a setting in your npm config, not a problem with $PKG."
        Say
        # A FILE EDIT, never an `npm config` command: with this setting in place
        # npm config refuses to run ("This command does not support workspaces"),
        # so `npm config delete workspace` fails with ENOWORKSPACES and leaves the
        # user where they started.
        if ($named) {
            Say 'Your npm config names a workspace. Delete that line and re-run this'
            Say 'installer - npm config cannot remove it while it is set:'
        } else {
            Say 'Find the workspaces setting in your npm config, delete that line,'
            Say 'then re-run. npm config cannot remove it while it is set:'
        }
        Say '  %USERPROFILE%\.npmrc   your own config, the usual one' 'Blue'
        Say '  .\.npmrc               in the directory you ran this from' 'Blue'
        Say '  etc\npmrc              next to your Node install, machine-wide' 'Blue'
        Say 'If it comes from the environment instead, clear npm_config_workspaces'
        Say 'and npm_config_workspace and re-run.'
        Say
        # One link, not a lecture: every npmrc location, the fact that
        # `npm config` cannot remove the setting while it is set, and the
        # npm_config_* environment case all live on the help page, which can be
        # corrected without redeploying a script people have already piped into
        # their shell.
        Say 'Where it lives and how to clear it in every case:'
        Say "  $HELP_URL#troubleshooting-npm-workspaces" 'Blue'
        Stop-Install 1
        return
    }

    # There is no sudo here, and no non-interactive equivalent of it: elevation
    # on Windows is UAC, which means a consent dialog on the interactive desktop
    # or a whole second process launched with -Verb RunAs. Neither can be
    # retried inline the way `sudo npm install -g` is on Unix, and a script
    # piped from the internet that silently asks for Administrator is not a
    # thing this installer should do.
    #
    # So `npm_sudo_retry` is deliberately never emitted on Windows: there is no
    # retry to report, and sending the step anyway would put runs into that
    # histogram that never attempted an elevated install. A Windows npm_failed
    # with prefix_writable=0 is the same signal without the lie.
    Send-Beacon 'npm_failed' "$npmCode"
    Err "Failed to install $PKG."
    Say
    if ($script:EnvPrefixWritable -eq '0') {
        # EPERM/EACCES on Windows is almost always a prefix under Program Files
        # left behind by an old Node installer, or a corporate policy on it.
        # NOT `setx PATH "$env:PATH;..."`, which this script printed until now and
        # which breaks the machine two ways:
        #   - setx truncates the value it writes at 1024 characters, so on any box
        #     whose PATH is longer (common on a developer machine) it silently
        #     writes a TRUNCATED PATH and every terminal opened afterwards is
        #     missing entries. The user arrived because one install failed and
        #     would leave with a broken shell.
        #   - $env:PATH is the process PATH, which is Machine + User concatenated.
        #     Writing that into the USER scope copies every machine entry into the
        #     user's own, where they appear twice in the resolved PATH and stop
        #     tracking later machine-level changes.
        # The API below has no length limit and touches only the user scope. It is
        # what Write-HivemindLauncher already uses; the advice printed here simply
        # disagreed with the code in the same file.
        Say 'npm cannot write to its global prefix. Point it at a directory you own:'
        Say '  npm config set prefix "$env:LOCALAPPDATA\npm-global"' 'Blue'
        Say '  $p = [Environment]::GetEnvironmentVariable(''Path'', ''User'')' 'Blue'
        Say '  [Environment]::SetEnvironmentVariable(''Path'', "$p;$env:LOCALAPPDATA\npm-global", ''User'')' 'Blue'
        Say 'then open a new terminal and re-run this installer.'
        Say
        Say 'Or re-run this installer from an Administrator PowerShell.'
    } else {
        Say 'Re-run this installer from an Administrator PowerShell, or install a'
        Say 'Node version manager that needs no elevation:'
        Say '  https://github.com/coreybutler/nvm-windows' 'Blue'
    }
    Say
    # One link, unconditional. An earlier version routed EPERM to the
    # execution-policy section, which was wrong: this file already classifies
    # EPERM as a PREFIX PERMISSION failure — "the Windows spelling of the EACCES
    # the POSIX script is watching for" (Get-InstallEnv, above) — and the branch
    # directly above prints prefix remediation for it. Sending that user to a page
    # about script signing could not have helped them, and the message would have
    # contradicted itself: `npm config set prefix` followed by a link about
    # signing. The execution policy is a different failure at a different moment,
    # surfacing as PSSecurityException when a .ps1 launcher is invoked, and it is
    # linked from the branches that actually hit it.
    Say "More help: $HELP_URL#troubleshooting-npm-permissions" 'Blue'
    Stop-Install 1
}

# On Unix a global npm install lands in a bin directory that is already on PATH,
# so "installed but not on PATH" is the edge case. On Windows it is the normal
# one: $env:PATH was copied into this process when the window opened, and
# nothing npm or the Node installer writes to the registry afterwards reaches
# it. So before reporting path_missing, rebuild PATH from the registry and add
# npm's own prefix — that turns the common case back into a working install
# instead of an instruction to close the window.
# -CommandType Application for the same reason npm is resolved that way: npm
# installs hivemind.cmd AND hivemind.ps1 side by side, PowerShell will happily
# pick the .ps1, and a .ps1 is subject to the execution policy — so under
# Restricted the launch fails on a machine where the working .cmd is right
# there. It also skips any alias or function named `hivemind`, whose .Source is
# not an executable path at all.
function Resolve-HivemindCommand {
    $found = Get-Command hivemind -CommandType Application -ErrorAction SilentlyContinue |
             Select-Object -First 1
    if ($found) { return $found.Source }

    $added = @()
    foreach ($scope in @('Machine', 'User')) {
        try {
            $p = [Environment]::GetEnvironmentVariable('Path', $scope)
            if ($p) { $added += $p }
        } catch { }
    }
    if ($script:NpmPrefix) { $added += $script:NpmPrefix }
    if ($added.Count -gt 0) {
        $env:PATH = (@($env:PATH) + $added) -join [IO.Path]::PathSeparator
    }

    $found = Get-Command hivemind -CommandType Application -ErrorAction SilentlyContinue |
             Select-Object -First 1
    if ($found) { return $found.Source }
    return ''
}

# npm writes three shims side by side for every global bin — cmd-shim's
# lib/index.js does `writeFile(to + '.ps1', ...)`, `writeFile(to + '.cmd', ...)`
# and `writeFile(to, ...)`. At a PowerShell prompt the bare name `hivemind`
# resolves to the .ps1, and a .ps1 is subject to the execution policy while a
# .cmd is not. So under Restricted or AllSigned every later `hivemind ...` the
# user types dies with PSSecurityException, on a machine where the working .cmd
# is sitting right next to it. This installer already routes around that for
# itself (Get-Command -CommandType Application, below); the user does not.
#
# Deleting npm's generated .ps1 needs no privileges and works on a
# Group-Policy-locked machine. The alternatives were rejected: overwriting it
# with a passthrough leaves a .ps1, which the policy still blocks; Authenticode
# signing needs a certificate and a release pipeline that does not exist, and
# AllSigned still prompts on first run.
#
# npm rewrites the file on every install and every update — cmd-shim removes and
# rewrites all three each time — so this runs after every npm install we do, and
# `hivemind update` does the same on its side.
function Remove-NpmPowerShellShim {
    # Only npm's own global bin directory, only the file we can identify, and
    # only when the working .cmd is there to replace it. Never a glob, never a
    # guessed path, and never a file we did not positively identify as the shim
    # npm generated for our package.
    if (-not $script:NpmPrefix) { return }
    $ps1 = Join-Path $script:NpmPrefix 'hivemind.ps1'
    $cmd = Join-Path $script:NpmPrefix 'hivemind.cmd'
    # -LiteralPath on EVERY path operation below. Without it PowerShell treats the
    # path as a wildcard pattern, and an npm prefix is a user-chosen directory:
    # a legitimate `C:\tools\npm[1]` resolves to the neighbouring `npm1`, so this
    # function would read one file and delete a different one. That is the whole
    # hazard of this function, and it is not hypothetical -- `[` and `]` are legal
    # in a Windows directory name.
    if (-not (Test-Path -LiteralPath $ps1)) { return }
    if (-not (Test-Path -LiteralPath $cmd)) {
        # No .cmd means deleting the .ps1 would remove the only way to run it.
        return
    }
    $content = Get-Content -Raw -LiteralPath $ps1 -ErrorAction SilentlyContinue
    if (-not $content) { return }
    # POSITIVE identification of npm's generated wrapper for OUR package, not two
    # substrings. The previous test accepted any file containing `$basedir` and
    # the word `hivemind`, which a user's own script can satisfy -- and this
    # function DELETES what it matches, so a loose test costs somebody their file
    # and whatever configuration it held.
    #
    # cmd-shim emits both of these verbatim: the $basedir preamble, and an
    # invocation naming the package's own path under node_modules. A hand-written
    # helper that merely mentions hivemind matches neither.
    if ($content -notmatch [regex]::Escape('$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent')) { return }
    if ($content -notmatch [regex]::Escape('node_modules/@deeplake/hivemind') -and
        $content -notmatch [regex]::Escape('node_modules\@deeplake\hivemind')) { return }
    try {
        Remove-Item -Force -LiteralPath $ps1 -ErrorAction Stop
        Send-Beacon 'ps1_shim_removed'
    } catch {
        # A shim we cannot delete is not a reason to fail an install that worked.
        # The user keeps the .cmd and the help page explains the rest.
        Say "note: could not remove $ps1" 'Yellow'
        Say "If ``hivemind`` fails with a security error, see $HELP_URL#troubleshooting-windows-policy"
    }
}

# ---------------------------------------------------------------------------
# The standalone executable (the default since ps-4)
#
# hivemind ships as one executable per platform that carries its own Node, so
# the install needs no Node or npm, and the hooks it registers name the
# executable by absolute path: they keep working with no Node on PATH or an
# old one. `--npm` (or HIVEMIND_INSTALL_METHOD=npm) keeps the npm install.
# ---------------------------------------------------------------------------

$DOWNLOAD_BASE = if ($env:HIVEMIND_DOWNLOAD_BASE) { $env:HIVEMIND_DOWNLOAD_BASE }
                 else { 'https://github.com/activeloopai/hivemind/releases' }
$script:UseNpm = ($env:HIVEMIND_INSTALL_METHOD -eq 'npm')
$script:HivemindExe = ''

function Get-BinDir { return (Join-Path (Get-HomeDir) '.hivemind\bin') }

function Get-BinaryTarget {
    switch ($script:EnvArch) {
        'x86_64' { 'windows-x64' }
        'arm64'  { 'windows-arm64' }
        default  { '' }
    }
}

function Get-ReleaseUrl {
    param([string] $Asset)
    if ($env:HIVEMIND_VERSION) {
        return "$DOWNLOAD_BASE/download/v$($env:HIVEMIND_VERSION.TrimStart('v'))/$Asset"
    }
    return "$DOWNLOAD_BASE/latest/download/$Asset"
}

function Add-UserPath {
    param([string] $Dir)
    try {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not $userPath) { $userPath = '' }
        if (($userPath -split ';') -notcontains $Dir) {
            $joined = if ($userPath.TrimEnd(';')) { $userPath.TrimEnd(';') + ';' + $Dir } else { $Dir }
            [Environment]::SetEnvironmentVariable('Path', $joined, 'User')
            Say "Added $Dir to your PATH. Open a NEW terminal to use hivemind." 'Green'
        }
    } catch {
        Say "note: add $Dir to your PATH to run hivemind by name." 'Yellow'
    }
    if (($env:PATH -split ';') -notcontains $Dir) { $env:PATH = "$Dir;$env:PATH" }
}

# An earlier npm install keeps its own `hivemind` on PATH, and its next
# `hivemind install` would point the hooks back at node. Remove it; the hooks are
# rewritten to the executable by the `hivemind install` that follows.
function Remove-NpmInstall {
    if ($script:NpmCommand) {
        $global:LASTEXITCODE = $null
        try { & $script:NpmCommand ls -g --depth=0 $PKG *> $null } catch { }
        if ($global:LASTEXITCODE -eq 0) {
            Say 'Removing the npm install of hivemind; the standalone executable replaces it.'
            $global:LASTEXITCODE = $null
            try { & $script:NpmCommand uninstall -g $PKG *> $null } catch { }
            if ($global:LASTEXITCODE -eq 0) { Send-Beacon 'npm_migrated' }
            else { Say "note: could not remove it. Run: npm uninstall -g $PKG" 'Yellow' }
        }
    }
    # The private Node of ps-3, its launcher, and the package inside it.
    Remove-HivemindTree (Get-NodePrefix)
    $launcher = Join-Path (Get-LauncherDir) 'hivemind.cmd'
    if ((Test-Path -LiteralPath $launcher) -and
        ((Get-Content -Raw -LiteralPath $launcher -ErrorAction SilentlyContinue) -match 'hivemind private-runtime launcher')) {
        Remove-Item -Force -LiteralPath $launcher -ErrorAction SilentlyContinue
    }
}

# Returns $true when the executable is installed (or the install stopped), $false
# when npm is the way left: no build for this processor, a build that does not
# start, a failed download. A checksum mismatch stops the install.
function Install-Binary {
    # HIVEMIND_TARGET picks another build (a test).
    $target = if ($env:HIVEMIND_TARGET) { $env:HIVEMIND_TARGET } else { Get-BinaryTarget }
    if (-not $target) {
        Send-Beacon 'binary_unsupported'
        Say "There is no standalone hivemind build for this processor; installing with npm."
        return $false
    }
    $asset = "hivemind-$target.zip"
    $url = Get-ReleaseUrl $asset
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("hivemind-" + [Guid]::NewGuid().ToString('N'))
    $null = [IO.Directory]::CreateDirectory($tmp)
    try {
        Say "Downloading hivemind for $target..."
        $zip = Join-Path $tmp $asset
        try {
            Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
            Invoke-WebRequest -Uri "$url.sha256" -OutFile "$zip.sha256" -UseBasicParsing
        } catch {
            Send-Beacon 'binary_download_failed'
            Say "note: could not download $url; installing with npm." 'Yellow'
            return $false
        }
        $want = ((Get-Content -Raw -LiteralPath "$zip.sha256") -split '\s+')[0].ToLowerInvariant()
        $got = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
        if ($want -ne $got) {
            Send-Beacon 'binary_checksum_failed'
            Err 'the download does not match its SHA-256 checksum; nothing was installed.'
            Stop-Install 1
            return $true
        }
        Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
        $fresh = Join-Path $tmp "hivemind-$target.exe"
        $global:LASTEXITCODE = $null
        $version = ''
        try { $version = (& $fresh --version) | Select-Object -First 1 } catch { }
        if ($global:LASTEXITCODE -ne 0 -or -not $version) {
            Send-Beacon 'binary_wont_run'
            Say 'The standalone build does not run on this system; installing with npm.'
            return $false
        }
        $binDir = Get-BinDir
        $null = [IO.Directory]::CreateDirectory($binDir)
        $exe = Join-Path $binDir 'hivemind.exe'
        try {
            # A running hivemind.exe cannot be overwritten but can be renamed; the
            # next update removes the renamed file.
            if (Test-Path -LiteralPath $exe) {
                Move-Item -Force -LiteralPath $exe -Destination "$exe.old-$([DateTime]::UtcNow.Ticks)"
            }
            Move-Item -Force -LiteralPath $fresh -Destination $exe
        } catch {
            Send-Beacon 'binary_write_failed'
            Err "could not write ${exe}: $($_.Exception.Message)"
            Stop-Install 1
            return $true
        }
        Get-ChildItem -LiteralPath $binDir -Filter 'hivemind.exe.old-*' -ErrorAction SilentlyContinue |
            Remove-Item -Force -ErrorAction SilentlyContinue
        Say "hivemind $version installed to $exe" 'Green'
        Add-UserPath $binDir
        Remove-NpmInstall
        $script:HivemindExe = $exe
        Send-Beacon 'binary_ok'
        return $true
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue
    }
}

function Invoke-Hivemind {
    param([string[]] $Arguments)

    $cmd = if ($script:HivemindExe) { $script:HivemindExe } else { Resolve-HivemindCommand }
    if (-not $cmd) {
        Send-Beacon 'path_missing'
        Err 'hivemind was installed but is not on your PATH.'
        Say
        Say 'On Windows this is usually just a stale session: PATH is read when a'
        Say 'terminal starts, so a directory npm added a moment ago is not visible'
        Say 'to the window you are standing in. This installer already retried with'
        Say 'the registry PATH and with npm''s own prefix, and hivemind was in'
        Say 'neither.'
        Say
        Say 'Open a NEW PowerShell window and run:'
        Say '  hivemind install' 'Blue'
        Say
        Say 'If that still fails, check where npm put it and add that to PATH:'
        Say '  npm prefix -g' 'Blue'
        Say
        Say "More help: $HELP_URL#troubleshooting-path" 'Blue'
        Stop-Install 1
        return
    }

    Send-Beacon 'cli_launched'
    Say "Running: hivemind $($Arguments -join ' ')" 'Blue'

    # No /dev/tty equivalent is needed. `irm | iex` runs this text inside the
    # user's own session, so the CLI inherits the real console and the SSO
    # prompt works — the problem `curl | sh` has to work around does not exist.
    #
    # The CLI's own exit status is deliberately left to propagate: the script's
    # last act is to hand over to it, and swallowing a real failure here would
    # report success for an install that did not finish.
    # The status goes into a script-scoped variable, NOT a return value. A
    # PowerShell function emits every uncaptured success-stream object, so
    # `return $LASTEXITCODE` here would hand back the CLI's entire stdout with
    # the code appended: the caller's `-ne 0` then filters that array, finds it
    # non-empty, and takes the failure branch on a perfectly good install —
    # swallowing the CLI's output and never printing the success line.
    # Cleared first, the same way Install-Package clears it before its own
    # pipeline. A launch that sets no code does not reset $LASTEXITCODE — it
    # keeps whatever the last native command left, and the npm install two steps
    # above left a 0 there. Without this the check below reads that stale zero
    # and reports a CLI that never ran as a clean exit.
    $global:LASTEXITCODE = $null
    # A path resolved a moment ago can be gone, or refused, by the time it is
    # invoked, and under $ErrorActionPreference = 'Stop' that ends this function
    # outright — so the beacon below would never fire, losing the report on
    # exactly the failure worth reporting. This is the PowerShell spelling of
    # the guard the POSIX script puts around the same call.
    try {
        if ($Arguments.Count -gt 0) { & $cmd @Arguments } else { & $cmd }
        $script:ExitCode = $global:LASTEXITCODE
    } catch {
        Err $_.Exception.Message
        # A non-zero $LASTEXITCODE means the CLI ran and chose that status: with
        # $PSNativeCommandUseErrorActionPreference on, a native command exiting
        # non-zero THROWS, so the ordinary "CLI exited 7" arrives here rather
        # than on the line above. Flattening that to 1 would report every CLI
        # failure as the same failure and lose the code the beacon exists to
        # carry. 1 is only for a launch that produced no status of its own.
        $native = $global:LASTEXITCODE
        if (($native -is [int]) -and ($native -ne 0)) {
            $script:ExitCode = $native
        } else {
            $script:ExitCode = 1
        }
    }

    # Without cli_exited, "cli_launched and then no signup_intent" collapses
    # three different stories into one: the CLI crashed, it ran headless and
    # skipped auth by design, or the user declined the sign-in prompt. The tty
    # field separates the second; this separates the first.
    #
    # $LASTEXITCODE is still $null here when the CLI was launched but set no
    # code. The empty string that would produce is dropped by the server's
    # numeric shape, taking the beacon's only payload with it, so it is reported
    # as a failure rather than as nothing.
    if ($null -eq $script:ExitCode) { $script:ExitCode = 1 }
    Send-Beacon 'cli_exited' "$($script:ExitCode)"
}

# Ends the install with a status. Never call `exit` directly: see $RunningAsFile.
function Stop-Install {
    param([int] $Code = 0)
    $script:ExitCode = $Code
    $script:Stopped = $true
}

function Invoke-Main {
    param([string[]] $Arguments)

    # Opting out means opting out of the file too: someone who sets this and
    # then finds a freshly minted UUID on their disk has been told one thing and
    # given another. The CLI still writes its own on first login, which is its
    # decision to explain, not this script's.
    if ($env:HIVEMIND_NO_TELEMETRY) {
        $script:InstallId = ''
    } else {
        $script:InstallId = Resolve-InstallId
    }
    Get-InstallEnv

    # The affiliate code is forwarded to the CLI as-is; it is read here only so
    # the shell-phase events carry the same campaign attribution the device
    # flow parks, instead of two breakdowns that have to be unioned.
    $script:RefCode = ''
    $prev = ''
    foreach ($a in $Arguments) {
        if ($prev -eq '--ref') { $script:RefCode = $a }
        if ($a -like '--ref=*') { $script:RefCode = $a.Substring(6) }
        $prev = $a
    }
    # A campaign code is a short slug. Anything else here is a mistake or a path
    # someone pasted, and it would be stored verbatim next to a person record --
    # so drop it rather than forward it. The CLI still receives the original
    # argument untouched; only the telemetry copy is filtered.
    #
    # This filter existed before and was dropped by the argument-parser rewrite,
    # which meant every Send-Beacon carried whatever --ref was given, verbatim.
    # It is restored here, above the first beacon.
    if ($script:RefCode -and
        (($script:RefCode -notmatch '^[A-Za-z0-9._-]+$') -or ($script:RefCode.Length -gt 64))) {
        $script:RefCode = ''
    }

    # The installer's own flags are REMOVED from what the CLI is handed. The CLI
    # reads argv[0] as its command name, so a stray --install-node would arrive as
    # an unknown command and exit 1 AFTER npm had already installed successfully:
    # the funnel would read a working install as a CLI crash. Stripping also
    # restores the zero-argument case below.
    $kept = New-Object System.Collections.Generic.List[string]
    $pastDashDash = $false
    foreach ($a in $Arguments) {
        if ($pastDashDash) { $kept.Add($a); continue }
        switch -CaseSensitive ($a) {
            '--' { $pastDashDash = $true; $kept.Add($a); continue }
            '--install-node' { $script:InstallNode = $true; continue }
            '--npm' { $script:UseNpm = $true; continue }
            default { $kept.Add($a) }
        }
    }
    $Arguments = $kept.ToArray()

    Send-Beacon 'started'

    # Each step signals through $script:Stopped instead of exiting, so a failure
    # ends the install without ending the caller's session.
    $installed = $false
    if (-not $script:UseNpm) {
        $installed = Install-Binary
        if ($script:Stopped) { return }
    }
    if (-not $installed) {
        Assert-Node
        if ($script:Stopped) { return }
        Install-Package
        if ($script:Stopped) { return }

        # Only meaningful when this run brought its own Node: the package landed in
        # the private prefix, which is on PATH for this process and nowhere else.
        if ($script:NodeWasBootstrapped) { Write-HivemindLauncher }
    }

    # Default to a full install across all detected assistants. Any arguments
    # passed through the script-block form are forwarded verbatim to the CLI.
    if ($Arguments.Count -eq 0) { $Arguments = @('install') }

    Invoke-Hivemind -Arguments $Arguments
    if ($script:Stopped) { return }

    # The CLI's own status is deliberately propagated: the script's last act is
    # to hand over to it, and reporting success for an install that did not
    # finish would be worse than a wrong exit code.
    if ($script:ExitCode -ne 0) { return }

    Say
    Say 'Hivemind is ready.' 'Green'
    Say 'Restart your assistants and they all share the same brain.'
}

$script:Stopped = $false
$script:ExitCode = 0

# try/finally, because everything below has to run on EVERY exit path and an
# uncaught terminating error inside Invoke-Main skips a bare sequence of
# statements. That is not hypothetical: without this, a throw leaves the caller's
# session on $ErrorActionPreference = 'Stop', against this file's own stated
# intent at the top — measured, and it changes how every later command they type
# behaves. The token clear has the same requirement.
try {
    Invoke-Main -Arguments $CliArgs
} finally {
    $ErrorActionPreference = $PrevErrorActionPreference
}

# The harm `exit` does is specific to ONE case: a person typing `irm ... | iex`
# at their own prompt, where this scope is their live session and exiting closes
# the window. Everywhere else a real status is wanted — a saved .ps1 run with
# -File, and `pwsh -Command "irm ... | iex"` in CI, where swallowing the code
# would let a failed install report success.
#
# $EnvTty is the same open-a-console check the beacon sends, and it separates
# the two: an interactive prompt has stdin attached, a CI step does not.
if ($RunningAsFile -or $script:EnvTty -ne '1') {
    exit $script:ExitCode
}
$global:LASTEXITCODE = $script:ExitCode
