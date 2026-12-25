"""Exercise the CI gate without launching Pi or building large sessions."""
import io, unittest
from contextlib import redirect_stderr
from terminal import gate


def launch(ms):
    paint = {op: {'median': 1} for op in ('type', 'edit', 'scroll', 'resize')}
    return dict(startupMs=ms, cpuMs=500, peakMiB=150, count=0, replyMs=15, changeMs=20,
                paintMs={'initial': paint, 'after': paint})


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
