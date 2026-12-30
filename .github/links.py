"""Check local Markdown links, screenshots and section references offline."""
import re
import subprocess
from functools import cache
from pathlib import Path


@cache
def prose(path):
    return re.sub(r'^```[^\n]*\n.*?^```[^\n]*', '', path.read_text(), flags=re.M | re.S)


@cache
def anchors(path):
    text = prose(path)
    ids = set(re.findall(r'<a .*?id="([^"]+)"', text))
    for heading in re.findall(r'^#+ (.+)$', text, flags=re.M):
        title = re.sub(r'\[([^]]+)\]\([^)]*\)', r'\1', heading)
        slug = re.sub(r'[^\w -]', '', title.lower()).replace(' ', '-')
        name, n = slug, 0
        while name in ids:
            n += 1
            name = f'{slug}-{n}'
        ids.add(name)
    return ids


errors = []
tracked = subprocess.check_output(['git', 'ls-files', '-z', '*.md'], text=True)
for path in map(Path, tracked.rstrip('\0').split('\0')):
    for link in re.findall(r'\]\(([^ )]+)|src="([^"]+)"', prose(path)):
        url = ''.join(link)
        dest, _, anchor = url.partition('#')
        local = re.match(r'https://(?:github.com/zenworr/bitter-pi/(?:blob|tree)|raw.githubusercontent.com/zenworr/bitter-pi)/main/(.*)', dest)
        if local:
            target = Path(local[1])
        elif '://' in dest or dest.startswith(('mailto:', 'data:')):
            continue
        else:
            target = path.parent / dest if dest else path
        if not target.exists() or (anchor and target.suffix == '.md' and anchor not in anchors(target)):
            errors.append(f'{path} → {url}')
if errors:
    raise SystemExit('\n'.join(errors))
