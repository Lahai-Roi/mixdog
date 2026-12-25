# Encrypt and decrypt

Read before `action:'secure'`, or before working on a PDF a snapshot reports `encrypted:true`.

- Reading an encrypted file with `passwordRequired:true` needs the user password on that call (`open` or `snapshot` with `password`; it is not kept). Editing needs an unencrypted copy from `action:'secure' security:'decrypt' path password output:<copy.pdf>`; then open that copy.
- `action:'secure' security:'encrypt' path password ownerPassword output:<file.pdf>` writes an AES-256 copy (`ownerPassword` defaults to `password`); `security:'decrypt'` reverses it with the password. The output is always a new file: the source and any existing file are refused, so pass another name, and tell the user that the unprotected original remains after an encryption.
- Both need qpdf on the machine: `action:'detect'` reports `portable.pdfSecurity.available` (qpdf on PATH or `MIXDOG_QPDF_PATH`) before you promise either.
- Verify: opening an encrypted output reports `encrypted:true`; a decrypted one `encrypted:false` with text matching the original.
