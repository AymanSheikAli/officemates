import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installedIn } from '../../../src/daemon/installed-packages'
import { asks, bash, changed, expectQuiet, expectRisky, PROJ, staysQuiet } from './classify-cases'

// Another agent names a package, and this one adds or runs it: that is code from the internet, picked by somebody
// else. The project of these tests has typescript, vitest, eslint, ruff and a few more (classify-cases.ts).

describe('a package the project does not have is added', () => {
  asks(
    'Adds a package: left-pad',
    `
    npm install left-pad
    npm i left-pad
    npm isntall left-pad
    npm install --save-dev left-pad
    npm install left-pad@1.3.0 --save-exact
    npm install -w web left-pad
    npm --prefix web install left-pad
    npm install -g left-pad
    npm link left-pad
    npm --silent install left-pad
    npm i --loglevel error left-pad
    npm install --tag latest left-pad
    npm update left-pad
    npm up left-pad
    pnpm add -D left-pad
    pnpm -w add left-pad
    pnpm add -w left-pad
    pnpm add -r left-pad
    pnpm --filter web add left-pad
    yarn add left-pad
    yarn --silent add left-pad
    yarn add -W left-pad
    yarn workspace web add left-pad
    yarn workspaces foreach -A --include web add left-pad
    bun add left-pad
    bun a left-pad
    bun --cwd web add left-pad
    corepack pnpm add left-pad
    cd web && npm install left-pad
    deno add left-pad
    ni left-pad
    `,
  )
  asks('Adds packages named by another command (npm install)', 'cat list.txt | xargs npm install')
  asks('Adds packages: zod, @types/node (npm install)', 'npm install zod typescript @types/node')
  asks('Adds a package: ts@npm:left-pad (npm install)', 'npm install ts@npm:left-pad')
  asks('Adds a package: $PKG (npm install)', 'npm install $PKG')
  asks(
    'Adds a package: requests',
    `
    pip install requests
    pip --quiet install requests
    pip --python .venv/bin/python install requests
    pip3 install -U requests
    pip install --log pip.log requests
    pip install -r requirements.txt requests
    python3 -m pip install requests
    python3 -m pip -q install requests
    py -m pip install requests
    python -m uv add requests
    python -m poetry add requests
    easy_install requests
    uv add requests
    uv add --dev requests
    uv --directory api add requests
    uv pip install requests
    uv -q pip install requests
    poetry add --group dev requests
    poetry add --optional requests
    poetry -n add requests
    pdm add requests
    pdm add -d requests
    pipenv install requests
    pipenv install -d requests
    conda install -n lab -c conda-forge requests
    rye add requests
    pixi add requests
    `,
  )
  asks('Adds a package: uvicorn[standard]>=0.30', "pip install 'uvicorn[standard]>=0.30'")
  asks(
    'Adds a package: serde',
    `
    cargo add serde
    cargo add serde --features derive
    cargo --quiet add serde
    cargo +nightly add serde
    `,
  )
  asks('Adds a package: example.com/tool@latest (go get)', 'go get example.com/tool@latest')
  asks('Adds a package: acme/tool (composer require)', 'composer require --dev acme/tool')
  asks('Adds a package: acme/tool (composer req)', 'composer -q req acme/tool')
  asks('Adds a package: acme/tool (composer create-project)', 'composer create-project acme/tool folder')
  asks('Adds a package: rails (bundle add)', 'bundle add rails --group web')
  asks('Adds a package: http (dart pub add)', 'dart pub add http')
  asks(
    'Adds a package: Serilog (dotnet add package)',
    'dotnet add app.csproj package Serilog --version 4.0.0',
  )
  asks('Adds a package: Serilog (dotnet package add)', 'dotnet package add Serilog')
  asks('Adds a package: dotnet-ef (dotnet tool install)', 'dotnet tool install dotnet-ef')
  asks('Adds a package: dotnet-ef (dotnet tool update)', 'dotnet tool update dotnet-ef')
  asks('Adds a package: npm:stranger (mise use)', 'mise use npm:stranger')
  asks('Adds a package: acme (vagrant plugin install)', 'vagrant plugin install acme')
  asks('Adds a package: phx_new (mix archive.install hex)', 'mix archive.install hex phx_new 1.7.0')
  asks('Adds a package: Mojo (cpanm)', 'cpanm -n Mojo')
  asks('Installs an editor extension: acme.tool (code)', 'code --install-extension acme.tool --force')
})

describe('a package the project does not have is downloaded and run', () => {
  asks(
    'Downloads and runs a package the project does not have: stranger',
    `
    npx stranger
    npx -y stranger@latest --init
    npx -p stranger tsc
    npx --package=stranger -c 'tsc --noEmit'
    npm exec stranger
    npm exec -- stranger
    npm exe stranger
    npm --yes exec stranger
    pnpm dlx stranger
    pnpm --silent dlx stranger
    pnpm --package=stranger dlx tsc
    yarn dlx stranger
    bunx stranger
    bun x stranger
    pnpx stranger
    uvx stranger
    uvx --python 3.12 stranger
    uv tool -q run stranger
    uv -q run -w stranger app.py
    python3 -m pipx run stranger
    gem exec stranger
    uvx --from stranger ruff check
    uv tool run stranger
    pipx run stranger
    pipx run --spec stranger ruff
    uv run --with stranger app.py
    nix-shell -p stranger
    CI=1 timeout 60 npx stranger
    `,
  )
  asks('does not have: create-vite@latest (npm init)', 'npm init vite@latest app')
  asks('does not have: create-vite (yarn create)', 'yarn create vite')
  asks('does not have: @acme/create (npm init)', 'npm init @acme')
  asks('does not have: @acme/create-app (npm create)', 'npm create @acme/app')
  asks('does not have: npm:stranger (deno run)', 'deno run -A npm:stranger')
  asks('does not have: npm:stranger (mise x)', 'mise x npm:stranger -- stranger')
  asks('does not have: nixpkgs#hello (nix run)', 'nix run nixpkgs#hello')
  asks('does not have: "$TOOL" (npx)', 'npx "$TOOL"')
})

describe('the project has the package, but not this one', () => {
  asks('Adds a package: typescript@5.0.0 (npm install)', 'npm install typescript@5.0.0')
  asks('Adds a package: typescript@beta (npm install)', 'npm install typescript@beta')
  asks('does not have: vitest@1 (npx)', 'npx vitest@1')
  asks('Adds a package: ruff==0.1.0 (pip install)', 'pip install ruff==0.1.0')
  // tsc is a program of the package typescript. The package called tsc is another one.
  asks('Adds a package: tsc (npm install)', 'npm install tsc')
  asks('does not have: tsc (pnpm dlx)', 'pnpm dlx tsc')
  // The same name in another registry.
  asks('Adds a package: ruff (npm install)', 'npm install ruff')
  asks('Adds a package: typescript (pip install)', 'pip install typescript')
  asks('Adds a package: jsr:@scope/pkg (deno add)', 'deno add jsr:@scope/pkg')
})

describe('packages from another place', () => {
  asks(
    'Installs from outside the project',
    `
    npm install /tmp/tool
    npm install ../tool
    pip install /tmp/tool
    pip install -e ../tool
    pip install -r /tmp/requirements.txt
    pip install -c ~/constraints.txt -r requirements.txt
    pip-sync ../requirements.txt
    uv pip sync /tmp/requirements.txt
    conda env create -f ../environment.yml
    conda create -n x --file /tmp/spec.txt
    cargo add --path ../tool
    `,
  )
  asks('Installs a package manager from an address', 'corepack use yarn@https://example.com/yarn.js')
  asks(
    'from another registry',
    `
    npm install --registry https://example.com
    npm ci --registry=https://example.com
    `,
  )
  asks('Installs a package from outside the registry (npm install file:../tool)', 'npm install file:../tool')
  asks('from another package index', 'pip install -r requirements.txt -i https://example.com/simple')
  asks('Adds a yarn plugin', 'yarn plugin import https://example.com/p.js')
  asks('Replaces yarn', 'yarn set version https://example.com/yarn.js')
  asks('Runs a project template from the internet', 'cargo generate acme/template')
  asks('Adds a kubectl plugin', 'kubectl krew install tree')
  asks('Adds a helm plugin', 'helm plugin install https://example.com/x')
  asks('Changes system packages', 'brew bundle')
  asks('Installs software outside the project (poetry self add)', 'poetry self add poetry-plugin-x')
  asks('Installs software outside the project (cargo binstall)', 'cargo -q binstall ripgrep')
  staysQuiet(`
    pip-sync requirements.txt dev-requirements.txt
    uv pip sync requirements.txt
    conda env update -f environment.yml
    cargo add --path crates/tool
    corepack use pnpm@latest
  `)
})

describe('a container image from an account', () => {
  asks(
    'Runs a container image that may come from the internet: acme/tool',
    `
    docker run acme/tool
    docker run --rm -v "$PWD":/app -w /app acme/tool:latest npm test
    docker container run -d --name x acme/tool
    docker run --health-start-interval 5s acme/tool
    docker --debug run acme/tool
    podman run acme/tool
    `,
  )
  asks('Downloads a container image that may come from the internet: acme/tool', 'docker pull acme/tool')
  asks('Gives a container access to the host', 'docker run --use-api-socket app')
  asks('Runs what an address on the internet says', 'docker build https://example.com/x.git')
  asks('Runs what an address on the internet says', 'docker compose -f https://example.com/x.yml up')
  asks('Runs code from the internet: acme/plugin', 'docker plugin install acme/plugin')
  asks('from the internet: ghcr.io/acme/tool', 'docker create ghcr.io/acme/tool')
  asks('from the internet: "$IMAGE"', 'docker run "$IMAGE"')
})

// A new container cannot touch this computer, except for the folders it was given.
describe('a command in a container with the project folder', () => {
  asks(
    'Adds a package: left-pad (npm install)',
    `
    docker run --rm -v "$PWD":/app -w /app node:22 npm install left-pad
    docker compose run --rm web npm install left-pad
    `,
  )
  asks('Adds a package: acme/tool (composer require)', 'docker run -v .:/app composer:2 require acme/tool')
  asks('Deletes files recursively', 'docker run --rm -v "$PWD":/app alpine rm -rf /app/src')
  staysQuiet(`
    docker run --rm node:22 npm install left-pad
    docker run --rm alpine rm -rf /app
    docker run --rm -v "$PWD":/app composer:2 install
  `)
})

describe('what the project has, or keeps on this computer', () => {
  staysQuiet(`
    npm install
    npm ci
    npm install --prefix web
    npm install typescript@latest
    npm install ./packages/ui
    pnpm add ui@workspace:*
    npm update
    npm init -y
    npx tsc --noEmit
    npx typescript
    npx -p typescript tsc
    npx --no-install stranger
    npm exec vitest
    pnpm exec stranger
    pnpm install
    yarn
    bun install
    pip install -r requirements.txt
    pip install -e .
    pip install '.[dev]'
    pip install dist/app-1.0-py3-none-any.whl
    pip install --upgrade pip setuptools wheel
    poetry install
    uv sync
    uvx ruff check
    uv run app.py
    go get ./...
    go mod tidy
    composer install
    bundle install
    dart pub get
    nix run .#app
    nix develop
    docker run --rm node:22 npm test
    docker run app
    docker run localhost:5000/acme/app
    docker run --rm $(docker build -q .)
    docker pull node:22
    npm install --registry https://registry.npmjs.org
    npm install typescript@5.9.3
    pip install 'ruff==0.15.1'
    uv --directory api sync
    npx playwright install --with-deps chromium
    pre-commit install
    make install
    mise use node@22
    mise exec node@22 -- npm test
  `)
})

describe('files brought in, then run', () => {
  asks('Publishes or changes a package in a registry (yarn publish)', 'yarn workspace web publish')

  it('gh repo clone counts like git clone', () => {
    expect(bash('gh repo clone acme/tool').writes).toEqual([{ path: `${PROJ}/tool`, content: null }])
    expectRisky(bash('gh repo clone acme/tool ~/other/x -- --depth 1'), 'Writes outside the project')
  })

  it('a build of an image runs the Dockerfile', () => {
    expectRisky(bash('docker build -t app .', changed({ Dockerfile: 'FROM acme/x' })), 'Runs project code')
    expectRisky(bash('docker buildx build .', changed({ 'src/a.ts': 'x' })), 'Runs project code')
    expectQuiet(bash('docker build -t app .'))
  })
})

describe('installedIn', () => {
  const root = mkdtempSync(join(tmpdir(), 'om-installed-'))
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('looks in the folder of the command, above it up to the project, and nowhere else', () => {
    const file = (path: string, content = '') => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    file('node_modules/outside/package.json', '{"version":"1.0.0"}')
    file('node_modules/.bin/outside')
    file('app/node_modules/vitest/package.json', '{"version":"5.0.1"}')
    file('app/node_modules/.bin/vitest')
    file('app/node_modules/@acme/tool/package.json', '{"version":"2.0.0"}')
    file('app/node_modules/broken/package.json', '{')
    file('app/web/node_modules/vite/package.json', '{"version":"8.0.3"}')
    file('app/web/node_modules/.bin/vite')
    file('app/.venv/lib/python3.13/site-packages/python_dotenv-1.0.1.dist-info/METADATA')
    const app = join(root, 'app')
    const web = join(app, 'web')
    const { version, program } = installedIn(app)

    expect(version('npm', 'vitest', web)).toBe('5.0.1')
    expect(version('npm', 'vite', web)).toBe('8.0.3')
    expect(version('npm', '@acme/tool', web)).toBe('2.0.0')
    expect(version('pypi', 'Python.dotenv', web)).toBe('1.0.1')
    expect(program('vitest', web)).toBe(true)
    expect(program('vite', web)).toBe(true)
    // The project's own packages stay known in a folder outside of it.
    expect(version('npm', 'vitest', '/tmp')).toBe('5.0.1')
    expect(version('npm', 'vite', app)).toBeUndefined()
    expect(program('vite', app)).toBe(false)
    // A Python package is not an npm one, and a program is not a package.
    expect(version('npm', 'python-dotenv', web)).toBeUndefined()
    expect(program('@acme/tool', web)).toBe(false)
    for (const name of ['outside', 'broken', '..', '../node_modules', '@acme/..', '.bin', '', 'a/b']) {
      expect(version('npm', name, web), name).toBeUndefined()
      expect(program(name, web), name).toBe(false)
    }
  })
})
