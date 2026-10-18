const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { parseRange, readRange, CHUNK } = require('../main/range-reader');
const { StreamServer } = require('../main/stream-server');

test('parseRange: formatos aceitos e recusados', () => {
  assert.deepEqual(parseRange(undefined, 1000), { start: 0, end: 999, partial: false });
  assert.deepEqual(parseRange('bytes=0-', 1000), { start: 0, end: 999, partial: true });
  assert.deepEqual(parseRange('bytes=100-199', 1000), { start: 100, end: 199, partial: true });
  assert.deepEqual(parseRange('bytes=900-5000', 1000), { start: 900, end: 999, partial: true });
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999, partial: true });
  assert.equal(parseRange('bytes=1000-', 1000), null);
  assert.equal(parseRange('bytes=5-1', 1000), null);
  assert.equal(parseRange('bytes=a-b', 1000), null);
  assert.equal(parseRange('bytes=-0', 1000), null);
});

function fakeFile(size) {
  const data = Buffer.alloc(size);
  for (let i = 0; i < size; i++) data[i] = i % 251;
  const calls = [];
  const fetchChunk = async (offset, limit) => {
    calls.push([offset, limit]);
    assert.equal(offset % CHUNK, 0, 'deslocamento alinhado');
    await new Promise((r) => setTimeout(r, 1));
    return data.subarray(offset, Math.min(size, offset + limit));
  };
  return { data, calls, fetchChunk };
}

async function collect(gen) { const parts = []; for await (const p of gen) parts.push(p); return Buffer.concat(parts); }

test('readRange devolve exatamente o trecho pedido, com pedidos alinhados', async () => {
  const f = fakeFile(CHUNK * 3 + 1234);
  const got = await collect(readRange({ start: 1000, end: CHUNK * 2 + 10, fetchChunk: f.fetchChunk }));
  assert.ok(got.equals(f.data.subarray(1000, CHUNK * 2 + 11)));
  assert.deepEqual(f.calls.map((c) => c[0]), [0, CHUNK, CHUNK * 2]);
});

test('readRange para no fim do arquivo e respeita o cancelamento', async () => {
  const f = fakeFile(CHUNK + 50);
  const all = await collect(readRange({ start: 0, end: CHUNK * 5, fetchChunk: f.fetchChunk }));
  assert.equal(all.length, CHUNK + 50);
  const ac = new AbortController();
  const g = readRange({ start: 0, end: CHUNK * 3, fetchChunk: f.fetchChunk, signal: ac.signal });
  await g.next();
  ac.abort();
  assert.equal((await g.next()).done, true);
});

function get(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('servidor de streaming: 200, 206, 416, HEAD, token e imagem', async (t) => {
  const f = fakeFile(CHUNK * 2 + 777);
  const server = new StreamServer({
    resolveVideo: async (id) => { if (id !== '42') throw new Error('MESSAGE_ID_INVALID'); return { size: f.data.length, mimeType: 'video/mp4', fetchChunk: f.fetchChunk }; },
    resolveImage: async (id) => (id === '7' ? { buffer: Buffer.from('jpg'), mimeType: 'image/jpeg' } : null),
  });
  await server.start();
  t.after(() => server.stop());

  const full = await get(server.videoUrl('42'));
  assert.equal(full.status, 200);
  assert.ok(full.body.equals(f.data));
  assert.equal(full.headers['accept-ranges'], 'bytes');

  const part = await get(server.videoUrl('42'), { Range: `bytes=${CHUNK - 5}-${CHUNK + 4}` });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], `bytes ${CHUNK - 5}-${CHUNK + 4}/${f.data.length}`);
  assert.ok(part.body.equals(f.data.subarray(CHUNK - 5, CHUNK + 5)));

  assert.equal((await get(server.videoUrl('42'), { Range: 'bytes=999999999-' })).status, 416);
  const head = await get(server.videoUrl('42'), {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers['content-length']), f.data.length);

  assert.equal((await get(server.videoUrl('42').replace(server.token, 'x'.repeat(server.token.length)))).status, 404);
  assert.equal((await get(server.videoUrl('99'))).status, 502);
  const img = await get(server.imageUrl('7'));
  assert.equal(img.status, 200);
  assert.equal(img.body.toString(), 'jpg');
  assert.equal((await get(server.imageUrl('8'))).status, 404);
});

test('servidor escuta só em 127.0.0.1', async (t) => {
  const server = new StreamServer({ resolveVideo: async () => null, resolveImage: async () => null });
  await server.start();
  t.after(() => server.stop());
  assert.equal(server.server.address().address, '127.0.0.1');
});
