param(
    [switch]$RelayOnly,
    [ValidateRange(1024, 65535)]
    [int]$RelayPort
)

$ErrorActionPreference = 'Stop'
$configPath = Join-Path $PSScriptRoot 'config.json'
$configJson = Get-Content -LiteralPath $configPath -Raw
$config = ConvertFrom-Json -InputObject $configJson
if (!$PSBoundParameters.ContainsKey('RelayOnly'))
{
    if ($config.relayOnly -isnot [bool])
    {
        throw 'config.json: relayOnly must be true or false.'
    }
    $RelayOnly = $config.relayOnly
}
$relayPortValue = $config.relayPort
if ($PSBoundParameters.ContainsKey('RelayPort'))
{
    $relayPortValue = $RelayPort
}

$appServerCommand = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty Source
$nodeCommand = Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$relayScript = Join-Path $PSScriptRoot 'reply-polish-relay.cjs'

if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules/ws/package.json') -PathType Leaf))
{
    throw "Install the relay dependency once in '$PSScriptRoot' with: npm.cmd ci --ignore-scripts"
}

if (-not $RelayOnly -or -not $appServerCommand)
{
    $desktopPackageJson = powershell.exe -NoProfile -NonInteractive -Command 'Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 InstallLocation,PackageFamilyName | ConvertTo-Json -Compress'
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($desktopPackageJson))
    {
        throw 'The installed ChatGPT Desktop package could not be located.'
    }
    $desktopPackage = $desktopPackageJson | ConvertFrom-Json
    $appInstallLocation = $desktopPackage.InstallLocation
}

if (-not $appServerCommand)
{
    # WindowsApps restricts direct execution. The desktop app extracts a runnable copy of its bundled server.
    $bundledAppServer = Get-Item -LiteralPath (Join-Path $appInstallLocation 'app/resources/codex.exe')
    $bundledAppServerHash = (Get-FileHash -LiteralPath $bundledAppServer.FullName).Hash
    $appServerCache = Join-Path $env:LOCALAPPDATA 'OpenAI/Codex/bin'
    $appServerCommand = Get-ChildItem -LiteralPath $appServerCache -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Get-Item -LiteralPath (Join-Path $_.FullName 'codex.exe') -ErrorAction SilentlyContinue } |
        Where-Object {
            $_.Length -eq $bundledAppServer.Length -and
            (Get-FileHash -LiteralPath $_.FullName).Hash -eq $bundledAppServerHash
        } | Select-Object -First 1 -ExpandProperty FullName

    if (-not $appServerCommand)
    {
        throw 'Open the coding workspace in ChatGPT Desktop once so it extracts its bundled app server, then exit ChatGPT and rerun this script.'
    }
}

$relayArguments = @($relayScript, $appServerCommand, [string]$relayPortValue)
if (-not $RelayOnly)
{
    $desktopExecutable = Join-Path $appInstallLocation 'app/ChatGPT.exe'
    if (-not (Test-Path -LiteralPath $desktopExecutable -PathType Leaf))
    {
        throw "ChatGPT Desktop was not found at '$desktopExecutable'."
    }

    $runningDesktop = Get-Process -Name ChatGPT -ErrorAction SilentlyContinue |
        Where-Object Path -EQ $desktopExecutable |
        Select-Object -First 1
    if ($runningDesktop)
    {
        throw 'Exit ChatGPT Desktop completely before launching it with the relay address, or use -RelayOnly to start just the backend and relay.'
    }

    # The registered execution alias can launch the packaged app from a regular terminal.
    $desktopAlias = Join-Path $env:LOCALAPPDATA "Microsoft/WindowsApps/$($desktopPackage.PackageFamilyName)/chatgpt-desktop.exe"
    if (-not (Test-Path -LiteralPath $desktopAlias -PathType Leaf))
    {
        throw "The registered ChatGPT Desktop execution alias was not found at '$desktopAlias'."
    }
    $relayArguments += $desktopAlias
}

$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$configJson | & $nodeCommand @relayArguments
exit $LASTEXITCODE
