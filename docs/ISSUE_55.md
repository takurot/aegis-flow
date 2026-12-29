# Issue 55 remains blocked on original legacy metadata

[Issue #55](https://github.com/takurot/aegis-flow/issues/55) requires every runtime byte of WETH and the USDC proxy at Ethereum block `19000000`. The original metadata preimages and deployment build records have not been recovered. The user confirmed that they do not know a location for those records. Stage 1 remains **BLOCKED**.

The recorded investigation and typed runtime metadata references cover part of Issue #55. Full-runtime verification still requires the original inputs. [SPEC](SPEC.md) requires reproducible evidence and explicit missing-data states. [WORKFLOW](WORKFLOW.md) forbids treating an unmet feasibility gate as success.

## Recorded evidence

The [legacy evidence directory](../forks/metadata-recovery/legacy/README.md) contains source-associated compiler inputs, candidate metadata, runtime snapshots, retrieval observations, and a bounded candidate ledger. Source content, comments, licenses, source paths, and settings remain intact in the bundles.

The two primary candidates were captured and replayed with the existing Issue #53 tools and approved compiler pins. WETH uses solc `0.4.19+commit.c4cbbb05`. The Circle historical five-source proxy uses `0.4.24+commit.e67f0147`. Both replays produce the saved candidate metadata exactly. Both match execution code and fail full-runtime equality against the saved pinned runtime. These are candidate build inputs, not authenticated original deployment metadata.

The acquisition ledger records 38 compiled candidates with matching execution code and different metadata. Five attempts with the historical contract name `WETH9_` did not produce the requested `WETH9` target and do not enter that count. Ten of the 38 use experimental solc 0.4.18, which has no current approved compiler pin. Those experiments do not authenticate either 0.4.18 or the explorer-reported 0.4.19 as the original compiler. The legacy CBOR reference itself contains no compiler version.

Gateway HTTP 404 observations apply to the recorded URLs and request attempts. They do not prove global data loss. The failed 64-character `bzz.link` DNS-label experiment made no network request.

## Typed runtime metadata references

Completed comparisons from `scripts/verify-source-runtime.py` and `scripts/verify-sourcify-runtime.py`, including mismatches, report `metadata_references` for both runtimes. Error rows and older reports omit the field. An absent field means no typed result was recorded. Each record identifies `ipfs`, `bzzr0`, `bzzr1`, `none`, or `unknown`, and carries the reference value and outer trailer length. A recognized compiler trailer with no storage reference has a nonzero length and `kind: none`. Zero length means the verifier did not identify a length-framed CBOR map at the end of the runtime. An unrecognized length-framed map is reported as `unknown`. The WETH and USDC fixed snapshots both report `bzzr0` and a 43-byte trailer. Full-runtime comparison still includes every byte.

On 2026-12-29, [`canonical-weth` npm versions](https://www.npmjs.com/package/canonical-weth?activeTab=versions) `1.0.0` and `1.1.0` contained no `WETH9.json`. Versions `1.2.0`, `1.3.0`, `1.3.1`, and `1.4.0` contained `package/build/contracts/WETH9.json`. In all four, `deployedBytecode` differed from the saved WETH runtime. Sourcify still reports partial runtime matches for [WETH](https://sourcify.dev/server/v2/contract/1/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2) and the [USDC proxy](https://sourcify.dev/server/v2/contract/1/0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48). The [upstream USDC artifact request](https://github.com/circlefin/stablecoin-evm/issues/691) had no reply at the time of the check.

## Circle release compiler replay

The [verified commit for Circle’s `v1.0.0` release](https://github.com/circlefin/stablecoin-evm/commit/19cb665ee89a419063adfa89baa9f568194417f2) pins Truffle `4.1.13` in its build specification. The release sources and the two Solidity dependencies pinned in its lockfile compile with solc `0.4.24+commit.e67f0147.Emscripten.clang`. The [captured input bundle](../forks/metadata-recovery/legacy/USDC-truffle-release-bundle.json) adds metadata to the compiler output selection. Replaying that input with the independently pinned compiler yields the same bytecode as the Truffle build. Decode `evm.bytecode.object` and `evm.deployedBytecode.object` from hex and compare their SHA-256 digests with `comparison.creation_without_constructor_arguments.compiled.sha256_raw_bytes` and `comparison.runtime.compiled.sha256_raw_bytes` in the comparison record.

The [comparison record](../forks/metadata-recovery/legacy/USDC-truffle-release-comparison.json) identifies the checked release and includes the original creation transaction input. The compiled runtime is 2,186 bytes, of which 2,143 bytes match before the legacy trailer. The generated Swarm digest begins `0dad7cab` and the deployed digest begins `a4a547cf`. The 2,857-byte compiled creation code also differs after excluding the 32 constructor bytes from the on-chain input. The captured absolute source keys represent the replay environment. The original deployment working directory and build artifact remain unverified.

```sh
python3 scripts/runtime-build-inputs.py replay \
  forks/metadata-recovery/legacy/USDC-truffle-release-bundle.json \
  --output /tmp/issue55-circle-release-output.json
```

The [EthVM WETH9 artifact](https://github.com/EthVM/evm-source-verification/blob/4e71ea09e5d4809e6686f75a064d3ce1adc90a4a/contracts/1/0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2/metadata.json) records solc `0.4.18`. Its 3,124-byte runtime matches before the trailer and has a different `bzzr0` digest. The comparison record pins the raw EthVM artifact digest under `related_weth_archive_candidate`. This candidate leaves the original WETH9 build unidentified.

## Six-stage status

| Stage | Issue #55 status | Evidence change status |
| --- | --- | --- |
| 1. Investigation and feasibility | BLOCKED. Original metadata and deployment build identity are unavailable. | Live Issue and repository contracts checked. Negative evidence retained. |
| 2. Plan and environment | Target implementation cannot proceed past Stage 1. | Isolated `issue/55-legacy-metadata-evidence` worktree based on Issue #53 commit `0638eaddc0d32e37a7c0206c741d8398497f47c7`. |
| 3. Red, Green, Refactor | Typed reference reporting has regression coverage. Acquiring and authenticating original artifacts remains blocked. | Verifier tests cover the WETH and USDC snapshots, modern references and malformed trailers. |
| 4. Verification | Full-runtime mismatch and original-input authentication remain unresolved. | The saved investigation records two offline candidate replays. The verifier separately reports each snapshot’s legacy reference. |
| 5. Independent review | Not passed for the target implementation. | Root review independently verified both replays, metadata bytes, runtime mismatches, manifest hashes, and local links. The raw-byte preservation update passed follow-up hash and whitespace checks. |
| 6. Delivery | Issue acceptance remains unmet. No merge or close is requested. | Evidence PR references #55 without a closing keyword. PR CI does not prove target runtime equality. |

## Restart condition

The smallest handoff is the original metadata JSON preimage for either deployed `bzzr0` reference, or a deployment-specific build artifact with exact source bytes, paths, settings, and compiler identity. An authorized public copy or a location for that artifact is enough to restart acquisition. Credentials are unnecessary.

For Circle, the historical build configuration archives `build/contracts/*` to a private CodeBuild S3 artifact bucket. A retained `FiatTokenProxy.json` is a concrete lead. That template does not prove that a deployment build ran, that artifacts survive, or that the historical commit was deployed. No private-bucket access was attempted.

After acquisition, establish deployment provenance, verify the original legacy hash, and rebuild both complete runtimes. Test unavailable references and modified inputs once original artifacts can be replayed. Metadata copying, removal, and masking cannot satisfy acceptance. The USDC implementation remains the separate target in #58.
