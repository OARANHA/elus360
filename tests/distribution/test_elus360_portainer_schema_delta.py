"""Offline release delta tests: temporary git repository, no network/DB."""
import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("delta", ROOT / "scripts/elus360-schema-delta.py")
delta = importlib.util.module_from_spec(spec)
spec.loader.exec_module(delta)


class DeltaTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.addCleanup(patch.stopall)
        patch.object(delta, "ROOT", self.root).start()
        self.git("init", "-q")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "user.name", "Fixture")
        self.write("supabase/baseline.sql", "select 1;\n")
        self.old = "supabase/migrations/20260101000000_0010_initial.sql"
        self.write(self.old, "select 1;\n")
        self.commit("v1.160.0")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, stderr=subprocess.DEVNULL)

    def write(self, path, content):
        p = self.root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")

    def commit(self, tag):
        self.git("add", ".")
        self.git("commit", "-qm", tag)
        self.git("tag", tag)

    def candidate(self):
        return delta.plan("v1.160.0", "v1.161.0")

    def test_code_only_release_skips_all_sql(self):
        self.write("README.md", "new release")
        self.commit("v1.161.0")
        self.assertEqual(self.candidate()["migrations"], [])

    def test_only_new_migrations_in_timestamp_order(self):
        a = "supabase/migrations/20260102000000_0012_first.sql"
        b = "supabase/migrations/20260103000000_0011_second.sql"
        self.write(b, "select 3;\n")
        self.write(a, "select 2;\n")
        self.write("supabase/baseline.sql", "select 1; select 2; select 3;\n")
        self.commit("v1.161.0")
        self.assertEqual([x["path"] for x in self.candidate()["migrations"]], [a, b])
        self.write(a, "modified")
        with self.assertRaisesRegex(ValueError, "diverge"):
            self.candidate()

    def test_baseline_only_fails_closed(self):
        self.write("supabase/baseline.sql", "select 2;\n")
        self.commit("v1.161.0")
        with self.assertRaisesRegex(ValueError, "baseline"):
            self.candidate()

    def test_existing_migration_change_fails_closed(self):
        self.write(self.old, "select 2;\n")
        self.commit("v1.161.0")
        with self.assertRaisesRegex(ValueError, "nao incremental"):
            self.candidate()

    def test_missing_baseline_change_fails_closed(self):
        self.write("supabase/migrations/20260102000000_0011_new.sql", "select 2;\n")
        self.commit("v1.161.0")
        with self.assertRaisesRegex(ValueError, "baseline"):
            self.candidate()

    def test_wrong_approved_hash_returns_no_go(self):
        self.write("README.md", "new")
        self.commit("v1.161.0")
        with patch("sys.argv", ["delta", "--source", "v1.160.0", "--target", "v1.161.0",
                                "--approved-sha256", "0" * 64, "--paths"]):
            self.assertEqual(delta.main(), 3)

    def test_protected_gate_and_no_baseline_replay_in_schema_only(self):
        gate = (ROOT / ".github/workflows/elus360-portainer-schema-gate.yml").read_text()
        self.assertIn("environment: elus360-production", gate.split("production-preflight:", 1)[1])
        script = (ROOT / "scripts/elus360-portainer-upgrade.sh").read_text()
        hosted = script.split("# Hosted production:", 1)[1].split("# Legacy outside", 1)[0]
        self.assertNotIn("reaplicar_baseline", hosted)
        self.assertIn("--single-transaction", hosted)
        self.assertIn("ON_ERROR_STOP=1", hosted)
        self.assertIn("--approved-sha256", hosted)
        self.assertIn("exit 0", hosted)
