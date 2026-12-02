# Release integrity and code signing

Veilmark 2.0 publishes a SHA-256 manifest with a detached RSA-3072/SHA-256 signature, the public RSA key and a self-issued public certificate for Taboada. The installer bootstrap pins both the MSI digest and the public key. The private key is protected with Windows DPAPI outside the source tree and is never included in public artifacts.

This detached signature verifies integrity under that key. It is **not Authenticode**, does not establish a publicly certified publisher identity and does not make Windows trust the installer. No certificates are installed in trust stores; SmartScreen, Defender, execution policies and download provenance are left unchanged. Windows warnings remain possible.

The project has applied to SignPath Foundation. Approval and Authenticode-signed releases remain pending. A release will only claim a SignPath signature after the actual signature has been verified. Upon approval, the requested provider attribution is: Free code signing provided by SignPath.io, certificate by SignPath Foundation.

Committer, reviewer and release approver: Taboada (@TaWADAaaa). Releases require maintainer review, public source, private-data checks, package validation and checksums. Future CI signing must use the provider's approved process and scoped secrets. Existing 1.x local ECDSA integrity keys are separate from the 2.0 release-signing key.
