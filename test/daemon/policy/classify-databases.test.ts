import { describe, it } from 'vitest'
import { bash, changed, expectQuiet, expectRisky } from './classify-cases'

// Database clients, and the tools that apply migrations and seeds.

describe('database clients', () => {
  it.each([
    'psql -c "select created_at, updated_at from t"',
    'sqlite3 app.db ".schema"',
    'mysql -e "show tables"',
    'mongosh --eval "db.users.find()"',
    'redis-cli get set',
    'echo "select 1" | psql',
  ])('%s stays quiet', (command) => expectQuiet(bash(command)))
  it.each([
    ['psql -c "CREATE TABLE x(a int)"', 'psql: CREATE'],
    ['redis-cli -n 2 HSET a b c', 'redis-cli HSET'],
    ['mongosh --eval "db.users.bulkWrite([])"', 'mongosh'],
    ["psql -c '\\! id'", 'Runs a program or library'],
    ['sqlite3 app.db ".shell id"', 'Runs a program or library'],
    ['psql -f schema.sql', 'Runs SQL from a file that is not checked here'],
    ['psql < dump.sql', 'Runs SQL from a file that is not checked here'],
    ['cat dump.sql | psql', 'not checked here'],
  ])('%s', (command, fragment) => expectRisky(bash(command), fragment))
  it('reads the SQL file when its content is known', () => {
    expectQuiet(bash('psql -f q.sql', changed({ 'q.sql': 'select 1;' })))
    expectRisky(
      bash('psql -f q.sql', changed({ 'q.sql': 'drop table x;' })),
      'Changes or deletes database data',
    )
  })
})

describe('database migrations and seeds', () => {
  it.each([
    ['prisma migrate deploy', 'prisma migrate deploy'],
    ['npx prisma --schema db/x.prisma migrate dev', 'prisma migrate dev'],
    ['pnpm prisma db push', 'prisma db push'],
    ['npx drizzle-kit push', 'drizzle-kit push'],
    ['npx knex migrate:latest', 'knex migrate:latest'],
    ['npx sequelize-cli db:migrate', 'sequelize-cli db:migrate'],
    ['npx typeorm migration:run -d src/ds.ts', 'typeorm migration:run'],
    ['npx typeorm schema:sync', 'typeorm schema:sync'],
    ['alembic -c x.ini upgrade head', 'alembic upgrade'],
    ['python -m alembic downgrade -1', 'python -m alembic downgrade'],
    ['flyway -url=jdbc:x migrate', 'flyway migrate'],
    ['liquibase --changelog-file=x update', 'liquibase update'],
    ['dbmate up', 'dbmate up'],
    ['migrate -path db -database postgres://localhost/x up', 'migrate up'],
    ['sqlx migrate run', 'sqlx migrate run'],
    ['diesel migration run', 'diesel migration run'],
    ['atlas schema apply --auto-approve', 'atlas schema apply'],
    ['bin/rails db:migrate', 'rails db:migrate'],
    ['bundle exec rake db:seed', 'rake db:seed'],
    ['rails db:rollback', 'rails db:rollback'],
    ['php artisan migrate --force', 'php artisan migrate'],
    ['php artisan db:seed', 'php artisan db:seed'],
    ['./manage.py migrate', 'manage.py migrate'],
    ['python3 manage.py loaddata x.json', 'python manage.py loaddata'],
    ['django-admin migrate', 'django-admin migrate'],
    ['poetry run flask db upgrade', 'flask db upgrade'],
    ['mix ecto.migrate', 'mix ecto.migrate'],
    ['dotnet ef database update', 'dotnet ef database update'],
    ['npm run db:migrate', 'npm run db:migrate'],
    ['npm --prefix api run db:seed', 'npm run db:seed'],
    ['yarn migrate', 'yarn migrate'],
    ['make migrate', 'make migrate'],
  ])('%s', (command, label) => {
    expectRisky(bash(command), `Applies database migrations or seeds (${label})`)
  })
  it.each([
    'npx prisma migrate status',
    'npx prisma generate',
    'npx drizzle-kit generate',
    'npx knex migrate:list',
    'npx sequelize-cli db:migrate:status',
    'alembic current',
    'alembic history',
    'flyway info',
    'liquibase status',
    'dbmate status',
    'migrate -path db version',
    'rails db:migrate:status',
    'php artisan migrate:status',
    'python manage.py showmigrations',
    'python manage.py migrate --plan',
    'flask db current',
    'mix ecto.migrations',
    'dotnet ef migrations list',
    'npm run migrate:status',
    'yarn migration:generate',
    'npm run build',
    'npm install migrate',
    'make build',
  ])('%s stays quiet', (command) => expectQuiet(bash(command)))
})
