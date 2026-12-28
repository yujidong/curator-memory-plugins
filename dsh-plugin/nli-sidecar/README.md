# NLI sidecar runtime and environment lock

`server.py` uses Python's standard HTTP server plus `torch` and `transformers`. The model is `cross-encoder/nli-deberta-v3-large`, pinned by the existing execution lock at revision `bab4bc7178836f731dcfd18c06ca9def0a137712`, with float32 inference and maximum sequence length 512. Model bytes are not part of this lock or the public-release scaffolding.

## Observed offline environment

The sanitized lock was derived from the existing validated MAB target runtime without importing `torch` or `transformers`, starting a server, reading model files, downloading packages, or inspecting credentials and environment variables.

| Component | Observed identity |
|---|---|
| Python | CPython 3.10.16 |
| Platform | win-amd64 |
| torch | 2.10.0 |
| transformers | 5.14.1 |
| Installed distributions | 78 exact name/version entries |
| Sidecar source | SHA-256 `f8124c25cf1116365bd9fb1b969367a55df66e9020759256abb273c7fbc2c031` |

Public lock artifacts:

- `../experiments/43-response-window/public-release/version/python-nli-lock.json`: interpreter, platform, all installed distribution versions, NLI identity, and provenance.
- `../experiments/43-response-window/public-release/version/requirements-nli-lock.txt`: sorted normalized `name==version` pins for the same 78 distributions.
- `../experiments/43-response-window/public-release/schemas/python-nli-lock.schema.json`: machine-readable lock contract.

The generator reads only `importlib.metadata` distribution names and versions. It does not emit executable locations, installation prefixes, direct-URL metadata, cache paths, timestamps, account data, process metadata, logs, or model weights. The execution-lock and sidecar hashes must match or generation fails.

To verify the existing runtime without changing the lock, run from `experiments/43-response-window/public-release`:

```sh
node tools/generate-python-nli-lock.mjs --python ../benchmark-prep/runtime/mab/python.exe --check
node --test tests/python-nli-lock.test.mjs
```

No installation or download command was run while producing this evidence. A future rebuild must separately review package and wheel availability, platform compatibility, the execution lock, and model integrity. The observed lock does not certify another host, prove model-byte integrity, or authorize a final release.
