[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ArtifactsDir,
    [string[]]$Files=@(),
    [switch]$InitializeOnly
)
$ErrorActionPreference='Stop'
$outputRoot=(Resolve-Path -LiteralPath $ArtifactsDir).Path
$keyDirectory=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'VeilmarkBuild'
$keyPath=Join-Path $keyDirectory 'release-signing.dpapi'
$entropy=[Text.Encoding]::UTF8.GetBytes('Veilmark release signing v1')
$rsa=[Security.Cryptography.RSA]::Create(3072)
try {
    if(Test-Path -LiteralPath $keyPath){
        $privateBytes=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($keyPath),$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
        try {
            $saved=[Text.Encoding]::UTF8.GetString($privateBytes) | ConvertFrom-Json
            $pkcs8=[Convert]::FromBase64String($saved.privateKey)
            try { $read=0; $rsa.ImportPkcs8PrivateKey($pkcs8,[ref]$read) }
            finally { [Security.Cryptography.CryptographicOperations]::ZeroMemory($pkcs8) }
            $cert=[Security.Cryptography.X509Certificates.X509Certificate2]::new([Convert]::FromBase64String($saved.certificate))
        } finally { [Security.Cryptography.CryptographicOperations]::ZeroMemory($privateBytes) }
    } else {
        $request=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Taboada - Veilmark Release Integrity',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
        $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature,$true))
        $cert=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddYears(3))
        New-Item -ItemType Directory -Force -Path $keyDirectory | Out-Null
        $pkcs8=$rsa.ExportPkcs8PrivateKey()
        try {
            $json=@{version=1;privateKey=[Convert]::ToBase64String($pkcs8);certificate=[Convert]::ToBase64String($cert.RawData)}|ConvertTo-Json -Compress
            $privateBytes=[Text.Encoding]::UTF8.GetBytes($json)
            try { $protected=[Security.Cryptography.ProtectedData]::Protect($privateBytes,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser) }
            finally { [Security.Cryptography.CryptographicOperations]::ZeroMemory($privateBytes) }
            $file=[IO.File]::Open($keyPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try { $file.Write($protected); $file.Flush($true) } finally { $file.Dispose() }
        } finally { [Security.Cryptography.CryptographicOperations]::ZeroMemory($pkcs8) }
    }
    [IO.File]::WriteAllBytes((Join-Path $outputRoot 'Taboada-Veilmark.cer'),$cert.RawData)
    [IO.File]::WriteAllText((Join-Path $outputRoot 'Taboada-Veilmark-public.xml'),$rsa.ToXmlString($false),[Text.UTF8Encoding]::new($false))
    if(!$InitializeOnly){
        $rows=foreach($name in $Files){
            if([IO.Path]::GetFileName($name) -ne $name){throw 'An artifact name must be a single file name.'}
            $path=Join-Path $outputRoot $name
            (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()+'  '+$name
        }
        $manifest=[Text.Encoding]::UTF8.GetBytes(($rows -join "`n")+"`n")
        $signature=$rsa.SignData($manifest,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
        if(!$rsa.VerifyData($manifest,$signature,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)){throw 'Release signature verification failed.'}
        [IO.File]::WriteAllBytes((Join-Path $outputRoot 'SHA256SUMS-2.0.0.txt'),$manifest)
        [IO.File]::WriteAllText((Join-Path $outputRoot 'SHA256SUMS-2.0.0.txt.sig'),[Convert]::ToBase64String($signature),[Text.UTF8Encoding]::new($false))
    }
    [pscustomobject]@{publisher='Taboada';kind='detached-release-integrity';algorithm='RSA-3072-SHA256';certificateSha256=$cert.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256);artifacts=$Files.Count;windowsTrustInstalled=$false;authenticode=$false}
} finally { $rsa.Dispose(); if($cert){$cert.Dispose()} }
