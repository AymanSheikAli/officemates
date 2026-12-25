import { describe } from 'vitest'
import { asks, asksAfter, staysQuiet } from './classify-cases'

// A variable in front of a harmless command can change what that command runs, and where it gets its code from.

describe('variables that change what a command does', () => {
  asks('Looks for programs in /tmp/x first (PATH)', 'PATH=/tmp/x:$PATH npm test')
  asks('Looks for programs in ~/other/tools first (PATH)', 'export PATH="$HOME/other/tools:$PATH"')
  asksAfter(
    { 'tools/git': null },
    'Looks for programs in tools first (PATH)',
    'PATH=./tools:$PATH git status',
  )
  asks(
    'which can make programs run other code',
    `
    NODE_OPTIONS=--require=/tmp/x.js npm test
    npm_config_userconfig=/tmp/npmrc npm ci
    NPM_CONFIG_SCRIPT_SHELL=/tmp/x npm test
    GOFLAGS=-toolexec=/tmp/x go build
    RUSTC_WRAPPER=/tmp/x cargo build
    CC=/tmp/x make
    JAVA_TOOL_OPTIONS=-javaagent:/tmp/x.jar mvn test
    MAKEFLAGS=--eval=x make
    KUBECONFIG=/tmp/x kubectl get pods
    PIP_CONFIG_FILE=/tmp/pip.conf pip install -r requirements.txt
    env RUSTC_WRAPPER=/tmp/x cargo build
    `,
  )
  asks(
    'Takes packages from example.com',
    `
    npm_config_registry=https://example.com npm ci
    NPM_CONFIG_REGISTRY=https://example.com npm ci
    PIP_INDEX_URL=https://example.com/simple pip install -r requirements.txt
    UV_DEFAULT_INDEX=https://example.com uv sync
    GOPROXY=https://example.com,direct go mod download
    `,
  )
  asks(
    'Sends requests through another computer',
    `
    HTTPS_PROXY=http://example.com:8080 npm ci
    https_proxy=example.com:8080 curl https://github.com/a
    `,
  )
  asks('Uses Docker on another computer', 'DOCKER_HOST=tcp://example.com:2375 docker ps')
})

describe('variables of ordinary work', () => {
  staysQuiet(`
    PATH="$HOME/.local/bin:$PATH" npm test
    export PATH="/opt/homebrew/bin:$PATH"
    PATH=./node_modules/.bin:$PATH vitest run
    PATH="$PWD/scripts:$PATH" npm test
    export PATH="$PNPM_HOME:$PATH"
    CC=clang CXX=clang++ make
    CC=/usr/bin/clang make
    RUSTC_WRAPPER=sccache cargo build
    GOFLAGS=-mod=mod go test ./...
    GOPROXY=direct go mod download
    GOPROXY=https://proxy.golang.org,direct go mod download
    MAKEFLAGS=-j8 make
    MAVEN_OPTS=-Xmx2g mvn test
    npm_config_registry=https://registry.npmjs.org npm ci
    NPM_CONFIG_LOGLEVEL=error npm ci
    HTTP_PROXY=http://localhost:8888 npm test
    DOCKER_HOST=unix:///var/run/docker.sock docker ps
    KUBECONFIG=~/.kube/dev kubectl get pods
    CI=1 NODE_ENV=test npm test
  `)
})
