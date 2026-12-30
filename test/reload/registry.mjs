import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

// Read-only loopback registry. Serve the exact release tarball, then a synthetic next
// version with changed helpers. No external registry, npm credentials or publication.
export async function registry(t, cwd, archive) {
  const versions = {};
  const tarballs = new Map();
  let latest;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/bitter-pi') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ name: 'bitter-pi', 'dist-tags': { latest }, versions }));
    } else if (req.method === 'GET' && tarballs.has(req.url)) res.end(tarballs.get(req.url));
    else res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const dir = join(cwd, 'package');
  execFileSync('tar', ['xzf', archive], { cwd });
  const manifest = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(manifest));
  function add(data) {
    latest = pkg.version;
    const path = `bitter-pi/-/bitter-pi-${latest}.tgz`;
    const integrity = 'sha512-' + createHash('sha512').update(data).digest('base64');
    versions[latest] = { ...pkg, dist: { tarball: url + path, integrity } };
    tarballs.set('/' + path, data);
  }
  add(readFileSync(archive));
  return {
    url, version: pkg.version,
    update(changes) {
      pkg.version = `${parseInt(pkg.version) + 1}.0.0`;
      writeFileSync(manifest, JSON.stringify(pkg));
      for (const [file, text] of changes) writeFileSync(join(dir, file), text);
      add(execFileSync('tar', ['czf', '-', 'package'], { cwd, maxBuffer: 8 * 1024 * 1024 }));
      return pkg.version;
    },
  };
}
