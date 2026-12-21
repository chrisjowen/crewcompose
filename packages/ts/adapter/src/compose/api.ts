import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chatPage } from './chat-page.ts';
import type { Incoming, Reply } from './service.ts';
import type { ComposeState } from './state.ts';

/** What the API serves: the state, and a way to reach a service. */
export interface ApiTarget {
  snapshot(): ComposeState;
  send(name: string, incoming: Incoming): Promise<Reply>;
}

const MAX_BODY = 1024 * 1024;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`${JSON.stringify(body)}\n`);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'the body is over 1 MB');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // A webhook may post plain text.
    return { text };
  }
}

/**
 * The local API, for the chat page, `crew-compose run` and webhooks:
 *
 * - `GET /` the chat page
 * - `GET /api/services` the project and every service's state
 * - `POST /api/services/<name>/messages` `{ text, session? }`: one message, answered as `{ status, text, costUsd }`
 * - `POST /api/services/<name>/webhook` any JSON (or text): delivered as a message from `webhook`
 *
 * Only requests addressed to this machine by name (Host 127.0.0.1, localhost or [::1]) are served,
 * so a web page cannot reach the API through DNS rebinding.
 */
export function createApi(target: ApiTarget): Server {
  return createServer((req, res) => {
    void handle(target, req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (!res.headersSent) json(res, status, { error: (error as Error).message });
      else res.end();
    });
  });
}

async function handle(target: ApiTarget, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (!LOCAL_HOSTS.has(host)) throw new HttpError(403, 'the compose API only answers requests to 127.0.0.1 or localhost');
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(chatPage(target.snapshot().project));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/services') {
    json(res, 200, target.snapshot());
    return;
  }
  const match = /^\/api\/services\/([a-z0-9-]+)\/(messages|webhook)$/.exec(url.pathname);
  if (!match) throw new HttpError(404, `no route ${req.method} ${url.pathname}`);
  if (req.method !== 'POST') throw new HttpError(405, 'use POST');
  const [, name, route] = match as unknown as [string, string, string];
  if (!(name in target.snapshot().services)) throw new HttpError(404, `no service "${name}"`);
  const body = await readBody(req);
  const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : { data: body };
  let incoming: Incoming;
  if (route === 'webhook') {
    incoming = { from: 'webhook', text: typeof fields.text === 'string' ? fields.text : JSON.stringify(body), data: body };
  } else {
    if (typeof fields.text !== 'string' || fields.text.trim() === '') throw new HttpError(400, 'send { "text": "..." }');
    incoming = { text: fields.text, session: typeof fields.session === 'string' ? fields.session : undefined, from: typeof fields.from === 'string' ? fields.from : 'chat' };
  }
  try {
    json(res, 200, await target.send(name, incoming));
  } catch (error) {
    throw new HttpError(503, (error as Error).message);
  }
}
