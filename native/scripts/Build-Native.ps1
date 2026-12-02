#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Dotnet = 'dotnet',
    [string]$EngineDir = (Join-Path $PSScriptRoot '..\engine'),
    [string]$PublishDir = (Join-Path $PSScriptRoot '..\build\publish'),
    [string]$OutputPath,
    [string]$WixToolsDir,
    [switch]$StageOnly,
    [switch]$FullLibreOffice
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$source = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$engine = (Resolve-Path -LiteralPath $EngineDir).Path
$target = [IO.Path]::GetFullPath($PublishDir)
$parent = Split-Path -Parent $target
$installer = Join-Path $source 'installer'
. (Join-Path $installer 'Payload.ps1')

if ([string]::IsNullOrEmpty($parent) -or $target -eq $source -or $target -eq $engine -or
    $source.StartsWith($target + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $engine.StartsWith($target + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Elegí una carpeta nueva para la publicación dentro de build.'
}
if (Test-Path -LiteralPath $target) {
    $existing = Get-Item -LiteralPath $target
    if (!$existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !(Test-Path -LiteralPath (Join-Path $target 'Veilmark.exe') -PathType Leaf)) {
        throw 'La carpeta de publicación existente no se reconoce como una compilación de Veilmark.'
    }
}
foreach ($runtime in @('python\python.exe', 'node\node.exe', 'libreoffice\program\soffice.com',
                       'tessdata\eng.traineddata', 'tessdata\spa.traineddata')) {
    if (!(Test-Path -LiteralPath (Join-Path $engine $runtime) -PathType Leaf)) {
        throw "Falta un archivo del motor local: $runtime"
    }
}

function Copy-PayloadFile([string]$File, [string]$Destination) {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination)) | Out-Null
    [IO.File]::Copy($File, $Destination)
}

$root = [IO.Directory]::CreateDirectory($parent).FullName
$stage = Join-Path $root ('veilmark-stage-' + [Guid]::NewGuid().ToString('N'))
$prior = Join-Path $root ('veilmark-prior-' + [Guid]::NewGuid().ToString('N'))
$target = Join-Path $root (Split-Path -Leaf $target)
function Clear-BuildScratch([string]$Path) {
    if (Test-Path -LiteralPath $Path -PathType Container) {
        $resolved = (Resolve-Path -LiteralPath $Path).Path
        if ((Split-Path -Parent $resolved) -ine $root -or (Split-Path -Leaf $resolved) -notmatch '^veilmark-(stage|prior)-[a-f0-9]{32}$') {
            throw 'La carpeta temporal no pertenece a esta publicación.'
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}

try {
    $project = Join-Path $source 'app\Veilmark.csproj'
    & $Dotnet publish $project --configuration Release --runtime win-x64 --self-contained true `
        -p:DebugType=None -p:DebugSymbols=false --output $stage
    if ($LASTEXITCODE) { throw "Falló la publicación WPF con código $LASTEXITCODE." }

    $worker = Join-Path $source 'worker'
    foreach ($file in Get-PayloadFile $worker) {
        if ($file.Extension -in @('.py', '.js', '.cjs')) {
            Copy-PayloadFile $file.FullName (Join-Path $stage ('worker\' + [IO.Path]::GetRelativePath($worker, $file.FullName)))
        }
    }
    foreach ($file in Get-PayloadFile $engine) {
        $relative = [IO.Path]::GetRelativePath($engine, $file.FullName)
        # The headless converter uses neither spelling dictionaries for other locales nor their thesauri.
        if (!$FullLibreOffice -and $relative -match '^libreoffice\\share\\extensions\\dict-(?!en\\|es\\)[^\\]+\\') {
            continue
        }
        Copy-PayloadFile $file.FullName (Join-Path $stage ('engine\' + $relative))
    }
    Copy-PayloadFile (Join-Path $source 'app\Assets\Veilmark.ico') (Join-Path $stage 'Veilmark.ico')
    foreach ($name in @('LICENSE', 'THIRD-PARTY-NOTICES.txt')) {
        $notice = Join-Path $source $name
        if (Test-Path -LiteralPath $notice -PathType Leaf) {
            Copy-PayloadFile $notice (Join-Path $stage $name)
        } elseif (!$StageOnly) {
            throw "Falta el aviso de la distribución: $name"
        }
    }

    $files = @(Get-PayloadFile $stage)
    if (@($files | Where-Object Name -Match '^(?:Microsoft\.Web\.WebView2|WebView2Loader)|^Veilmark\.html$').Count) {
        throw 'La publicación WPF contiene archivos de la edición web anterior.'
    }
    if (Test-Path -LiteralPath $target -PathType Container) { [IO.Directory]::Move($target, $prior) }
    try {
        [IO.Directory]::Move($stage, $target)
    } catch {
        if ((Test-Path -LiteralPath $prior -PathType Container) -and !(Test-Path -LiteralPath $target)) {
            [IO.Directory]::Move($prior, $target)
        }
        throw
    }
    Clear-BuildScratch $prior
} finally {
    Clear-BuildScratch $stage
}

[pscustomobject]@{
    PublishDir = $target
    Files = $files.Count
    Bytes = ($files | Measure-Object -Property Length -Sum).Sum
    FullLibreOffice = $FullLibreOffice.IsPresent
}

if (!$StageOnly) {
    & (Join-Path $installer 'Build.ps1') -PublishDir $target -OutputPath $OutputPath -WixToolsDir $WixToolsDir
}
