import type { CloudflareEnv, PagesFunction } from '../types.ts';

export const onRequest: PagesFunction<CloudflareEnv> = () => {
  return new Response(
    JSON.stringify({ ok: false, error: 'API endpoint not found.' }),
    {
      status: 404,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      },
    }
  );
};
