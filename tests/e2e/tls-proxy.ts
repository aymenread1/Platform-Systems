// FIX-10: an HTTPS front for the e2e server, as production has (RUNBOOK §4: TLS at the proxy).
// The session cookie is `__Host-sid; Secure` (FR-02); Chromium and Firefox store a Secure cookie
// from http://localhost, but WebKit (Safari's engine) does not, so the WebKit project signs in
// through https://localhost:<TLS_PORT> → http://127.0.0.1:<APP_PORT>. The certificate is a
// throwaway self-signed one for "localhost", made in memory at start (P-256, one day), never
// written to disk; the browser is told to accept it (ignoreHTTPSErrors in playwright.config.ts).
//   node tests/e2e/tls-proxy.ts <tlsPort> <appPort>
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { request } from 'node:http';
import { createServer } from 'node:https';

// --- minimal DER (X.690) for one self-signed X.509 v3 certificate ---
function der(tag: number, body: Buffer): Buffer {
  const n = body.length;
  const len =
    n < 0x80
      ? Buffer.from([n])
      : n < 0x100
        ? Buffer.from([0x81, n])
        : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
const seq = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts));
function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number) as number[];
  const bytes = [40 * (a as number) + (b as number)];
  for (const v of rest) {
    const chunk = [v & 0x7f];
    for (let x = v >> 7; x > 0; x >>= 7) chunk.unshift((x & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}
const utcTime = (d: Date) =>
  der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));
const name = (cn: string) => seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))));

/** A self-signed certificate for localhost and 127.0.0.1, with its private key (PEM). */
export function selfSigned(now = new Date()): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
  const altNames = seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])));
  const serial = randomBytes(8);
  serial[0] = (serial[0] as number) & 0x7f; // a positive INTEGER
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial),
    ecdsaSha256,
    name('localhost'),
    seq(utcTime(new Date(now.getTime() - 60_000)), utcTime(new Date(now.getTime() + 86_400_000))),
    name('localhost'),
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(seq(oid('2.5.29.17'), der(0x04, altNames)))),
  );
  const signature = sign('sha256', tbs, privateKey);
  const cert = seq(tbs, ecdsaSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const b64 = cert.toString('base64').replace(/.{64}/g, '$&\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${b64.trimEnd()}\n-----END CERTIFICATE-----\n`,
  };
}

/** Forwards every request as it came (headers, x-forwarded-for included) to the app over HTTP. */
export function startProxy(tlsPort: number, appPort: number) {
  const tls = selfSigned();
  const handler: Parameters<typeof createServer>[1] = (req, res) => {
    const up = request(
      { host: '127.0.0.1', port: appPort, path: req.url, method: req.method, headers: req.headers },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  };
  // localhost may resolve to either loopback address; nothing listens beyond loopback.
  return ['127.0.0.1', '::1'].map((host) => createServer(tls, handler).listen(tlsPort, host));
}

if (import.meta.main) {
  const [tlsPort, appPort] = process.argv.slice(2).map(Number);
  if (!tlsPort || !appPort) throw new Error('usage: tls-proxy.ts <tlsPort> <appPort>');
  startProxy(tlsPort, appPort);
}
