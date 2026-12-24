import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtmlPath = path.join(__dirname, 'index.html');
const port = Number(process.env.PORT) || 3000;
const host = '0.0.0.0';

const server = http.createServer((req, res) => {
    const rawUrl = String(req.url || '/');
    const pathname = rawUrl.split('?')[0] || '/';

    if (pathname === '/health' || pathname === '/healthz') {
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true, name: 'ST-Purifier' }));
        return;
    }

    if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
    }

    fs.readFile(indexHtmlPath, 'utf8', (err, html) => {
        if (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Preview page unavailable.');
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
        });
        res.end(html);
    });
});

server.listen(port, host, () => {
    console.log(`[ST-Purifier Preview] Static release page listening on http://${host}:${port}`);
});
