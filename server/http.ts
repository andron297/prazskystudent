/** Sdílené pomocníky pro serverové handlery (Web Request/Response API). */

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    return json({ error: error.code, message: error.message }, error.status);
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return json({ error: 'timeout', message: 'Vzdálená služba neodpověděla včas.' }, 504);
  }
  console.error('[api] unexpected error:', error);
  return json({ error: 'internal_error', message: 'Neočekávaná chyba serveru. Zkuste to prosím za chvíli.' }, 500);
}

export function methodNotAllowed(allowed: string[]): Response {
  return json({ error: 'method_not_allowed', message: `Povolené metody: ${allowed.join(', ')}` }, 405, {
    allow: allowed.join(', '),
  });
}

export async function readJsonBody<T>(request: Request, maxBytes = 200_000): Promise<T> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > maxBytes) throw new HttpError(413, 'payload_too_large', 'Požadavek je příliš velký.');
  let text: string;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, 'payload_too_large', 'Požadavek je příliš velký.');
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      buf.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder('utf-8').decode(buf);
  } else {
    text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new HttpError(413, 'payload_too_large', 'Požadavek je příliš velký.');
    }
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Tělo požadavku není platný JSON.');
  }
}

/**
 * IP adresa klienta z autoritativních hlaviček Vercelu (x-vercel-forwarded-for / x-real-ip),
 * aby nešlo podvrhnout levou hodnotu v x-forwarded-for a obejít rate limit.
 */
export function clientIp(request: Request): string {
  const vercel = request.headers.get('x-vercel-forwarded-for')?.split(',').pop()?.trim();
  const real = request.headers.get('x-real-ip')?.trim();
  const fwd = request.headers.get('x-forwarded-for')?.split(',').pop()?.trim();
  return vercel || real || fwd || 'anon';
}

/** Zablokuje požadavky prohlížeče přicházející z cizí domény (CSRF / zneužití proxy). */
export function assertSameOrigin(request: Request): void {
  const origin = request.headers.get('origin');
  const host = (request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? '').split(',')[0].trim();
  if (origin && host) {
    try {
      if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) {
        throw new HttpError(403, 'forbidden_origin', 'Požadavek z cizího původu není povolený.');
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, 'forbidden_origin', 'Neplatný původ požadavku.');
    }
  }
  const site = request.headers.get('sec-fetch-site');
  if (site === 'cross-site') {
    throw new HttpError(403, 'forbidden_origin', 'Požadavek z cizího původu není povolený.');
  }
}

const rateBuckets = new Map<string, number[]>();

/** Jednoduchý per-instance rate limit (doplněk k limitům na edge/upstream). */
export function checkRateLimit(key: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (rateBuckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= maxRequests) return false;
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return true;
}

/** Hodnota hlavičky nebo proměnné prostředí (klíč zadaný uživatelem má přednost). */
export function pickKey(request: Request, header: string, envName: string): string | undefined {
  const fromHeader = request.headers.get(header)?.trim();
  if (fromHeader) return fromHeader;
  const fromEnv = process.env[envName]?.trim();
  return fromEnv || undefined;
}
