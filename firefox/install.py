"""Install only Golden Gate's four files; keep exact backups and a guarded rollback."""
from pathlib import Path
from datetime import datetime, timezone
import argparse
import hashlib
import json
import os
import re
import tempfile

ROOT = Path(__file__).resolve().parents[1]
CHROME = None
RUNTIME = None
BEGIN = b'/* BEGIN GOLDEN_GATE_CONTROLS */'
END = b'/* END GOLDEN_GATE_CONTROLS */'


def digest(data):
    return hashlib.sha256(data).hexdigest() if data is not None else None


def read(path):
    return path.read_bytes() if path.exists() else None


def atomic(path, data):
    fd, name = tempfile.mkstemp(prefix='.golden-gate-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def block_bounds(css):
    if css.count(BEGIN) != css.count(END) or css.count(BEGIN) > 1:
        raise RuntimeError('CSS has ambiguous Golden Gate markers; no changes made.')
    if BEGIN not in css:
        return None
    start, end = css.index(BEGIN), css.index(END) + len(END)
    if end < start:
        raise RuntimeError('CSS markers are out of order.')
    return start, end


def targets():
    return [CHROME / 'userChrome.css', CHROME / 'golden-gate-controls.uc.js',
            RUNTIME / 'golden-gate.cfg', RUNTIME / 'defaults/pref/golden-gate-autoconfig.js']


def install(css_only=False):
    paths = targets()[:1] if css_only else targets()
    if not paths[0].is_file() or not (RUNTIME / 'firefox.exe').is_file():
        raise RuntimeError('Expected Firefox profile or runtime is missing.')
    for pref in ([] if css_only else (RUNTIME / 'defaults/pref').glob('*.js')):
        if pref != paths[3] and re.search(rb'general\.config\.filename', pref.read_bytes()):
            raise RuntimeError(f'An existing AutoConfig loader needs integration: {pref}')
    original = [read(p) for p in paths]
    css = original[0]
    styles = (ROOT / 'firefox/golden-gate-controls.css').read_bytes()
    styles += b'\n' + (ROOT / 'firefox/golden-gate-menus.css').read_bytes()
    block = BEGIN + b'\n' + styles + b'\n' + END
    bounds = block_bounds(css)
    styled = css[:bounds[0]] + block + css[bounds[1]:] if bounds else css + b'\n' + block + b'\n'
    cfg = (ROOT / 'firefox/golden-gate.cfg').read_text(encoding='utf-8')
    profile = str(CHROME.parent.resolve()).replace('\\', '/').lower()
    cfg = cfg.replace('__GOLDEN_GATE_PROFILE__', json.dumps(profile))
    desired = [styled, (ROOT / 'firefox/golden-gate-controls.uc.js').read_bytes(),
               cfg.encode('utf-8'), (ROOT / 'firefox/golden-gate-autoconfig.js').read_bytes()]
    if css_only:
        desired = desired[:1]
    for i in range(1, len(paths)):
        if original[i] is not None and original[i] != desired[i]:
            # Update our own previously installed bytes only. Preserve edits
            # that do not match a verified installation record.
            owned = False
            for record in (ROOT / '.firefox-backups').glob('*/manifest.json'):
                previous = json.loads(record.read_text())
                if previous.get('status') != 'installed':
                    continue
                owned |= any(item['path'] == str(paths[i]) and item['after'] == digest(original[i])
                             for item in previous['files'])
            if not owned:
                raise RuntimeError(f'Existing helper/config would be overwritten: {paths[i]}')
    if original == desired:
        print('Already installed; no files changed.')
        return
    backup = ROOT / '.firefox-backups' / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    backup.mkdir(parents=True)
    manifest = {'status': 'prepared', 'files': [], 'css_block_sha256': digest(block)}
    for i, (path, old, new) in enumerate(zip(paths, original, desired)):
        saved = backup / f'{i}-{path.name}.bak'
        if old is not None:
            saved.write_bytes(old)
        manifest['files'].append({'path': str(path), 'backup': str(saved),
                                  'before': digest(old), 'after': digest(new)})
    manifest_path = backup / 'manifest.json'
    manifest_path.write_text(json.dumps(manifest, indent=2))
    written = []
    try:
        for path, old, new in zip(paths, original, desired):
            if read(path) != old:
                raise RuntimeError(f'File changed during installation: {path}')
            atomic(path, new)
            written.append((path, old, new))
            if read(path) != new:
                raise RuntimeError(f'Write verification failed: {path}')
    except BaseException:
        for path, old, new in reversed(written):
            if read(path) == new:
                atomic(path, old) if old is not None else path.unlink()
        manifest['status'] = 'failed-and-rolled-back'
        manifest_path.write_text(json.dumps(manifest, indent=2))
        raise
    manifest['status'] = 'installed'
    manifest_path.write_text(json.dumps(manifest, indent=2))
    assert styled.startswith(css) if bounds is None else True
    print(f'Installed and verified {len(paths)} file(s). Original CSS preserved.')
    print('Backup manifest:', manifest_path)


def rollback(manifest_path):
    manifest_path = manifest_path.resolve()
    if ROOT / '.firefox-backups' not in manifest_path.parents:
        raise RuntimeError('Rollback requires a manifest from this workspace.')
    manifest = json.loads(manifest_path.read_text())
    if [Path(item['path']) for item in manifest['files']] != targets()[:len(manifest['files'])] or len(manifest['files']) not in (1, 4):
        raise RuntimeError('Manifest paths do not match the four authorized targets.')
    planned = []
    for i, item in enumerate(manifest['files']):
        path = Path(item['path'])
        current = read(path)
        old = read(Path(item['backup'])) if item['before'] else None
        if digest(old) != item['before']:
            raise RuntimeError('Backup checksum mismatch.')
        if digest(current) == item['before']:
            continue
        if digest(current) == item['after']:
            planned.append((path, current, old))
        elif i == 0 and current is not None and (bounds := block_bounds(current)):
            a, b = bounds
            if digest(current[a:b]) != manifest['css_block_sha256']:
                raise RuntimeError('Golden Gate CSS was edited; manual rollback required.')
            planned.append((path, current, current[:a] + current[b:]))
        else:
            raise RuntimeError(f'File edited since installation; preserving it: {path}')
    for path, current, old in planned:
        if read(path) != current:
            raise RuntimeError(f'File changed during rollback: {path}')
        atomic(path, old) if old is not None else path.unlink()
    print('Golden Gate removed; existing theme preserved. Restart Firefox.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--rollback', type=Path)
    parser.add_argument('--css-only', action='store_true')
    parser.add_argument('--chrome', required=True, type=Path, help='The target Firefox profile chrome folder')
    parser.add_argument('--firefox-dir', required=True, type=Path, help='Folder containing the Firefox executable')
    args = parser.parse_args()
    CHROME = args.chrome.resolve()
    RUNTIME = args.firefox_dir.resolve()
    rollback(args.rollback) if args.rollback else install(css_only=args.css_only)
