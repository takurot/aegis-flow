#!/usr/bin/env python3
"""Recompile fixed-block dependency sources and compare deployed runtime bytecode."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parents[1]
DEPENDENCY_SCRIPT = ROOT / 'scripts' / 'verify-market-dependencies.py'
spec = importlib.util.spec_from_file_location('market_dependencies', DEPENDENCY_SCRIPT)
deps = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deps)

DEPENDENCY_ARTIFACT = ROOT / 'forks' / 'aave-v3-dependencies-19000000.json'
SOLC_ROOT = Path('/tmp')


def compiler_version(row):
    match = re.search(r'v?(\d+\.\d+\.\d+)', row.get('CompilerVersion') or '')
    if not match:
        raise deps.Failure('compiler version missing')
    return match.group(1)


spec = importlib.util.spec_from_file_location('runtime_build_inputs', ROOT / 'scripts/runtime-build-inputs.py')
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)
BUNDLE_DIR = ROOT / 'forks/runtime-inputs'


def solc_module(version):
    build.verify_compiler(version)
    return str(SOLC_ROOT / f'aegis-solcjs-{version}' / 'node_modules/solc')


def fetch_source_row(address, etherscan_key):
    routescan = (
        'https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api?'
        + urlencode({'module': 'contract', 'action': 'getsourcecode', 'address': address})
    )
    try:
        body = deps.source_json(routescan)
        result = body.get('result') if isinstance(body, dict) else None
        row = result[0] if isinstance(result, list) and result else {}
        if isinstance(row, dict) and row.get('SourceCode'):
            return row, 'routescan'
    except deps.Failure:
        pass
    if not etherscan_key:
        raise deps.Failure('source unavailable and no Etherscan key')
    etherscan = 'https://api.etherscan.io/v2/api?' + urlencode({
        'chainid': 1,
        'module': 'contract',
        'action': 'getsourcecode',
        'address': address,
        'apikey': etherscan_key,
    })
    body = deps.source_json(etherscan)
    result = body.get('result') if isinstance(body, dict) else None
    row = result[0] if isinstance(result, list) and result else {}
    if not isinstance(row, dict) or not row.get('SourceCode'):
        raise deps.Failure('source unavailable')
    return row, 'etherscan'


def standard_input(row, version):
    source = row.get('SourceCode') or ''
    stripped = source[1:-1] if source.startswith('{{') and source.endswith('}}') else source
    try:
        obj = json.loads(stripped)
    except ValueError:
        raise deps.Failure('source is not standard JSON') from None
    if not isinstance(obj, dict) or not isinstance(obj.get('sources'), dict):
        raise deps.Failure('source JSON has no sources')
    settings = obj.setdefault('settings', {})
    if version.startswith('0.4.'):
        settings['outputSelection'] = {'*': {'*': ['metadata', 'evm.deployedBytecode.object']}}
    else:
        settings['outputSelection'] = {
            '*': {
                '*': [
                    'metadata',
                    'evm.deployedBytecode.object',
                    'evm.deployedBytecode.immutableReferences',
                    'evm.deployedBytecode.linkReferences',
                ]
            }
        }
    return obj, hashlib.sha256(stripped.encode()).hexdigest()


def compile_source(input_obj, version):
    return build.compile_input(json.dumps(input_obj).encode('utf-8'), version)[0]


def capture_provenance(input_obj, metadata_bytes, origin, address, version, expected_version=None):
    name = next((name for name, value in deps.RUNTIME_TARGETS.items() if value.lower() == address.lower()), None)
    if name is None:
        raise deps.Failure('unknown runtime bundle target')
    full = build.PINS[version]['full_version']
    if expected_version and expected_version.lstrip('v') not in (full, full.removesuffix('.Emscripten.clang')):
        raise deps.Failure('requested compiler full version does not match approved pin')
    bundle = build.capture_bundle(json.dumps(input_obj).encode('utf-8'), metadata_bytes, origin, name, version)
    return {**build.save_bundle(bundle, BUNDLE_DIR), 'compiler_execution': build.verify_compiler(version)}


def find_contract(output, contract_name):
    matches = []
    for path, contracts in (output.get('contracts') or {}).items():
        if isinstance(contracts, dict) and contract_name in contracts:
            matches.append((path, contracts[contract_name]))
    if not matches:
        raise deps.Failure('compiled contract not found')
    matches.sort(key=lambda item: (len(item[0]), item[0]))
    return matches[0]


def flatten_ranges(references):
    ranges = []
    for value in (references or {}).values():
        entries = value if isinstance(value, list) else []
        for entry in entries:
            if isinstance(entry, dict) and 'start' in entry and 'length' in entry:
                ranges.append((int(entry['start']), int(entry['length'])))
    return ranges


def flatten_links(references):
    ranges = []
    for libraries in (references or {}).values():
        if not isinstance(libraries, dict):
            continue
        for entries in libraries.values():
            for entry in entries:
                if isinstance(entry, dict) and 'start' in entry and 'length' in entry:
                    ranges.append((int(entry['start']), int(entry['length'])))
    return ranges


def strip_metadata(value):
    if len(value) < 4:
        return value, 0
    try:
        size = int(value[-4:], 16)
    except ValueError:
        return value, 0
    total = (size + 2) * 2
    if total < 2 or total > len(value):
        return value, 0
    start = (len(value) - total) // 2
    marker = value[start * 2:start * 2 + 2].lower()
    if marker not in ('a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'):
        return value, 0
    return value[:len(value) - total], total // 2


def base58_encode(value):
    alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    number = int.from_bytes(value, 'big')
    encoded = ''
    while number:
        number, remainder = divmod(number, 58)
        encoded = alphabet[remainder] + encoded
    for byte in value:
        if byte == 0:
            encoded = '1' + encoded
        else:
            break
    return encoded


def metadata_cids(value):
    return [
        base58_encode(bytes.fromhex('1220' + digest))
        for digest in re.findall(r'6970667358221220([0-9a-fA-F]{64})', value)
    ]


def _metadata_cbor_header(data, offset):
    kind, argument = divmod(data[offset], 32)
    offset += 1
    if argument < 24:
        return kind, argument, offset
    width = {24: 1, 25: 2}.get(argument)
    if width is None or offset + width > len(data):
        raise ValueError('unsupported or truncated CBOR length')
    return kind, int.from_bytes(data[offset:offset + width], 'big'), offset + width


def _metadata_cbor_item(data, offset):
    if data[offset] in (0xF4, 0xF5):
        return data[offset] == 0xF5, offset + 1
    kind, size, start = _metadata_cbor_header(data, offset)
    end = start + size
    if kind not in (2, 3) or end > len(data):
        raise ValueError('unsupported or truncated CBOR item')
    item = data[start:end]
    return (item.decode('utf-8') if kind == 3 else item), end


def _metadata_cbor_fields(data):
    kind, count, offset = _metadata_cbor_header(data, 0)
    if kind != 5 or count not in (1, 2, 3):
        raise ValueError('unsupported Solidity metadata map')
    fields = {}
    for _ in range(count):
        key, offset = _metadata_cbor_item(data, offset)
        if not isinstance(key, str) or key in fields:
            raise ValueError('invalid Solidity metadata key')
        fields[key], offset = _metadata_cbor_item(data, offset)
    if offset != len(data):
        raise ValueError('extra bytes in Solidity metadata map')
    return fields


def metadata_reference(value):
    no_trailer = {'kind': 'none', 'value': None, 'trailer_bytes': 0}
    if len(value) < 4:
        return no_trailer
    if len(value) % 2 or re.fullmatch(r'[0-9a-fA-F]{4}', value[-4:]) is None:
        return {**no_trailer, 'kind': 'unknown'}
    size = int(value[-4:], 16)
    trailer_bytes = size + 2
    if size == 0 or trailer_bytes * 2 > len(value):
        return no_trailer
    suffix = value[-trailer_bytes * 2:-4]
    if suffix[0].lower() not in 'ab':
        return no_trailer

    unknown = {'kind': 'unknown', 'value': None, 'trailer_bytes': trailer_bytes}
    try:
        data = bytes.fromhex(suffix)
        if len(data) != size:
            return unknown
        fields = _metadata_cbor_fields(data)
    except (IndexError, ValueError):
        return unknown

    widths = {'ipfs': 34, 'bzzr0': 32, 'bzzr1': 32}
    if fields.keys() - widths.keys() - {'solc', 'experimental'}:
        return unknown
    compiler = fields.get('solc')
    if ('solc' in fields
            and not ((isinstance(compiler, bytes) and len(compiler) == 3)
                     or (isinstance(compiler, str) and compiler))):
        return unknown
    if 'experimental' in fields and not isinstance(fields['experimental'], bool):
        return unknown
    kinds = fields.keys() & widths.keys()
    if not kinds and compiler is not None:
        return {**no_trailer, 'trailer_bytes': trailer_bytes}
    if len(kinds) != 1:
        return unknown
    kind = next(iter(kinds))
    reference = fields[kind]
    if not isinstance(reference, bytes) or len(reference) != widths[kind]:
        return unknown
    if kind == 'ipfs' and not reference.startswith(b'\x12\x20'):
        return unknown
    return {'kind': kind, 'value': base58_encode(reference) if kind == 'ipfs' else reference.hex(),
            'trailer_bytes': trailer_bytes}


def strip_all_metadata(value):
    total = 0
    while True:
        stripped, size = strip_metadata(value)
        if size == 0:
            return value, total
        value = stripped
        total += size


def mask_hex(value, ranges):
    characters = list(value)
    for start, length in ranges:
        begin = start * 2
        end = (start + length) * 2
        for index in range(begin, min(end, len(characters))):
            characters[index] = '0'
    return ''.join(characters)


def first_differences(compiled, deployed):
    differences = []
    for index, (left, right) in enumerate(zip(compiled, deployed)):
        if left != right:
            differences.append(index // 2)
            if len(differences) == 3:
                break
    return differences


def verify_target(name, target, rpc_url, etherscan_key, cache):
    address = target['address']
    row, provider = fetch_source_row(address, etherscan_key)
    version = compiler_version(row)
    full = build.PINS[version]['full_version']
    if row.get('CompilerVersion', '').lstrip('v') not in (full, full.removesuffix('.Emscripten.clang')):
        raise deps.Failure('requested compiler full version does not match approved pin')
    contract_name = row.get('ContractName') or ''
    input_obj, source_hash = standard_input(row, version)
    cache_key = (source_hash, contract_name, version)
    if cache_key not in cache:
        cache[cache_key] = compile_source(input_obj, version)
    output = cache[cache_key]
    source_path, data = find_contract(output, contract_name)
    provenance = capture_provenance(input_obj, data['metadata'].encode('utf-8'),
                                    'compiler-generated metadata', address, version, row.get('CompilerVersion'))
    deployed = deps.rpc(rpc_url, 'eth_getCode', [address, hex(deps.BLOCK)]).lower()
    if not deployed.startswith('0x') or deployed == '0x':
        raise deps.Failure('no deployed code')
    deployed = deployed[2:]
    bytecode = data.get('evm', {}).get('deployedBytecode', {})
    compiled = (bytecode.get('object') or '').lower()
    if not compiled:
        raise deps.Failure('compiled runtime empty')
    immutable_ranges = flatten_ranges(bytecode.get('immutableReferences'))
    link_ranges = flatten_links(bytecode.get('linkReferences'))
    masked_ranges = immutable_ranges + link_ranges
    compiled_code, compiled_metadata = strip_all_metadata(compiled)
    deployed_code, deployed_metadata = strip_all_metadata(deployed)
    exact_match = compiled == deployed
    metadata_equal = (
        compiled_metadata == deployed_metadata
        and compiled[-compiled_metadata * 2:] == deployed[-deployed_metadata * 2:]
    )
    if compiled_code == deployed_code:
        code_match = True
    elif masked_ranges and mask_hex(compiled_code, masked_ranges) == mask_hex(deployed_code, masked_ranges):
        code_match = True
    else:
        code_match = False
    result = {
        'address': address,
        'contract_name': contract_name,
        'compiler': version,
        'source_provider': provider,
        'provenance': provenance,
        'source_sha256': '0x' + source_hash,
        'source_hash_encoding': 'raw UTF-8 bytes of API SourceCode with outer brace pair removed',
        'deployed_bytes': len(deployed) // 2,
        'compiled_bytes': len(compiled) // 2,
        'code_bytes': len(deployed_code) // 2,
        'metadata_bytes': {'compiled': compiled_metadata, 'deployed': deployed_metadata},
        'metadata_equal': metadata_equal,
        'metadata_cids': {
            'compiled': metadata_cids(compiled),
            'deployed': metadata_cids(deployed),
        },
        'metadata_references': {
            'compiled': metadata_reference(compiled),
            'deployed': metadata_reference(deployed),
        },
        'exact_match': exact_match,
        'code_match': code_match,
        'immutable_ranges': immutable_ranges,
        'link_ranges': link_ranges,
        'libraries': (input_obj.get('settings') or {}).get('libraries') or {},
    }
    if exact_match:
        result['masked_match'] = True
    elif code_match:
        result['masked_match'] = True
        if masked_ranges:
            result['masked_ranges'] = masked_ranges
    else:
        result['masked_match'] = False
        result['first_differences'] = first_differences(
            mask_hex(compiled_code, masked_ranges),
            mask_hex(deployed_code, masked_ranges),
        )
    return result


def normalize_result(result, address, sourcify=False):
    if not isinstance(result, dict) or not isinstance(result.get('address'), str) or result['address'].lower() != address.lower():
        raise deps.Failure('invalid runtime result address')
    if sourcify:
        status = result.get('status')
        if status not in ('exact_full', 'matched_with_deployed_values', 'mismatch', 'error'):
            raise deps.Failure('invalid runtime result status')
        if 'error' in result and status != 'error':
            raise deps.Failure('contradictory runtime result status')
        return 'exact_full' if status == 'exact_full' else 'error' if status == 'error' else 'partial'
    if result.get('error'):
        if any(key in result for key in ('exact_match', 'code_match', 'masked_match')):
            raise deps.Failure('contradictory runtime error result')
        return 'error'
    if any(type(result.get(key)) is not bool for key in ('exact_match', 'code_match', 'masked_match')):
        raise deps.Failure('invalid runtime result booleans')
    exact, code, masked = (result[key] for key in ('exact_match', 'code_match', 'masked_match'))
    if (exact and not code) or code != masked or ('status' in result and result['status'] != ('exact_full' if exact else 'partial')):
        raise deps.Failure('contradictory runtime result')
    return 'exact_full' if exact else 'partial'


def runtime_scope_output(results, attempted):
    states = [row['verification_status'] for row in results.values()]
    if 'error' in states:
        status = 'error'
    elif len(states) == len(deps.RUNTIME_TARGETS) and all(state == 'exact_full' for state in states):
        status = 'exact_full'
    else:
        status = 'partial'
    return {
        'verification_status': status,
        'execution_commit': subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD'], text=True).strip(),
        'expected_targets': dict(deps.RUNTIME_TARGETS),
        'attempted_targets': attempted,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--rpc-config', type=Path, default=Path.home() / '.config/aegis-flow/rpc.env')
    parser.add_argument('--etherscan-config', type=Path, default=Path.home() / '.config/aegis-flow/etherscan.env')
    parser.add_argument('--manifest', type=Path, default=DEPENDENCY_ARTIFACT)
    parser.add_argument('--out', type=Path, default=ROOT / 'forks/aave-v3-runtime-19000000.json')
    args = parser.parse_args()
    try:
        selected = deps.validate_runtime_manifest(json.loads(args.manifest.read_text()))
    except (deps.Failure, ValueError, OSError):
        print('Runtime manifest validation failed', file=sys.stderr)
        return 1
    try:
        rpc_url = deps.validate_rpc(deps.parse_env_file(args.rpc_config, 'SENTINEL_RPC_URL'))
        etherscan_key = deps.parse_env_file(args.etherscan_config, 'ETHERSCAN_API_KEY')
        deps.preflight(rpc_url)
    except (deps.Failure, ValueError, OSError):
        print('Runtime verification preflight failed', file=sys.stderr)
        return 1
    results = {}
    cache = {}
    attempted = {}
    for name, target in selected.items():
        attempted[name] = target['address']
        try:
            result = verify_target(name, target, rpc_url, etherscan_key, cache)
            state = normalize_result(result, target['address'])
            results[name] = {**result, 'verification_status': state}
        except Exception:
            results[name] = {
                'address': target.get('address'),
                'error': 'runtime target failure',
                'verification_status': 'error',
            }
        print(f'{name}: {"exact" if results[name].get("exact_match") else "code" if results[name].get("code_match") else results[name].get("error", "mismatch")}')
        time.sleep(0.1)
    summary = {
        'total': len(results),
        'exact': sum(1 for result in results.values() if result.get('exact_match')),
        'code_match': sum(1 for result in results.values() if result.get('code_match')),
        'errors': sum(1 for result in results.values() if result.get('error')),
        'mismatched': sum(1 for result in results.values() if not result.get('masked_match') and not result.get('error')),
    }
    output = {
        **runtime_scope_output(results, attempted),
        'chain_id': deps.CHAIN_ID,
        'block': deps.BLOCK,
        'block_hash': deps.BLOCK_HASH,
        'timestamp': deps.TIMESTAMP,
        'source': 'Routescan primary; Etherscan V2 fallback',
        'targets': results,
        'summary': summary,
    }
    args.out.write_text(json.dumps(output, indent=2) + '\n')
    print(f'Wrote {args.out}')
    print(json.dumps(summary))
    return {'exact_full': 0, 'error': 1, 'partial': 2}[output['verification_status']]


if __name__ == '__main__':
    sys.exit(main())
