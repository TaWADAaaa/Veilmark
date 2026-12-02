[CmdletBinding()]
param([string]$BuildPython='python')
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$root=Split-Path $PSScriptRoot
$downloads=Join-Path $root 'downloads'
$engine=Join-Path $root 'engine'
New-Item -ItemType Directory -Force -Path $downloads,$engine | Out-Null
function Fetch([string]$Url,[string]$Name,[string]$Sha256){
    $target=Join-Path $downloads $Name
    if(!(Test-Path -LiteralPath $target)){Invoke-WebRequest -Uri $Url -OutFile $target}
    if((Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ine $Sha256){throw "Dependency SHA-256 mismatch: $Name"}
    return $target
}
$python=Fetch 'https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip' 'python-embed.zip' '9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38'
if(!(Test-Path (Join-Path $engine 'python/python.exe'))){Expand-Archive -LiteralPath $python -DestinationPath (Join-Path $engine 'python')}
$pth="python313.zip`n.`nLib/site-packages`n../../worker`nimport site`n"
[IO.File]::WriteAllText((Join-Path $engine 'python/python313._pth'),$pth,[Text.Encoding]::ASCII)
& $BuildPython -m pip install --require-hashes --only-binary=:all: --implementation cp --platform win_amd64 --python-version 3.13 --target (Join-Path $engine 'python/Lib/site-packages') -r (Join-Path $root 'requirements.lock')
if($LASTEXITCODE){throw 'Pinned Python dependency installation failed.'}
$node=Fetch 'https://nodejs.org/dist/v24.23.0/node-v24.23.0-win-x64.zip' 'node.zip' '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'
$nodeStage=Join-Path $downloads 'node'
if(!(Test-Path $nodeStage)){Expand-Archive -LiteralPath $node -DestinationPath $nodeStage}
New-Item -ItemType Directory -Force -Path (Join-Path $engine 'node') | Out-Null
Copy-Item -LiteralPath (Join-Path $nodeStage 'node-v24.23.0-win-x64/node.exe'),(Join-Path $nodeStage 'node-v24.23.0-win-x64/LICENSE') -Destination (Join-Path $engine 'node') -Force
$models=Get-Content -LiteralPath (Join-Path $root 'models.lock.json') -Raw | ConvertFrom-Json
$tessdata=Join-Path $engine 'tessdata'
New-Item -ItemType Directory -Force -Path $tessdata | Out-Null
foreach($language in @('eng','spa')){
    $model=$models.$language
    $archive=Fetch $model.url ($language+'.traineddata.gz') $model.sha256
    $input=[IO.File]::OpenRead($archive)
    $gzip=[IO.Compression.GzipStream]::new($input,[IO.Compression.CompressionMode]::Decompress)
    $output=[IO.File]::Create((Join-Path $tessdata ($language+'.traineddata')))
    try{$gzip.CopyTo($output)}finally{$output.Dispose();$gzip.Dispose();$input.Dispose()}
}
$lo=Fetch 'https://download.documentfoundation.org/libreoffice/stable/26.2.7/win/x86_64/LibreOffice_26.2.7_Win_x86-64.msi' 'LibreOffice-fast.msi' '480fecf759fc6393bd614fbf43753eb95a8198fc1a065d41b727e3b664cd1e59'
if(!(Test-Path (Join-Path $engine 'libreoffice/program/soffice.com'))){
    $tools=& (Join-Path $root 'installer/Fetch-Tools.ps1')
    $unpacked=Join-Path $downloads 'lo-unpacked'
    $wxs=Join-Path $downloads 'libreoffice.wxs'
    & (Join-Path $tools 'dark.exe') -nologo -x $unpacked $lo $wxs
    if($LASTEXITCODE){throw 'Read-only LibreOffice payload extraction failed.'}
    & $BuildPython (Join-Path $PSScriptRoot 'reconstruct-libreoffice.py') $wxs $unpacked (Join-Path $engine 'libreoffice')
    if($LASTEXITCODE){throw 'LibreOffice payload reconstruction failed.'}
}
& (Join-Path $engine 'libreoffice/program/soffice.com') --headless --version
if($LASTEXITCODE){throw 'The bundled office converter failed its startup check.'}
Write-Output 'Pinned engines ready. No software or certificate trust was installed system-wide.'
