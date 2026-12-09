"""Manual release must build with the heap already proven by distribution CI."""
import os
import re
import subprocess
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / '.github/workflows'


class ManualReleaseBuild(unittest.TestCase):
    def test_release_build_uses_smoke_heap_for_all_four_images(self):
        smoke = (WORKFLOWS / 'build-elus360.yml').read_text()
        release = (WORKFLOWS / 'elus360-release-manual.yml').read_text()
        heap = re.findall(r'^\s+NODE_HEAP_MB=(\d+)\s*$', smoke, re.M)
        self.assertEqual(len(heap), 1)
        self.assertGreaterEqual(int(heap[0]), 6144)
        step = release.split('      - name: Build e push das quatro imagens, exclusivamente linux/amd64\n', 1)[1]
        body = textwrap.dedent(step.split('        run: |\n', 1)[1].split('\n      - name:', 1)[0])
        # Replace Docker entirely: exercise the real shell loop without a registry or daemon.
        result = subprocess.run(
            ['bash', '-c', 'docker() { printf "%s\\t" "$@"; printf "\\n"; }\n' + body],
            env={**os.environ, 'VERSION': '0.0.0', 'REVISION': 'fixture', 'IMG_NS': 'example.invalid/fixture'},
            text=True, capture_output=True, check=True, timeout=10,
        )
        calls = [line.rstrip('\t').split('\t') for line in result.stdout.splitlines()]
        self.assertEqual(len(calls), 4)
        for args, recipe in zip(calls, ['Dockerfile', 'Dockerfile.worker', 'Dockerfile.scheduler', 'Dockerfile.voice-agent']):
            self.assertEqual(args[:2], ['buildx', 'build'])
            self.assertEqual(args[args.index('--file') + 1], recipe)
            self.assertEqual(args[args.index('--platform') + 1], 'linux/amd64')
            self.assertEqual([args[i + 1] for i, arg in enumerate(args) if arg == '--build-arg' and args[i + 1].startswith('NODE_HEAP_MB=')], ['NODE_HEAP_MB=' + heap[0]])
            self.assertIn('--push', args)
