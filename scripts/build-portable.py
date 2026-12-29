"""Build a Windows x64 ZIP from an explicit file list. Requires Python 3.10+.

python scripts/build-portable.py --out <empty-directory> --node <node.exe> --license <LICENSE> --whale <whale-quota-directory>
Use the official Node v24.22.3 win-x64/node.exe and nodejs/node v24.22.3 LICENSE.
The build never downloads files, runs a package manager, or reads user configuration.
"""
import argparse
import hashlib
import json
import re
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
NODE = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
LICENSE = '5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace'
FILES = """
LICENSE ASSETS.md DIAGNOSTICS.md
托盘启动保温代理.vbs assets/tray.ico
desktop-metrics/metrics-core.js desktop-metrics/metrics-ui.js
scripts/desktop-patches.cjs scripts/desktop-recovery.cjs scripts/install-kimi-desktop-patches.cmd scripts/tray.ps1
src/desktop-metrics.js src/desktop-patches.js src/desktop-recovery.js src/diagnostics.js src/forecast.js
src/history-backfill.js src/index.js src/json-edit.js src/keepwarm.js src/kimi-ledger.js
src/main-cache.js src/persist.js src/proxy.js src/quota.js src/roi.js src/server.js
src/sessions-meta.js src/setup.js src/ui.html src/usage.js
""".split()
MEDIA = ['LICENSE', 'PROVENANCE.upstream.md', 'dist/whale-kimi-desktop.js', 'dist/whale-kimi-desktop.json']
NOTICE = """# 软件许可及第三方声明

月之暖面 Keep Mi Warm 代码采用 [MIT 许可证](LICENSE)。

Node.js v24.22.3 Windows x64 与所含依赖的完整许可见 runtime/LICENSE.txt。
二进制文件校验来源 https://nodejs.org/dist/v24.22.3/SHASUMS256.txt
许可来源 https://raw.githubusercontent.com/nodejs/node/v24.22.3/LICENSE
"""
WHALE_NOTICE = """
## 小鲸鱼（Whale Quota）

Kimi 桌面专版基于 [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget) 非官方改编。
代码和文档采用 [MIT 许可](whale-quota/LICENSE)，保留 Copyright (c) 2026 MeteorNOX。
挂件媒体不纳入 MIT，随挂件按现状提供。素材来源及适用范围见 [来源说明](whale-quota/PROVENANCE.upstream.md)。

保温代理的托盘图标来源见 [ASSETS.md](ASSETS.md)。
"""
SECRET = re.compile(rb'(?i)(?:[a-z]:[\\/]+(?:users|desktop)[\\/]|/(?:home|users)/[^/ ]+/|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:sk-|fc-)[a-z0-9_-]{24,}|(?:Bearer|Basic)\s+[a-z0-9._~+/=-]{24,}|(?:api_key|password|cookie|authorization)["\x27]?\s*[:=]\s*["\x27][^"\x27\r\n]{20,}["\x27])')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(base, name):
    f = base / name
    if not f.is_file() or f.resolve() != base.resolve() / name:
        raise ValueError(f'Missing or linked input: {name}')
    return f.read_bytes()


def collect(args):
    pkg = json.loads(read(ROOT, 'package.json'))
    if pkg['name'] != 'kimi-warmside' or pkg['license'] != 'MIT' or not re.fullmatch(r'\d+\.\d+\.\d+-rc\.\d+', pkg['version']):
        raise ValueError('Check release metadata')
    name = f"{pkg['name']}-{pkg['version']}-win-x64"
    items = {f: read(ROOT, f) for f in FILES}
    metadata = {k: pkg[k] for k in ('name', 'version', 'private', 'main', 'license')}
    items['package.json'] = (json.dumps(metadata, indent=2) + '\n').encode()
    items['README.md'] = read(ROOT, 'scripts/portable-readme.md')
    items['THIRD-PARTY.md'] = (NOTICE + WHALE_NOTICE).encode()
    for f in MEDIA:
        items['whale-quota/' + f] = read(args.whale, f)
    base = 'whale-quota/dist/whale-kimi-desktop'
    meta = json.loads(items[base + '.json'])
    whale_pkg = json.loads(read(args.whale, 'package.json'))
    widget = items[base + '.js']
    if (whale_pkg['name'] != 'whale-quota' or whale_pkg['license'] != 'MIT'
            or meta['target'] != 'kimi-desktop' or meta['file'] != 'whale-kimi-desktop.js'
            or meta['version'] != whale_pkg['version']
            or not re.fullmatch(r'\d+\.\d+\.\d+(?:[-+][\w.-]+)?', meta['version'])
            or not isinstance(meta['assets'], list) or not all(isinstance(f, str) for f in meta['assets'])
            or meta['bytes'] != len(widget) or meta['sha256'] != digest(widget)
            or widget.partition(b'\n')[0].rstrip(b'\r') != ('// whale-kimi-desktop v' + meta['version']).encode()):
        raise ValueError('Whale Desktop manifest mismatch')
    for f, data in items.items():
        if SECRET.search(data):
            raise ValueError(f'Check sensitive literals in {f}')
    node, license_text = args.node.read_bytes(), args.license.read_bytes()
    if digest(node) != NODE or digest(license_text) != LICENSE:
        raise ValueError('Node executable or license hash mismatch')
    items['runtime/node.exe'] = node
    items['runtime/LICENSE.txt'] = license_text
    items['SHA256SUMS.txt'] = ''.join(f'{digest(items[f])}  {f}\n' for f in sorted(items)).encode()
    return name, items


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('out', 'node', 'license', 'whale'):
        parser.add_argument('--' + key, type=Path, required=True)
    args = parser.parse_args()
    name, items = collect(args)
    args.out.mkdir(parents=True, exist_ok=True)
    dest = args.out / (name + '.zip')
    sums = args.out / (name.removesuffix('-win-x64') + '-SHA256SUMS.txt')
    for f in (dest, sums):
        if f.exists() or f.is_symlink():
            raise FileExistsError(f)
    with tempfile.TemporaryDirectory(dir=args.out) as tmp:
        archive = Path(tmp) / dest.name
        with ZipFile(archive, 'x') as z:
            for key in sorted(items):
                entry = ZipInfo(f'{name}/{key}', (2026, 1, 1, 0, 0, 0))
                entry.create_system = 0
                entry.external_attr = 32
                z.writestr(entry, items[key], compress_type=ZIP_DEFLATED, compresslevel=6)
        with ZipFile(archive) as z:
            if z.testzip() or any(z.read(name + '/' + k) != v for k, v in items.items()):
                raise ValueError('Archive read-back failed')
        sha = digest(archive.read_bytes())
        check = Path(tmp) / sums.name
        check.write_bytes(f'{sha}  {dest.name}\n'.encode())
        archive.rename(dest)
        check.rename(sums)
    print(sha, dest.name, dest.stat().st_size, len(items))


if __name__ == '__main__':
    main()
