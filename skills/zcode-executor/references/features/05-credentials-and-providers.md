# 05 · Credentials and provider selection

## Credential decryption (credentials.json)

`~/.zcode/v2/credentials.json` is **absolutely read-only** (static red line: writing/deleting anything under `~/.zcode/v2` is banned repo-wide). The decryption is line-for-line equivalent to ZCode's own source: AES-256-GCM.

**Two formats**:

- `enc:v1:<iv>.<tag>.<ciphertext>` (three base64url segments): the candidate key order is `ZCODE_CREDENTIAL_SECRET` > `ZCODE_CREDENTIAL_SECRET_FILE` > `credential-secret` next to the credentials file > `fallback(platform:homedir:username)` (`ZCODE_CREDENTIAL_SECRET` and `ZCODE_CREDENTIAL_SECRET_FILE` are mutually exclusive — setting both is an error; both the untrimmed value and the trimmed one enter the candidate table).
- `enc:v2:<source>:<key fingerprint>:<iv>.<tag>.<ciphertext>`: the source is `os` (a keychain 32-byte random number, fingerprint matched) or `env` (`sha256(managed secret)`); a fingerprint mismatch = the store is unusable, **no source switching** (matching the App's behavior).
- `credential-source` pins the source file: only the content `os\n` counts as pinned to os; any other pinned value treats the whole store as unusable.
- Other `enc:<unknown version>` prefixes are **not passed through as plaintext**; they raise "Unrecognized encrypted credential format" outright (the root cause of the v0.6.2 plaintext leak).

**Red lines**: the key file (`ZCODE_CREDENTIAL_SECRET_FILE`) has its permission bits unchecked (matching the App); temporary provider files must be `mkdtemp` + `0600` + `finally`-guaranteed deletion; JWTs/keys only ever live in memory.

## Provider selection (pickProvider, D6 priority)

```
new --provider <id> (explicit; no match exits 2 outright)
/ config.preferredProvider (no match logs a warning and falls back by the priority below)
> account:*-individual-coding-plan (account-type individual — the most stable key, low per-use risk)
> account:*-team-coding-plan
> id ending in -coding-plan
> id ending in -start-plan
> everything else (ties broken by registry order)
```

Since 3.12 the provider table is not pushed by the client: at startup the app-server reads it from the two files named by environment variables — builtin (`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`, missing = refuse to start) + personal (`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`, written by the executor itself, deleted after use).

## Gotchas

1. **For errors, look at details first**: the JSON-RPC numeric error code is in `error.code` (`err.details.code` once wrapped into ExecutorError), `error.data.details` adds context (method name, reason) — the top-level message is often just boilerplate. Removed in 3.12: `workspace/updateProviderRegistry`, and `create`'s `runtimeModel` field (use `model` + top-level `thoughtLevel` instead).
2. **api-key-type providers are never asked for runtime headers**: `interaction/requestProviderRuntimeHeaders` is only sent in specific scenarios (the start plan JWT). Model requests use the key from the personal file directly.
3. **The credential probe is zero-token**: `control-executor doctor` includes a credential-key readability check (reports success/failure + length only, never prints plaintext).
4. **`ZCODE_DATA_BASE_DIR` decides the credential root**: test fixture directories + a fixed test key; the real `~/.zcode` is never read.
