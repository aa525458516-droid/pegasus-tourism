import type { CloudflareEnv, PagesFunction } from '../types.ts';

function apiJsonHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    ...extra,
  };
}

export const onRequestGet: PagesFunction<CloudflareEnv> = () => {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: apiJsonHeaders(),
  });
};

export const onRequestHead: PagesFunction<CloudflareEnv> = () => {
  return new Response(null, {
    status: 200,
    headers: apiJsonHeaders(),
  });
};

export const onRequest: PagesFunction<CloudflareEnv> = () => {
  return new Response(JSON.stringify({ ok: false, error: 'Method not allowed.' }), {
    status: 405,
    headers: apiJsonHeaders({ Allow: 'GET, HEAD' }),
  });
};
