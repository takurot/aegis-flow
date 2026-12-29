"""Exercise the batch verifier's output, scope, and fail-closed boundaries."""
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from copy import deepcopy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest
from unittest.mock import call, patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('runtime_batch', ROOT / 'scripts/verify-runtime-batch.py')
batch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(batch)

RPC_URL = 'https://example.test/private-credential'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def runtime(name):
    return hashlib.sha256(name.encode()).digest()


def verifier_row(entry, status):
    bytecode = runtime(entry['name'])
    return {
        'target': entry['name'],
        'address': entry['address'],
        'status': status,
        'runtime_bytes': len(bytecode),
        'expected_runtime_sha256': sha(bytecode),
        'comparison_runtime_sha256': sha(bytecode),
        'hash_encoding': 'raw bytes',
    }


class RuntimeBatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.reference = batch.ledger.build_ledger(ROOT)

    def setUp(self):
        self.context = ExitStack()
        self.addCleanup(self.context.close)
        self.reference = deepcopy(self.reference)
        self.addresses = {}
        for key in ('targets', 'pool_libraries'):
            for row in self.reference[key]:
                bytecode = runtime(row['name'])
                self.addresses[row['address'].lower()] = bytecode
                row['runtime_bytes'] = len(bytecode)
                if row['status'] == 'historical_exact':
                    row['supplemental_offline_replay']['runtime_sha256_raw_bytes'] = sha(bytecode)
                elif row['status'] == 'hold':
                    row['historical_comparison']['deployed'].update({
                        'runtime_bytes': len(bytecode),
                        'runtime_sha256': sha(bytecode.hex().encode('ascii')),
                    })
                else:
                    row['runtime_sha256'] = sha(bytecode)
        self.entries = {row['name']: row for row in self.reference['targets']}
        self.libraries = self.reference['pool_libraries']
        self.context.enter_context(patch.object(batch.ledger, 'build_ledger', return_value=self.reference))
        singles = {'configurator_impl', 'USDC_impl'}
        self.creation_result = {**batch.ledger.ANCHOR, 'targets': [
            {**verifier_row(row, 'independently_derived_full_runtime_match'), 'scope': scope}
            for scope, rows in (('borrowed13', self.entries.values()), ('pool_library', self.libraries))
            for row in rows if row['status'] == 'current_full_byte_evidence' and row['name'] not in singles
        ]}
        self.creation_verify = self.context.enter_context(
            patch.object(batch.creation, 'verify', return_value=self.creation_result))
        self.configurator_verify = self.context.enter_context(patch.object(
            batch.configurator, 'verify', return_value=self.single_result('configurator_impl')))
        self.usdc_verify = self.context.enter_context(patch.object(
            batch.usdc, 'verify', return_value=self.single_result('USDC_impl')))
        self.load_historical = self.context.enter_context(
            patch.object(batch.historical, 'load_inputs', side_effect=self.historical_input))
        self.replay_historical = self.context.enter_context(
            patch.object(batch.historical.rt.build, 'replay_bundle', return_value={'compiler': 'output'}))
        self.compare_historical = self.context.enter_context(patch.object(batch.historical, 'compare_output'))
        self.preflight = self.context.enter_context(patch.object(batch.deps, 'preflight'))
        self.get_rpc = self.context.enter_context(patch.object(batch.deps, 'rpc', side_effect=self.rpc))
        self.context.enter_context(patch.dict(os.environ, {'SENTINEL_RPC_URL': RPC_URL}))

    def single_result(self, name):
        entry = self.entries[name]
        row = verifier_row(entry, 'creation_derived_full_runtime_match')
        return {
            **batch.ledger.ANCHOR, **row, 'target': {'target': name, 'address': row['address']},
            'compiled_output_sha256': entry['provenance']['compiled_output_sha256'],
            'compiled_output_hash_encoding': entry['provenance']['compiled_output_hash_encoding'],
        }

    def historical_input(self, folder, name):
        return runtime(name), {'target': name}, {'provenance': 'historical'}

    def rpc(self, url, method, params):
        self.assertEqual(url, RPC_URL)
        self.assertEqual(method, 'eth_getCode')
        self.assertEqual(params[1], hex(batch.deps.BLOCK))
        return '0x' + self.addresses[params[0].lower()].hex().upper()

    def invoke(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            status = batch.main(args)
        self.assertNotIn('private-credential', out.getvalue() + err.getvalue())
        return status, out.getvalue(), err.getvalue()

    def assert_fails_closed(self, *args):
        status, out, err = self.invoke(*args)
        self.assertEqual(status, 1)
        self.assertEqual(out, '')
        self.assertIn('runtime batch verification failed', err)
        return err

    def test_offline_replays_each_available_target_and_keeps_holds(self):
        status, out, _ = self.invoke()
        self.assertEqual(status, 2)
        result = json.loads(out)
        self.assertEqual(result['schema_version'], 1)
        self.assertEqual(result['block_hash'], batch.deps.BLOCK_HASH)
        self.assertEqual(result['status'], 'hold')
        self.assertFalse(result['live_requested'])
        self.assertEqual(result['summary'], {
            'target_count': 25, 'offline_matched': 18, 'offline_hold': 7, 'live_checked': 0,
            'pool_library_count': 7, 'pool_libraries_matched': 7, 'live_pool_libraries_checked': 0,
        })
        self.assertEqual({row['name'] for row in result['targets']}, set(self.entries))
        hold = next(row for row in result['targets'] if row['name'] == 'WETH')
        self.assertEqual(hold['offline']['status'], 'hold')
        self.assertIn('ISSUE_55', ''.join(hold['offline']['input_refs']))
        self.assertEqual(hold['live'], {'status': 'not_requested'})
        self.creation_verify.assert_called_once_with(ROOT / 'forks/creation-inputs')
        self.configurator_verify.assert_called_once_with(ROOT / 'forks/configurator-inputs')
        self.usdc_verify.assert_called_once_with(ROOT / 'forks/usdc-inputs')
        self.compare_historical.assert_has_calls([
            call(runtime(name), {'target': name}, {'provenance': 'historical'}, {'compiler': 'output'})
            for name in sorted(batch.historical.TARGETS)
        ])
        self.assertEqual(self.compare_historical.call_count, 3)
        self.preflight.assert_not_called()
        self.get_rpc.assert_not_called()

    def test_live_records_only_snapshot_matches_for_holds(self):
        status, out, _ = self.invoke('--live')
        self.assertEqual(status, 2)
        result = json.loads(out)
        self.assertTrue(result['live_requested'])
        self.assertEqual(result['summary']['live_checked'], 25)
        self.assertEqual(result['summary']['live_pool_libraries_checked'], 7)
        self.assertEqual(result['summary']['offline_hold'], 7)
        self.assertEqual(self.preflight.call_args_list, [call(RPC_URL), call(RPC_URL)])
        self.assertCountEqual([c.args[2][0].lower() for c in self.get_rpc.call_args_list], self.addresses)
        for row in result['targets'] + result['pool_libraries']:
            name = row['name']
            bytecode = runtime(name)
            held = row['offline']['status'] == 'hold'
            self.assertEqual(row['live']['status'], 'snapshot_match' if held else 'match', name)
            self.assertEqual(row['live']['runtime_sha256'], sha(bytecode.hex().encode() if held else bytecode))
            self.assertEqual(row['live']['hash_encoding'], batch.ledger.HEX_TEXT if held else 'raw bytes')

    def test_rpc_env_activates_live_mode_and_uses_existing_loader(self):
        with patch.object(batch.deps, 'parse_env_file', return_value=RPC_URL) as loader:
            status, out, _ = self.invoke('--rpc-env', 'test-rpc.env')
        self.assertEqual(status, 2)
        self.assertTrue(json.loads(out)['live_requested'])
        loader.assert_called_once_with(Path('test-rpc.env'), 'SENTINEL_RPC_URL')

    def test_missing_or_invalid_rpc_configuration_fails_closed(self):
        for input_url in ('', 'http://example.test/private-credential'):
            with self.subTest(input_url=input_url), patch.dict(os.environ, {'SENTINEL_RPC_URL': input_url}):
                self.assertIn('RPC configuration: missing or invalid HTTPS endpoint', self.assert_fails_closed('--live'))
        self.preflight.assert_not_called()
        self.get_rpc.assert_not_called()

    def test_invalid_responses_and_wrong_full_digest_fail_without_report(self):
        for value in ('0x34 56', '0x123', '00', None):
            with self.subTest(value=value), patch.object(batch.deps, 'rpc', return_value=value):
                self.assertIn('runtime code response: invalid bytecode', self.assert_fails_closed('--live'))
        for value in ('0x', '0x' + '00' * 32):
            with self.subTest(value=value), patch.object(batch.deps, 'rpc', return_value=value):
                self.assertIn('runtime comparison: deployed bytecode differs', self.assert_fails_closed('--live'))

    def test_live_rejects_wrong_replayed_runtime_digest(self):
        address = self.entries['USDC_impl']['address'].lower()
        self.addresses[address] = bytes(len(self.addresses[address]))
        self.assert_fails_closed('--live')
        self.assertIn(address, [call.args[2][0].lower() for call in self.get_rpc.call_args_list])

    def test_bad_anchor_before_or_after_read_fails_without_report(self):
        self.preflight.side_effect = batch.deps.Failure('private-credential')
        self.assertIn('live preflight: verification failed', self.assert_fails_closed('--live'))
        self.get_rpc.assert_not_called()
        self.preflight.side_effect = [None, batch.deps.Failure('private-credential')]
        self.assertIn('live postflight: verification failed', self.assert_fails_closed('--live'))
        self.assertEqual(self.get_rpc.call_count, 32)

    def test_rpc_failure_diagnostics_omit_remote_text(self):
        for error in (batch.deps.Failure('private-credential'), RecursionError('private-credential')):
            with self.subTest(error=type(error).__name__):
                self.get_rpc.side_effect = error
                self.assertIn('runtime code request: verification failed', self.assert_fails_closed('--live'))

    def test_live_diagnostics_expose_only_fixed_rpc_categories(self):
        error = batch.deps.RpcFailure('private-credential', batch.deps.RpcDiagnostic.RATE_LIMIT)
        self.preflight.side_effect = error
        self.assertIn('live preflight: HTTP rate limit', self.assert_fails_closed('--live'))
        self.preflight.side_effect = None
        self.get_rpc.side_effect = error
        self.assertIn('runtime code request: HTTP rate limit', self.assert_fails_closed('--live'))

    def test_rejects_missing_duplicate_and_mislabeled_replay_results(self):
        original = self.creation_result
        first, *remaining = original['targets']
        for targets in (
            remaining,
            [*original['targets'], first],
            [{**first, 'scope': 'unknown'}, *remaining],
            [{**first, 'status': 'partial'}, *remaining],
            [{**first, 'comparison_runtime_sha256': '0' * 64}, *remaining],
            [{**first, 'expected_runtime_sha256': '0' * 64, 'comparison_runtime_sha256': '0' * 64}, *remaining],
            [{**first, 'address': '0x' + '12' * 20}, *remaining],
            [{**first, 'runtime_bytes': True}, *remaining],
            [{**first, 'hash_encoding': batch.ledger.HEX_TEXT}, *remaining],
        ):
            with self.subTest(first=targets[0]), patch.object(
                    batch.creation, 'verify', return_value={**original, 'targets': targets}):
                self.assert_fails_closed()
        with patch.object(batch.creation, 'verify', return_value={**original, 'chain_id': True}):
            self.assert_fails_closed()
        self.get_rpc.assert_not_called()

    def test_rejects_report_misidentification_and_historical_hash_mismatch(self):
        usdc_report = self.usdc_verify.return_value
        self.usdc_verify.return_value = {
            **usdc_report, 'target': {'target': 'configurator_impl', 'address': self.entries['configurator_impl']['address']},
        }
        self.assert_fails_closed()
        self.usdc_verify.return_value = usdc_report
        self.load_historical.side_effect = lambda folder, name: (bytes(len(runtime(name))), {}, {})
        self.assert_fails_closed()

    def test_linked_verifiers_must_prove_pinned_compiler_output(self):
        for name, verifier in (('configurator', self.configurator_verify), ('USDC', self.usdc_verify)):
            original = verifier.return_value
            for field, value in (('compiled_output_sha256', '0' * 64),
                                 ('compiled_output_hash_encoding', 'raw bytes')):
                with self.subTest(name=name, field=field):
                    verifier.return_value = {**original, field: value}
                    try:
                        self.assert_fails_closed()
                    finally:
                        verifier.return_value = original

    def test_cast_keccak_receives_only_noncredential_environment(self):
        digest = '0x' + '22' * 32
        with patch.object(batch.deps, '_keccak', None), \
                patch.object(batch.deps.shutil, 'which', return_value='/fake/cast'), \
                patch.object(batch.deps.subprocess, 'check_output', return_value=digest + '\n') as run:
            self.assertEqual(batch.deps.keccak_hex(b'sample'), digest)
        run.assert_called_once_with(
            ['/fake/cast', 'keccak', '0x73616d706c65'], text=True,
            env={'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'LANG': 'C.UTF-8'})

    def test_compiler_errors_from_distinct_verifiers_are_sanitized(self):
        for owner, mocked in (
            (batch.creation.c, self.creation_verify), (batch.configurator.c, self.configurator_verify),
            (batch.usdc.c, self.usdc_verify), (batch.historical, self.load_historical),
            (batch.historical.rt.deps, self.load_historical),
        ):
            with self.subTest(owner=owner.__name__):
                original = mocked.side_effect
                mocked.side_effect = owner.Failure('private-credential')
                try:
                    self.assertIn('offline replay: incomplete or inconsistent evidence', self.assert_fails_closed())
                finally:
                    mocked.side_effect = original


class RuntimeBatchCLITests(unittest.TestCase):
    def launch(self, root, *args):
        return subprocess.run([sys.executable, '-B', str(root / 'scripts/verify-runtime-batch.py'), *args],
                              capture_output=True, text=True, cwd=root, timeout=15)

    def assert_redacted_failure(self, result):
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertIn('runtime batch verification failed', result.stderr)
        self.assertNotIn('private-credential', result.stderr)
        self.assertNotIn('Traceback', result.stderr)

    def test_usage_is_redacted_and_status_two_is_reserved_for_hold(self):
        for args in (('--rpc-env',), ('--live', RPC_URL)):
            with self.subTest(args=args):
                self.assert_redacted_failure(self.launch(ROOT, *args))
        help_text = self.launch(ROOT, '--help')
        self.assertEqual(help_text.returncode, 0)
        self.assertIn('--rpc-env', help_text.stdout)
        self.assertEqual(help_text.stderr, '')

    @unittest.skipUnless(shutil.which('bash'), 'The GitHub Actions selector uses Bash')
    def test_ci_live_mode_only_on_manual_dispatch_to_exact_main(self):
        workflow = (ROOT / '.github/workflows/ci.yml').read_text()
        step = workflow.split('      - name: Select runtime verification mode\n', 1)[1]
        block = step.split('      - name: Run fixed-block runtime verification\n', 1)[0]
        selector = dedent(block.split('        run: |\n', 1)[1])
        cases = (
            ('workflow_dispatch', 'refs/heads/main', 'true'),
            ('workflow_dispatch', 'refs/heads/Main', 'false'),
            ('workflow_dispatch', 'refs/tags/main', 'false'),
            ('push', 'refs/heads/main', 'false'),
            ('pull_request', 'refs/pull/99/merge', 'false'),
        )
        with TemporaryDirectory() as folder:
            output = Path(folder) / 'output'
            for event, ref, expected in cases:
                with self.subTest(event=event, ref=ref):
                    output.write_text('')
                    env = {**os.environ, 'GITHUB_EVENT_NAME': event, 'GITHUB_REF': ref, 'GITHUB_OUTPUT': str(output)}
                    subprocess.run(['bash', '-e', '-c', selector], env=env, check=True, timeout=10)
                    self.assertEqual(output.read_text(), f'live={expected}\n')

    def test_missing_or_malformed_compiler_pins_fail_without_traceback(self):
        with TemporaryDirectory(prefix='runtime-batch-private-credential-') as folder:
            sandbox = Path(folder)
            shutil.copytree(ROOT / 'scripts', sandbox / 'scripts', ignore=shutil.ignore_patterns('__pycache__'))
            pins = sandbox / 'scripts/runtime-compiler-pins.json'
            pins.unlink()
            self.assert_redacted_failure(self.launch(sandbox))
            pins.write_text('{private-credential')
            self.assert_redacted_failure(self.launch(sandbox))
            depth = sys.getrecursionlimit() + 100
            pins.write_text('[' * depth + ']' * depth)
            self.assert_redacted_failure(self.launch(sandbox))


if __name__ == '__main__':
    unittest.main()
