# Lab artifact contract v1

The Lab uses a versioned JSON descriptor for each case. A descriptor binds the case ID and version to the data kind, source references, publication status, and evaluation result. The fixture descriptors and exact output bytes are in [fixtures/lab](fixtures/lab/). Their publication status is `candidate`.

## Descriptor and result

| Field | Contract |
| --- | --- |
| `schema_version` | `1` identifies this contract. `version` is the positive integer publication version of the same case `id`. |
| `data_kind` | `synthetic` or `observed`. |
| `sources` | Label and repository-relative or HTTPS reference. Relative path segments start with an ASCII letter, digit, underscore or hyphen and may also contain periods after the first character. HTTPS references require a host. Both forms exclude credentials, queries and fragments. A known SHA-256 uses 64 lowercase hex characters and a missing digest is `null`. The validator performs no fetches. |
| `publication` | `candidate`, `approved` or `withdrawn`. An approval records its disposition reference and Unix time. A withdrawal records its reason and Unix time. `supersedes` and `replacement` identify a lower or higher version of the same case. A withdrawn descriptor has a `null` result. |
| `result` | An `evaluation_report` points to the exact JSON emitted by `aegis-sim --report`. A `backtest_candidate` carries a HOLD summary projected from the matching candidate emitted by `aegis-sim --backtest`. |

The evaluation filename is `<id>-v<version>.evaluation.json` in the descriptor's directory. The reference binds the original byte length and SHA-256. Evaluation provenance pins the simulator code, input manifest, dataset and configuration hashes. Use `null` for the configuration hash when a non-ready CLI result omits the scenario and its digest. A backtest candidate declares the plan and simulator code hashes in `result.provenance`. Its `result.summary` carries the reasons, assumptions and available scope. Both types require the relevant input digests in the source list.

## Read and verify

[`lab-artifacts.mjs`](lab-artifacts.mjs) uses the same browser APIs and checks in static build scripts and browsers with Web Crypto. Pass a `Uint8Array` to `parseLabDescriptor`. For a `withdrawn` publication, show the withdrawal notice and any replacement reference. The withdrawn descriptor has no result to fetch. For other publications, inspect `result.type`. For `backtest_candidate`, use `result.summary`. For `evaluation_report`, pass the original JSON bytes and descriptor to `verifyLabEvaluation`. It checks the reference hash and cross-validates the artifact. Use `reason` for HOLD or FAILED, both of which have `comparison: null`.

For `ready`, the comparison contains metrics, paired replay outcomes and provenance. The validator cross-checks attack borrowing totals and observed rejection counts from the paired rows. For normal friction, it checks borrow intent identity, eligibility at the recorded horizon, and the counts implied by the observed attempts. It uses `N/A` when the policy or normal intent identities are missing or no horizon is fully observed. These checks use the CLI's recorded decisions and data. Prices, position balances and model execution come from the reviewed simulator output. Initial and final checkpoint views contain only the block number, hash and timestamp. The original CLI bytes retain the full checkpoint for approved download. Metric ratios, borrowed totals and outcome amounts remain decimal strings.

The parser rejects malformed UTF-8 or JSON, duplicate fields, unknown descriptor versions, and input beyond the limits. Descriptors are limited to 64 KiB and evaluations to 2 MiB, with at most 32 nesting levels, 128 fields per object, 10,000 entries per array and 16,384 UTF-16 code units per string. JSON numeric tokens must be non-negative safe integers at most `9007199254740991` without a fraction or exponent. Decimal-string quantities are checked and preserved as strings. Apply the byte cap while reading a network response before passing the buffered bytes to the validator.

`isPublishableLabArtifact` checks the publication fields of descriptors selected from a trusted release catalog. Approved descriptors may carry a ready `evaluation_report` or a `backtest_candidate` HOLD summary. An `evaluation_report` with HOLD or FAILED status must stay a candidate. Compare bytes against a trusted version reference before delivery. `verifyLabEvaluation` produces `downloadBytes` only for an approved ready evaluation. A review and its trusted catalog entry establish approval. An integrity hash establishes content identity.

## Reproduce the synthetic fixtures

Verify the checked-in files with Node.js 24 and the repository's pinned Rust toolchain.

```sh
node scripts/generate-lab-artifacts.mjs --check
node --test tests/lab-artifacts.test.mjs
```

Run `node scripts/generate-lab-artifacts.mjs` when intentionally updating the files. Both modes run the two Rust CLI commands and verify that the ready fixture reports $50 and $0 with normal friction and liquidation interference both `N/A`, and that the synthetic HOLD has reasons without a comparison. The raw ready JSON is the complete CLI stdout. The generated checksum list covers all three candidate files. The check command compares regenerated bytes with the files in the working tree.
