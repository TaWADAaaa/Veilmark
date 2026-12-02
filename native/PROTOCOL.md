# Veilmark Native 2.0

Native WPF Windows UI in `app/`. No WebView, browser, HTML or localhost server.
Offline document worker in `worker/` with bundled native CPython and Node runtimes in `engine/`.
The existing standalone JavaScript PII detector may be reused as a console algorithm; no DOM/browser dependency.

## Worker protocol

Launch `engine/python/python.exe -I worker/worker.py`. Read one JSON command from stdin. Write JSON event lines to stdout. No document contents, paths or keys on process arguments or stderr logs.
Each process handles one command then exits. UTF-8 pipes.

Commands:
- `capabilities`: result has `formats` list, `version`.
- `anonymize`: `{action,input,output,jobId,key,markerStyle:"labels",exclude:[]}`. `key` is base64 32-byte AES key supplied through stdin, never inside the shared file. `jobId` uppercase hex32. Input/output are absolute local paths. Native UI saves the job key with Windows DPAPI before launching.
- `inspect`: `{action,input}` returns `jobId`, `capsule` (base64url string or null), format and warnings without decrypting.
- `restore`: `{action,input,output,jobId,key,capsule?}`. Prefer the translated file's embedded capsule, otherwise the saved local capsule. Recover unambiguous references and return a partial result when some are absent/changed. Never guess a missing location.

Progress: `{event:"progress",progress:0..100,phase:"Leyendo…"}`.
Success: `{event:"result",ok:true,jobId,format,output,count,capsule,capsuleEmbedded,warnings:[],missing:[],preview:"...",groups:[{id:"01",label:"Nombre",count:2}]}`. Preview bounded to 20k characters. Capsule size bounded. All errors `{event:"error",message:"user-facing Spanish",code:"..."}` and nonzero exit.
Optional preview command can return page image paths inside private job workspace for native Image control.

## Format adapter API (formats.py, coordinated by formats agent)

`open_document(path, progress=lambda p,s:None) -> document`.
`document.blocks` list of strings; `document.ext` real extension; `document.warnings` list; `document.capsule` base64url string or None.
`document.save(output_path, edits, capsule=None)`; edits is list per block, each `{"start":n,"end":n,"value":replacement}` with Python Unicode offsets. Preserve all text outside selected ranges. Reopen newly written output for verification.
`SUPPORTED_EXTENSIONS` iterable is actual verified capability list, not claimed universal support.
Safe carriers: PDF metadata/attachment; ZIP office custom part, ODF/EPUB metadata; image metadata/comments; textual comments where legal. For strict plain formats lacking portable metadata, produce an additional public `.veilmark` companion and clearly return capsuleEmbedded=false. Never insert the decryption key into a public carrier. No invisible Unicode steganography, binary garbage or invalid format injection.

## Native persistence / files

WPF app owns job history/keys under `%LOCALAPPDATA%/Veilmark/NativeVault`, protected by DPAPI/AES-GCM. Existing v1 Vault stays untouched.
Use native OpenFileDialog/SaveFileDialog. Worker writes staged output inside a private job workspace. Save As copies atomically to the chosen destination. Open output and Show Folder use the saved real path and are enabled only after saving. No browser downloads UI.
Jobs have id, original display name, extension, createdAt, status, encrypted key, capsule, staged output and optionally savedPath. Closing/reopening preserves ready work. Private key backup is separate, never attached to the translated document.
Native MSI version 2.0.0, author and publisher Taboada. Root coordinates packaging and runtime. No certificate trust-store installation, execution-policy changes, SmartScreen changes or mark-of-web removal.
