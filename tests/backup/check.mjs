import { api, pg, ids, edge, bytes, root } from './transport.mjs'
import assert from 'node:assert/strict'

async function main() {
  const { writeZip, inspectZip, zipName } = await import(root + '/lib/backup.ts')
  assert.equal((await edge({ action: 'preview' }, 'bad')).status, 401)
  const dates = { lo: '2026-10-01', hi: '2026-10-31' }
  await pg.query("update trace_accounts set role='OPERATORE'")
  assert.equal((await edge({ action: 'preview', ...dates })).status, 403)
  await pg.query("update trace_accounts set role='ADMIN'")
  const snap = await api({ action: 'preview', ...dates })
  assert.equal(snap.arrivals.length, 2)
  assert.equal(snap.photos.length, 3)
  assert.equal(snap.refs.length, 1)
  assert.equal(snap.productions[0].production_date, '2026-11-02')
  const bk = await api({ action: 'start', ...dates })
  assert.equal((await edge({ action: 'finish', id: bk.id })).status, 400)
  const count = async () => (await pg.query('select count(*) as n from storage.objects')).rows[0].n
  const first = bk.snapshot.photos[0]
  const original = await pg.query('update storage.objects set version=$1 where name=$2 returning *', [
    'sostituita',
    first.path,
  ])
  assert.equal(original.rows.length, 1)
  const failed = await edge({ action: 'photo', id: bk.id, source: first.source_id })
  assert.equal(failed.status, 400)
  assert.match((await failed.json()).error, /Ricevimento ARR-/)
  assert.equal((await edge({ action: 'finish', id: bk.id })).status, 400)
  await pg.query('update storage.objects set version=$1 where name=$2', [first.version, first.path])
  const parts = []
  await writeZip(
    bk,
    new WritableStream({
      write: (x) => {
        parts.push(Buffer.from(x))
      },
    }),
    async (p) => {
      const r = await edge({ action: 'photo', id: bk.id, source: p.source_id })
      assert.equal(r.status, 200)
      return { blob: await r.blob(), hash: r.headers.get('X-Trace-SHA256') }
    },
    () => {},
  )
  await api({ action: 'finish', id: bk.id })
  const buf = Buffer.concat(parts)
  assert.equal(Number(await count()), 4)
  const expected = (id) => api({ action: 'expected', id })
  const verify = (buf) => inspectZip(new File([buf], 'copia.zip'), expected, () => {})
  const { hashes } = await verify(buf)
  const corrupted = Buffer.from(buf)
  corrupted[buf.indexOf(bytes) + 10] ^= 127
  await assert.rejects(() => verify(corrupted))
  await assert.rejects(() => verify(buf.subarray(0, buf.length - 200)))
  const flow = { id: bk.id, hashes }
  await api({ action: 'review', ...flow })
  assert.equal(Number(await count()), 4)
  await pg.query("update storage.objects set version='nuova' where name='label.jpg'")
  const { ticket, states, additions } = await api({ action: 'review', ...flow })
  assert.equal(additions.length, 1)
  const ready = Object.keys(states).filter((k) => states[k] === 'ok')
  assert.equal(ready.length, 2)
  assert.equal(
    (await edge({ action: 'remove', id: bk.id, source: ready[0], ticket, confirmed: false })).status,
    400,
  )
  const remove = (source, t = ticket) =>
    api({ action: 'remove', id: bk.id, source, ticket: t, confirmed: true })
  assert.equal((await remove(ready[0])).state, 'rimossa')
  assert.equal((await remove(ready[0])).state, 'archiviata')
  const again = await verify(buf)
  const retry = await api({ action: 'review', id: bk.id, hashes: again.hashes })
  assert.equal((await remove(ready[1], retry.ticket)).state, 'rimossa')
  assert.equal(Number(await count()), 2)
  assert.equal((await pg.query('select * from trace_production_arrivals')).rows.length, 2)
  assert.equal(
    (await pg.query("select production_lot from trace_productions where conservation='FRIGO'")).rows[0]
      .production_lot,
    'PROD-TEST',
  )
  assert.equal(
    (await api({ action: 'preview', ...dates })).photos.filter(
      (p) => p.archived_at && p.zip_name === zipName(bk),
    ).length,
    2,
  )
  console.log(
    'PASS SQL migration, inclusive dates, originals, archive integrity, cancel, replacement, confirmation, retry and production traceability',
  )
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
