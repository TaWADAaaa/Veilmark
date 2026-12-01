# Code signing policy

The project is applying to SignPath Foundation for free code signing. Approval and signed releases are pending. A release must only claim a SignPath signature after its actual signature has been verified.

Requested provider statement upon approval: Free code signing provided by SignPath.io, certificate by SignPath Foundation.

Committers and reviewers are Taboada (@TaWADAaaa). The approver is Taboada (@TaWADAaaa). Releases require maintainer review, a clean build from the public source commit, private-data checks and validation of package metadata and checksums. Signing credentials belong in the signing provider and encrypted CI secrets, never in source files. CI signing will be enabled only after provider approval and scoped configuration.

A local ECDSA integrity key used by the application is protected for the Windows user. It is separate from the publisher’s release-signing identity.
