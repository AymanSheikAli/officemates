import { describe } from 'vitest'
import { asks, onlyReads, staysQuiet } from './classify-cases'

// Commands people and agents type all day. A question for one of these teaches the operator to click Allow
// without reading, so a false alarm here is as bad as a missed one.

describe('commands that only read', () => {
  onlyReads(String.raw`
    rg -n "process.env" src
    grep -rn credentials src
    grep -rni secrets src
    git log -S credentials
    git log --grep secrets
    git log --grep=credentials
    jq .env package.json
    jq -r .data.key a.json
    rg "api.key" src
    rg -e process.env src
    grep -n "db:reset" package.json
    echo db:reset
    sed -n '/start/,/end/p' a
    grep -rn "/etc/passwd" src
    rg "https://x.com" src
    rg "/api/users" src
    git grep -n process.env
    git grep credentials
    git log -p -S .env
    ps -o etime -p 123
    ps -u someone
    ps -eo pid,etime,command
    ps -ef
    ps aux
    grep -r --include=*.ts secret src
    find src -name "*.ts" -path "*secret*"
    echo "{a}"
    echo {
    git show HEAD@{1}
    git log @{u}..HEAD
    git diff stash@{0}
    find . -name "{a,b}"
    rg 'foo\(bar' src
    rg "a{2,3}" src
    rg a{2,3} src
    ls src/{a,b}.ts
    ls {a..c}.ts
    grep -E "x(y)" a
    sed -n 1,20p a
    sed -n '5p;6p' a
    sed 's/{a}/b/' a
    git grep -n x
    cat CLAUDE.md
    git diff CLAUDE.md
    git log -- .claude/settings.json
    grep x CLAUDE.md
    wc -l CLAUDE.md
    ls -la .claude
    shasum .git/config
    stat .claude/settings.json
    diff CLAUDE.md AGENTS.md
    [ 1 -eq 1 ] && ls
    git status && git diff --stat
    git log --oneline main..HEAD
    git log --since="2 weeks ago" --author=me
    git log -m -p src/a.ts
    git diff -b src
    find . -type d -name dist -prune -o -type f -print
    cat package.json | jq '.scripts | keys'
    ls *.ts | wc -l
    ls src/**/*.ts
    if [ -f a ]; then cat a; else echo none; fi
    if git diff --quiet; then echo clean; fi
    { ls; }
    echo "a {b} c"
    echo '{"a":1}' | jq .a
    sed -n '10,20p' src/a.ts
    sed -n '/a/p' x
    sed -e 's/a/b/' -e 's/c/d/' x
    jq -r '.a[] | select(.b == "secret") | .c' x.json
    jq --arg v 1 '.a = $v' x.json
    jq -n '{a: 1}'
    jq '.env' x.json
    grep -A 3 foo a.txt
    grep -c credentials src/a.ts
    grep -v '^#' a
    grep -r "password" --include="*.ts" src
    grep -rnE "secret|token" src
    rg -tjs credentials
    rg --type ts "secrets"
    rg foo -g '*.ts'
    rg foo -g '!node_modules'
    ps aux | grep -v grep | grep node
    ps -p 123 -o command=
    ps axo pid,etime
    ls -la ~/proj 2>/dev/null
    echo hi >&2
    which -a node
    command -v node
    git show HEAD~1:src/a.ts
    git blame -L 10,20 src/a.ts
    git diff main...HEAD -- . ':!package-lock.json'
    date -u +%Y-%m-%dT%H:%M:%SZ
    tree -I node_modules
    du -sh node_modules/* | sort -h | tail
    sed 's/re/we /' a
    sed -e '1d' -e '$d' a
    sed 's/e /w b/' a
    sed 's|/usr/w |e |g' a
    sed '/^#/d;/^$/d' a
    sed 's/\/e /b/' a
    sed -E 's/(a|b){2}/w c/' a
    git diff HEAD~1 -- src/a.ts | head -50
    git show HEAD:package.json
    git log --oneline -20 --grep="credentials"
    grep -rn "API_KEY" src
    grep -rn "password" . --include='*.ts'
    rg -l "BEGIN PRIVATE KEY" test
    rg "id_rsa" docs
    grep "\.env" .gitignore
    grep -q '^\.env$' .gitignore
    find . -type f -name "*.snap" | wc -l
    cat package.json | jq -r '.scripts.test'
    cat tsconfig.json
    ls -la ~/proj
    node --version
    ps aux | grep node
    ps -o pid,etime,command -p 123
    ps axo pid,command
    sed -n '/start/,/end/p' src/a.ts
    sort -t, -k2 a | uniq -c | sort -rn | head
    echo "done"
    test -f .env && echo yes
    echo {1..5}
    echo file{1,2}.txt
    git log --format='%h %s (%an)'
    git log -S"process.env" --oneline
    git log -G 'secret' -- src
    git config user.name
    git remote -v
    git rev-parse --show-toplevel
    git worktree list
    git ls-files | grep -i secret
    git grep -n "credentials"
    jq '.env' package.json
    jq '.a.credentials' x.json
    jq -r '.data["api.key"]' x.json
    file a
    stat a
    du -sh node_modules
    df -h
    which node
    date +%s
    date -d yesterday
    uname -a
    hostname
    vim --version
    officemates --help
  `)
})

describe('work inside the project', () => {
  staysQuiet(String.raw`
    awk '{print $1}' a
    git checkout -b fix/secrets
    git switch -c credentials
    git commit -m "fix .env loading"
    git commit -m "credentials"
    NODE_OPTIONS=--max-old-space-size=4096 npm run build
    NODE_OPTIONS="--max-old-space-size=4096 --trace-warnings" npm test
    PYTHONPATH=src pytest
    PYTHONPATH=. python app.py
    PYTHONPATH=src:lib python -m app
    git -c core.pager=cat log
    git -c core.pager= log
    export NODE_OPTIONS=--max-old-space-size=4096
    for f in src/*.ts; do wc -l $f; done
    for f in a b c; do echo $f; done
    if [[ -f package.json ]]; then echo yes; fi
    while read l; do echo "$l"; done < a.txt
    case $1 in a) echo x;; b) echo y;; esac
    a=(1 2 3); echo \${a[0]}
    arr=($(ls)); echo x
    echo $((1+2))
    echo $(( (1+2) * 3 ))
    echo $(((1+2)*3))
    awk '$1 > 5 {print}' a
    awk '$1 > "abc" {print $2}' a
    awk -F: '{print $1}' a
    awk 'BEGIN{FS=","} {print $1 > "/dev/stderr"}' a
    awk '{a[$1]++} END{for(k in a) print k, a[k]}' x
    curl -s http://localhost:3000/x
    curl -s "http://localhost:$PORT/health"
    PORT=3000; curl "http://localhost:$PORT/x"
    curl -O https://raw.githubusercontent.com/o/r/main/a.png
    curl -s https://api.github.com/repos/a/b
    curl -s https://api.github.com/repos/a/b | jq .name
    curl -o /tmp/x.tgz https://registry.npmjs.org/x/-/x-1.0.0.tgz
    wget https://files.pythonhosted.org/a.tgz
    ls src | xargs wc -l
    ls | xargs -I{} echo {}
    ls | xargs -I{} sh -c 'echo {}'
    git ls-files | xargs grep TODO
    find . -name "*.ts" -exec grep -l TODO {} +
    find . -name "*.ts" -exec wc -l {} \;
    find src -name "*.ts" -exec sed -i s/a/b/ {} +
    docker run --rm -v "$PWD:/app" node:20 npm test
    docker run --rm -v $(pwd):/app node:20 npm test
    docker run --rm -v ./data:/data pg
    docker run -d -v pgdata:/var/lib/postgresql/data postgres
    docker run --rm -it alpine sh
    docker compose exec web ls
    docker compose run --rm web npm test
    docker compose exec db psql -c "select 1"
    docker compose up -d
    docker ps
    docker cp c:/x ./out
    docker logs -f x
    npm pkg get scripts
    npm config get registry
    npm explore x -- ls
    git fetch origin
    git ls-remote origin
    git fetch origin "$BRANCH"
    git difftool --help
    yq .a x.yml
    yq -i .a=1 config.yml
    jq .a=1 x.json > y.json
    jq .a=1 x.json | sponge x.json
    npx prettier --write src
    npx prettier --check CLAUDE.md
    sd a b src/a.ts
    ln -s a b
    cp -r src out
    pip install -r requirements.txt
    pip install -e .
    pip install '.[dev]'
    uv run app.py
    uv run pytest
    uvx ruff check
    uvx --from ruff ruff check
    npx tsc --noEmit
    npx eslint src/a
    npx @scope/pkg
    npx vite build
    npx -p typescript tsc
    make -f Makefile.dev build
    make -j4
    tar czf out.tgz src
    zip -r out.zip src
    zip -rq out.zip src
    fd -e ts
    fd . src -x wc -l
    python3 -c "import json; print(json.load(open('package.json')))"
    python3 -c "from os import path; print(path.join('a','b'))"
    python3 -c "import os; print(os.environ['HOME'])"
    python3 -c "from os import environ; print(environ['HOME'])"
    python3 -c "open('out.txt','w').write('x')"
    python3 -c "print(open('CLAUDE.md').read())"
    node -e "console.log(require('./package.json').version)"
    node -e "console.log(process.env.HOME)"
    node -e "require('fs').writeFileSync('out.json','{}')"
    node -e "console.log(require('fs').readFileSync('CLAUDE.md','utf8'))"
    git add CLAUDE.md
    less CLAUDE.md
    bat CLAUDE.md
    code CLAUDE.md
    shellcheck .husky/pre-commit
    time ls
    while ! nc -z localhost 5432; do sleep 1; done
    if [[ $a == b && $c != d ]]; then echo hi; fi
    case "$x" in a|b) echo 1;; *) echo 2;; esac
    npm run test -- --grep "secrets"
    npm test -- -t "credentials"
    poetry run pytest -k secrets
    ag secrets src
    gh pr list --search credentials
    git stash push -m "wip secrets"
    cat <<'E' > a.md⏎(x) *(y) $(z)⏎E
    sed -i '' 's/foo/bar/g' src/a.ts
    sed '1!G;h;$!d' a
    sed 's/[/]/x/g' a
    sed '/x/a\⏎ e foo' a
    for i in 1; do x=1; done
    for f in a b; do n=$(basename $f); echo $n; done
    if true; then FOO=bar npm test; fi
    for f in *.ts; do out="\${f%.ts}.js"; echo "$out"; done
    while read -r l; do n=$((n+1)); done < a
    x=1; while true; do x=$((x+1)); break; done
    for i in 1 2; do sum[$i]=$((i*2)); done
    x[1]=a
    arr[$i]="$name"
    arr[\${#arr[@]}]=x
    arr[0]+=1
    declare -A m; m[foo]=bar; echo \${m[foo]}
    nc -z localhost 5432
    nc -zv 127.0.0.1 80
    for f in src/*.ts; do count=$(wc -l < "$f"); echo "$f $count"; done | sort -n
    export NODE_ENV=test && npm test
    if [ -f .nvmrc ]; then nvm use; fi
    VAR=$(git rev-parse HEAD); echo "$VAR"
    npm run build 2>&1 | tail -20
    git add -A && git commit -m "Fix secrets handling"
    git commit -m "Remove .env from repo"
    git commit -m "db:reset script"
    git stash
    git checkout main -- src/a.ts
    git merge main
    git switch -c feature/token-refresh
    echo ".env" >> .gitignore
    printf '.env\n' >> .gitignore
    find . -name "*.ts" -not -path "./node_modules/*" | xargs grep -l "token"
    node -e "console.log(process.version)"
    python3 -c "import json,sys; print(json.load(sys.stdin)['a'])" < x.json
    python -m pytest -q tests/test_env.py
    python -m pip install -r requirements.txt
    pytest -k "credentials or secrets"
    NODE_OPTIONS="--max-old-space-size=8192 --no-warnings" npx vitest run
    NODE_OPTIONS=--trace-warnings node a.js
    PYTHONPATH=. pytest
    PYTHONUNBUFFERED=1 python app.py
    DEBUG=* npm test
    CI=1 npm test
    docker compose logs web
    docker build -t x .
    docker run --rm -v "$PWD":/app -w /app node:22 npm test
    docker run --rm -v $(pwd):/app node:22 ls
    docker compose exec web python manage.py showmigrations
    curl -s http://localhost:3000/health
    curl -o out.json https://api.github.com/x.json
    curl -O http://localhost:3000/data.csv
    wget http://127.0.0.1:8080/data.csv
    sed -i '' 's/foo/bar/' src/a.ts
    awk -F: '{print $1 > "out.txt"}' a
    awk 'NR>1 && $3 > 5' a
    awk 'BEGIN{FS=","} {sum+=$2} END{print sum}' a.csv
    tar -czf out.tgz dist
    cp -r src/a src/b
    mkdir -p src/x && touch src/x/y.ts
    ln -s ../a.ts src/b.ts
    ln -sf dist/cli.mjs bin/x
    xargs -n1 basename < files.txt
    ls | xargs -I{} mv {} {}.bak
    npx eslint src --fix
    npx prettier --check .
    npx playwright test --headed
    npm ls react
    npm outdated
    pnpm install
    uvx ruff check .
    make build
    make -j4 test
    go run ./cmd/x
    tsc -p . --outDir dist
    (cd web && npm run build)
    cd web && npm run build
    cd ..
    echo $PATH
    echo '{ "a": 1 }' > x.json
    cat > src/x.ts <<'EOF'⏎const a = process.env.FOO⏎EOF
    cat <<EOF > notes.md⏎$(date)⏎EOF
    [ -d node_modules ] || npm ci
    [[ "$a" == "b" ]] && echo ok
    if [[ $(git status --porcelain) ]]; then echo dirty; fi
    case "$1" in start) echo s;; stop) echo t;; esac
    echo $((1 + 2))
    echo "$(( (1+2) * 3 ))"
    i=0; (( i++ )); echo $i
    let i=i+1
    git -c color.ui=always diff
    git -c core.pager=cat log -3
    git tag v1.2.3
    git rm --cached .env
    perl -pi -e 's/foo/bar/g' src/a.ts
    perl -ne 'print if /open/' a
    ruby -e 'puts 1'
    jq '.a = 1' x.json > y.json
    yq '.services' docker-compose.yml
    yq -i '.a = 1' config.yml
    base64 -d x.b64 > y
    xxd a | head
    sleep 5
    tmux ls
    gdb -batch -ex bt -ex 'info registers' ./a core
    hyperfine --warmup 3 'node a.js'
    watch -n 1 ls
    diff <(sort a) <(sort b)
    comm -12 <(sort a) <(sort b)
    while read -r f; do echo "$f"; done < files.txt
    npm test 2>&1 | tee out.log
    gh pr list --state open
    gh run view --log-failed
    psql -c "select * from users limit 5"
    sqlite3 x.db ".tables"
    sqlite3 x.db "select count(*) from a"
    npm run db:generate
    npx prisma generate
    npx prisma migrate status
    npm run migrate:status
    rails routes
    bundle exec rspec
    php artisan route:list
    php -l a.php
    composer install
    mvn test
    ./gradlew test
    xcodebuild -list
    node dist/cli.mjs --version
    node dist/cli.mjs --help
    node dist/cli.mjs status
    officemates status
    officemates allow --help
    npx tsx src/cli/main.ts --help
    vim x
    hyperfine 'npm test'
    hyperfine --warmup 3 'ls' 'cat x'
    sqlite3 x.db '.schema'
    perl -ne 'print if /x/' a
    perl -0777 -pe 's/a/b/' a
    php -r 'echo 1;'
    tar -czf x.tgz src
    tar -tf x.tgz
    git rm --cached -r dist
    terraform fmt
    terraform validate
  `)
})

describe('secret files and loaders behind the same words still ask', () => {
  asks(
    'Reads secret file .env',
    `
    rg TOKEN .env
    rg -e TOKEN .env
    rg -n -C 3 TOKEN .env
    grep -f .env x
    grep -e a -- .env
    grep -A 2 x .env
    jq . .env
    jq --slurpfile a .env . x
    git show HEAD:.env
    git log -p -- .env
    git grep x -- .env
    git checkout -b x && cat .env
  `,
  )
  asks(
    'Prints the environment of running processes',
    `
    ps e
    ps auxe
    ps -E
    ps -o pid e
  `,
  )
  asks(
    'Sets NODE_OPTIONS',
    `
    NODE_OPTIONS=--require=./x.js npm test
    NODE_OPTIONS="--max-old-space-size=4096 --require ./x.js" npm test
    NODE_OPTIONS=$X npm test
  `,
  )
  asks(
    'Sets PYTHONPATH',
    `
    PYTHONPATH=/tmp/x pytest
    PYTHONPATH=$X pytest
  `,
  )
  asks(
    'Sets git options that can run other programs',
    `
    git -c core.pager='sh -c x' log
    git -c core.pager=./x log
  `,
  )
  asks(
    'Opens a raw network connection',
    `
    nc -z evil.com 80
    nc localhost 5432
  `,
  )
  asks('Resets or drops a database', 'npm run db:reset')
  asks('Pipes text into sh', 'echo db:reset | sh')
})
