// Recognises commands that apply database migrations or seeds, by the tool or by the name of a script or make
// target. Status, history and generate commands are not reported. Scripts with a neutral name are missed.

import { firstPositional, parseFlags } from '../shell/options'
import { words } from '../shell/words'
import { nameWords, own, setOf, wordSet } from '../text'
import type { XWord } from '../types'
import { NODE_VALUE, pythonInvocation } from './interpreters'
import { commandName } from './names'
import { PM_QUIET, packageManagerRun, packageScript } from './package-managers'

const MIGRATE_VALUE = wordSet(`
  --schema --config -c --knexfile --cwd --env --name -n --database -d --url -u --source -s --dir
  --migrations-dir --project -p --startup-project --settings --pythonpath --app -A -e --env-file -x
`)
const pick = (pos: string[], re: RegExp) => pos.find((x) => re.test(x))
const pair = (pos: string[], group: RegExp, re: RegExp) =>
  group.test(pos[0] ?? '') && re.test(pos[1] ?? '') ? `${pos[0]} ${pos[1]}` : undefined
const railsTask = (pos: string[]) =>
  pick(pos, /^(?:[a-z_]+:)?db:(?:migrate|seed|rollback|setup|prepare)(?!:status)(?::|$)/)
const upDown = (pos: string[]) => pick(pos, /^(?:up|down|redo)$/)

/**
 * Migration tools: given the words that are not options, the part that applies something to a database.
 * Status, history, generate and similar forms return undefined.
 */
export const MIGRATION_TOOLS: Record<string, (pos: string[]) => string | undefined> = {
  prisma: (p) =>
    pair(p, /^migrate$/, /^(?:dev|deploy|resolve)$/) ?? pair(p, /^db$/, /^(?:push|seed|execute)$/),
  'drizzle-kit': (p) => pick(p.slice(0, 1), /^(?:push|migrate)(?::|$)/),
  knex: (p) => pick(p, /^(?:migrate:(?:latest|up|down|rollback|unlock)|seed:run)$/),
  sequelize: (p) => pick(p, /^db:(?:migrate(?!:status)|seed)(?::|$)/),
  typeorm: (p) => pick(p, /^(?:migration:(?:run|revert)|schema:sync)$/),
  alembic: (p) => pick(p.slice(0, 1), /^(?:upgrade|downgrade|stamp)$/),
  aerich: (p) => pick(p.slice(0, 1), /^(?:upgrade|downgrade)$/),
  flyway: (p) => pick(p, /^(?:migrate|undo|repair|baseline|clean)$/),
  liquibase: (p) => pick(p, /^(?:(?:update|rollback)(?!.*sql$)|drop-?all$|changelog-?sync$)/i),
  dbmate: (p) => pick(p, /^(?:up|migrate|down|rollback|load)$/),
  migrate: (p) => pick(p, /^(?:up|down|goto|force|drop)$/),
  sqlx: (p) =>
    pair(p, /^migrate$/, /^(?:run|revert)$/) ?? pair(p, /^(?:database|db)$/, /^(?:setup|reset|drop)$/),
  diesel: (p) =>
    pair(p, /^migration$/, /^(?:run|revert|redo)$/) ??
    pair(p, /^database$/, /^(?:setup|reset)$/) ??
    pick(p.slice(0, 1), /^setup$/),
  atlas: (p) => pair(p, /^migrate$/, /^(?:apply|down|set)$/) ?? pair(p, /^schema$/, /^(?:apply|clean)$/),
  rails: railsTask,
  rake: railsTask,
  artisan: (p) => pick(p.slice(0, 1), /^(?:migrate(?::(?:rollback|refresh|install|reset|fresh))?|db:seed)$/),
  // Symfony's bin/console
  console: (p) =>
    pick(
      p.slice(0, 1),
      /^doctrine:(?:migrations:(?:migrate|execute)|fixtures:load|schema:(?:update|create))$/,
    ),
  mvn: (p) => pick(p, /^(?:flyway:(?:migrate|undo|repair|baseline)|liquibase:(?:update|rollback))$/),
  gradle: (p) => pick(p, /^:?(?:[\w-]+:){0,9}(?:flyway(?:Migrate|Undo|Repair|Baseline)|liquibaseUpdate)$/),
  'manage.py': (p) => pick(p.slice(0, 1), /^(?:migrate|loaddata)$/),
  flask: (p) => pair(p, /^db$/, /^(?:upgrade|downgrade|stamp)$/),
  mix: (p) => pick(p, /^ecto\.(?:migrate|rollback|setup|reset)$/),
  'dotnet-ef': (p) => pair(p, /^database$/, /^update$/),
  'node-pg-migrate': upDown,
  'db-migrate': upDown,
  'migrate-mongo': upDown,
}
/** Other names of the same tools. */
const MIGRATION_ALIASES: Record<string, string> = {
  'sequelize-cli': 'sequelize',
  'typeorm-ts-node-commonjs': 'typeorm',
  'typeorm-ts-node-esm': 'typeorm',
  'golang-migrate': 'migrate',
  mvnw: 'mvn',
  gradlew: 'gradle',
  django: 'manage.py',
  'django-admin': 'manage.py',
  'django-admin.py': 'manage.py',
}
/** Their options start with one dash (-path db -database url), which parseFlags reads as letters. */
const ONE_DASH_OPTIONS = setOf('migrate', 'flyway', 'liquibase')

const MIGRATION_WORDS = wordSet('migrate migrates migration migrations seed seeds seeder seeders seeding')
/** Words that make a script name about looking at or preparing migrations: migrate:status, migration:generate. */
const MIGRATION_QUIET_WORDS = wordSet(`
  status check list ls create new generate gen make add diff plan dry pending history validate verify test
  tests lint docs show info types format
`)

/** `db:migrate`, `migrate-prod`, `runMigrations`, `db:seed`: a script or make target that changes a database. */
function isMigrationName(script: string): boolean {
  if (/^db:(?:push|setup|prepare|rollback|deploy|upgrade|up)$/i.test(script)) return true
  const parts = nameWords(script)
  return parts.some((w) => MIGRATION_WORDS.has(w)) && !parts.some((w) => MIGRATION_QUIET_WORDS.has(w))
}

const TASK_RUNNERS = wordSet('make gmake just task go-task mage composer invoke inv turbo lerna nx')
const TASK_VALUE = wordSet(
  '-C -f --file --directory --justfile --taskfile --working-directory -d --dir --filter -F',
)

/** A short label when the command applies database migrations or seeds, else undefined. */
export function migrationTool(name: string, args: XWord[]): string | undefined {
  const tool = own(MIGRATION_ALIASES, name) ?? name
  const known = own(MIGRATION_TOOLS, tool)
  if (known) {
    const pos = ONE_DASH_OPTIONS.has(tool)
      ? words(args).filter((x) => !x.startsWith('-'))
      : words(parseFlags(args, MIGRATE_VALUE).positional)
    const hit = known(pos)
    // Django's --plan and --check only print.
    const printsOnly = tool === 'manage.py' && args.some((w) => /^--(?:plan|check)$/.test(w.text))
    return hit && !printsOnly ? `${name} ${hit}` : undefined
  }
  if (own(PM_QUIET, name)) {
    const script = packageScript(name, args)
    if (!script) return undefined
    if (isMigrationName(script)) return packageManagerRun(name, args)
    // npm run prisma -- migrate deploy: the script is named after the tool it starts
    const at = args.findIndex((w) => w.text === script)
    const rest = args.slice(at + 1).filter((w) => w.text !== '--')
    return name === 'npm' && own(MIGRATION_TOOLS, script)
      ? prefixed(`${name} run`, migrationTool(script, rest))
      : undefined
  }
  if (TASK_RUNNERS.has(name)) {
    const targets = words(parseFlags(args, TASK_VALUE).positional).filter((x) => !x.includes('='))
    // nx names targets app:target; `nx migrate` updates packages and touches no database.
    const hit = targets.find((x) =>
      name === 'nx' ? isMigrationName(x) && x.includes(':') : isMigrationName(x),
    )
    return hit ? `${name} ${hit}` : undefined
  }
  switch (name) {
    case 'dotnet':
      return args[0]?.text === 'ef'
        ? prefixed('dotnet ef', MIGRATION_TOOLS['dotnet-ef']?.(words(args.slice(1))))
        : undefined
    case 'cargo':
      return args[0]?.text === 'sqlx' ? prefixed('cargo', migrationTool('sqlx', args.slice(1))) : undefined
    case 'deno':
      return args[0]?.text === 'task' && isMigrationName(args[1]?.text ?? '')
        ? `deno task ${args[1]?.text}`
        : undefined
    case 'python': {
      const run = pythonInvocation(args)
      if (run.module) return prefixed('python -m', migrationTool(run.module, run.rest))
      return prefixed('python', run.script && migrationTool(commandName(run.script.text), run.rest))
    }
    case 'php':
    case 'node':
    case 'tsx':
    case 'ts-node': {
      // php artisan migrate, node ./node_modules/typeorm/cli.js migration:run
      const i = firstPositional(args, NODE_VALUE)
      const script = args[i]?.text ?? ''
      const inner = /typeorm/.test(script) ? 'typeorm' : commandName(script).replace(/\.[cm]?[jt]s$/, '')
      return own(MIGRATION_TOOLS, inner) ? prefixed(name, migrationTool(inner, args.slice(i + 1))) : undefined
    }
    default:
      return undefined
  }
}

const prefixed = (before: string, label: string | undefined) => (label ? `${before} ${label}` : undefined)
