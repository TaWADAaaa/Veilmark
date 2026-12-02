[CmdletBinding()]
param([string]$ToolDir)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$url='https://github.com/wixtoolset/wix3/releases/download/wix3141rtm/wix314-binaries.zip'
$sha256='6AC824E1642D6F7277D0ED7EA09411A508F6116BA6FAE0AA5F2C7DAA2FF43D31'
$archive=Join-Path $PSScriptRoot 'wix314-binaries.zip'
$supplied = ![string]::IsNullOrWhiteSpace($ToolDir)
if ($supplied) {
    $ToolDir = (Resolve-Path -LiteralPath $ToolDir -ErrorAction Stop).Path
} else {
    $ToolDir = Join-Path $PSScriptRoot 'wix314'
}
$pin=Join-Path $toolDir 'source-sha256.txt'
$candle=Join-Path $toolDir 'candle.exe'
$light=Join-Path $toolDir 'light.exe'
if(Test-Path -LiteralPath $toolDir){
    if((Test-Path -LiteralPath $pin -PathType Leaf) -and (Get-Content -LiteralPath $pin -Raw).Trim() -eq $sha256 -and
        (Test-Path -LiteralPath $candle -PathType Leaf) -and (Test-Path -LiteralPath $light -PathType Leaf)){
        Write-Output $toolDir
        return
    }
    throw "The WiX tool directory is incomplete or unverified: $toolDir"
}
if ($supplied) { throw 'The supplied WiX tool directory is not available.' }
if(!(Test-Path -LiteralPath $archive)){
    $download=Join-Path $PSScriptRoot ('wix314-'+[Guid]::NewGuid().ToString('N')+'.zip.tmp')
    try {
        Invoke-WebRequest -Uri $url -OutFile $download
        if((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $sha256){
            throw 'The WiX download does not match the pinned SHA-256.'
        }
        Move-Item -LiteralPath $download -Destination $archive
    } finally {
        if(Test-Path -LiteralPath $download -PathType Leaf){ Remove-Item -LiteralPath $download }
    }
}
if((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $sha256){
    throw 'The archive does not match the pinned SHA-256. No authoring tools were extracted.'
}
Expand-Archive -LiteralPath $archive -DestinationPath $toolDir
if(!(Test-Path -LiteralPath $candle -PathType Leaf) -or !(Test-Path -LiteralPath $light -PathType Leaf)){
    throw 'The verified WiX archive is missing its compiler or linker.'
}
Set-Content -LiteralPath $pin -Value $sha256 -Encoding ascii
Write-Output $toolDir
