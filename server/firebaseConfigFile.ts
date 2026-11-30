import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { FirebasePublicConfig } from './whatsappBookingCore.ts';

/**
 * Node.js-only helper for Express (server.ts) and Netlify Functions.
 * Cloudflare Pages Functions do NOT import this module (they bundle JSON config directly).
 */
export function loadFirebasePublicConfigFromFile(baseDir?: string): FirebasePublicConfig {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    baseDir ? path.resolve(baseDir, 'firebase-applet-config.json') : null,
    path.resolve(moduleDir, 'firebase-applet-config.json'),
    path.resolve(moduleDir, '..', 'firebase-applet-config.json'),
    path.resolve(moduleDir, '..', '..', 'firebase-applet-config.json'),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ].filter((p): p is string => Boolean(p));

  let fileConfig: FirebasePublicConfig = {};
  for (const configPath of candidates) {
    try {
      if (fs.existsSync(configPath)) {
        const raw = fs.readFileSync(configPath, 'utf8');
        fileConfig = JSON.parse(raw) as FirebasePublicConfig;
        break;
      }
    } catch {
      // Continue trying remaining candidate paths
    }
  }

  return {
    projectId: process.env.FIREBASE_PROJECT_ID?.trim() || fileConfig.projectId,
    firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID?.trim() || fileConfig.firestoreDatabaseId,
  };
}
