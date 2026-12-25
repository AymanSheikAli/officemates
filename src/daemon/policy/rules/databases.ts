// Rules for database clients and tools: statements that change data, commands that start programs, files of SQL that
// nobody here has read. Whatever a database returns counts as private.

import { checkWriteTarget } from '../files/access'
import { resolvePath } from '../files/paths'
import { writtenContent } from '../files/written'
import { parseFlags, valuesOf } from '../shell/options'
import { textWord, words } from '../shell/words'
import { add, addTaint } from '../state'
import { setOf, snippet, wordSet } from '../text'
import type { Call, IO, RuleTable, State, XWord } from '../types'

export const DATABASE_RULES: RuleTable = [
  ['pg_dump pg_dumpall mysqldump mongodump mongoexport', dumpRules],
  [
    'pg_restore mongorestore mongoimport',
    ({ name, st }) => add(st, `Changes or deletes database data (${name})`),
  ],
  ['mongosh mongo', mongoRules],
  ['valkey-cli redis-cli', redisRules],
  ['dropdb dropuser', ({ name, st }) => add(st, `Deletes a database or role (${name})`)],
  ['mysqladmin', mysqladminRules],
  ['prisma', prismaRules],
  [
    `
    psql mysql mariadb sqlite3 sqlite sqlcmd clickhouse-client clickhouse cockroach duckdb pgcli mycli litecli
    usql trino snowsql cqlsh
  `,
    sqlRules,
  ],
  ['manage.py', ({ a, st }) => djangoRules(a, st)],
]

function dumpRules({ name, args, a, env, st }: Call): void {
  noteDatabase(name, a, st)
  for (const w of dumpTargets(args)) checkWriteTarget(w, env, st)
}

function mongoRules({ name, a, st, io }: Call): void {
  noteDatabase(name, a, st)
  unseenInput(name, io, st)
  if (MONGO_WRITE.test(dbText(a, io))) add(st, `Changes or deletes database data (${name})`)
}

function redisRules({ name, args, a, st, io }: Call): void {
  noteDatabase(name, a, st)
  unseenInput(name, io, st)
  const m = REDIS_WRITE.exec(dbText(a, io)) ?? redisWrite(args, io)
  if (m) add(st, `Changes or deletes database data (${name} ${(m[1] ?? '').toUpperCase()})`)
}

function mysqladminRules({ a, st }: Call): void {
  if (a.some((x) => /^(?:drop|shutdown|flush-|password)/.test(x)))
    add(st, 'Changes a database server (mysqladmin)')
}

function prismaRules({ a, st }: Call): void {
  if (
    (a[0] === 'migrate' && a[1] === 'reset') ||
    (a[0] === 'db' && a[1] === 'push' && a.includes('--force-reset'))
  ) {
    add(st, 'Resets a database and loses data (prisma)')
  }
}

const SQL_WRITE =
  /\b(DROP|DELETE|TRUNCATE|ALTER|UPDATE|INSERT|CREATE|GRANT|REVOKE|REPLACE\s+INTO|MERGE\s+INTO|LOAD\s+DATA|INTO\s+(?:OUTFILE|DUMPFILE)|COPY\s+[\w."]+\s+FROM)\b/i
/** Client commands that start a program or load a library: psql \\!, sqlite3 .shell, COPY ... TO PROGRAM. */
const SQL_SHELL =
  /\\!|\\(?:o|g|w)\s*\||(?:^|\s)\.(?:shell|system|load)\b|(?:^|\s)\.(?:once|output|import)\s[^\n|]{0,40}\||(?:^|[;\n]|-e)[ \t]*system\s+\S|\b(?:TO|FROM)\s+PROGRAM\b|\bload_extension\s*\(/i
/** Client commands that run another file: psql \\i, sqlite3 .read, mysql source. */
const SQL_INCLUDE = /\\ir?\s|(?:^|\s)\.read\b|(?:^|[;\s])source\s+\S+\.sql\b/i
const MONGO_WRITE =
  /\.(drop|dropDatabase|deleteOne|deleteMany|remove|updateOne|updateMany|replaceOne|insertOne|insertMany|insert|update|bulkWrite|createCollection|createIndex|dropIndex|dropIndexes|findOneAndDelete|findOneAndUpdate|findAndModify|renameCollection|createUser|dropUser)\s*\(/
const REDIS_WRITE =
  /\b(FLUSHALL|FLUSHDB|DEL|UNLINK|CONFIG\s+SET|SHUTDOWN|EVAL|SCRIPT\s+FLUSH|SLAVEOF|REPLICAOF|MIGRATE|RENAME)\b/i
/** Redis commands that change data, as the first word of a command line. */
const REDIS_CHANGES = wordSet(`
  append bgrewriteaof bitop blmove blpop brpop copy decr decrby expire expireat flushall flushdb function
  geoadd getdel getex getset hdel hincrby hmset hset hsetnx incr incrby incrbyfloat linsert lmove lpop lpush
  lpushx lrem lset ltrim module move mset msetnx persist pexpire pexpireat pfadd psetex publish restore rpop
  rpoplpush rpush rpushx sadd set setbit setex setnx setrange smove spop srem swapdb xadd xdel xgroup xtrim
  zadd zincrby zpopmax zpopmin zrem
`)

function sqlRules({ name, args, a, env, st, io }: Call): void {
  noteDatabase(name, a, st)
  unseenInput(name, io, st)
  const text = dbText(a, io)
  const m = SQL_WRITE.exec(text)
  if (m) add(st, `Changes or deletes database data (${name}: ${(m[1] ?? '').toUpperCase()})`)
  if (SQL_SHELL.test(text)) add(st, `Runs a program or library from a database client (${name})`)
  if (SQL_INCLUDE.test(text)) add(st, `Runs SQL from a file that is not checked here (${name})`)
  // psql -f schema.sql, sqlite3 -init x, mysql < dump.sql
  // For mysql -f means --force.
  const fileFlag = /^(?:mysql|mariadb|mycli)$/.test(name) ? /^-init$/ : /^(?:-f|--file|-init)$/
  const files = args.filter((_, i) => fileFlag.test(args[i - 1]?.text ?? '')).map((w) => w.text)
  for (const w of args) if (w.text.startsWith('--file=')) files.push(w.text.slice(7))
  if (io.stdinFile) files.push(io.stdinFile)
  for (const file of files) {
    const abs = resolvePath(file, env.cwd, st.ctx)
    const sql = abs ? writtenContent(abs, env, st) : null
    if (typeof sql !== 'string') add(st, `Runs SQL from a file that is not checked here (${name})`)
    else if (SQL_WRITE.test(sql) || SQL_SHELL.test(sql)) {
      add(st, `Changes or deletes database data (${name} ${snippet(file, 40)})`)
    }
  }
}

function dbText(a: string[], io: IO): string {
  const prev = io.piped ? io.prev.map((p) => (p ? [p.name, ...words(p.args)].join(' ') : '')).join(' ') : ''
  return [a.join(' '), io.stdinText ?? '', prev].join('\n')
}

/** Whatever a database returns may be private, and a later message to colleagues can carry it. */
function noteDatabase(name: string, a: string[], st: State): void {
  if (a.length === 1 && /^(?:--version|--help|-V|-\?)$/.test(a[0] ?? '')) return
  addTaint(st, `reads a database (${name})`)
}

/** `cat dump.sql | psql`: only echo and printf show what they send. */
function unseenInput(name: string, io: IO, st: State): void {
  const from = io.prev[io.prev.length - 1]
  if (io.piped && from?.name !== 'echo' && from?.name !== 'printf') {
    add(st, `Runs database commands from another command, which are not checked here (${name})`)
  }
}

/** The first redis command (arguments or piped lines) that changes data, in the shape of a regex match. */
function redisWrite(args: XWord[], io: IO): string[] | undefined {
  const own = words(
    parseFlags(args, setOf('-h', '-p', '-a', '-n', '-u', '-r', '-i', '-d', '--user', '--pass')).positional,
  )
  const prev = io.piped ? io.prev.map((p) => (p ? words(p.args).join(' ') : '')) : []
  const lines = [own.join(' '), ...(io.stdinText ?? '').split('\n'), ...prev]
  const hit = lines
    .map((l) => /^\s*["']?(\w+)/.exec(l)?.[1] ?? '')
    .find((w) => REDIS_CHANGES.has(w.toLowerCase()))
  return hit ? [hit, hit] : undefined
}

/** Files a dump command writes: -f x, --file=x, --out x. */
function dumpTargets(args: XWord[]): XWord[] {
  const f = parseFlags(args, setOf('-f', '--file', '-r', '--result-file', '-o', '--out', '--archive'))
  return valuesOf(f, 'f', 'file', 'r', 'result-file', 'o', 'out', 'archive')
    .filter((x) => x !== '-')
    .map(textWord)
}

export function djangoRules(a: string[], st: State): void {
  if (/^(?:flush|sqlflush|reset_db)$/.test(a[0] ?? ''))
    add(st, `Resets or drops a database (manage.py ${a[0]})`)
}
