"""Exercise the CI gate without launching Pi or building large sessions."""
import io, json, unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch
from terminal import ROOT, gate, main


def launch(ms):
    paint = {op: {'median': 1} for op in ('type', 'edit', 'scroll', 'resize')}
    return dict(startupMs=ms, cpuMs=500, peakMiB=150, count=0, replyMs=15, changeMs=20,
                paintMs={'initial': paint, 'after': paint})


class TerminalCLI(unittest.TestCase):
    def compare(self, *args):
        def sample(home, scale, label, package, heap, *, fresh):
            return dict(launch(500), fixture={}, scale=scale, profile=label, fresh=fresh, heap=heap)

        with (patch('sys.argv', ['terminal.py', 'compare', '--heap-mib', '8192', *args]),
              patch('terminal.shutil.disk_usage') as disk, patch('terminal.pack', return_value=ROOT),
              patch('terminal.subprocess.check_output', return_value='node'),
              patch('terminal.Path.read_text', return_value='{"version":"test"}'),
              patch('terminal.run', sample), redirect_stdout(io.StringIO()) as rows,
              redirect_stderr(io.StringIO()) as log):
            disk.return_value.free = 20*1024**3
            main()
        return [json.loads(line) for line in rows.getvalue().splitlines()], log.getvalue()

    def test_selected_sizes_reproduce_full_checked_comparison(self):
        combined, logs = [], []
        for size in ('normal', 'big', 'huge'):
            with self.subTest(size=size):
                rows, log = self.compare('--check', '--size', size)
                self.assertIn(f'{size} startup:', log)
                self.assertEqual({(r['scale'], r['heap']) for r in rows}, {(size, 8192)})
                cold = [] if size == 'huge' else [1, 1, 2, 2]
                self.assertEqual([r['coldRun'] for r in rows if r['fresh']], cold)
                self.assertEqual([r['run'] for r in rows if not r['fresh']], [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6])
                order = ['stock', 'bitter', 'bitter', 'stock']
                self.assertEqual([r['profile'] for r in rows], order * (4 if cold else 3))
                combined.extend(rows)
                logs.append(log)
        self.assertEqual(self.compare('--check'), (combined, ''.join(logs)))

    def test_unchecked_size_skips_extra_cold_pairs(self):
        rows, log = self.compare('--size', 'normal')
        self.assertEqual(len(rows), 12)
        self.assertFalse(any(row['fresh'] for row in rows))
        self.assertEqual(log, '')

    def test_invalid_size_arguments(self):
        for workload, size, message in [('smoke', 'normal', '--size needs compare'),
                                        ('stress', 'huge', '--size needs compare'),
                                        ('compare', 'small', 'invalid choice')]:
            with (self.subTest(workload=workload), patch('sys.argv', ['terminal.py', workload, '--size', size]),
                  redirect_stderr(io.StringIO()) as log, self.assertRaises(SystemExit) as error):
                main()
            self.assertEqual(error.exception.code, 2)
            self.assertIn(message, log.getvalue())


class TerminalBudget(unittest.TestCase):
    def check(self, added, *, scale='normal', stock=(500, 500, 500), warm=500, peak=150):
        runs, cold = {}, {}
        for profile in ('stock', 'bitter'):
            samples = [launch(ms + (delta if profile == 'bitter' else 0))
                       for ms, delta in zip(stock, added)]
            runs[profile] = samples[-1:] + [launch(warm if profile == 'bitter' else 500) for _ in range(5)]
            cold[profile] = samples[:-1]
        cold['bitter'][-1]['peakMiB'] = peak
        with redirect_stderr(io.StringIO()) as log:
            gate(scale, runs, cold)
        return log.getvalue()

    def test_isolated_spike_is_reported(self):
        log = self.check([900, 1000, 2000])
        self.assertIn('added 2000.00, over target', log)
        self.assertIn('median added 1000.00', log)
        self.assertNotIn('::warning::', log)

    def test_near_target_warns(self):
        self.assertIn('::warning::', self.check([1059]*3, scale='big'))
        self.assertIn('::warning::', self.check([1059, 1100, 1101], stock=(500, 948.01, 500)))
        with self.assertRaisesRegex(SystemExit, 'startup'):
            self.check([1059, 1100.01, 1101])

    def test_sustained_regression_fails_on_paired_differences(self):
        # Difference of medians would be just 901 ms (1601 - 700).
        for scale in ('normal', 'big'):
            with self.subTest(scale=scale), self.assertRaisesRegex(SystemExit, 'startup'):
                self.check([1101, 500, 1200], scale=scale, stock=(500, 700, 900))

    def test_incomplete_or_invalid_pairs_cannot_pass(self):
        with self.assertRaises(AssertionError):
            self.check([900, 900])
        for invalid in (0, float('nan'), 35001):
            with self.subTest(ms=invalid), self.assertRaisesRegex(SystemExit, 'ceiling'):
                self.check([900, 900, 0], stock=(500, 500, invalid))
        with self.assertRaisesRegex(SystemExit, 'ceiling'):
            self.check([900, 900, 35000])

    def test_reopen_and_peak_still_fail(self):
        with self.assertRaisesRegex(SystemExit, 'repeat'):
            self.check([900]*3, warm=751)
        with self.assertRaisesRegex(SystemExit, 'peakMiB'):
            self.check([900]*3, peak=361)


if __name__ == '__main__':
    unittest.main()
