# Data & Security

DailyDev Tracker is designed for work logs that may contain client names, project names, and task descriptions. Its storage model is local-first and encrypts the database before writing it to disk.

## 1. What is stored

The local database may contain:

- Project names, descriptions, categories, tags, and local repository paths.
- Work-log descriptions, project associations, start/end times, and durations.
- Work-log interval records used to calculate active time and exclude pauses.
- The active-session journal needed for recovery.

Reminder settings are stored in VS Code settings. The last reminder date and compatibility state are stored in VS Code extension globalState.

## 2. Where data is stored

The database is created beneath VS Code's per-extension global storage directory:

```text
<globalStorageUri>/
  dailydev-tracker.sqlite
  .dailydev-tracker.key   # used when file-based fallback key storage is active
```

The exact absolute directory is selected by VS Code and varies by operating system and profile. Do not assume a fixed path.

## 3. Database encryption

- The database snapshot is encrypted with **AES-256-GCM**.
- A fresh 12-byte initialization vector is generated for each encrypted snapshot.
- The 16-byte GCM authentication tag is stored with the encrypted bytes.
- The key is 32 random bytes.
- The encrypted database is written to a temporary file, flushed, and renamed into place to reduce the risk of leaving a partially written primary database after interruption.
- The database and fallback key file are assigned restrictive user-only permissions where supported.

Encryption at rest protects the database file if someone later obtains a copy of it without the matching key. It does not protect against malware or another process already running with the same OS user's privileges.

## 4. Encryption-key storage

The extension prefers VS Code `SecretStorage`, which delegates secret storage to the operating system's credential facility (for example Windows Credential Manager, macOS Keychain, or Linux Secret Service).

On systems where the secret service is unavailable or does not respond promptly (a common setup issue on minimal Linux/WSL installations), the extension uses a random key stored in a local fallback file with restrictive permissions. The fallback decision is remembered so startup does not repeatedly wait on an unavailable keychain.

A mirrored fallback key file may also be maintained alongside the database to help recover from SecretStorage resets. The key is not embedded in the database file.

## 5. Database migration and failure handling

- Older plaintext SQLite databases are detected and migrated into the encrypted storage flow.
- Schema migrations add columns with defaults instead of dropping/recreating project and work-log data.
- If decryption fails, the extension reports that it could not unlock the database and preserves the original encrypted file. Authentication failure alone is not treated as proof of corruption.
- If data has been successfully decrypted but SQLite reports corruption, a timestamped copy is preserved before a fresh database is created.
- Do not delete the original database, fallback key, or backups when investigating an unlock error.

### Database key and recovery

The encrypted database and its matching key form a pair. Restoring only the database without the matching key may make its contents inaccessible; restoring only a key without its matching database does not restore the data.

For migration to a new computer or VS Code profile, preserve the database and its matching key through a secure, access-controlled backup process. Never commit either file to Git, attach them to an issue, or share them in chat.

If the key has been lost or the OS credential store has been reset, stop before attempting to regenerate keys or delete files. Preserve all copies and backups and seek help from someone who can safely inspect the local installation.

## 6. Network and repository privacy

The extension is intended to operate without network requests. The repository's lint configuration includes a guard against importing common network modules/APIs such as `http`, `https`, `net`, `dgram`, `tls`, or `fetch`.

Local Git repository linking stores a filesystem path only. The extension checks for a `.git` entry and can open the folder in VS Code; it does not connect to GitHub or transmit repository data.

This is a description of the extension's own code path, not a claim that VS Code itself or other installed extensions never use the network.

## 7. Exports and clipboard

CSV and Excel-compatible XML files are ordinary files and are not encrypted by the extension. The dashboard warns before export. Once exported, the file is outside the database's encryption and permission-handling lifecycle.

Copied summaries are placed on the operating system clipboard and may be accessible to other applications according to OS clipboard behaviour.

Use an approved secure location for exported reports and remove temporary copies according to your organization's data-handling rules.

## 8. Backups and safe handling

Recommended precautions:

1. Back up the encrypted database and its matching key together, using a secure location and restricted access.
2. Keep backups out of source control and shared issue attachments.
3. Do not manually edit the encrypted database file.
4. Do not delete key files when troubleshooting.
5. Treat CSV, Excel, and clipboard content as unencrypted output.
6. Avoid using real client or employer data in bug reports and test fixtures.

## 9. Security limitations

Encryption at rest is not a defense against:

- Malware running as the same logged-in user.
- A compromised operating-system account.
- Someone who can access both the encrypted database and its key.
- Sensitive information intentionally copied to unencrypted exports or the clipboard.
- Other software or extensions with access to the user's workspace or files.

The security model reduces exposure from a copied database file; it is not a substitute for endpoint security, backups, or organizational data policies.
