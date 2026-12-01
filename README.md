# ICD-11 options importer for DHIS2

Imports the 17,100 ICD-11 options in `icd11_options.json` (~15 MB) into a DHIS2 instance. The file is too large to import in one request, so the script splits it into chunks and imports them in batches. It logs whether each chunk succeeded or failed, and why.

## Requirements

- Node.js 18 or newer (no packages to install)
- A DHIS2 user allowed to create and update options
- On the target instance, these must already exist:
  - the option set `Cot7SuEeNuk`
  - the attributes `UBT4QSKzYo4` and `QUYTAqoXnje`, both with **Option** ticked as an assigned object type

## Setup

```
cp config.example.json config.json
```

Edit `config.json`:

| Setting | Required | Default | Meaning |
| --- | --- | --- | --- |
| `baseUrl` | yes | | Instance URL, e.g. `https://dhis2.example.org` (with or without `/api`) |
| `username` | yes | | DHIS2 username |
| `password` | yes | | DHIS2 password |
| `chunkSize` | | `1000` | Number of options sent per import request |
| `concurrency` | | `1` | Number of chunks sent at the same time; the next batch starts only after the whole batch finishes |
| `file` | | `icd11_options.json` | File to import, in the form `{ "options": [...] }` |
| `importStrategy` | | `CREATE_AND_UPDATE` | DHIS2 import strategy |
| `maxRetries` | | `3` | Retries per chunk after a network error, timeout or server error |
| `requestTimeoutMs` | | `600000` | Timeout per request (10 minutes) |
| `logDir` | | `logs` | Folder for log files and failed-option files |

### About the config file

- **A config file is required.** The URL, username and password have no defaults, so the script stops immediately if it can't find a config file.
- **Location:** by default the script reads `config.json` from the folder you run the command in, not the folder the script is in. Run commands from inside this project folder (`npm run ...` does this when you're in it).
- **Another file:** use `--config` to read a different file, e.g. one per server:
  ```
  node import-options.js --config config.test.json
  ```
- **Only three settings are required.** Anything left out uses the default from the table above, so this is a valid config:
  ```json
  {
    "baseUrl": "https://dhis2.example.org",
    "username": "admin",
    "password": "your-password"
  }
  ```
- **Relative paths** in `file` and `logDir` are resolved from the config file's folder.
- **Keep it out of git:** `config.json` contains your password and is ignored by git. If you create other config files, add them to `.gitignore` too.

## Usage

```
npm run validate    # dry run: DHIS2 validates every chunk but saves nothing
npm run import      # real import
```

Or run it directly with a different config file:

```
node import-options.js --config other-config.json [--dry-run]
```

Run `validate` first. It catches errors such as duplicate codes or a missing attribute without changing anything on the server.

## What happens during a run

1. **Pre-flight checks:** the script checks the login, the option set and both attributes. If anything is missing it stops before importing anything.
2. **Import:** options are sorted by `sortOrder`, split into chunks of `chunkSize`, and sent `concurrency` chunks at a time. One invalid option does not reject the rest of its chunk.
3. **Retries:** network errors, timeouts and server errors (HTTP 5xx and 429) are retried with increasing waits. Validation errors are not retried. A wrong password stops the run.
4. **Summary:** the script prints chunk and option totals (created, updated, ignored, failed).
5. **Link check:** after a real import, the script reports how many of the file's options are linked to the option set. This should say `17100/17100`.

## Logs

Example output:

```
[INFO]  Chunk 1/18 (options 1-1000): OK in 12.3s, status=OK, created=1000 updated=0 ignored=0, failed=0
[WARN]  Chunk 2/18: HTTP 502; retrying in 2s (attempt 2/4)
[WARN]  Chunk 2/18 (options 1001-2000): PARTIAL in 14.1s, status=WARNING, created=997 updated=0 ignored=3, failed=3
[ERROR]   - hCwxZlRkI2q (2E81.1): E5003 Property `code` with value `2E81.1` on object ... already exists
...
[INFO]  Chunks: 17 OK, 1 partial, 0 failed (of 18)
[INFO]  Options: created=17097 updated=0 ignored=3 failed=3 (of 17100)
```

Each run creates these files in `logs/`:

- `import-<timestamp>.log`: the full log of the run. The console shows at most 10 errors per chunk; this file has every error.
- `failed-options-<timestamp>.json`: the options that failed, in the same format as the input file. Created only when something fails.

## Retrying failed options

After fixing the cause (for example, a conflicting code on the server), point `file` in `config.json` to the failed-options file and run again:

```json
"file": "logs/failed-options-2026-12-01T21-30-51-877Z.json"
```

You can also re-run the full file. Every option has a fixed ID and the strategy is `CREATE_AND_UPDATE`, so options that were already imported are updated, not duplicated.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | All options imported |
| `1` | Finished, but some options failed (see `failed-options-*.json`) |
| `2` | Aborted: bad config, login failure, or a pre-flight check failed |

## Troubleshooting

### Chunks fail with timeouts or server errors (500, 502, 503, 504)

These are usually temporary. The script retries each failed chunk automatically, up to `maxRetries` times, waiting 2s, 4s, 8s and so on between attempts. If a chunk still fails after all retries, it is marked FAILED and its options are saved to `failed-options-*.json`; the run then continues with the next chunk.

If this happens often:

- **Lower `chunkSize`** (for example from `1000` to `500` or `250`). Smaller requests are faster for the server to process and less likely to time out.
- **Raise `maxRetries`** (for example to `5`). This gives the server more time to recover; with 5 retries the last wait is 32s.
- **Raise `requestTimeoutMs`** if the log shows `timed out after ... ms` and the server is just slow rather than down.
- **Keep `concurrency` at `1`.** Every chunk updates the same option set, so parallel requests can overload or conflict on the server.

Then re-run on the failed-options file (see [Retrying failed options](#retrying-failed-options)). No data fix is needed for this kind of failure.

### `HTTP 401` or `HTTP 403`

The username or password is wrong, or the user is not allowed to create options. The script stops immediately and imports nothing (exit code `2`).

### Pre-flight check fails (option set or attribute not found)

The option set or an attribute doesn't exist on the instance, or the attribute does not have **Option** ticked as an assigned object type. Create or fix it in DHIS2 Maintenance, then run again. Nothing was imported.

### Options fail with a validation error (for example `E5003 ... already exists`)

This is a data problem, so retrying alone won't help. Read the reason in the log, fix the cause on the server or in the JSON, then re-run on the failed-options file. Run `npm run validate` before the real import to catch these early.
