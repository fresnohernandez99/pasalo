// The fixed mission values the apps ask for.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiHandler } from '../lib/http.js';
import { MISSIONS_CONFIG } from '../lib/missions-config.js';

function get(version, action) {
  return new Promise((resolve) => {
    const res = {
      headers: {},
      setHeader(name, value) {
        this.headers[name] = value;
      },
      end(body) {
        resolve({ status: this.statusCode, body: JSON.parse(body) });
      },
    };
    apiHandler(version)({ method: 'GET', url: `/api/v1/${action}`, query: { action }, headers: {} }, res);
  });
}

test('the values are whole points, and every profile picture has a price', () => {
  const rewards = Object.values(MISSIONS_CONFIG.typeRewards);
  assert.ok(rewards.length > 0 && rewards.every((points) => Number.isInteger(points) && points >= 0));
  assert.ok(Number.isInteger(MISSIONS_CONFIG.typeRewards.other));
  for (const field of ['gameWin', 'gameWinsPerDay', 'maxBet']) assert.ok(Number.isInteger(MISSIONS_CONFIG[field]) && MISSIONS_CONFIG[field] >= 0);
  assert.equal(MISSIONS_CONFIG.avatarPrices.length, 20);
  assert.ok(MISSIONS_CONFIG.avatarPrices.every((points) => Number.isInteger(points) && points >= 0));
});

test('GET /api/v1/missions-config answers with them, without a database', async () => {
  const { status, body } = await get(1, 'missions-config');
  assert.equal(status, 200);
  assert.deepEqual(body, MISSIONS_CONFIG);
});
