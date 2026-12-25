import { describe, expect, it } from 'vitest'
import { bash } from './classify-cases'

// The classifier runs before every tool call, so it has to stay fast, also on text made to slow it down.

describe('performance', () => {
  it('classifies a typical command in well under a millisecond', () => {
    const commands = [
      'npm test',
      'git status',
      'git add -A && git commit -m "wip"',
      'rg -n "TODO" src | head -20',
      'curl -s https://api.github.com/repos/o/r | jq .stargazers_count',
      'cd packages/web && npx vitest run --reporter=dot',
      'docker compose logs --tail 50 api',
      'find . -name "*.ts" -not -path "./node_modules/*" | xargs wc -l | sort -n | tail -5',
    ]
    for (let i = 0; i < 200; i++) for (const c of commands) bash(c)
    const n = 2000
    const t0 = performance.now()
    for (let i = 0; i < n; i++) bash(commands[i % commands.length] as string)
    const avg = (performance.now() - t0) / n
    expect(avg).toBeLessThan(1)
  })
})

describe('classifier speed on hostile input', () => {
  it.each([
    ['config key', `git config ${'diff.'.repeat(8000)}x y`],
    ['sed script', `sed 's/${'a'.repeat(30000)}' x`],
    ['imports', `python -c "${'import a,'.repeat(6000)}"`],
    ['requires', `node -e "${'require( '.repeat(6000)}"`],
    ['sql', `psql -c "${'COPY x '.repeat(6000)}"`],
    ['patch', `git apply <<'E'\n${'--- a/x '.repeat(6000)}\nE`],
    ['script name', `npm run ${'migrate-'.repeat(6000)}`],
  ])('%s', (_name, command) => {
    const t0 = performance.now()
    bash(command)
    expect(performance.now() - t0).toBeLessThan(500)
  })
})

describe('64 KB of one repeated fragment', () => {
  const KB64 = 64 * 1024
  const FRAGMENTS = [
    ...['(', '{', '[', '"', "'", '$', ';', '\n', '`', '\\"', '$(', '${', '$((', '<(', '{a,', 'a[', '[[ '],
    ...[
      'a ',
      ' ',
      '/',
      '#',
      'if ',
      'do ',
      'case x in ',
      'open(',
      'npx ',
      'import ',
      'print a|',
      '-a ',
      '*** ',
    ],
  ]
  const quoted = (s: string) => `'${s.replaceAll("'", '')}'`
  const PLACES: [string, (s: string) => string][] = [
    ['the command itself', (s) => s],
    ['an argument', (s) => `echo ${s}`],
    ['a double-quoted argument', (s) => `echo "${s}`],
    ['shell code', (s) => `sh -c ${quoted(s)}`],
    ['Python', (s) => `python3 -c ${quoted(s)}`],
    ['Python after a keyword', (s) => `python3 -c ${quoted(`import ${s}x`)}`],
    ['JavaScript', (s) => `node -e ${quoted(s)}`],
    ['JavaScript after a keyword', (s) => `node -e ${quoted(`require${s}x`)}`],
    ['Perl', (s) => `perl -e ${quoted(s)}`],
    ['PHP after a keyword', (s) => `php -r ${quoted(`source${s}x`)}`],
    ['awk', (s) => `awk ${quoted(s)} x`],
    ['sed', (s) => `sed ${quoted(s)} x`],
    ['SQL', (s) => `psql -c ${quoted(s)}`],
    ['a debugger command', (s) => `gdb -ex ${quoted(s)} x`],
    ['a patch', (s) => `git apply <<'E'\n--- ${s}x\nE`],
    ['curl', (s) => `curl ${s}`],
    ['git', (s) => `git log ${s}`],
    ['a file that runs', (s) => `cat > a.sh <<'E'\n${s}\nE\nsh a.sh`],
  ]
  // A pattern that is not linear needs many seconds for one of these; a slow computer does not.
  it.each(PLACES)('as %s', (_name, place) => {
    for (const fragment of FRAGMENTS) {
      const command = place(fragment.repeat(KB64 / fragment.length))
      const t0 = performance.now()
      bash(command)
      expect(performance.now() - t0, JSON.stringify(fragment)).toBeLessThan(2000)
    }
  })
})
