# Aave V3 固定ブロックのオフライン証拠台帳（#44）

リポジトリルートで実行する。Python 3 の標準ライブラリだけを使い、ネットワーク・RPC・コンパイラは使用しない。

```sh
python3 -B scripts/runtime-evidence-ledger.py > /tmp/aegis-runtime-evidence-ledger.json
python3 -B -m unittest discover -s tests -p test_runtime_evidence_ledger.py -v
```

同一の保存入力から順序とバイト列が同じ JSON を出力する。終了コード 0 は台帳生成成功であり、#44 の全件検証成功ではない。矛盾や必須入力不足は非0で、JSONを出力しない。

- 対象は既存の [25対象契約](../scripts/verify-market-dependencies.py#L75) の Ethereum chain 1、block `19000000`、固定 block hash。名前とアドレスは既存契約から取得する。
- `current_full_byte_evidence` 15件は、[creation 13件](CREATION_RUNTIME.md)、[Configurator](CONFIGURATOR_RUNTIME.md)、[USDC V2.2](USDC_RUNTIME.md) の既存報告に基づく。保存比較コードの全バイト（metadataを含む）と、その raw bytes SHA-256 および長さを照合する。独立導出の再実行は既存 verifier の責任。Poolライブラリ7件は `pool_libraries` にのみ置く。
- `historical_exact` 3件は [旧報告](MARKET_DEPENDENCIES.md#sourcify-からの-full-runtime-再現issue-44) が記録した一致。`provider` と `governance_proxy_admin` の SHA-256 は `0x` なし小文字hexテキスト。`USDC_price_source` は旧 Source API 報告にruntime digestもencodingもない。旧報告自体は認証済み再生入力を含まない。対象別 `supplemental_offline_replay` は後から保存した [3件の認証済みオフライン再生](HISTORICAL_RUNTIME_REPLAY.md) を参照する。旧報告の分類・ハッシュ形式は保持し、現行15件には加算しない。
- `hold` 7件は [旧WETH/USDC](ISSUE_55.md)、[Chainlink](ISSUE_57.md)、[PayloadsController/Executor](ISSUE_59.md) の対象。台帳に不足入力と参照を記録する。`historical_comparison` は固定済み Sourcify 報告にある候補・デプロイ済みランタイムの長さ、`0x` なし小文字 hex テキストの SHA-256、記録された IPFS CID を保存する。デプロイ側の長さと CID は旧 Source API 報告と照合する。空の IPFS リストは報告に CID がないことを示す。候補比較の判定は `mismatch`、対象の判定は `hold` のままとする。

現行行の `provenance` は、元報告にある compiler・source/build・作成時の記録・constructor/immutable/link の由来を表す。個別資料の `sha256` はファイルの raw bytes、runtime SHA-256 は JSON から復号した bytecode、metadata CID は IPFS の識別子であり、相互に置き換えない。#54 の bundle metadata は入力側の記録で、比較コードから観察した CID を、原 metadata の独立認証には使わない。台帳は保存資料と報告の整合性を確認するだけで、Keccak、作成追跡、compiler の再実行による認証は既存 verifier に委ねる。`not_applicable`（現行報告で適用なし）、`not_retained`（歴史的報告）、`unresolved`（保留）を区別する。

## 一括再生と固定ブロック照合

[`verify-runtime-batch.py`](../scripts/verify-runtime-batch.py) は、証拠台帳の対象を既存の検証器で再実行する。Foundry の `cast` と、solc JS `0.8.19`、`0.8.10`、`0.7.6`、`0.6.12`、`0.6.6` の固定版を用意する。各版の依存パッケージと旧版用の補助ファイルは [CI の準備手順](../.github/workflows/ci.yml) の `Install pinned offline compiler inputs` に従い、`/tmp/aegis-solcjs-<version>/node_modules` に置く。リポジトリルートから実行する。

```sh
python3 -B scripts/verify-runtime-batch.py > /tmp/aegis-runtime-batch.json
```

既存入力から18件のランタイムと別枠の Pool ライブラリ7件をオフラインで再ビルドする。未解決の7件には `offline.status: hold` と不足資料を記録する。既定では `live.status: not_requested` となる。

```sh
python3 -B scripts/verify-runtime-batch.py --live > /tmp/aegis-runtime-batch-live.json
```

`--live` は環境変数 `SENTINEL_RPC_URL` の読み取り専用 HTTPS archive RPC を使う。`--rpc-env <path>` 単独でもライブ照合を有効にする。設定ファイルには `SENTINEL_RPC_URL` の代入、コメント、空行だけを記載できる。環境変数に空でない値があれば、その値を設定ファイルより優先する。読み取り前後に Ethereum chain 1 のブロック `19000000` の hash を照合し、25論理対象と別枠の Pool ライブラリ7件を `eth_getCode` で確認する。再ビルド済みの対象は全ランタイムの raw bytes SHA-256 と長さを比較する。HOLD 対象は保存済みのデプロイコードの小文字 hex テキスト SHA-256 と長さだけを照合する。この場合の `live.status: snapshot_match` は、オフライン再ビルドの HOLD を解消しない。

| 終了コード | 意味 |
| --- | --- |
| `0` | 指定した検証範囲の全件が一致 |
| `2` | 検証を完走し、一部のコンパイラ入力は HOLD。JSON を出力する |
| `1` | 引数、入力、コンパイル、RPC、または比較のエラー。レポート JSON の出力はない |

GitHub の `CI` は PR と `main` への push でオフライン検証を実行する。`main` の `CI` を手動実行すると、リポジトリの `SENTINEL_RPC_URL` を使ってライブ照合も行う。両モードの完走時は `runtime-verification` アーティファクトに JSON を保存する。現状の完走コードは `2` で、25件の全バイト再現は保留。

失敗時は `Run fixed-block runtime verification` ステップの標準エラー出力に診断を記録する。RPC の設定、オフライン再生、ライブ照合前後の固定ブロック確認、コード取得、応答形式、バイト比較を区別する。通信エラーは、HTTP 認証・認可、レート制限、上流障害、その他の HTTP 拒否、通信失敗の固定カテゴリで表示する。ログには RPC URL、認証情報、外部応答本文を出力しない。

## 保存報告の更新

台帳は6本のトップレベル保存報告（依存対象、creation、Configurator、USDC V2.2、旧 Sourcify、旧 Source API）を、[`REPORT_SHA256`](../scripts/runtime-evidence-ledger.py) で固定する。解析する前に同じ raw bytes を照合するため、書式だけの変更も拒否する。これはレビュー済みスナップショットへの一致確認であり、署名・取得元認証・再生の代替ではない。報告と固定値の双方を変更できる場合の真正性も保証しない。

意図した更新では、元の verifier で出力を別ファイルに生成するか、歴史的報告の取得記録を確認し、固定対象・アンカー・比較方式・来歴の差分を独立レビューする。承認後に対象報告と対応する raw SHA-256（`shasum -a 256`）を同じ変更として更新し、回帰テストと台帳の差分を確認する。受理するためだけに未知の入力の固定値を更新しない。

補足参照は固定アンカー、索引全体の raw SHA-256 と対象別 bundle・比較ファイルの raw SHA-256 を照合する。欠落・改変は非0。意図した更新には上記と同じレビュー手順を適用し、補足索引の固定値を更新する。台帳生成はコンパイルを行わず、認証・全バイトの再比較は既存の Solidity CI と補足 verifier が担当する。ライブ照合・完全な作成経路検証への昇格はしない。

次の作業は保留7件の元入力回収。その後に全25件のオフライン再生、固定ブロックのライブ読み取り照合、独立レビューが必要。台帳生成は #44 の完了、#8 の市場統合、本番導入のゲートを解放しない。
