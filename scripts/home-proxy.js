// Home egress proxy — run this on a residential machine (e.g. your Mac), and
// tunnel it to the VPS with SSH. The VPS's scrapes then leave through your
// home IP, which passes the CF challenge that datacenter IPs get.
//
// Zero dependencies: node scripts/home-proxy.js
//
// SETUP (home machine):
//   1. node scripts/home-proxy.js          # listens on 127.0.0.1:8888
//   2. Keep a reverse tunnel to the VPS open:
//      ssh -N -R 3128:127.0.0.1:8888 ubuntu@<vps>
//      (autossh makes it self-healing; run it in a launchd plist / tmux)
//   3. VPS docker-compose.override.yml:
//        - SCRAPER_PROXY_URL=http://127.0.0.1:3128
//      (when the tunnel is down the app falls back to its other egress
//       layers automatically — scraping degrades, it doesn't die)
//
// Speaks HTTP CONNECT only (what https-proxy-agent issues), with a host
// allowlist so it is not an open proxy on your machine.

const http = require('http');
const net = require('net');

const PORT = process.env.PORT || 8888;
const ALLOWED_HOST_RE = /(?:^|\.)(?:lk21[a-z0-9.]*|nontondrama\.[a-z.]+|layanfilem\.my)$/i;

const server = http.createServer((req, res) => {
  res.writeHead(405).end('CONNECT only');
});

server.on('connect', (req, clientSocket, head) => {
  const [host, portStr] = String(req.url || '').split(':');
  const port = parseInt(portStr, 10) || 443;

  if (!ALLOWED_HOST_RE.test(host)) {
    clientSocket.write('HTTP/1.1 403 Host not allowed\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const upstream = net.connect(port, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  const teardown = () => { clientSocket.destroy(); upstream.destroy(); };
  upstream.on('error', teardown);
  clientSocket.on('error', teardown);
  upstream.setTimeout(30000, teardown);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`home-proxy (CONNECT) listening on 127.0.0.1:${PORT}`);
});
