#!/usr/bin/env python3
"""Replay the fixed-block Aave runtimes and optionally check the deployed bytes."""
import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
RAW_BYTES = 'raw bytes'
try:
    spec = importlib.util.spec_from_file_location('runtime_evidence_ledger', ROOT / 'scripts/runtime-evidence-ledger.py')
    ledger = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ledger)
    creation = ledger.load_owner('verify-creation-runtime')
    configurator = ledger.load_owner('verify-configurator-runtime')
    usdc = ledger.load_owner('verify-usdc-runtime')
    historical = ledger.load_owner('verify-historical-runtime')
except (OSError, ValueError, RecursionError):
    STARTUP_FAILED = True
else:
    STARTUP_FAILED = False
    deps = ledger.deps
    require = ledger.require
    FAILURES = (
        ledger.Failure, creation.c.Failure, configurator.c.Failure, usdc.c.Failure,
        historical.Failure, historical.rt.deps.Failure,
        OSError, ValueError, KeyError, TypeError, IndexError, AttributeError, RecursionError, subprocess.SubprocessError,
    )


def index_rows(rows):
    entries = {row['name']: row for row in rows}
    require(len(entries) == len(rows), 'duplicate runtime target')
    return entries


def replay_result(row, entry, status):
    ledger.check_address(row['address'], entry['address'])
    require(row['status'] == status and row['hash_encoding'] == RAW_BYTES, 'invalid runtime replay result')
    return recorded_match(entry, row['runtime_bytes'], row['expected_runtime_sha256'],
                          row['comparison_runtime_sha256'])


def recorded_match(entry, size, expected_sha256, comparison_sha256):
    require(type(size) is int and size > 0 and size == entry['runtime_bytes'], 'runtime replay length differs')
    if entry['status'] == 'historical_exact':
        stored = entry['supplemental_offline_replay']['runtime_sha256_raw_bytes']
    else:
        require(entry['runtime_hash_encoding'] == RAW_BYTES, 'invalid runtime evidence hash encoding')
        stored = entry['runtime_sha256']
    require(stored == ledger.digest(expected_sha256) == comparison_sha256, 'runtime replay digest differs')
    return {'name': entry['name'], 'status': 'match', 'runtime_bytes': size,
            'runtime_sha256': expected_sha256, 'hash_encoding': RAW_BYTES}


def replay_runtimes(root, targets, libraries):
    forks = root / 'forks'
    creation_report = creation.verify(forks / 'creation-inputs')
    ledger.check_anchor(creation_report)
    replayed = []
    for row in creation_report['targets']:
        scope = row['scope']
        require(scope in ('pool_library', 'borrowed13'), 'invalid creation runtime scope')
        index = libraries if scope == 'pool_library' else targets
        entry = index[row['target']]
        require(entry['status'] == 'current_full_byte_evidence', 'unexpected creation runtime target')
        replayed.append(replay_result(row, entry, 'independently_derived_full_runtime_match'))

    for module, folder, name in (
        (configurator, 'configurator-inputs', 'configurator_impl'),
        (usdc, 'usdc-inputs', 'USDC_impl'),
    ):
        report = module.verify(forks / folder)
        ledger.check_anchor(report)
        identity = report['target']
        require(identity['target'] == name, 'runtime verifier target differs')
        entry = targets[name]
        require(entry['status'] == 'current_full_byte_evidence', 'unexpected linked runtime target')
        provenance = entry['provenance']
        require(report['compiled_output_sha256'] == provenance['compiled_output_sha256']
                and report['compiled_output_hash_encoding'] == provenance['compiled_output_hash_encoding'],
                'linked runtime compiler output differs')
        replayed.append(replay_result({**report, 'address': identity['address']}, entry,
                                      'creation_derived_full_runtime_match'))

    for name in sorted(historical.TARGETS):
        entry = targets[name]
        require(entry['status'] == 'historical_exact', 'unexpected historical runtime target')
        expected, bundle, metadata = historical.load_inputs(root / ledger.SUPPLEMENTAL_FOLDER, name)
        compiled = historical.rt.build.replay_bundle(bundle)
        historical.compare_output(expected, bundle, metadata, compiled)
        digest = hashlib.sha256(expected).hexdigest()
        replayed.append(recorded_match(entry, len(expected), digest, digest))

    matches = index_rows(replayed)
    supported = {name for name, entry in targets.items() if entry['status'] != 'hold'} | libraries.keys()
    require(matches.keys() == supported, 'incomplete runtime replay scope')
    return matches


class LiveFailure(Exception):
    pass


@contextmanager
def live_stage(stage, fallback='verification failed'):
    try:
        yield
    except deps.RpcFailure as error:
        raise LiveFailure(f'{stage}: {error.diagnostic.value}') from None
    except FAILURES:
        raise LiveFailure(f'{stage}: {fallback}') from None


def live_observation(entry, offline, rpc):
    if rpc is None:
        return {'status': 'not_requested'}

    with live_stage('runtime code request'):
        response = deps.rpc(rpc, 'eth_getCode', [entry['address'], hex(deps.BLOCK)])
    with live_stage('runtime code response', 'invalid bytecode'):
        raw = ledger.creation_owner.raw_hex(response)
    held = offline['status'] == 'hold'
    expected = entry['historical_comparison']['deployed'] if held else offline
    encoded = raw.hex().encode('ascii') if held else raw
    encoding = ledger.HEX_TEXT if held else RAW_BYTES
    digest = hashlib.sha256(encoded).hexdigest()
    if not raw or len(raw) != expected['runtime_bytes'] or digest != expected['runtime_sha256']:
        raise LiveFailure('runtime comparison: deployed bytecode differs')
    return {'status': 'snapshot_match' if held else 'match', 'runtime_bytes': len(raw),
            'runtime_sha256': digest, 'hash_encoding': encoding}


def evidence_rows(entries, matches, rpc):
    output = []
    for name in sorted(entries):
        entry = entries[name]
        if entry['status'] == 'hold':
            require(entry['historical_comparison']['runtime_hash_encoding'] == ledger.HEX_TEXT,
                    'invalid historical snapshot hash encoding')
            offline = {'status': 'hold', 'reason': entry['limitation'], 'input_refs': entry['input_refs']}
        else:
            offline = {key: value for key, value in matches[name].items() if key != 'name'}
        output.append({'name': name, 'address': entry['address'], 'offline': offline,
                       'live': live_observation(entry, offline, rpc)})
    return output


def verify(root, rpc=None):
    evidence = ledger.build_ledger(root)
    ledger.check_anchor(evidence)
    targets = index_rows(evidence['targets'])
    libraries = index_rows(evidence['pool_libraries'])
    require(targets.keys() == deps.RUNTIME_TARGETS.keys() and not (targets.keys() & libraries.keys()),
            'invalid logical runtime scope')
    for name, addr in deps.RUNTIME_TARGETS.items():
        ledger.check_address(targets[name]['address'], addr)
    matches = replay_runtimes(root, targets, libraries)
    if rpc is not None:
        with live_stage('live preflight'):
            deps.preflight(rpc)
    target_rows = evidence_rows(targets, matches, rpc)
    library_rows = evidence_rows(libraries, matches, rpc)
    if rpc is not None:
        with live_stage('live postflight'):
            deps.preflight(rpc)
    hold = [row for row in target_rows if row['offline']['status'] == 'hold']
    return {
        'schema_version': 1, **ledger.ANCHOR, 'status': 'hold' if hold else 'match',
        'live_requested': rpc is not None,
        'summary': {
            'target_count': len(target_rows), 'offline_matched': len(target_rows) - len(hold),
            'offline_hold': len(hold), 'live_checked': len(target_rows) if rpc is not None else 0,
            'pool_library_count': len(library_rows), 'pool_libraries_matched': len(library_rows),
            'live_pool_libraries_checked': len(library_rows) if rpc is not None else 0,
        },
        'targets': target_rows, 'pool_libraries': library_rows,
    }


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(1, 'runtime batch verification failed: invalid arguments, use --help\n')


def main(argv=None):
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--live', action='store_true', help='read Ethereum using SENTINEL_RPC_URL')
    parser.add_argument('--rpc-env', type=Path, help='enable live reads from an optional RPC config file')
    args = parser.parse_args(argv)
    if STARTUP_FAILED:
        print('runtime batch verification failed: missing or invalid verifier inputs', file=sys.stderr)
        return 1
    try:
        rpc = None
        if args.live or args.rpc_env is not None:
            with live_stage('RPC configuration', 'missing or invalid HTTPS endpoint'):
                rpc = deps.validate_rpc(deps.parse_env_file(args.rpc_env, 'SENTINEL_RPC_URL'))
        result = verify(ROOT, rpc)
    except LiveFailure as error:
        print(f'runtime batch verification failed: {error}', file=sys.stderr)
        return 1
    except FAILURES:
        print('runtime batch verification failed: offline replay: incomplete or inconsistent evidence', file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, sort_keys=True))
    return 2 if result['status'] == 'hold' else 0


if __name__ == '__main__':
    raise SystemExit(main())
