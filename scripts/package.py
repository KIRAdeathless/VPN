"""Export reviewed project sources, excluding credentials, symlinks and runtime data."""
import argparse
import hashlib
from pathlib import Path
import re
from zipfile import ZipFile, ZIP_DEFLATED

TOP = {'README.md', 'DEPLOYMENT.md', 'SBP.md', 'STATUS.json', 'Dockerfile', 'compose.yaml',
       '.dockerignore', '.gitignore', '.env.example', 'index.html', 'package.json',
       'package-lock.json', 'tsconfig.app.json', 'tsconfig.server.json', 'vite.config.ts'}
SUFFIXES = {'web': {'.ts', '.tsx', '.css', '.svg'}, 'server': {'.ts'}, 'test': {'.ts'},
            'scripts': {'.ts', '.mjs', '.py'}, 'deploy': {'.conf', '.md'},
            '.github': {'.yml'}, '.openai': {'.json'}}
FORBIDDEN = {'node_modules', '.git', 'data', 'dist', 'out', 'secrets', 'backups', '__pycache__'}
SECRETS = [re.compile(rb'-----BEGIN (?:[A-Z ]* )?PRIVATE KEY-----'),
           re.compile(rb'\b[0-9]{6,12}:[A-Za-z0-9_-]{30,}\b'),
           re.compile(rb'(?m)^[ \t]*(?:BOT_TOKEN|REMNAWAVE_TOKEN|APP_SECRET|YOOKASSA_SECRET_KEY|YOOKASSA_WEBHOOK_SECRET)[ \t]*=[ \t]*[\'"]?[A-Za-z0-9][^\r\n]{12,}')]


def sources(root):
    for file in sorted(root.rglob('*')):
        path = file.relative_to(root)
        if any(part in FORBIDDEN for part in path.parts) or file.is_symlink() or not file.is_file():
            continue
        if any(parent.is_symlink() for parent in file.parents if parent != root.parent):
            continue
        allowed = file.name in TOP if len(path.parts) == 1 else file.suffix in SUFFIXES.get(path.parts[0], set())
        if not allowed:
            continue
        data = file.read_bytes()
        if any(pattern.search(data) for pattern in SECRETS):
            raise ValueError(f'Potential secret in {path}; export stopped')
        yield path, data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    files = list(sources(root))
    target = Path(args.output).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix('.zip.tmp')
    try:
        with ZipFile(temporary, 'w', ZIP_DEFLATED) as archive:
            for path, data in files:
                archive.writestr('nova-vpn/' + path.as_posix(), data)
        with ZipFile(temporary) as archive:
            assert archive.testzip() is None
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    target.with_suffix('.sha256').write_text(hashlib.sha256(target.read_bytes()).hexdigest() + '  ' + target.name + '\n')
    print(f'{target} ({len(files)} source files)')


if __name__ == '__main__':
    main()
