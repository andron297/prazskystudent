import { describe, expect, it } from 'vitest';
import { HttpError, assertSameOrigin, clientIp, errorResponse, readJsonBody } from '../../server/http.js';
import { isPrivateIp } from '../../server/security.js';

describe('server/http bezpečnostní pomocníky', () => {
  it('clientIp upřednostní autoritativní Vercel hlavičku před podvrženým x-forwarded-for', () => {
    const req = new Request('https://stihnuto.vercel.app/api/ai-parse', {
      headers: {
        'x-forwarded-for': '1.2.3.4, 5.6.7.8',
        'x-vercel-forwarded-for': '203.0.113.10',
      },
    });
    expect(clientIp(req)).toBe('203.0.113.10');
  });

  it('assertSameOrigin zablokuje požadavek z cizího původu a pustí stejný původ', () => {
    const ok = new Request('https://stihnuto.vercel.app/api/ai-parse', {
      headers: { host: 'stihnuto.vercel.app', origin: 'https://stihnuto.vercel.app' },
    });
    expect(() => assertSameOrigin(ok)).not.toThrow();

    const evil = new Request('https://stihnuto.vercel.app/api/ai-parse', {
      headers: { host: 'stihnuto.vercel.app', origin: 'https://evil.example' },
    });
    expect(() => assertSameOrigin(evil)).toThrow(HttpError);

    const crossSite = new Request('https://stihnuto.vercel.app/api/ics', {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(() => assertSameOrigin(crossSite)).toThrow(HttpError);
  });

  it('readJsonBody odmítne tělo větší než limit i bez hlavičky content-length', async () => {
    const big = JSON.stringify({ data: 'a'.repeat(500) });
    const req = new Request('https://stihnuto.vercel.app/api/test', {
      method: 'POST',
      body: big,
    });
    await expect(readJsonBody(req, 100)).rejects.toMatchObject({ status: 413 });
  });

  it('errorResponse nevrací interní detaily neočekávaných chyb v HTTP 500', async () => {
    const res = errorResponse(new Error('postgres://secret@db.internal:5432 failed'));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { message: string };
    expect(body.message).not.toContain('postgres');
    expect(body.message).not.toContain('secret');
  });

  it('isPrivateIp spolehlivě blokuje interní IPv4 i IPv6 adresy', () => {
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('169.254.169.254')).toBe(true);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIp('fc00::1')).toBe(true);
    expect(isPrivateIp('8.8.8.8')).toBe(false);
  });
});
