#Requires -Version 7.0
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$temp = [IO.Path]::TrimEndingDirectorySeparator((Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path)
$fixture = Join-Path $temp ('Veilmark-Bootstrap-QA-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixture) | Out-Null

try {
    $msiName = 'Veilmark-2.0.0-x64.msi'
    $manifestName = 'SHA256SUMS-2.0.0.txt'
    $msi = Join-Path $fixture $msiName
    $manifestPath = Join-Path $fixture $manifestName
    $signaturePath = $manifestPath + '.sig'
    $keyPath = Join-Path $fixture 'Taboada-Veilmark-public.xml'
    $scriptPath = Join-Path $fixture 'Bootstrap QA with spaces!.cmd'
    $verifiedMsi = [Text.Encoding]::UTF8.GetBytes('Fake MSI. The test must never launch an actual installer.')
    [IO.File]::WriteAllBytes($msi, $verifiedMsi)
    $hash = (Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifest = [Text.Encoding]::UTF8.GetBytes($hash + "  $msiName" + [char]10)
    $wrongManifest = [Text.Encoding]::UTF8.GetBytes(('a' * 64) + "  $msiName" + [char]10)
    $rsa = [Security.Cryptography.RSA]::Create(3072)
    try {
        [IO.File]::WriteAllText($keyPath, $rsa.ToXmlString($false))
        $signature = $rsa.SignData($manifest, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $wrongManifestSignature = $rsa.SignData($wrongManifest, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    } finally {
        $rsa.Dispose()
    }

    & (Join-Path $PSScriptRoot 'Write-Bootstrap.ps1') -ArtifactsDir $fixture -OutputPath $scriptPath | Out-Null
    $script = [IO.File]::ReadAllText($scriptPath)
    if (!$script.Contains($hash) -or !$script.Contains([IO.File]::ReadAllText($keyPath)) -or $script.Contains($fixture)) {
        throw 'El CMD no fija el hash/la clave o incluye una ruta local.'
    }
    if ($script -match 'ExecutionPolicy|EncodedCommand|Unblock-File|Cert:\\|certutil|setx') {
        throw 'El CMD introduce cambios de seguridad o de confianza.'
    }
    $parts = $script -split '(?m)^# VEILMARK-RUN\r?$', 2
    if ($parts.Count -ne 2) { throw 'Pieza de ejecución del bootstrap no encontrada.' }

    # Keep the production CMD header and the full implementation. Replace only the
    # two outer I/O closures in this temporary copy to verify real Windows PS 5.
    $harness = @'
$fixture = $env:VEILMARK_TEST_FIXTURE
$trace = Join-Path $fixture 'trace.txt'
$scenario = $env:VEILMARK_TEST_SCENARIO
$fetch = {
    param([uri]$Uri, [string]$Target)
    $asset = [IO.Path]::GetFileName($Uri.AbsolutePath)
    $prefix = 'https://github.com/TaWADAaaa/Veilmark/releases/download/v2.0.0/'
    if ($Uri.AbsoluteUri -ne ($prefix + $asset)) { throw 'Unexpected release URI.' }
    [IO.File]::AppendAllLines($trace, [string[]]@("fetch $asset", "scratch $([IO.Path]::GetDirectoryName($Target))"))
    if ($scenario -eq 'network') { throw 'Network unavailable (stub).' }
    [IO.File]::Copy((Join-Path $fixture $asset), $Target)
}
$install = {
    param([string]$Path)
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'Missing verified sample MSI.' }
    [IO.File]::AppendAllLines($trace, [string[]]@('installed'))
    if ($scenario -eq 'cancel') { return 1602 }
    return 0
}
exit (Invoke-VeilmarkInstall -Download $fetch -Install $install)
'@
    $testImplementation = [regex]::Replace($parts[0], '(\} catch \{\r?\n)(        switch \(\$phase\))',
        { param($m) $m.Groups[1].Value + '        Write-Host $_.Exception.Message' + [Environment]::NewLine + $m.Groups[2].Value })
    [IO.File]::WriteAllText($scriptPath, $testImplementation + $harness, [Text.UTF8Encoding]::new($false))
    $trace = Join-Path $fixture 'trace.txt'
    $env:VEILMARK_TEST_FIXTURE = $fixture
    $cmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
    $cases = @(
        @{ Name = 'válido'; Code = 0; Install = 1; Fetch = 3 },
        @{ Name = 'MSI alterado'; Code = 20; Install = 0; Fetch = 3 },
        @{ Name = 'firma alterada'; Code = 20; Install = 0; Fetch = 2 },
        @{ Name = 'hash firmado distinto del fijado'; Code = 20; Install = 0; Fetch = 2 },
        @{ Name = 'cancel'; Code = 1602; Install = 1; Fetch = 3 },
        @{ Name = 'network'; Code = 10; Install = 0; Fetch = 1 }
    )
    foreach ($test in $cases) {
        [IO.File]::WriteAllBytes($msi, $verifiedMsi)
        [IO.File]::WriteAllBytes($manifestPath, $manifest)
        [IO.File]::WriteAllText($signaturePath, [Convert]::ToBase64String($signature))
        switch ($test.Name) {
            'MSI alterado' { [IO.File]::AppendAllText($msi, 'modified bytes') }
            'firma alterada' {
                $bad = [byte[]]$signature.Clone()
                $bad[0] = $bad[0] -bxor 1
                [IO.File]::WriteAllText($signaturePath, [Convert]::ToBase64String($bad))
            }
            'hash firmado distinto del fijado' {
                [IO.File]::WriteAllBytes($manifestPath, $wrongManifest)
                [IO.File]::WriteAllText($signaturePath, [Convert]::ToBase64String($wrongManifestSignature))
            }
        }
        [IO.File]::WriteAllText($trace, '')
        $env:VEILMARK_TEST_SCENARIO = $test.Name
        $console = & $cmd /d /c ('call "' + $scriptPath + '" <nul') 2>&1 | Out-String
        $code = $LASTEXITCODE
        $lines = [IO.File]::ReadAllLines($trace)
        $downloads = @($lines | Where-Object { $_.StartsWith('fetch ') })
        $invocations = @($lines | Where-Object { $_ -eq 'installed' })
        if ($code -ne $test.Code -or $downloads.Count -ne $test.Fetch -or $invocations.Count -ne $test.Install) {
            throw "$($test.Name) falló: código $code, $($downloads.Count) descargas, $($invocations.Count) instalaciones. Salida: $console"
        }
        $scratch = @($lines | Where-Object { $_.StartsWith('scratch ') } | ForEach-Object { $_.Substring(8) } | Sort-Object -Unique)
        if ($scratch.Count -ne 1 -or (Test-Path -LiteralPath $scratch[0])) {
            throw "$($test.Name) dejó archivos temporales."
        }
        [pscustomobject]@{ Case = $test.Name; ExitCode = $code; Fetches = $downloads.Count; InstallerCalls = $invocations.Count }
    }
} finally {
    Remove-Item Env:\VEILMARK_TEST_FIXTURE,Env:\VEILMARK_TEST_SCENARIO -ErrorAction SilentlyContinue
    $resolved = (Resolve-Path -LiteralPath $fixture).Path
    if ((Split-Path -Parent $resolved) -ine $temp -or
        (Split-Path -Leaf $resolved) -notmatch '^Veilmark-Bootstrap-QA-[a-f0-9]{32}$') {
        throw 'La carpeta temporal no corresponde a esta prueba.'
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}

# The final scenario asserts an expected nonzero CMD exit. Report suite success to its caller.
$global:LASTEXITCODE = 0
