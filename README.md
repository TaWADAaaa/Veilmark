# Veilmark

Veilmark prepares documents for translation by replacing personal information with protected references, then restores those values in the translated document. Processing runs locally. The Windows edition stores work encrypted for the current Windows user and records signed local file fingerprints.

The author and publisher is Taboada.

## Download and use

Windows MSI and a standalone offline HTML are published in [Releases](https://github.com/TaWADAaaa/Veilmark/releases). The Windows application uses the Microsoft Edge WebView2 Runtime. The standalone HTML can be opened in a current browser.

Load the original, review the protected text and download it. Translate that copy while preserving the references. Load the translated copy to restore the original values. Save the private backup when moving to another browser or computer.

PDF processing preserves a rendered page and replaces selected regions before creating its text layer. Scan quality and OCR accuracy require review. Some formats are reconstructed and can change appearance or omit unsupported objects. See the format guide in the application.

## Build

Install Node.js 22.13+, pnpm 11.25.0, PowerShell 7 and the .NET 10 SDK on Windows. Run the following commands from the repository root.

    pnpm install --frozen-lockfile
    pnpm run build
    pnpm test
    pnpm run test:pdf
    dotnet publish desktop/Veilmark.csproj -c Release -r win-x64 --self-contained true -o build/publish
    pwsh -File installer/Fetch-Tools.ps1
    pwsh -File installer/Build.ps1 -PublishDir build/publish -IconPath assets/Veilmark.ico -OutputPath outputs/Veilmark-1.0.0-x64.msi

The installer tooling is fetched from the official WiX release and its digest is checked. See [installer/SOURCES.md](installer/SOURCES.md).

## Privacy and security

[Privacy policy](PRIVACY.md) · [Security reporting](SECURITY.md) · [Code signing policy](SIGNING.md)

Original documents, private backups, local encryption keys and signing keys are user data. They are excluded from this repository. Test examples use fictitious values. Local integrity signatures identify the application key on a computer. Authenticode identifies the publisher of a release through a separate signing process.

## License and dependencies

Project code is licensed under MIT, copyright 2026 Taboada. Vendored libraries retain their own copyright notices. The front-end bundles include fflate (MIT), pdf-lib (MIT), fontkit (MIT), SheetJS (Apache-2.0), PostalMime (MIT), UTIF.js (MIT), gifenc (MIT), YAML (ISC) and Fluent syntax (Apache-2.0). PDF.js and Tesseract are Apache-2.0. Lucide is ISC. See their bundled notices and third-party-licenses. Microsoft WebView2 and .NET runtime redistribution follows Microsoft distribution terms.
