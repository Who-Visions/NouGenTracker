// A real /v1/prices body: the Trckr worker run in-process over its saved provider pages.
import { createD1 } from '../../workers/trckr/dev/d1shim.mjs';
import { makeApp } from '../../workers/trckr/src/worker.js';
import { fixtureFetch } from '../../workers/trckr/test/helpers.mjs';

export async function workerPrices() {
  const env = { DB: createD1(), PUBLIC_BASE_URL: 'https://trckr.nougenai.com', TRCKR_SIGNING_SECRET: 't' };
  const app = makeApp(env, { fetchImpl: fixtureFetch() });
  await app.scheduled();
  const res = await app.fetch(new Request('https://trckr.nougenai.com/v1/prices'), { waitUntil() {} });
  return { status: res.status, cors: res.headers.get('access-control-allow-origin'), body: await res.json(), app };
}
