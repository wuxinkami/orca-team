import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mockHost } from './host-fixture.ts';

test('the host rejects non-JSON values recursively in every request result and panel post', async () => {
  const host = mockHost();
  const invalidValues = [undefined, NaN, Infinity, -Infinity, () => {}, Symbol('invalid'), 1n];
  for (const value of invalidValues) {
    const payload = { nested: [{ value }] };
    const handler = host.orca.panels.handle('fixture.invalid', async () => payload as any);
    try {
      await assert.rejects(host.request('fixture.invalid'), /fixture\.invalid.*nested\[0\]\.value/);
      assert.throws(() => host.orca.panels.post('fixture.invalid', payload as any), /fixture\.invalid.*nested\[0\]\.value/);
    } finally { handler.dispose(); }
  }
  assert.deepEqual(host.posts, []);
  const payload = { nested: [null, true, false, 0, 1.5, '文本', { empty: [] }] };
  const handler = host.orca.panels.handle('fixture.valid', async () => payload);
  try {
    assert.deepEqual(await host.request('fixture.valid'), payload);
    host.orca.panels.post('fixture.valid', payload);
    assert.deepEqual(host.posts, [{ event: 'fixture.valid', payload }]);
  } finally { handler.dispose(); }
});
