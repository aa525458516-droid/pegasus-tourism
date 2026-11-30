export interface CloudflareEnv {
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_RECIPIENT_NUMBER?: string;
  WHATSAPP_API_VERSION?: string;
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_DATABASE_ID?: string;
}

export interface PagesFunctionContext<
  Env = CloudflareEnv,
  Params extends string = string,
  Data extends Record<string, unknown> = Record<string, unknown>,
> {
  request: Request;
  functionPath: string;
  waitUntil: (promise: Promise<unknown>) => void;
  passThroughOnException: () => void;
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
  env: Env;
  params: Record<Params, string | string[]>;
  data: Data;
}

export type PagesFunction<
  Env = CloudflareEnv,
  Params extends string = string,
  Data extends Record<string, unknown> = Record<string, unknown>,
> = (context: PagesFunctionContext<Env, Params, Data>) => Response | Promise<Response>;
