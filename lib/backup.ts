import { BlobReader, BlobWriter, TextReader, ZipReader, ZipWriter } from '@zip.js/zip.js'

type Row = Record<string, string | null | boolean> & { id: string }
export type Photo = {
  source_id: string
  arrival_id: string
  kind: string
  path: string
  bytes: number
  version: string | null
  object_id: string | null
  shared: boolean
  archived_at: string | null
  zip_name: string | null
}
export type Snapshot = {
  arrivals: Row[]
  refs: Row[]
  productions: Row[]
  links: { arrival_id: string; production_id: string }[]
  photos: Photo[]
}
export type Backup = {
  id: string
  created_at: string
  date_from: string
  date_to: string
  snapshot: Snapshot
}
type Hashes = Record<string, string>
export const zipName = (b: Backup) => `Trace_${b.date_from}_${b.date_to}_${b.id}.zip`
export const mb = (n: number) =>
  n > 0 && n < 10000 ? '<0,01' : (n / 1000000).toLocaleString('it-IT', { maximumFractionDigits: 2 })
const online = (b: Backup) => b.snapshot.photos.filter((p) => !p.archived_at)
const kind = (p: Photo) => (p.kind === 'delivery' ? 'Documento di consegna' : 'Etichetta prodotto')
const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 70)
function photoPath(b: Backup, p: Photo) {
  const lot = b.snapshot.arrivals.find((a) => a.id === p.arrival_id)?.internal_lot || 'Lotto'
  const ext = p.path.match(/\.([a-zA-Z0-9]{1,10})$/)?.[1] || 'bin'
  return `Foto/${safe(String(lot))}_${p.arrival_id}/${kind(p).replaceAll(' ', '_')}_${p.source_id}.${ext}`
}
const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  )
function csv(rows: Record<string, unknown>[], initial: string[]) {
  const keys = [...new Set([...initial, ...rows.flatMap(Object.keys)])]
  const quote = (v: unknown) =>
    '"' +
    String(v ?? '')
      .replace(/^[=+@\-\t\r]/, (m) => "'" + m)
      .replaceAll('"', '""') +
    '"'
  return (
    '\uFEFF' +
    [keys, ...rows.map((r) => keys.map((k) => r[k]))].map((row) => row.map(quote).join(';')).join('\r\n') +
    '\r\n'
  )
}
export function documents(b: Backup, hashes: Hashes): Record<string, string> {
  const s = b.snapshot
  const cards = s.arrivals.map((a) => {
    const date = String(a.delivery_date || a.created_at || '').slice(0, 10)
    const italian = date.split('-').reverse().join('/')
    const pics = s.photos
      .filter((p) => p.arrival_id === a.id)
      .map((p) =>
        p.archived_at
          ? `<li>${kind(p)} · Foto archiviata in ${esc(p.zip_name)}</li>`
          : `<li><a href="${esc(photoPath(b, p))}">${kind(p)} · ${esc(p.source_id)}</a></li>`,
      )
    const jobs = s.links
      .filter((l) => l.arrival_id === a.id)
      .map((l) => {
        const job = s.productions.find((p) => p.id === l.production_id)!
        const inputs = s.links
          .filter((v) => v.production_id === job.id)
          .map((v) => [...s.arrivals, ...s.refs].find((r) => r.id === v.arrival_id)!)
          .map((r) => esc(r.internal_lot) + ' · ' + esc(r.supplier))
        return `<li>${esc(job.production_date)} · ${esc(job.name)} · ${esc(job.production_lot)}<br>Lotti utilizzati: ${inputs.join(', ')}</li>`
      })
    return `<article data-search="${esc([date, italian, a.supplier, a.internal_lot].join(' ').toLowerCase())}"><h2>${esc(a.internal_lot)}</h2><p>${italian} · ${esc(a.supplier)}</p><ul>${pics.join('')}</ul><h3>Lavorazioni collegate</h3>${jobs.length ? '<ul>' + jobs.join('') + '</ul>' : 'Nessuna lavorazione'}</article>`
  })
  const html = `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Trace · Archivio ricevimenti</title><style>body{font:17px system-ui;max-width:55rem;margin:2rem auto;padding:1rem;color:#222}article{border-top:2px solid #e8b700;padding-bottom:1.4rem}input{display:block;font:inherit;padding:.6rem;width:90%}li{margin:.5rem 0}</style><h1>Trace · Archivio ricevimenti</h1><p>Dal ${esc(b.date_from)} al ${esc(b.date_to)}</p><label>Cerca per data, fornitore o lotto interno<input id="ricerca" type="search"></label>${cards.join('')}<script>document.getElementById('ricerca').oninput=function(){for(const a of document.querySelectorAll('article'))a.hidden=!a.dataset.search.includes(this.value.trim().toLowerCase())}</script></html>`
  const manifest = {
    versione: 1,
    backup_id: b.id,
    dal: b.date_from,
    al: b.date_to,
    creato: b.created_at,
    foto: online(b).map((p) => ({
      ricevimento: p.arrival_id,
      tipo: p.kind,
      sorgente: p.source_id,
      oggetto: p.object_id,
      versione: p.version,
      percorso_sorgente: p.path,
      percorso: photoPath(b, p),
      byte: p.bytes,
      sha256: hashes[p.source_id],
    })),
  }
  return {
    'Apri archivio.html': html,
    'Dati/Ricevimenti.csv': csv(s.arrivals, ['id', 'delivery_date', 'supplier', 'internal_lot']),
    'Dati/Lotti esterni.csv': csv(s.refs, ['id', 'delivery_date', 'supplier', 'internal_lot']),
    'Dati/Lavorazioni.csv': csv(s.productions, [
      'id',
      'production_lot',
      'name',
      'production_date',
      'expiry_date',
      'conservation',
    ]),
    'Dati/Associazioni.csv': csv(s.links, ['arrival_id', 'production_id']),
    'Verifica.json': JSON.stringify(manifest, null, 2),
  }
}
export async function sha(blob: Blob) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())), (v) =>
    v.toString(16).padStart(2, '0'),
  ).join('')
}
type Progress = (message: string) => void
export async function writeZip(
  b: Backup,
  stream: WritableStream,
  read: (p: Photo) => Promise<{ blob: Blob; hash: string }>,
  progress: Progress,
) {
  const zip = new ZipWriter(stream, { level: 0, useWebWorkers: false, bufferedWrite: false })
  const hashes: Hashes = {}
  const photos = online(b)
  for (const [i, p] of photos.entries()) {
    const lot = b.snapshot.arrivals.find((a) => a.id === p.arrival_id)?.internal_lot || p.arrival_id
    progress(`Download foto ${i + 1} di ${photos.length} · ${lot}`)
    const { blob, hash } = await read(p)
    if (blob.size !== p.bytes || (await sha(blob)) !== hash)
      throw Error('Download incompleto per il lotto ' + lot)
    hashes[p.source_id] = hash
    await zip.add(photoPath(b, p), new BlobReader(blob))
  }
  for (const [name, content] of Object.entries(documents(b, hashes)))
    await zip.add(name, new TextReader(content))
  await zip.close()
}
export async function inspectZip(
  file: File,
  expected: (id: string) => Promise<{ bk: Backup; hashes: Hashes }>,
  progress: Progress,
) {
  const reader = new ZipReader(new BlobReader(file), { useWebWorkers: false })
  try {
    const entries = await reader.getEntries()
    const one = (name: string, size: number) => {
      const matches = entries.filter((e) => e.filename === name)
      const e = matches[0]
      if (
        matches.length !== 1 ||
        e.directory ||
        e.encrypted ||
        e.compressionMethod !== 0 ||
        e.uncompressedSize > size ||
        e.compressedSize !== e.uncompressedSize
      )
        throw Error('File mancante o alterato: ' + name)
      return e
    }
    const read = (name: string, size: number) =>
      one(name, size).getData(new BlobWriter(), { checkSignature: true })
    const manifest = JSON.parse(await (await read('Verifica.json', 16 * 1024 * 1024)).text())
    if (!/^[0-9a-f-]{36}$/i.test(manifest.backup_id)) throw Error('Identificativo backup non valido')
    const { bk, hashes } = await expected(manifest.backup_id)
    const docs = documents(bk, hashes),
      photos = online(bk),
      verified: Hashes = {}
    if (entries.length !== Object.keys(docs).length + photos.length)
      throw Error('Contenuto ZIP inatteso o incompleto')
    for (const [name, content] of Object.entries(docs)) {
      const original = new Blob([content])
      if ((await sha(await read(name, original.size))) !== (await sha(original)))
        throw Error('File alterato: ' + name)
    }
    for (const [i, p] of photos.entries()) {
      progress(`Verifica locale foto ${i + 1} di ${photos.length}`)
      const img = await read(photoPath(bk, p), p.bytes)
      const hash = await sha(img)
      if (img.size !== p.bytes || hash !== hashes[p.source_id])
        throw Error('Foto alterata: ' + photoPath(bk, p))
      verified[p.source_id] = hash
    }
    return { bk, hashes: verified }
  } finally {
    await reader.close()
  }
}
