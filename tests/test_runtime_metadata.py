"""Verify storage references reported for Solidity runtime trailers."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('sourcify_runtime', ROOT / 'scripts/verify-sourcify-runtime.py')
sourcify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sourcify)
source = sourcify.rt

IPFS = '646970667358221220' + '00' * 32
CID = 'QmNLei78zWmzUdbeRB3CiUfAizWUrbeeZh5K1rhAQKCh51'
SOLC = '64736f6c6343000813'
SWARM = '65627a7a72315820' + '12' * 32


def runtime(trailer):
    return '6000' + trailer + (len(trailer) // 2).to_bytes(2, 'big').hex()


class RuntimeMetadataTests(unittest.TestCase):
    def test_both_legacy_snapshots_report_swarm_v0_references(self):
        snapshots = json.loads((ROOT / 'forks/metadata-recovery/legacy/actual-runtime.json').read_bytes())
        expected = {
            'WETH': 'deb4c2ccab3c2fdca32ab3f46728389c2fe2c165d5fafa07661e4e004f6c344a',
            'USDC': 'a4a547cfc7202c5acaaae74d428e988bc62ad5024eb0165532d3a8f91db4ed24',
        }
        for name, digest in expected.items():
            with self.subTest(name=name):
                self.assertEqual(source.metadata_reference(snapshots[name]),
                                 {'kind': 'bzzr0', 'value': digest, 'trailer_bytes': 43})
                self.assertEqual(source.metadata_cids(snapshots[name]), [])

    def test_recognized_modern_refs_and_order_independent_fields(self):
        for fields, kind, value in (
            (SOLC + IPFS, 'ipfs', CID),
            (SWARM + SOLC, 'bzzr1', '12' * 32),
            ('6c6578706572696d656e74616cf5' + IPFS + SOLC, 'ipfs', CID),
        ):
            prefix = 'a3' if fields.startswith('6c') else 'a2'
            with self.subTest(kind=kind, prefix=prefix):
                bytecode = runtime(prefix + fields)
                self.assertEqual(source.metadata_reference(bytecode),
                                 {'kind': kind, 'value': value, 'trailer_bytes': len(bytecode) // 2 - 2})

    def test_hashless_trailer_and_runtime_without_trailer_are_distinct(self):
        self.assertEqual(source.metadata_reference(runtime('a1' + SOLC)),
                         {'kind': 'none', 'value': None, 'trailer_bytes': 12})
        prerelease = b'0.8.19-prerelease+commit.12345678'
        trailer = 'a164736f6c6378' + bytes([len(prerelease)]).hex() + prerelease.hex()
        self.assertEqual(source.metadata_reference(runtime(trailer)),
                         {'kind': 'none', 'value': None, 'trailer_bytes': len(trailer) // 2 + 2})
        self.assertEqual(source.metadata_reference('6000'),
                         {'kind': 'none', 'value': None, 'trailer_bytes': 0})

    def test_only_the_declared_trailing_map_can_produce_reference(self):
        self.assertEqual(source.metadata_reference(runtime('a1' + IPFS) + '6000'),
                         {'kind': 'none', 'value': None, 'trailer_bytes': 0})
        self.assertEqual(source.metadata_reference(runtime('a1' + IPFS) + runtime('a1' + SOLC))['kind'], 'none')

    def test_historical_provider_reports_only_its_outer_reference(self):
        path = ROOT / 'forks/historical-runtime-inputs/provider-comparison.json'
        bytecode = json.loads(path.read_bytes())['runtime'][2:]
        expected = 'QmRJoHrGxDf2yzNsNKvuN4hbanQB8irTgkRFjnwdHwp3Hz'
        self.assertEqual(source.metadata_reference(bytecode),
                         {'kind': 'ipfs', 'value': expected, 'trailer_bytes': 53})
        self.assertEqual(source.metadata_cids(bytecode), [
            'QmebtAj5rZdt26RqP2sWwst6PjgPiprZdf17YoVrvYvE1y', expected,
        ])

    def test_framed_but_unrecognized_trailers_preserve_uncertainty(self):
        for fields in (
            'a1' + IPFS[:-2],
            'a1' + IPFS + '00',
            'a1' + IPFS.replace('1220', '1320'),
            'a2' + IPFS + IPFS,
            'a2' + IPFS + SWARM,
            'a1656f7468657240',
            'a1' + SOLC[:-2],
            'a164736f6c63f5',
        ):
            with self.subTest(fields=fields[:16]):
                result = source.metadata_reference(runtime(fields))
                self.assertEqual(result, {'kind': 'unknown', 'value': None, 'trailer_bytes': len(fields) // 2 + 2})

    def test_verifiers_persist_reference_without_claiming_full_equality(self):
        compiled = runtime('a2' + SOLC + IPFS)
        deployed = runtime('a1' + SWARM)
        address = '0x' + '00' * 20
        sources = {'A.sol': {'content': 'contract A {}'}}
        row = {'CompilerVersion': 'v0.8.19+commit.7dd6d404', 'ContractName': 'A',
               'SourceCode': json.dumps({'language': 'Solidity', 'sources': sources, 'settings': {}})}
        data = {'metadata': {'compiler': {'version': row['CompilerVersion']},
                             'settings': {'compilationTarget': {'A.sol': 'A'}}},
                'sources': sources}
        output = {'contracts': {'A.sol': {'A': {'metadata': '{}',
                                              'evm': {'deployedBytecode': {'object': compiled}}}}}}
        with patch.object(source, 'fetch_source_row', return_value=(row, 'test')), \
             patch.object(source, 'capture_provenance', return_value={}), \
             patch.object(source, 'compile_source', return_value=output), \
             patch.object(source.deps, 'rpc', return_value='0x' + deployed), \
             patch.object(sourcify, 'sourcify', return_value=data):
            first = source.verify_target('test', {'address': address}, 'https://example.test', None, {})
            second = sourcify.attempt(address, 'https://example.test')
        self.assertFalse(first['exact_match'])
        self.assertEqual(second['status'], 'mismatch')
        for result in (first, second):
            self.assertEqual(result['metadata_cids'], {'compiled': [CID], 'deployed': []})
            self.assertEqual(result['metadata_references'], {
                'compiled': {'kind': 'ipfs', 'value': CID, 'trailer_bytes': 53},
                'deployed': {'kind': 'bzzr1', 'value': '12' * 32, 'trailer_bytes': 43},
            })
