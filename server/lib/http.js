// La función HTTP del server, por versión de la API. Las rutas sin versión
// (`/api/<acción>`) son las de las apps anteriores y no cambian; lo nuevo va
// en `/api/v1/<acción>` (y en adelante v2, v3…), para poder retirar las
// viejas cuando ya nadie las use. Ver api/[action].js y api/v1/[action].js.

import { createHash } from 'node:crypto';
import { database } from './db.js';
import { HttpError, handle } from './lobby.js';
import { MISSIONS_CONFIG } from './missions-config.js';
import { syncMissions } from './missions.js';
import { saveStats, statsSummary } from './stats.js';

/** `version`: 0 para las rutas sin versión, 1 para /api/v1/… */
export function apiHandler(version) {
  return async function handler(req, res) {
    const action = req.query?.action ?? new URL(req.url, 'http://x').pathname.split('/').pop();
    // Pasalo web desde otro dominio (p. ej. una copia propia que usa este
    // server): no hay cookies, cada petición lleva su token.
    res.setHeader('access-control-allow-origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
      res.setHeader('access-control-max-age', '86400');
      res.statusCode = 204;
      return res.end();
    }
    try {
      // What missions are worth: fixed here, the same for everyone (no database involved).
      if (req.method === 'GET' && version >= 1 && action === 'missions-config') return send(res, 200, MISSIONS_CONFIG);
      const db = await database();
      if (req.method === 'GET' && action === 'health') {
        await db.command({ ping: 1 });
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && action === 'stats') return send(res, 200, await statsSummary(db));
      if (req.method !== 'POST') throw new HttpError(405, 'usa POST');
      // Shared mission lists (v1): a board's changes can carry many missions.
      const missions = version >= 1 && action === 'missions';
      const limit = action === 'stats' ? 256 * 1024 : missions ? 2 * 1024 * 1024 : 16_384;
      const body = req.body && typeof req.body === 'object' ? req.body : await readJson(req, limit);
      if (action === 'stats') return send(res, 200, await saveStats(db, body));
      // La IP solo como hash, para el tope de entradas (nunca la que diga el cuerpo).
      body.ipHash = ipHash(req);
      if (missions) return send(res, 200, await syncMissions(db, body));
      return send(res, 200, await handle(db, action, body, { version }));
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err);
      return send(res, err.status || 500, { error: err instanceof HttpError ? err.message : 'error interno' });
    }
  };
}

function send(res, status, json) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(json));
}

async function readJson(req, limit) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new HttpError(413, 'demasiado grande');
  }
  try {
    return JSON.parse(raw || '{}');
  } catch {
    throw new HttpError(400, 'JSON no válido');
  }
}

function ipHash(req) {
  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket?.remoteAddress || '';
  return ip ? createHash('sha256').update(`pasalo-ip:${ip}`).digest('hex').slice(0, 16) : '';
}
