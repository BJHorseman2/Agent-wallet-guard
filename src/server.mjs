import http from 'node:http';
import crypto from 'node:crypto';
import { Reject } from './util.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

/**
 * HTTP front door for a Guard. Run it as its own process, as a different OS
 * user from the agent, so the agent holds a bearer token and nothing else.
 *
 * Two roles, two tokens:
 *   agent  GET  /v1/status        read limits and kill-switch state
 *          POST /v1/sign          { intent, transaction } -> signed transaction or refusal
 *   admin  GET  /v1/status
 *          POST /v1/admin/kill-switch   { "on": true | false }
 *
 * That is the whole API. There is deliberately no route that changes the
 * policy, adds a user, exports a key, or signs raw bytes. The policy is a file
 * read once at start; changing it means a human edits the file and restarts.
 */
export function createGuardServer({ guard, agentToken, adminToken }) {
  for (const [name, t] of [['agentToken', agentToken], ['adminToken', adminToken]]) {
    if (typeof t !== 'string' || t.length < 32) throw new Error(`${name} must be at least 32 characters`);
  }
  if (agentToken === adminToken) throw new Error('agentToken and adminToken must be different');
  const agentDigest = digest(agentToken);
  const adminDigest = digest(adminToken);

  const roleOf = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const d = digest(m[1]);
    const isAdmin = crypto.timingSafeEqual(d, adminDigest);
    const isAgent = crypto.timingSafeEqual(d, agentDigest);
    return isAdmin ? 'admin' : isAgent ? 'agent' : null;
  };

  const send = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  };

  const readJson = (req) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Reject('INVALID_REQUEST', 'request body is too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Reject('INVALID_REQUEST', 'request body is not valid JSON')); }
    });
    req.on('error', reject);
  });

  const routes = {
    'GET /v1/status': { roles: ['agent', 'admin'], run: async () => [200, guard.status()] },
    'POST /v1/sign': {
      roles: ['agent'],
      run: async (req) => {
        const result = await guard.sign(await readJson(req));
        return [result.ok ? 200 : 403, result];
      },
    },
    'POST /v1/admin/kill-switch': {
      roles: ['admin'],
      run: async (req) => {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Object.keys(body).join() !== 'on') throw new Reject('INVALID_REQUEST', 'body must be exactly { "on": true | false }');
        return [200, { killSwitch: guard.setKillSwitch(body.on) }];
      },
    },
  };

  return http.createServer(async (req, res) => {
    try {
      const role = roleOf(req);
      if (!role) return send(res, 401, { ok: false, code: 'UNAUTHENTICATED', reason: 'a valid bearer token is required' });
      const route = routes[`${req.method} ${new URL(req.url, 'http://x').pathname}`];
      if (!route) return send(res, 404, { ok: false, code: 'NO_SUCH_ROUTE', reason: 'this guard has no such operation' });
      if (!route.roles.includes(role)) return send(res, 403, { ok: false, code: 'FORBIDDEN', reason: `the ${role} token cannot do this` });
      const [status, body] = await route.run(req);
      return send(res, status, body);
    } catch (e) {
      if (e instanceof Reject) return send(res, 400, { ok: false, code: e.code, reason: e.reason });
      console.error('[agent-wallet-guard] internal error:', e);
      return send(res, 500, { ok: false, code: 'INTERNAL_ERROR', reason: 'the guard hit an internal error and signed nothing' });
    }
  });
}

/** Listen on the loopback interface only. The guard is never exposed to a network. */
export function listenLocal(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}
