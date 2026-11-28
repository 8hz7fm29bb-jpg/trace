'use client'
import { useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { Backup, Snapshot, Photo, inspectZip, writeZip, zipName, mb } from '@/lib/backup'

async function request(body: Record<string, unknown>) {
  const session = (await supabase!.auth.getSession()).data.session
  if (!session) throw Error('Sessione scaduta')
  const r = await fetch(process.env.NEXT_PUBLIC_SUPABASE_URL + '/functions/v1/trace-backup', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + session.access_token,
      apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    cache: 'no-store',
  })
  if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || 'Servizio backup non disponibile')
  return r
}
const api = async (body: Record<string, unknown>) => (await request(body)).json()
const size = (photos: Photo[]) => photos.reduce((n, p) => n + (p.bytes || 0), 0)
type Review = { bk: Backup; ticket: string; states: Record<string, string>; additions: Photo[]; file: string }
async function openDownload(name: string) {
  // OPFS gives the ZIP a disk-backed destination. Private windows can deny it.
  let handle: FileSystemFileHandle, dir: FileSystemDirectoryHandle, out: FileSystemWritableFileStream
  try {
    const root = await navigator.storage.getDirectory()
    dir = await root.getDirectoryHandle('trace-backup', { create: true })
    for await (const [key, item] of (dir as any).entries()) {
      if (
        item.kind === 'file' &&
        key.startsWith('Trace_') &&
        (await item.getFile()).lastModified < Date.now() - 86400000
      )
        await dir.removeEntry(key).catch(() => {})
    }
    handle = await dir.getFileHandle(name, { create: true })
    out = await handle.createWritable()
  } catch {
    // Immutable Blob segments can be composed without concatenating the archive
    // into a second array buffer. Keep only the active photo in JS working memory.
    const chunks: Blob[] = []
    return {
      stream: new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(new Blob([chunk as BlobPart]))
        },
      }),
      file: async () => new Blob(chunks, { type: 'application/zip' }),
      release: async () => {
        chunks.length = 0
      },
    }
  }
  const stream = new WritableStream<Uint8Array>({
    write: (chunk) => out.write(chunk as BufferSource),
    close: () => out.close(),
  })
  return {
    stream,
    file: async () => handle.getFile(),
    release: async () => {
      await out.abort().catch(() => {})
      // A File from OPFS must remain backed by the file until Safari saves the link.
      // Old exports are collected on the next export.
    },
  }
}
export default function BackupPanel() {
  const [lo, setLo] = useState(''),
    [hi, setHi] = useState('')
  const [preview, setPreview] = useState<Snapshot | null>(null),
    [review, setReview] = useState<Review | null>(null)
  const [message, status] = useState(''),
    [busy, setBusy] = useState(false)
  const [download, setDownload] = useState<{ url: string; name: string } | null>(null)
  useEffect(
    () => () => {
      if (download) URL.revokeObjectURL(download.url)
    },
    [download],
  )
  const locked = useRef(false),
    picker = useRef<HTMLInputElement>(null)
  const run = async (work: () => Promise<void>) => {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    status('')
    try {
      await work()
    } catch (e) {
      status((e as Error).message || 'Operazione interrotta. Riprova con lo stesso ZIP.')
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  const reset = () => {
    setPreview(null)
    setReview(null)
    setDownload(null)
    status('')
  }
  const exportZip = async () => {
    setDownload(null)
    setReview(null)
    const b: Backup = await api({ action: 'start', lo, hi })
    const name = zipName(b)
    const target = await openDownload(name)
    try {
      await writeZip(
        b,
        target.stream,
        async (p) => {
          const r = await request({ action: 'photo', id: b.id, source: p.source_id })
          return { blob: await r.blob(), hash: r.headers.get('X-Trace-SHA256') || '' }
        },
        status,
      )
      await api({ action: 'finish', id: b.id })
      const url = URL.createObjectURL(await target.file())
      setDownload({ name, url })
      const a = document.createElement('a')
      a.href = url
      a.download = name
      a.click()
      status('Backup pronto. Conserva lo ZIP sul Mac anche dopo averlo estratto.')
    } finally {
      await target.release()
    }
  }
  async function verify(file: File) {
    setReview(null)
    const { bk, hashes } = await inspectZip(file, (id) => api({ action: 'expected', id }), status)
    const result = await api({ action: 'review', id: bk.id, hashes })
    setReview({ bk, file: file.name, ...result })
    status('Verifica locale completata.')
  }
  const eligible = review?.bk.snapshot.photos.filter((p) => review.states[p.source_id] === 'ok') || []
  async function remove() {
    if (!review) return
    const current = review
    setReview(null)
    setPreview(null)
    const errors: string[] = []
    for (const [i, p] of eligible.entries()) {
      status(`Archiviazione foto ${i + 1} di ${eligible.length}`)
      try {
        const { state } = await api({
          action: 'remove',
          id: current.bk.id,
          ticket: current.ticket,
          source: p.source_id,
          confirmed: true,
        })
        if (state !== 'rimossa' && state !== 'archiviata') errors.push(p.path + ' · ' + state)
      } catch (e) {
        errors.push(p.path + ' · ' + (e as Error).message)
        break
      }
    }
    const latest: Snapshot = await api({
      action: 'preview',
      lo: current.bk.date_from,
      hi: current.bk.date_to,
    })
    const saved = eligible.filter((p) =>
      latest.photos.some(
        (now) => now.path === p.path && now.archived_at && now.zip_name === zipName(current.bk),
      ),
    )
    status(
      `${saved.length} foto archiviate in questa operazione · ${mb(size(saved))} MB liberati. Nel periodo restano online ${latest.photos.filter((p) => p.object_id && !p.archived_at).length} foto.` +
        (errors.length ? ' Riprendi con lo stesso ZIP. ' + errors.join(' · ') : ''),
    )
  }
  const photos = preview?.photos || [],
    available = photos.filter((p) => !p.archived_at && p.object_id)
  return (
    <section className="panel wide">
      <h2>Backup e archiviazione</h2>
      <div className="form simple">
        <label>
          Dal
          <input
            disabled={busy}
            type="date"
            value={lo}
            onChange={(e) => {
              reset()
              setLo(e.target.value)
            }}
          />
        </label>
        <label>
          Al
          <input
            disabled={busy}
            type="date"
            min={lo}
            value={hi}
            onChange={(e) => {
              reset()
              setHi(e.target.value)
            }}
          />
        </label>
        <button
          className="editButton"
          disabled={busy || !lo || !hi || hi < lo}
          onClick={() =>
            run(async () => {
              setReview(null)
              setPreview(await api({ action: 'preview', lo, hi }))
            })
          }
        >
          Mostra riepilogo
        </button>
        {preview && (
          <>
            <h3>
              Dal {lo} al {hi}
            </h3>
            <p>
              {preview.arrivals.length} ricevimenti · {available.length} foto online ·{' '}
              {mb(size(available.filter((p) => !p.shared)))} MB liberabili
            </p>
            <p>
              {available.filter((p) => p.kind === 'delivery').length} documenti di consegna ·{' '}
              {available.filter((p) => p.kind === 'product_label').length} etichette prodotto
            </p>
            {photos
              .filter((p) => p.archived_at || !p.object_id || p.shared)
              .map((p) => (
                <small key={p.source_id}>
                  {preview.arrivals.find((a) => a.id === p.arrival_id)?.internal_lot} ·{' '}
                  {p.kind === 'delivery' ? 'Documento' : 'Etichetta prodotto'} ·{' '}
                  {p.archived_at
                    ? 'Foto archiviata in ' + p.zip_name
                    : p.shared
                      ? 'File condiviso escluso dalla pulizia'
                      : 'Originale mancante'}
                </small>
              ))}
            <button
              className="primary"
              disabled={
                busy || !preview.arrivals.length || photos.some((p) => !p.archived_at && !p.object_id)
              }
              onClick={() => run(exportZip)}
            >
              Scarica backup
            </button>
          </>
        )}
        {download && (
          <a href={download.url} download={download.name}>
            Salva {download.name}
          </a>
        )}
        <h3 className="sectionTitle">Libera spazio</h3>
        <p>
          Scegli lo ZIP salvato sul Mac per verificare le fotografie. Potrai confermare la cancellazione dopo
          la verifica.
        </p>
        <button
          className="editButton"
          disabled={busy}
          onClick={() => {
            setReview(null)
            picker.current?.click()
          }}
        >
          Libera spazio
        </button>
        <input
          ref={picker}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f) run(() => verify(f))
          }}
        />
        {message && (
          <div className="message" role="status">
            {message}
          </div>
        )}
        {review && (
          <div className="dangerZone">
            <strong>{review.file}</strong>
            <p>
              Dal {review.bk.date_from} al {review.bk.date_to}
            </p>
            {review.additions.map((p) => (
              <p key={p.source_id}>{p.path} · Aggiunta o sostituita dopo il backup, rimane online</p>
            ))}
            {review.bk.snapshot.photos
              .filter((p) => p.archived_at || review.states[p.source_id] !== 'ok')
              .map((p) => (
                <p key={p.source_id}>
                  {p.path} · {p.archived_at ? 'Già archiviata in ' + p.zip_name : review.states[p.source_id]}
                </p>
              ))}
            <p>
              Eliminare da Trace le {eligible.length} foto verificate in questo backup e liberare{' '}
              {mb(size(eligible))} MB?
            </p>
            <button
              disabled={busy}
              onClick={() => {
                setReview(null)
                status('Operazione annullata.')
              }}
            >
              Annulla
            </button>
            <button disabled={busy || !eligible.length} className="deleteButton" onClick={() => run(remove)}>
              Elimina le foto verificate
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
