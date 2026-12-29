import test from 'node:test';
import assert from 'node:assert/strict';
import { ICON_LINK, iconResponse } from '../src/icons.js';

test('icon routes serve real PNGs and nothing else', async () => {
  for (const path of ['/favicon.ico', '/favicon.png', '/apple-touch-icon.png']) {
    const res = iconResponse(path);
    assert.equal(res.headers.get('content-type'), 'image/png');
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...bytes.slice(1, 4)], [80, 78, 71]);
  }
  assert.equal(iconResponse('/mcp'), null);
  assert.match(ICON_LINK, /rel="icon" type="image\/png" href="data:image\/png;base64,/);
});
