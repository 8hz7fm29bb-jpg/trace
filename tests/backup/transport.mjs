import { pg, ids, bytes, root } from './setup.mjs'
import fs from 'node:fs'
import ts from 'typescript'
import assert from 'node:assert/strict'
const stores = new Map(['doc.jpg', 'label.jpg', 'extra.jpg', 'outside.jpg'].map((p) => [p, bytes]))
class Query {
  constructor(t) {
    this.t = t
    this.where = []
    this.args = []
    this.fields = '*'
  }
  arg(v) {
    this.args.push(v)
    return '$' + this.args.length
  }
  select(s) {
    this.fields = s || '*'
    return this
  }
  eq(k, v) {
    this.where.push(k + '=' + this.arg(v))
    return this
  }
  gt(k, v) {
    this.where.push(k + '>' + this.arg(v))
    return this
  }
  maybeSingle() {
    return this.single()
  }
  single() {
    this.justOne = true
    return this
  }
  insert(o) {
    this.ins = o
    return this
  }
  update(o) {
    this.up = o
    return this
  }
  async then(res, rej) {
    try {
      const w = this.where.length ? ' where ' + this.where.join(' and ') : ''
      const bind = (k, v) => this.arg(k === 'sources' || k === 'snapshot' ? JSON.stringify(v) : v)
      let sql = this.ins
        ? 'insert into ' +
          this.t +
          '(' +
          Object.keys(this.ins) +
          ') values (' +
          Object.entries(this.ins).map(([k, v]) => bind(k, v)) +
          ') returning ' +
          this.fields
        : this.up
          ? 'update ' +
            this.t +
            ' set ' +
            Object.entries(this.up).map(([k, v]) => k + '=' + bind(k, v)) +
            w +
            ' returning *'
          : 'select ' + this.fields + ' from ' + this.t + w
      const { rows } = await pg.query(sql, this.args)
      for (const r of rows)
        for (const k of ['date_from', 'date_to', 'delivery_date', 'production_date', 'expiry_date'])
          if (r[k] instanceof Date) r[k] = r[k].toISOString().slice(0, 10)
      res({ data: this.justOne ? rows[0] : rows, error: null })
    } catch (e) {
      res({ error: e })
    }
  }
}
const service = {
  from: (t) => new Query(t),
  auth: {
    getUser: async (token) => ({ data: { user: token === 'fixture' ? { id: ids[10] } : null }, error: null }),
  },
  rpc: async (fn, params) => {
    try {
      const args = Object.values(params),
        { rows } = await pg.query(
          'select public.' + fn + '(' + args.map((_, i) => '$' + (i + 1)) + ') as result',
          args,
        )
      return { data: rows[0].result }
    } catch (error) {
      return { error }
    }
  },
  storage: {
    from: () => ({
      info: async (p) => ({
        data: (await pg.query('select * from storage.objects where name=$1', [p])).rows[0],
      }),
      download: async (p) => ({ data: stores.has(p) ? new Blob([stores.get(p)]) : null }),
      remove: async ([p]) => {
        const { rows } = await pg.query('delete from storage.objects where name=$1 returning *', [p])
        stores.delete(p)
        return { data: rows }
      },
    }),
  },
}
globalThis.__service = service
let handler
globalThis.Deno = {
  env: { get: () => '' },
  serve: (fn) => {
    handler = fn
  },
}
const source = fs
  .readFileSync(root + '/supabase/functions/trace-backup/index.ts', 'utf8')
  .replace(/^import .*$/m, 'const createClient=()=>globalThis.__service')
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
export async function edge(body, token = 'fixture') {
  return handler(
    new Request('http://localhost/', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    }),
  )
}
export async function api(body) {
  const r = await edge(body)
  const v = await r.json()
  assert.equal(r.status, 200, JSON.stringify(v))
  return v
}
export { pg, ids, bytes, root }
