"""Offline packaging regression checks. Run with python -B tests/test_portable.py."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

spec = importlib.util.spec_from_file_location('portable', Path(__file__).resolve().parents[1] / 'scripts/build-portable.py')
portable = importlib.util.module_from_spec(spec)
spec.loader.exec_module(portable)


class PortableTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.whale = root / 'whale'
        dist = self.whale / 'dist'
        dist.mkdir(parents=True)
        (self.whale / 'package.json').write_text(json.dumps({
            'name': 'whale-quota', 'version': '1.0.0', 'license': 'MIT'}))
        for doc in ('LICENSE', 'PROVENANCE.upstream.md'):
            (self.whale / doc).write_bytes(doc.encode())
        self.widget = dist / 'whale-kimi-desktop.js'
        content = b'// whale-kimi-desktop v1.0.0\nvoid 0;\n'
        self.widget.write_bytes(content)
        self.widget.with_suffix('.json').write_text(json.dumps({
            'target': 'kimi-desktop', 'version': '1.0.0', 'file': self.widget.name,
            'bytes': len(content), 'sha256': portable.digest(content), 'assets': [],
        }))
        self.out = root / 'out'
        self.node = root / 'node.exe'
        license_file = root / 'license'
        self.node.write_bytes(b'test binary')
        license_file.write_bytes(b'test license')
        self.args = ['build-portable.py', '--out', str(self.out), '--node', str(self.node),
                     '--license', str(license_file), '--whale', str(self.whale)]
        p = patch.multiple(portable, NODE=portable.digest(b'test binary'), LICENSE=portable.digest(b'test license'))
        p.start()
        self.addCleanup(p.stop)

    def build(self):
        with patch.object(sys, 'argv', self.args):
            portable.main()

    def test_one_tray_entry_optional_widget_and_checksums(self):
        self.build()
        archive, = self.out.glob('*.zip')
        check, = self.out.glob('*-SHA256SUMS.txt')
        self.assertRegex(archive.name, r'^kimi-warmside-\d+\.\d+\.\d+-rc\.\d+-win-x64\.zip$')
        self.assertEqual(check.read_bytes(), f'{portable.digest(archive.read_bytes())}  {archive.name}\n'.encode())
        with ZipFile(archive) as z:
            files = {name.removeprefix(archive.stem + '/'): z.read(name) for name in z.namelist()}
            self.assertEqual(len(files), len(z.namelist()))
        manifest = files.pop('SHA256SUMS.txt')
        self.assertEqual(manifest, ''.join(f'{portable.digest(files[f])}  {f}\n' for f in sorted(files)).encode())
        self.assertEqual({f for f in files if '/' not in f and f.endswith(('.cmd', '.vbs', '.exe'))},
                         {'托盘启动保温代理.vbs'})
        self.assertTrue({'assets/tray.ico', 'scripts/tray.ps1', 'ASSETS.md', 'runtime/node.exe'} <= files.keys())
        self.assertTrue({'scripts/desktop-recovery.cjs', 'src/desktop-recovery.js'} <= files.keys())
        self.assertEqual({f for f in files if f.startswith('whale-quota/')},
                         {'whale-quota/' + f for f in portable.MEDIA})
        self.assertEqual(json.loads(files['package.json'])['name'], 'kimi-warmside')
        for text in ('托盘启动保温代理.vbs', '月之暖面 Keep Mi Warm', 'Kimi Code 缓存保温与额度助手', 'More Cache, Less Cash.'):
            self.assertIn(text, files['README.md'].decode())
        self.assertEqual(files['LICENSE'], (portable.ROOT / 'LICENSE').read_bytes())
        self.assertEqual(files['runtime/LICENSE.txt'], b'test license')
        self.assertEqual(files['whale-quota/LICENSE'], (self.whale / 'LICENSE').read_bytes())
        self.assertIn('](LICENSE)', files['README.md'].decode())
        notice = files['THIRD-PARTY.md'].decode()
        self.assertIn('](LICENSE)', notice)
        self.assertIn('MeteorNOX', notice)
        self.assertFalse(any(f.startswith(('data/', 'config.', 'tests/', '.')) for f in files))
        with self.assertRaises(FileExistsError):
            self.build()

    def test_corrupt_widget(self):
        self.widget.write_bytes(self.widget.read_bytes() + b'\n')
        with self.assertRaisesRegex(ValueError, 'manifest mismatch'):
            self.build()

    def test_missing_provenance(self):
        (self.whale / 'PROVENANCE.upstream.md').unlink()
        with self.assertRaisesRegex(ValueError, 'Missing or linked'):
            self.build()

    def test_bad_runtime(self):
        self.node.write_bytes(b'unexpected')
        with self.assertRaisesRegex(ValueError, 'license hash mismatch'):
            self.build()

    def test_private_path_in_doc(self):
        (self.whale / 'PROVENANCE.upstream.md').write_bytes(b'C:/Users/example/notes')
        with self.assertRaisesRegex(ValueError, 'sensitive literals'):
            self.build()


if __name__ == '__main__':
    unittest.main()
