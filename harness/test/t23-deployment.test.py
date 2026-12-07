"""Small offline checks for the artifact actually sent to the other host."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tarfile
import unittest
from unittest.mock import patch
import uuid

PROJECT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("t23_runner", PROJECT / "harness/scripts/verify-t23.py")
runner = importlib.util.module_from_spec(spec)
previous_bytecode = sys.dont_write_bytecode
try:
    sys.dont_write_bytecode = True
    spec.loader.exec_module(runner)
finally:
    sys.dont_write_bytecode = previous_bytecode


class DeploymentTests(unittest.TestCase):
    def test_uploaded_archive_must_match_local_manifest(self):
        output = PROJECT / ".artifacts" / ("t23-deployment-" + uuid.uuid4().hex)
        bundle = output / "bundle"
        bundle.mkdir(parents=True)
        (bundle / "worker.js").write_bytes(b"current")
        sources = {"worker.ts": "source-digest"}
        (output / "deployment.json").write_text(json.dumps({
            "sources": sources, "files": {"worker.js": hashlib.sha256(b"current").hexdigest()},
        }), encoding="utf-8")

        def archive(entries):
            with tarfile.open(output / "deployment.tar.gz", "w:gz") as packed:
                for name, content in entries:
                    info = tarfile.TarInfo(name); info.size = len(content)
                    packed.addfile(info, io.BytesIO(content))

        with patch.object(runner, "sources", return_value=sources):
            archive([("bundle/worker.js", b"current")])
            self.assertEqual(len(runner.verify_bundle(bundle)), 64)
            archive([("bundle/worker.js", b"stale")])
            with self.assertRaisesRegex(RuntimeError, "archive does not match"):
                runner.verify_bundle(bundle)
            archive([("bundle/worker.js", b"current"), ("bundle/worker.js", b"current")])
            with self.assertRaisesRegex(RuntimeError, "Invalid deployment archive entry"):
                runner.verify_bundle(bundle)
            archive([("bundle/worker.js", b"current")])
        with patch.object(runner, "sources", return_value={}):
            with self.assertRaisesRegex(RuntimeError, "source changed"):
                runner.verify_bundle(bundle)


if __name__ == "__main__":
    unittest.main()
