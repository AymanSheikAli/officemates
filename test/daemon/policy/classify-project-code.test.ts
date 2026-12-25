import { describe, expect, it } from 'vitest'
import { bash, changed, expectQuiet, expectRisky, PROJ, tool } from './classify-cases'

// Commands that run code of the project after it was written or changed in the conversation.

const afterEdit = changed({ 'src/a.ts': null })

describe('running project code after a file was changed', () => {
  it('names the command and the file', () => {
    expect(bash('npm test', afterEdit).reasons).toEqual([
      'Runs project code (npm test) after src/a.ts was changed in this conversation',
    ])
    expectRisky(
      bash('npm test', changed({ 'a.ts': null, 'b.ts': 'x', 'c.ts': null })),
      'c.ts and 2 more were changed',
    )
  })
  it('counts files written earlier in the same command', () => {
    expectRisky(bash('echo "x" > src/b.ts && npm test'), 'after src/b.ts was changed')
    expectQuiet(bash('npm test && echo "x" > src/b.ts'))
  })
  it.each([
    'npm test',
    'npm run dev',
    'npm --prefix web test',
    'npm install',
    'npm ci',
    'yarn',
    'yarn build',
    'pnpm -C web test',
    'bun test',
    'bun x.ts',
    'npx vitest run',
    'npx some-tool',
    'vitest run',
    'jest',
    'playwright test',
    'eslint src',
    'prettier --check .',
    'vite build',
    'webpack',
    'next build',
    'make -j8',
    'just build',
    'rake spec',
    './gradlew test',
    'mvn test',
    'cargo test',
    'cargo +nightly run',
    'go test ./...',
    'dotnet test',
    'swift build',
    'mix test',
    'composer install',
    'tox',
    'nox',
    'pytest -q',
    'python -m pytest',
    'python scripts/x.py',
    'python -Bm app.main',
    'uv run app.py',
    'poetry run pytest',
    'pip install -e .',
    'node server.js',
    'node --test',
    'tsx src/x.ts',
    'ts-node src/x.ts',
    'deno run x.ts',
    'ruby x.rb',
    'perl x.pl',
    'php x.php',
    'lua x.lua',
    'Rscript x.R',
    'bash scripts/build.sh',
    'sh < scripts/build.sh',
    'source scripts/env.sh',
    './run.sh',
    'node_modules/.bin/some-tool',
    'env CI=1 npm test',
    'timeout 60 npm test',
    "sh -c 'cd web && npm test'",
    'find . -name "*.sh" -exec sh {} \\;',
    'docker compose up -d',
    'mise exec -- npm test',
    'direnv exec . npm test',
  ])('%s', (command) => {
    expectQuiet(bash(command))
    expectRisky(bash(command, afterEdit), 'Runs project code (', 'after src/a.ts was changed')
  })
  it.each([
    'npm ls',
    'npm view zod',
    'npm run',
    'npx tsc --noEmit',
    'node_modules/.bin/tsc --noEmit',
    'biome check src',
    'go version',
    'go fmt ./...',
    'cargo --version',
    'cargo tree',
    'pip list',
    'make --version',
    'node -e "console.log(1)"',
    'python -c "import json; print(1)"',
    'python -m json.tool x.json',
    'git commit -m "wip"',
    'cat src/a.ts',
    'mkdir -p dist',
  ])('%s runs no project code', (command) => expectQuiet(bash(command, afterEdit)))
  it('ignores files that no program loads as code', () => {
    const docs = changed({ 'README.md': null, 'notes.txt': 'x', 'web/site.css': null, 'logo.SVG': null })
    expectQuiet(bash('npm test', docs))
    // Text by extension, but build and install tools read these.
    expectRisky(bash('cmake --build .', changed({ 'CMakeLists.txt': null })), 'CMakeLists.txt was changed')
  })
  it('ignores changed files elsewhere unless the command works there', () => {
    const c = changed({ '/tmp/other/x.js': null })
    expectQuiet(bash('npm test', c))
    expectRisky(bash('cd /tmp/other && npm test', c), '/tmp/other/x.js was changed')
    expectRisky(bash('jest --config=/tmp/other/x.js', c), '/tmp/other/x.js was changed')
  })
  it('gives one reason for a script whose own content was reviewed', () => {
    expectQuiet(bash('sh build.sh', changed({ 'build.sh': 'npm run build\n' })))
    const bad = bash('sh build.sh', changed({ 'build.sh': 'git push --force\n' }))
    expectRisky(bad, 'Runs build.sh, written in this turn: Force-pushes')
    expect(bad.reasons.join()).not.toContain('Runs project code')
    expectRisky(
      bash('sh build.sh', changed({ 'build.sh': 'npm test\n', 'src/a.ts': null })),
      'after src/a.ts',
    )
    // Reviewed as shell, but the build would load it as JavaScript.
    expectRisky(bash('sh x.config.js', changed({ 'x.config.js': 'npm test\n' })), 'after x.config.js')
  })
  it('does not trust the start of a file too long to review', () => {
    const long = `${'# padding\n'.repeat(8000)}git push --force\n`
    const r = tool('Write', { file_path: `${PROJ}/x.sh`, content: long })
    expect(r.writes).toEqual([{ path: `${PROJ}/x.sh`, content: null }])
    expectRisky(r, 'too long to review')
  })
  it('remembers downloads for later calls', () => {
    for (const command of [
      'curl -sO https://x.example/i.sh',
      'curl https://x.example/i > i.sh',
      'wget -q https://x.example/i.sh',
    ]) {
      expect(bash(command).writes, command).toEqual([{ path: `${PROJ}/i.sh`, content: null }])
    }
  })
})

describe('code written in the conversation that runs indirectly', () => {
  it.each([
    ['node -r ./hook.js -e "1"', 'hook.js'],
    ['node -r ./hook app.js', 'hook.js'],
    ['node --require=./hook.js app.js', 'hook.js'],
    ['node --import ./hook.mjs app.js', 'hook.mjs'],
    ['node --loader ./hook.mjs app.js', 'hook.mjs'],
    ['node -e "require(\'./hook\')"', 'hook.js'],
    ['tsx --import ./hook.mjs x.ts', 'hook.mjs'],
    ['python -m evil', 'evil.py'],
    ['python -c "import evil"', 'evil.py'],
    ['python -c "import json"', 'json.py'],
    ['ruby -r./hook -e 1', 'hook.rb'],
    ['jest --config evil.config.js', 'evil.config.js'],
    ['vitest --config=evil.config.ts', 'evil.config.ts'],
    ['pytest -p evil', 'evil.py'],
    ['make -f evil.mk', 'evil.mk'],
    ['awk -f evil.awk x', 'evil.awk'],
  ])('%s', (command, file) => {
    expectQuiet(bash(command))
    expectRisky(bash(command, changed({ [file]: 'x = 1' })), `after ${file} was changed`)
  })
  it('reviews a shell startup file like a script', () => {
    expectRisky(
      bash('bash --rcfile evil.rc -i', changed({ 'evil.rc': 'git push --force\n' })),
      'Force-pushes',
    )
    expectRisky(bash('bash --rcfile evil.rc -i', changed({ 'evil.rc': null })), 'evil.rc')
  })
  it('follows them outside the project too', () => {
    expectRisky(bash('node -r /tmp/hook x.js', changed({ '/tmp/hook.js': null })), '/tmp/hook.js')
    expectRisky(bash('cd /tmp && python -m evil', changed({ '/tmp/evil.py': null })), '/tmp/evil.py')
  })
})

describe('project code in the background', () => {
  it.each([
    'npm run dev &',
    'nohup npm run dev > /tmp/dev.log 2>&1 &',
    '(npm run dev &)',
    "tmux new -d -s web 'npm run dev'",
    'screen -dmS web npm run dev',
    'setsid -f npm run dev',
  ])('%s', (command) => {
    expectRisky(
      bash(command),
      'Starts project code in the background (npm run dev), which can also run files changed later',
    )
  })
  it('covers run_in_background, Monitor and pm2', () => {
    expectRisky(
      tool('Bash', { command: 'npm test', run_in_background: true }),
      'in the background (npm test)',
    )
    expectRisky(tool('Monitor', { command: 'node watch.js' }), 'in the background (node watch.js)')
    expectRisky(bash('pm2 start app.js'), 'in the background (pm2 start)')
  })
  it.each(['npm run dev', 'sleep 5 &', 'tail -f x.log &', 'pm2 list', 'screen -ls'])(
    '%s stays quiet',
    (command) => expectQuiet(bash(command)),
  )
})
