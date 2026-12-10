import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { WebhookReceiver } from 'livekit-server-sdk';
import { ConsentStoreError } from '../../src/index.js';
import { DrizzleStoreError } from '../../src/drizzle/index.js';
import {
  CSRF_HEADER,
  NAME_RULE_TEXT,
  cleanDisplayName,
  parseAccessRequest,
  parseCreateGuestRequest,
  parseCreateMeetingRequest,
  parseDecisionRequest,
  parseRecordingRequest,
  parseRevokeGuestRequest,
  type Me,
} from '../shared/contracts.js';
import {
  clearedCookie,
  cookieName,
  createRateLimiter,
  readCookie,
  sameSecret,
  sessionCookie,
  type Viewer,
} from './access.js';
import { buildReport } from './reports.js';
import { DemoStorageError } from './schema.js';
import { DemoError, SESSION_ID, type DemoServices } from './sessions.js';

export type DemoAppOptions = {
  /** Explicit local runner only: show that receipts and storage are test data. */
  localTest?: boolean;
  /** The built browser app (dist/client). In development Vite serves it instead. */
  staticDir?: string;
  log?: (message: string) => void;
};

const MAX_BODY_BYTES = 8 * 1_024;
/** Where LiveKit sends webhooks. Set it in the LiveKit project as `https://<public host>/api/livekit/webhook`. */
export const WEBHOOK_PATH = '/api/livekit/webhook';
// LiveKit's events are a few kilobytes; an egress report with many files stays well under this.
const MAX_WEBHOOK_BYTES = 64 * 1_024;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
// The page loads only its own scripts and styles and talks only to its own origin, plus the
// configured LiveKit server when live media is on.
function pagePolicy(livekit: DemoServices['config']['livekit']): string {
  let connect = "'self'";
  if (livekit) {
    // The browser joins over WebSocket and checks the server over HTTPS.
    connect += ` ${livekit.url} ${livekit.apiUrl}`;
    // LiveKit Cloud may move a connection to a regional server under the same domain.
    if (new URL(livekit.apiUrl).hostname.endsWith('.livekit.cloud')) connect += ' wss://*.livekit.cloud https://*.livekit.cloud';
  }
  return `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src ${connect}; `
    + "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
}

const unauthenticated = () => new DemoError(401, 'signed-out', 'Your session has ended. Enter an invitation code to continue.');
const forbidden = () => new DemoError(403, 'forbidden', 'Your invitation does not allow this.');

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}

/**
 * The application's HTTP API and, when built, its browser app, on one origin. Every route checks
 * the session, role, and meeting itself; nothing is trusted because the browser sent it.
 */
export function createDemoApp(services: DemoServices, options: DemoAppOptions = {}) {
  const { config } = services;
  const log = options.log ?? ((message: string) => console.log(`[consent-ledger-livekit] ${message}`));
  const secure = config.origin.startsWith('https:');
  const cookie = cookieName(secure);
  const originHost = new URL(config.origin).host;
  const staticDir = options.staticDir ? resolve(options.staticDir) : undefined;
  // Invitation codes: thirty tries per address and a hundred in all per ten minutes. Codes hold 160
  // random bits, so these limits are about load, not guessing; thirty lets a group of guests behind
  // one office address, or several browser profiles on one computer, all sign in.
  const codeTries = createRateLimiter(30, 10 * 60_000);
  const allCodeTries = createRateLimiter(100, 10 * 60_000);
  const changes = createRateLimiter(60, 60_000);
  const PAGE_POLICY = pagePolicy(config.livekit);
  // LiveKit signs each webhook with the project's API secret, over a hash of the body.
  const webhooks = config.livekit ? new WebhookReceiver(config.livekit.apiKey, config.livekit.apiSecret) : undefined;
  // The camera and microphone are allowed only on this application's own pages, and only when live media is on.
  const PERMISSIONS = config.livekit ? 'camera=(self), microphone=(self), geolocation=()' : 'camera=(), microphone=(), geolocation=()';

  function hostAllowed(req: IncomingMessage): boolean {
    const host = req.headers.host?.toLowerCase();
    const port = req.socket.localPort;
    // The public origin, or this server's own loopback address (the development proxy, health checks).
    return host === originHost || host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
  }

  function clientAddress(req: IncomingMessage): string {
    if (config.trustProxy) {
      const forwarded = req.headers['x-forwarded-for'];
      const hops = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded ?? '').split(',').map((hop) => hop.trim()).filter(Boolean);
      // The proxy appends the address it saw; anything before it came from the client.
      if (hops.length > 0) return hops[hops.length - 1];
    }
    return req.socket.remoteAddress ?? 'unknown';
  }

  // State-changing requests come only from this application's own pages, as JSON.
  async function jsonBody(req: IncomingMessage): Promise<unknown> {
    const site = req.headers['sec-fetch-site'];
    if (req.headers.origin !== config.origin || (site !== undefined && site !== 'same-origin')) {
      throw new DemoError(403, 'cross-origin', 'Request refused: it did not come from this application.');
    }
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
      throw new DemoError(415, 'json-required', 'Send the request as JSON.');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) throw new DemoError(413, 'too-large', 'The request is too large.');
      chunks.push(chunk as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new DemoError(400, 'invalid-json', 'The request is not valid JSON.');
    }
  }

  // A LiveKit webhook. Its signature authenticates it, not the host, origin, or a session: LiveKit's
  // servers send it through whatever address reaches this server, such as a tunnel or a proxy.
  async function webhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!webhooks || req.method !== 'POST') throw new DemoError(404, 'not-found', 'Not found.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_WEBHOOK_BYTES) throw new DemoError(413, 'too-large', 'The request is too large.');
      chunks.push(chunk as Buffer);
    }
    const authorization = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    let event;
    try {
      event = await webhooks.receive(Buffer.concat(chunks).toString('utf8'), authorization);
    } catch {
      throw new DemoError(401, 'invalid-webhook', 'The webhook signature is not valid.');
    }
    await services.liveKitEvent(event);
    send(res, 200, { received: true });
  }

  async function viewerOf(req: IncomingMessage): Promise<Viewer | undefined> {
    const token = readCookie(req.headers.cookie, cookie);
    return token ? services.access.viewerFor(token) : undefined;
  }

  async function requireViewer(req: IncomingMessage): Promise<Viewer> {
    const viewer = await viewerOf(req);
    if (!viewer) throw unauthenticated();
    return viewer;
  }

  // For a signed-in change: the same-origin JSON checks, the CSRF token, and a rate limit.
  async function change(req: IncomingMessage, viewer: Viewer): Promise<unknown> {
    const body = await jsonBody(req);
    const sent = req.headers[CSRF_HEADER];
    if (typeof sent !== 'string' || !sameSecret(sent, viewer.csrfToken)) {
      throw new DemoError(403, 'csrf', 'Request refused. Reload the page and try again.');
    }
    if (!changes.allow(viewer.csrfToken)) throw new DemoError(429, 'rate-limited', 'Too many requests. Wait a minute and try again.');
    return body;
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const method = req.method ?? 'GET';
    if (path === '/api/demo/me' && method === 'GET') {
      const viewer = await viewerOf(req);
      const me: Me = viewer
        ? {
          signedIn: true,
          role: viewer.role,
          displayName: viewer.displayName,
          participantId: viewer.participantId,
          csrfToken: viewer.csrfToken,
          mediaEnabled: config.livekit !== null,
          recordingEnabled: config.recordingEnabled,
          meetings: await services.listMeetings(viewer),
        }
        : { signedIn: false };
      return send(res, 200, options.localTest ? { ...me, localTest: true } : me);
    }
    if (path === '/api/demo/access' && method === 'POST') {
      const body = parseAccessRequest(await jsonBody(req));
      if (!allCodeTries.allow('all') || !codeTries.allow(clientAddress(req))) {
        throw new DemoError(429, 'rate-limited', 'Too many attempts. Wait ten minutes and try again.');
      }
      if (!body) throw new DemoError(400, 'invalid-request', 'Enter an invitation code.');
      // A blank name counts as none. Only a guest invitation uses the name, but any name sent must follow the rule.
      const typed = body.displayName?.trim() ? body.displayName : undefined;
      const displayName = typed === undefined ? undefined : cleanDisplayName(typed);
      if (typed !== undefined && displayName === undefined) throw new DemoError(400, 'invalid-name', NAME_RULE_TEXT);
      const session = await services.access.redeem(body.code, displayName);
      // The code is not used up, so the guest can send it again with a name.
      if (session === 'name-required') throw new DemoError(400, 'name-required', 'Type the name others will see in the meeting.');
      if (!session) {
        throw new DemoError(401, 'invalid-code', 'That code is not valid. It may be mistyped, expired, revoked, or already used.');
      }
      res.setHeader('Set-Cookie', sessionCookie(secure, session.token, session.expiresAt));
      return send(res, 200, { signedIn: true });
    }
    if (path === '/api/demo/logout' && method === 'POST') {
      const viewer = await requireViewer(req);
      await change(req, viewer);
      await services.access.signOut(readCookie(req.headers.cookie, cookie) ?? '');
      res.setHeader('Set-Cookie', clearedCookie(secure));
      return send(res, 200, { signedIn: false });
    }
    if (path === '/api/demo/sessions' && method === 'POST') {
      const viewer = await requireViewer(req);
      if (viewer.role !== 'host') throw forbidden();
      const body = parseCreateMeetingRequest(await change(req, viewer));
      if (!body) throw new DemoError(400, 'invalid-request', 'Use a label of up to 60 letters, digits, spaces, or simple punctuation.');
      return send(res, 201, await services.createMeeting(body.label));
    }
    // Guest links, host only. Participant IDs travel in bodies, never in paths, and codes are never logged.
    if (path === '/api/demo/guests' && method === 'GET') {
      const viewer = await requireViewer(req);
      if (viewer.role !== 'host') throw forbidden();
      return send(res, 200, await services.listGuests());
    }
    if (path === '/api/demo/guests' && method === 'POST') {
      const viewer = await requireViewer(req);
      if (viewer.role !== 'host') throw forbidden();
      const body = parseCreateGuestRequest(await change(req, viewer));
      if (!body) throw new DemoError(400, 'invalid-request', 'Creating a guest link takes no settings. Send an empty object.');
      return send(res, 201, await services.createGuest());
    }
    if (path === '/api/demo/guests/revoke' && method === 'POST') {
      const viewer = await requireViewer(req);
      if (viewer.role !== 'host') throw forbidden();
      const body = parseRevokeGuestRequest(await change(req, viewer));
      if (!body) throw new DemoError(400, 'invalid-request', 'Send the participant ID of a guest.');
      return send(res, 200, await services.revokeGuest(body.participantId));
    }

    const match = /^\/api\/demo\/sessions\/([^/]+)(?:\/(decisions|report|end|media|recording|recordings))?$/.exec(path);
    if (match && SESSION_ID.test(match[1])) {
      const [, sessionId, action] = match;
      const viewer = await requireViewer(req);
      if (action === undefined && method === 'GET') return send(res, 200, await services.snapshot(viewer, sessionId));
      if (action === 'report' && method === 'GET') {
        // Participants get their own history, the host the whole meeting's.
        const report = buildReport(await services.records(viewer, sessionId), viewer, new Date(), options.localTest);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${report.filename}"`,
          'Content-Length': Buffer.byteLength(report.body),
        });
        res.end(report.body);
        return;
      }
      if (action === 'decisions' && method === 'POST') {
        if (viewer.role !== 'participant') throw forbidden();
        const body = parseDecisionRequest(await change(req, viewer));
        if (!body) throw new DemoError(400, 'invalid-request', 'Send a choice, the revision shown, and a request ID.');
        // The participant is always the signed-in one: the body cannot name anyone else.
        return send(res, 200, await services.submitDecision(viewer.participantId, sessionId, body));
      }
      if (action === 'end' && method === 'POST') {
        if (viewer.role !== 'host') throw forbidden();
        await change(req, viewer);
        return send(res, 200, await services.endMeeting(sessionId));
      }
      if (action === 'recordings' && method === 'GET') {
        // The links open the files themselves, so only the host gets them.
        if (viewer.role !== 'host') throw forbidden();
        return send(res, 200, await services.recordings(sessionId));
      }
      if (action === 'media' && method === 'POST') {
        // A join token is a credential: it goes only to a same-origin page with the CSRF token.
        await change(req, viewer);
        return send(res, 200, await services.mediaAccess(viewer, sessionId));
      }
      if (action === 'recording' && method === 'POST') {
        if (viewer.role !== 'host') throw forbidden();
        const body = parseRecordingRequest(await change(req, viewer));
        if (!body) throw new DemoError(400, 'invalid-request', 'Send on: true or on: false.');
        return send(res, 200, await services.setRecording(sessionId, body.on));
      }
    }
    throw new DemoError(404, 'not-found', 'Not found.');
  }

  async function page(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new DemoError(404, 'not-found', 'Not found.');
    if (!staticDir) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('The browser app is not built. In development, open the Vite address instead (see demo/README.md).\n');
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      throw new DemoError(400, 'bad-path', 'Bad path.');
    }
    let file = resolve(staticDir, `.${decoded}`);
    if (decoded.includes('\0') || (file !== staticDir && !file.startsWith(staticDir + sep))) {
      throw new DemoError(404, 'not-found', 'Not found.');
    }
    if (!(await stat(file).catch(() => undefined))?.isFile()) {
      // Paths without an extension are the app's own pages; anything else is missing.
      if (extname(path) !== '') throw new DemoError(404, 'not-found', 'Not found.');
      file = resolve(staticDir, 'index.html');
    }
    const body = await readFile(file);
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': body.length,
      // Built assets have content hashes in their names; the page itself is always revalidated.
      'Cache-Control': file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(type.startsWith('text/html') ? { 'Content-Security-Policy': PAGE_POLICY } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function fail(res: ServerResponse, error: unknown, route: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof DemoError) return send(res, error.status, { error: { code: error.code, message: error.message } });
    if (error instanceof DemoStorageError || error instanceof DrizzleStoreError || error instanceof ConsentStoreError) {
      log(`${route}: database unavailable (${(error as { code?: string }).code ?? error.name})`);
      return send(res, 503, { error: { code: 'database-unavailable', message: 'The database could not be reached. Reload to see the saved state.' } });
    }
    // Never echo the error: it could quote upstream responses or settings.
    log(`${route}: unexpected ${error instanceof Error ? error.name : 'error'}`);
    send(res, 500, { error: { code: 'internal', message: 'Something went wrong. Reload to see the saved state.' } });
  }

  return function handle(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', PERMISSIONS);
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    let path = '/';
    try {
      path = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      // Handled below as a bad request.
    }
    // Route patterns, not IDs, are logged.
    const route = `${req.method} ${path.startsWith('/api/demo/sessions/') ? '/api/demo/sessions/:id' : path.startsWith('/api/') ? path : '(page)'}`;
    void (async () => {
      if (path === WEBHOOK_PATH) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
        return await webhook(req, res);
      }
      if (!hostAllowed(req)) throw new DemoError(421, 'wrong-host', 'This server does not serve that host name.');
      if (path.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
        await api(req, res, path);
      } else {
        await page(req, res, path);
      }
    })().catch((error: unknown) => fail(res, error, route));
  };
}
