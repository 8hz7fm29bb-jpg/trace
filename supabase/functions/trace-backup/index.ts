import { createClient } from 'npm:@supabase/supabase-js@2.98.0'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Expose-Headers': 'X-Trace-SHA256',
  'Cache-Control': 'no-store',
}
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: cors })
function checked<T>(result: { data: T; error: { message: string } | null }): T {
  if (result.error) throw new Error(result.error.message)
  return result.data
}
type Photo = {
  arrival_id: string
  source_id: string
  path: string
  version: string
  bytes: number
  archived_at: string | null
}
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Metodo non valido' }, 405)
  try {
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const {
      data: { user },
      error,
    } = await db.auth.getUser((req.headers.get('Authorization') || '').replace(/^Bearer /i, ''))
    if (error || !user) return json({ error: 'Sessione scaduta' }, 401)
    const account = checked(
      await db.from('trace_accounts').select('role,active').eq('auth_user_id', user.id).maybeSingle(),
    )
    if (!account?.active || account.role !== 'ADMIN')
      return json({ error: 'Accesso riservato agli amministratori Trace' }, 403)
    const body = await req.json()
    if (body.action === 'preview' || body.action === 'start') {
      if (
        ![body.lo, body.hi].every((x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x)) ||
        body.lo > body.hi
      )
        throw Error('Intervallo non valido')
      const snapshot = checked(await db.rpc('trace_backup_snapshot', { lo: body.lo, hi: body.hi }))
      if (body.action === 'preview') return json(snapshot)
      return json(
        checked(
          await db
            .from('trace_backups')
            .insert({ date_from: body.lo, date_to: body.hi, snapshot })
            .select()
            .single(),
        ),
      )
    }
    const bk = checked(await db.from('trace_backups').select('*').eq('id', body.id).single())!
    const files: Photo[] = bk.snapshot.photos.filter((p: Photo) => !p.archived_at)
    const photo = files.find((p) => p.source_id === body.source)
    const storage = db.storage.from('trace-arrivals')
    if (body.action === 'photo' && photo && !bk.complete) {
      const lot =
        bk.snapshot.arrivals.find((a: { id: string }) => a.id === photo.arrival_id)?.internal_lot ||
        photo.arrival_id
      try {
        if (!photo.version || !photo.bytes) throw Error('originale assente')
        const info = checked(await storage.info(photo.path))
        if (!info || info.version !== photo.version) throw Error('versione modificata')
        const blob = checked(await storage.download(photo.path))
        if (!blob || blob.size !== photo.bytes) throw Error('download incompleto')
        const bytes = await blob.arrayBuffer()
        const after = checked(await storage.info(photo.path))
        if (after?.version !== photo.version) throw Error('versione modificata')
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (x) =>
          x.toString(16).padStart(2, '0'),
        ).join('')
        checked(await db.rpc('trace_backup_record', { b: bk.id, source: photo.source_id, digest }))
        return new Response(bytes, {
          headers: { ...cors, 'Content-Type': 'application/octet-stream', 'X-Trace-SHA256': digest },
        })
      } catch (e) {
        throw Error('Ricevimento ' + lot + ' · ' + photo.path + ' · ' + (e as Error).message)
      }
    }
    const row = checked(
      await db.from('trace_backup_hashes').select('hashes').eq('backup_id', bk.id).maybeSingle(),
    )
    const hashes = row?.hashes || {}
    if (files.some((p) => !hashes[p.source_id])) throw Error('Backup incompleto')
    if (body.action === 'finish') {
      checked(await db.from('trace_backups').update({ complete: true }).eq('id', bk.id))
      return json({ ok: true })
    }
    if (!bk.complete) throw Error('Backup incompleto')
    if (body.action === 'expected') return json({ bk, hashes })
    const check = async (source: string, claim = false) =>
      checked(await db.rpc('trace_backup_check', { b: bk.id, source, claim }))
    if (body.action === 'review') {
      if (files.some((p) => hashes[p.source_id] !== body.hashes?.[p.source_id]))
        throw Error('La copia locale è incompleta o alterata')
      const states: Record<string, string> = {}
      for (const p of files) states[p.source_id] = await check(p.source_id)
      const sources = Object.keys(states).filter((s) => states[s] === 'ok')
      const ticket = checked(
        await db
          .from('trace_backup_reviews')
          .insert({ backup_id: bk.id, reviewer: user.id, sources })
          .select('id')
          .single(),
      )
      const current = checked(await db.rpc('trace_backup_snapshot', { lo: bk.date_from, hi: bk.date_to }))
      const additions = current.photos.filter(
        (p: Photo) =>
          !p.archived_at &&
          !files.some((f) => f.source_id === p.source_id && f.version === p.version && f.path === p.path),
      )
      return json({ ticket: ticket!.id, states, additions })
    }
    if (body.action === 'remove' && body.confirmed === true && photo) {
      const ticket = checked(
        await db
          .from('trace_backup_reviews')
          .select('sources')
          .eq('id', body.ticket)
          .eq('backup_id', bk.id)
          .eq('reviewer', user.id)
          .gt('expires_at', new Date().toISOString())
          .single(),
      )
      if (!ticket?.sources.includes(photo.source_id)) throw Error('Ripeti la verifica locale')
      const state = await check(photo.source_id, true)
      if (state !== 'ok') return json({ state })
      const removed = checked(await storage.remove([photo.path]))
      const final = await check(photo.source_id)
      if (final !== 'archiviata') throw Error('Rimozione non completata: riprova con lo stesso ZIP')
      return json({ state: removed?.length ? 'rimossa' : 'archiviata' })
    }
    return json({ error: 'Azione non valida' }, 400)
  } catch (e) {
    return json({ error: (e as Error).message }, 400)
  }
})
