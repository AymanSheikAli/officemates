import { describe, it } from 'vitest'
import { asks, asksAfter, bash, changed, ctx, expectQuiet, expectRisky, staysQuiet } from './classify-cases'

// Files that go away, and code from files that are not part of the project.

describe('files of the project that go away', () => {
  asks(
    'Deletes src/a.ts from the project',
    `
    rm src/a.ts
    rm -f src/a.ts
    rm -- src/a.ts
    unlink src/a.ts
    trash src/a.ts
    git rm src/a.ts
    git rm -q src/a.ts
    git -C src rm a.ts
    cd src && rm a.ts
    zip -m x.zip src/a.ts
    `,
  )
  asks('Deletes src/a.ts, src/b.ts from the project (rm)', 'rm src/a.ts src/b.ts')
  asks('Deletes * from the project (rm)', 'rm *')
  asks('Moves src out of the project (mv)', 'mv src /tmp/x')
  asks('Moves src/a.ts out of the project (mv)', 'mv -t /tmp src/a.ts')
  // It was there before this conversation changed it.
  asksAfter({ 'src/a.ts': null }, 'Deletes src/a.ts from the project (rm)', 'rm src/a.ts')
  asks('Deletes notes.txt from the project (rm)', 'echo x >> notes.txt && rm notes.txt')

  staysQuiet(`
    rm /tmp/x.log
    rm -f /tmp/x.log
    rmdir empty
    git rm --cached src/a.ts
    git rm -n src/a.ts
    mv src/a.ts src/b.ts
    echo x > notes.txt && node run.js notes.txt; rm notes.txt
    cat > check.mjs <<'X'⏎console.log(1)⏎X⏎node check.mjs && rm -f check.mjs
  `)
  it('a file this conversation wrote as a whole', () => {
    expectQuiet(bash('rm src/new.ts', changed({ 'src/new.ts': 'export {}' })))
  })
})

describe('code from outside the project', () => {
  asks(
    'Runs code from outside the project: /tmp/x',
    `
    bash /tmp/x.sh
    source /tmp/x.sh
    python3 /tmp/x.py
    node /tmp/x.mjs
    npx tsx /tmp/x.ts
    bun /tmp/x.ts
    bun run /tmp/x.ts
    deno run /tmp/x.ts
    ruby /tmp/x.rb
    Rscript /tmp/x.R
    julia /tmp/x.jl
    go run /tmp/x.go
    java -jar /tmp/x.jar
    /tmp/x
    /tmp/x/bin/tool
    awk -f /tmp/x.awk a.txt
    make -f /tmp/x.mk
    make -C /tmp/x
    just --justfile=/tmp/x
    npm --prefix /tmp/x test
    cd /tmp/x && npm test
    uv --directory /tmp/x run app.py
    pytest /tmp/x_test.py
    npx vitest --config /tmp/x.config.ts
    npx eslint -c /tmp/x.config.js .
    docker compose -f /tmp/x.yml up
    `,
  )
  asks('Runs code from outside the project: ~/deploy.sh (bash)', 'bash ~/deploy.sh')
  asks('Runs code from outside the project: ~/Downloads/tool (tool)', '~/Downloads/tool --help')
  asks('Runs code from outside the project: ~/api (npm test)', 'cd ../api && npm test')

  staysQuiet(`
    bash scripts/x.sh
    ./scripts/x.sh
    make -C web
    npm --prefix web test
    cd web && npm test
    java -jar build/app.jar
    source ~/.nvm/nvm.sh
    . "$HOME/.cargo/env"
    source .venv/bin/activate
    source ~/miniconda3/etc/profile.d/conda.sh
    ~/.local/bin/tool --help
    /usr/local/bin/tool
    ../other/node_modules/.bin/tsc --noEmit
    cat > /tmp/x.py <<'X'⏎print(1)⏎X⏎python3 /tmp/x.py
    cd /tmp && python3 -c 'print(1)'
    npx vitest run --outputFile /tmp/report.json
    go build -o /tmp/app .
    docker compose exec web python /app/manage.py showmigrations
    docker compose run --rm web node /app/scripts/x.js
  `)
})

// projectRoot is the home folder there, which holds more than a project (inProject).
it('a session that was started in the home folder runs what is there', () => {
  const home = { ...ctx, cwd: ctx.home, projectRoot: ctx.home }
  for (const command of ['npm test', 'make', 'python3 check.py']) expectQuiet(bash(command, home))
  expectRisky(bash('node ~/Library/x.js', home), 'Runs code from outside the project')
})

describe('code in languages that are not checked here', () => {
  asks(
    'code that is not checked here',
    `
    julia -e 'run(cmd)'
    julia --eval='run(cmd)'
    elixir -e 'System.cmd("x", [])'
    mix run -e 'System.cmd("x", [])'
    raku -e 'shell "x"'
    groovy -e '"x".execute()'
    swift -e 'x'
    ipython -c '!x'
    scala -e 'x'
    clj -e '(x)'
    nim --eval:x
    crystal eval 'x'
    ghci -e 'x'
    sbcl --eval '(x)'
    emacs --batch --eval '(x)'
    `,
  )
  asks('to run it as code', "echo 'exec x' | tclsh")
  asks('Runs inline R that can run commands', 'R -e \'install.packages("x")\'')
  asks('Runs inline Perl that can run commands', "perl -MCPAN -e 'install X'")
  asks('Downloads and runs code from inline JavaScript', 'deno eval \'import "npm:x"\'')
  asks('Runs shell commands from inline Python', 'python -c \'import pip; pip.main(["install", "x"])\'')

  staysQuiet(`
    julia --project -e 'using Pkg; Pkg.test()'
    julia scripts/x.jl
    julia --version
    mix test
    iex -S mix
    swift build
    tclsh scripts/x.tcl
    Rscript -e 'devtools::test()'
    clojure -M:test
  `)
})
