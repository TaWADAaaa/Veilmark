@echo off
setlocal DisableDelayedExpansion
title Veilmark
color F0
set "VEILMARK_BOOTSTRAP_FILE=%~f0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$source=[IO.File]::ReadAllText($env:VEILMARK_BOOTSTRAP_FILE); $parts=$source -split '(?m)^# VEILMARK-POWERSHELL\r?$',2; if($parts.Count -ne 2){exit 20}; & ([ScriptBlock]::Create($parts[1]))"
set "VEILMARK_EXIT_CODE=%ERRORLEVEL%"
if not "%VEILMARK_EXIT_CODE%"=="0" if not "%VEILMARK_EXIT_CODE%"=="1602" if not "%VEILMARK_EXIT_CODE%"=="3010" pause
exit /b %VEILMARK_EXIT_CODE%
# VEILMARK-POWERSHELL
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-VeilmarkManifest([byte[]]$Manifest, [byte[]]$Signature, [string]$PublicKey) {
    $policy = [Security.Cryptography.CspParameters]::new(24)
    $policy.Flags = [Security.Cryptography.CspProviderFlags]::CreateEphemeralKey
    $rsa = [Security.Cryptography.RSACryptoServiceProvider]::new($policy)
    try {
        $rsa.FromXmlString($PublicKey)
        $sha256 = [Security.Cryptography.CryptoConfig]::MapNameToOID('SHA256')
        return $rsa.VerifyData($Manifest, $sha256, $Signature)
    } finally {
        $rsa.Dispose()
    }
}

function Invoke-VeilmarkInstall {
    param([Parameter(Mandatory)][scriptblock]$Download, [Parameter(Mandatory)][scriptblock]$Install)

    $msiName = 'Veilmark-2.0.0-x64.msi'
    $release = 'https://github.com/TaWADAaaa/Veilmark/releases/download/v2.0.0'
    $manifestName = 'SHA256SUMS-2.0.0.txt'
    $expectedHash = '606df963da4c95088f54812427ea47475c63e463363b2c6c79deb2571aa39b5a'
    $publisherKey = '<RSAKeyValue><Modulus>szdrS8mclDozZUQkjfQ40D2FD3pDmJ1qiRm/42CKm4YzPtDInRlsQc/lUtRphOHiBHdoWV0aO6CFMiqQQAskpAbRyenHQMsd4gtsH2WZzV0UiawVNIjBb4NxjZTetTHViWEvJo8NMuMHIBfMkuuG1H9SRQN0Vv3/XWpiFun3EuU6Hjks5zcCCJdOkFTgD9HXDexnvnG/zARG1KEicotvhHiYZMwewl3TzgDT62MNyWUMMQPohZOCrASrK+3jlEjhSanm/rRDP31OArzeAzc5YCGlsa/0K+mgxweCyiyrgpR5cQ4AfUnzCN76DmtIrhBISyt7NE3ZBjjtXXETVaarEt7E0qB7LpCnBJQf2XsFDdb2O5ooW/VKiBAScUKPyZQM6m5opjwf5XyGThKniE14PjW6K4UpkUSdnpF1QLF/936q1dywYzMLSAqqFydibO8i9XS7eqYCK7vWLY+7bYQ5jaGyV+dFR+KN+4ZeiAme9V9Ial/sv8a1Mj3B4naZ+XHV</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>'
    $work = Join-Path ([IO.Path]::GetTempPath()) ('Veilmark-Setup-' + [Guid]::NewGuid().ToString('N'))
    $phase = 'download'
    $package = $null
    try {
        [IO.Directory]::CreateDirectory($work) | Out-Null
        $manifestPath = Join-Path $work $manifestName
        $signaturePath = $manifestPath + '.sig'
        $msiPath = Join-Path $work $msiName
        Write-Host ''
        Write-Host 'Veilmark 2.0.0' -ForegroundColor DarkGreen
        Write-Host 'Descargando la verificación de la versión…'
        & $Download "$release/$manifestName" $manifestPath | Out-Null
        & $Download "$release/$manifestName.sig" $signaturePath | Out-Null

        $phase = 'verify'
        if ((Get-Item -LiteralPath $manifestPath).Length -gt 65536 -or (Get-Item -LiteralPath $signaturePath).Length -gt 2048) {
            throw 'Las comprobaciones tienen un tamaño inesperado.'
        }
        $manifest = [IO.File]::ReadAllBytes($manifestPath)
        $signature = [Convert]::FromBase64String([IO.File]::ReadAllText($signaturePath).Trim())
        if (!(Test-VeilmarkManifest $manifest $signature $publisherKey)) { throw 'La firma del manifiesto no coincide.' }
        $manifestText = [Text.UTF8Encoding]::new($false, $true).GetString($manifest)
        $hashRow = [regex]::new('\A([0-9A-Fa-f]{64})  ' + [regex]::Escape($msiName) + '\z')
        $rows = @($manifestText -split '\r?\n' | ForEach-Object { $hashRow.Match($_) } | Where-Object Success)
        if ($rows.Count -ne 1 -or $rows[0].Groups[1].Value -ine $expectedHash) {
            throw 'El SHA-256 firmado no coincide con el de este instalador.'
        }

        $phase = 'download'
        Write-Host 'Descargando el instalador de Windows. Puede tardar unos minutos.'
        & $Download "$release/$msiName" $msiPath | Out-Null
        $phase = 'verify'
        Write-Host 'Verificando el instalador descargado…'
        $package = [IO.File]::Open($msiPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($package)).Replace('-', '') }
        finally { $sha.Dispose() }
        if ($actual -ine $expectedHash) {
            throw 'El SHA-256 del archivo descargado no coincide.'
        }

        $phase = 'install'
        Write-Host 'Integridad verificada. Abriendo el instalador de Windows…'
        $code = [int](& $Install $msiPath)
        switch ($code) {
            0 { Write-Host 'Instalación terminada.' }
            1602 { Write-Host 'Instalación cancelada.' }
            3010 { Write-Host 'Instalación terminada. Windows indicó reiniciar para completar los cambios.' }
            default { Write-Host "Windows Installer devolvió el código $code." }
        }
        return $code
    } catch {
        switch ($phase) {
            'download' {
                Write-Host 'No se pudo descargar Veilmark. Revisá la conexión y volvé a ejecutar el instalador.'
                return 10
            }
            'verify' {
                Write-Host 'La verificación falló. El instalador de Windows no se abrió.'
                return 20
            }
            default {
                Write-Host 'No se pudo abrir el instalador de Windows.'
                return 30
            }
        }
    } finally {
        if ($null -ne $package) { $package.Dispose() }
        foreach ($name in @($manifestName, ($manifestName + '.sig'), $msiName)) {
            Remove-Item -LiteralPath (Join-Path $work $name) -Force -ErrorAction SilentlyContinue
        }
        try { [IO.Directory]::Delete($work) }
        catch [IO.IOException] {}
        catch [UnauthorizedAccessException] {}
    }
}

# VEILMARK-RUN
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$fetch = {
    param([uri]$Uri, [string]$Target)
    Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $Target -TimeoutSec 1800 -MaximumRedirection 5 -ErrorAction Stop
}
$install = {
    param([string]$Path)
    $exe = Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'
    $process = Start-Process -FilePath $exe -ArgumentList @('/i', ('"' + $Path + '"'), '/norestart') -Wait -PassThru
    try { $process.ExitCode }
    finally { $process.Dispose() }
}
exit (Invoke-VeilmarkInstall -Download $fetch -Install $install)
