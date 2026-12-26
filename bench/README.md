# Benchmarks

Reproducible hot-path timings for vault-s3-sync.

```bash
npm ci
npm test
npm run build
node bench/run.mjs --json bench/baseline.json --label baseline
# after changes:
node bench/run.mjs --json bench/after.json --label after
```

Each case reports the median of 5 timed runs after 1 warmup. `bench/baseline.json` is the pre-change snapshot from this branch. `bench/after.json` is the post-change snapshot.

The suite covers SHA-256, MD5, CRC-64, digest pipelines, S3 XML listing/version parsing, AES-SIV path coding, AES-GCM, note merge/diff, vault planning, incremental scans, encrypted listing/get/put, and large-vault sync simulations.
