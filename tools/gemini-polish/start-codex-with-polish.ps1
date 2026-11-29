param(
    [switch]$RelayOnly,
    [ValidateRange(1024, 65535)]
    [int]$RelayPort = 45141
)

$ErrorActionPreference = 'Stop'
$codexCommand = Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty Source
$nodeCommand = Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$pwshCommand = Get-Command pwsh.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$relayScript = Join-Path $PSScriptRoot 'codex-polish-relay.cjs'

if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules/ws/package.json') -PathType Leaf))
{
    throw "Install the relay dependency once in '$PSScriptRoot' with: npm.cmd ci --ignore-scripts"
}

if (-not $RelayOnly -or -not $codexCommand)
{
    $desktopPackageJson = powershell.exe -NoProfile -NonInteractive -Command 'Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 InstallLocation,PackageFamilyName | ConvertTo-Json -Compress'
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($desktopPackageJson))
    {
        throw 'The installed ChatGPT Desktop package could not be located.'
    }
    $desktopPackage = $desktopPackageJson | ConvertFrom-Json
    $appInstallLocation = $desktopPackage.InstallLocation
}

if (-not $codexCommand)
{
    # WindowsApps restricts direct execution. Desktop extracts a runnable copy of its bundled Codex.
    $bundledCodex = Get-Item -LiteralPath (Join-Path $appInstallLocation 'app/resources/codex.exe')
    $bundledCodexHash = (Get-FileHash -LiteralPath $bundledCodex.FullName).Hash
    $codexCache = Join-Path $env:LOCALAPPDATA 'OpenAI/Codex/bin'
    $codexCommand = Get-ChildItem -LiteralPath $codexCache -Directory -ErrorAction SilentlyContinue |
        ForEach-Object { Get-Item -LiteralPath (Join-Path $_.FullName 'codex.exe') -ErrorAction SilentlyContinue } |
        Where-Object {
            $_.Length -eq $bundledCodex.Length -and
            (Get-FileHash -LiteralPath $_.FullName).Hash -eq $bundledCodexHash
        } | Select-Object -First 1 -ExpandProperty FullName

    if (-not $codexCommand)
    {
        throw 'Open Codex in ChatGPT Desktop once so it extracts its bundled codex.exe, then exit ChatGPT and rerun this script.'
    }
}

$relayArguments = @($relayScript, $codexCommand, $pwshCommand, $RelayPort.ToString())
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

# Windows DPAPI protects these settings for the current user.
$geminiSettings = [PSCredential]::new('Gemini polish',
    (ConvertTo-SecureString -String '01000000d08c9ddf0115d1118c7a00c04fc297eb01000000235e6a8ad7a8be4b9eab0cd9bef5d3280000000002000000000010660000000100002000000028e82d56d709d6d4427be74f6eadf591e13cbe70fe43093e33b74a05db3ccc59000000000e8000000002000020000000027e02a41d4b827661a701b7d585b891255fbc319d028291bac138d42bc658fd6000000061fd6c0a9eb52edc9dc8ce36aea99aaa60e3f22931a307b178596b710079cd12b2d82899a2c6baed1323c92bd8562271b919e43e80a8dd63075715ab73324460688b82afd77a7b1d7bec2cfcad0430195d730de7e8efc3c8d2d033849133404b40000000e531b0d5a57a374ebf82110663636204ce1c1fa73fa14f75e61a7dda74a6ecda88ca3f3b0fe4722aa6cf91c6a3f665361d5cb358756eef60b725ae0bf3c09fb7')).GetNetworkCredential().Password | ConvertFrom-Json

$previousGeminiApiKey = $env:CODEX_GEMINI_POLISH_API_KEY
$previousGeminiModel = $env:CODEX_GEMINI_POLISH_MODEL
$env:CODEX_GEMINI_POLISH_API_KEY = $geminiSettings.apiKey
$env:CODEX_GEMINI_POLISH_MODEL = $geminiSettings.model
try
{
    & $nodeCommand @relayArguments
    $relayExitCode = $LASTEXITCODE
}
finally
{
    $env:CODEX_GEMINI_POLISH_API_KEY = $previousGeminiApiKey
    $env:CODEX_GEMINI_POLISH_MODEL = $previousGeminiModel
}
exit $relayExitCode
