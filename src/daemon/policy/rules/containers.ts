// Rules for docker, podman, compose, kubectl and helm. A command inside a new container is reviewed only for what it
// can do outside of it: to other systems, and to the folders of this computer that the container was given.

import { isStdinPath } from '../code/run-code'
import { checkWriteTarget, outsideRoot } from '../files/access'
import { coversSession, inProject, isTempPath, resolvePath } from '../files/paths'
import { firstPositional, parseFlags, valuesOf } from '../shell/options'
import { shellQuote, textWord, words } from '../shell/words'
import { add, addTaint, cloneEnv, newState } from '../state'
import { setOf, snippet, wordSet } from '../text'
import type { Call, Env, IO, RuleTable, State, XWord } from '../types'
import { copiesInto } from './copies'
import { usesImage } from './new-packages'

export const CONTAINER_RULES: RuleTable = [
  ['docker podman nerdctl finch container', dockerRules],
  ['apptainer singularity', apptainerRules],
  ['docker-compose podman-compose', ({ name, args, env, st, io }) => composeRules(name, args, env, st, io)],
  ['kubectl oc k', kubectlRules],
  ['helm', helmRules],
]

function helmRules({ args, st }: Call): void {
  const [verb = '', action = ''] = parseFlags(args).positional.map((w) => w.text)
  if (/^(?:install|upgrade|uninstall|delete|del|un|rollback)$/.test(verb))
    add(st, `Changes a Kubernetes deployment (helm ${verb})`)
  else if (verb === 'plugin' && /^(?:install|update)$/.test(action))
    add(st, `Adds a helm plugin, which is code from the internet (helm plugin ${action})`)
}

/** apptainer run docker://acme/tool */
function apptainerRules({ name, args, st }: Call): void {
  const [verb, ...rest] = parseFlags(
    args,
    wordSet('-B --bind -H --home -W --pwd --env --env-file'),
  ).positional
  const from = verb && /^(?:run|exec|shell|pull|build|test)$/.test(verb.text) ? rest : []
  const image = from.find((w) => /^\w+:\/\//.test(w.text))
  if (image) usesImage(`${name} ${verb?.text}`, image, st)
}

function dockerRules({ name, args, env, st, io }: Call): void {
  const global = wordSet('--context -c -H --host --config -l --log-level --tlscacert --tlscert --tlskey')
  const i = firstPositional(args, global)
  let sub = args[i]?.text ?? ''
  let rest = args.slice(i + 1)
  let label = `${name} ${sub}`
  // `docker container run` is `docker run`.
  const verb = rest[0]?.text ?? ''
  if (
    /^(?:container|image)$/.test(sub) &&
    /^(?:run|create|exec|cp|export|save|build|push|pull|import|kill|stop|rm)$/.test(verb)
  ) {
    label = `${label} ${verb}`
    sub = verb
    rest = rest.slice(1)
  }
  const r = words(rest)
  if (/^(?:rm|rmi|stop|kill|push)$/.test(sub))
    add(st, `Stops, removes or publishes containers or images (${label})`)
  else if (
    /^(?:container|image|volume|network|builder|system|buildx|context|plugin|secret|config|service|stack|swarm|node)$/.test(
      sub,
    )
  ) {
    const action = r.find((x) => !x.startsWith('-')) ?? ''
    if (/^(?:rm|remove|prune|stop|kill|push|leave|delete)$/.test(action)) {
      add(st, `Stops, removes or publishes containers or images (${label} ${action})`)
    }
    const device = r.map((x) => /(?:^|=|,)device=([^,]+)/.exec(x)?.[1]).find((x) => x)
    if (sub === 'volume' && device && outsideRoot([textWord(device)], env, st))
      add(st, `Gives a container access to the host (${label} ${action})`)
  } else if (sub === 'compose') composeRules(`${name} compose`, rest, env, st, io)
  const builds = sub === 'build' || (sub === 'buildx' && r.includes('build'))
  if (builds && r.includes('--push')) add(st, `Publishes an image (${label} --push)`)
  if (sub === 'run' || sub === 'create' || sub === 'exec') containerRun(label, sub, rest, env, st, io)
  if (/^(?:run|create|pull)$/.test(sub)) {
    const image = rest[firstPositional(rest, CONTAINER_VALUE)]
    if (image) usesImage(label, image, st)
  }
  fromTheInternet(label, sub, rest, st)
  if (sub === 'cp') containerCopy(label, rest, env, st)
  // Only podman's build takes -v; in docker -v is not an option of build.
  if (builds) containerAccess(label, rest, env, st)
  if (builds || /^(?:save|export|run|create)$/.test(sub)) {
    const f = parseFlags(
      rest.slice(0, /^(?:run|create)$/.test(sub) ? firstPositional(rest, CONTAINER_VALUE) : undefined),
      CONTAINER_OUTPUT,
    )
    const outs = [
      'output',
      'iidfile',
      'cidfile',
      'metadata-file',
      ...(builds || /^(?:save|export)$/.test(sub) ? ['o'] : []),
    ]
    for (const out of valuesOf(f, ...outs)) {
      const path = /(?:^|,)dest=([^,]+)/.exec(out)?.[1] ?? (/^type=/.test(out) ? '-' : out)
      if (path !== '-') checkWriteTarget(textWord(path), env, st)
    }
  }
}

/** Images, build folders and settings that docker takes from an address: docker build https://example.com/x.git */
function fromTheInternet(label: string, sub: string, rest: XWord[], st: State): void {
  const [action, name] = parseFlags(rest, CONTAINER_VALUE).positional
  if (
    /^(?:plugin|extension|model|mcp)$/.test(sub) &&
    /^(?:install|run|pull|gateway)$/.test(action?.text ?? '')
  )
    add(st, `Runs code from the internet: ${snippet(name?.text ?? '', 60)} (${label} ${action?.text})`)
  if (/^(?:service|stack)$/.test(sub) && /^(?:create|deploy|update|up)$/.test(action?.text ?? ''))
    add(st, `Starts services on every computer of a swarm (${label} ${action?.text})`)
  if (
    /^(?:build|buildx|bake|import|play|kube|load)$/.test(sub) &&
    rest.some((w) => ADDRESS.test(w.text) && !/^--(?:build-arg|label|tag|cache)/.test(w.text))
  )
    add(st, `Runs what an address on the internet says (${label})`)
}
const ADDRESS = /^(?:--?[\w-]+=)?(?:(?:https?|git|ssh|oci|docker):\/\/|git@|github\.com\/)/

function composeRules(label: string, args: XWord[], env: Env, st: State, io: IO): void {
  const i = firstPositional(args, COMPOSE_VALUE)
  const action = args[i]?.text ?? ''
  const rest = args.slice(i + 1)
  if (args.some((w, k) => /^(?:-f|--file)$/.test(args[k - 1]?.text ?? '') && (isStdinPath(w.text) || w.proc)))
    add(st, `Starts containers from settings that are not checked here (${label} -f -)`)
  if (args.slice(0, i).some((w) => ADDRESS.test(w.text)))
    add(st, `Runs what an address on the internet says (${label} -f)`)
  if (/^(?:down|rm|kill|stop)$/.test(action)) add(st, `Stops or removes containers (${label} ${action})`)
  if (action === 'down' && rest.some((w) => w.text === '-v' || w.text === '--volumes'))
    add(st, 'Deletes container volumes and their data')
  if (action === 'run' || action === 'exec') containerRun(`${label} ${action}`, action, rest, env, st, io)
  if (action === 'cp') containerCopy(label, rest, env, st)
}

/** docker and compose options followed by a separate value, to find the image or service after them. */
const CONTAINER_VALUE = wordSet(`
  -a -c -e -h -l -m -p -u -v -w --add-host --annotation --arch --attach --authfile --blkio-weight
  --blkio-weight-device --cap-add --cap-drop --cgroup-conf --cgroup-parent --cgroupns --cgroups --cidfile
  --conmon-pidfile --cpu-count --cpu-percent --cpu-period --cpu-quota --cpu-rt-period --cpu-rt-runtime --cpu-shares
  --cpus --cpuset-cpus --cpuset-mems --creds --decryption-key --detach-keys --device --device-cgroup-rule
  --device-read-bps --device-read-iops --device-write-bps --device-write-iops --dns --dns-option --dns-search
  --domainname --entrypoint --env --env-file --env-from-file --env-merge --expose --gidmap --gpus --group-add
  --group-entry --health-cmd --health-interval --health-on-failure --health-retries --health-start-interval
  --health-start-period --health-timeout --hostname --hosts-file --hostuser --image-volume --index --init-ctr
  --init-path --io-maxbandwidth --io-maxiops --ip --ip6 --ipc --isolation --kernel-memory --label --label-file --link
  --link-local-ip --log-driver --log-opt --mac-address --memory --memory-reservation --memory-swap
  --memory-swappiness --mount --name --net --network --network-alias --oom-score-adj --os --passwd-entry
  --personality --pid --pidfile --pids-limit --platform --pod --pod-id-file --preserve-fds --publish --pull
  --rdt-class --requires --restart --retry --retry-delay --runtime --scale --sdnotify --seccomp-policy --secret
  --security-opt --shm-size --shm-size-systemd --stop-signal --stop-timeout --storage-opt --subgidname --subuidname
  --sysctl --systemd --timeout --tmpfs --tz --uidmap --ulimit --umask --unsetenv --user --userns --uts --variant
  --volume --volume-driver --volumes-from --workdir
`)
const COMPOSE_VALUE = wordSet(`
  -f --file -p --project-name --env-file --profile --project-directory --parallel --progress --ansi
`)

const CONTAINER_OUTPUT = wordSet(`
  -o --output --iidfile --cidfile --metadata-file -t --tag -f --file --build-arg --target --platform
`)

/** What a throwaway container can still do to the world outside it. */
const REACHES_OUT =
  /database|migration|Publish|Pushes|Sends|Kubernetes|infrastructure|cloud CLI|another computer/i
/** The same, and what it can do to a folder of this computer that it was given. */
const REACHES_FOLDERS = new RegExp(
  `${REACHES_OUT.source}|^(?:Deletes|Force-deletes|Discards|Adds|Installs|Downloads and runs|Runs code)\\b`,
  'i',
)
/** A path in a container says nothing about this computer: docker exec web python /app/x.py. */
const ABOUT_ITS_PATHS = /^Runs code from outside the project/

/** Host folders and files given to a container: -v SRC:DST, -vSRC:DST, -itv SRC:DST, --mount source=SRC. */
function mountSources(args: XWord[]): XWord[] {
  const out: XWord[] = []
  args.forEach((w, i) => {
    const joined = /^(?:-[a-uw-z]*v=?|--(?:volume|mount)=)(.+)$/i.exec(w.text)?.[1]
    const separate = /^(?:-[a-uw-z]*v|--volume|--mount)$/i.test(w.text) ? args[i + 1] : undefined
    const value = joined !== undefined ? { ...w, text: joined } : separate
    if (!value) return
    const named = /(?:^|,)(?:source|src)=([^,]+)/.exec(value.text)?.[1]
    if (named !== undefined) out.push({ ...value, text: named })
    else if (!/^type=/.test(value.text)) out.push({ ...value, text: value.text.split(':')[0] ?? '' })
  })
  return out
}

/** Mounts of folders outside the project, and options that open the host to a container. */
function containerAccess(label: string, args: XWord[], env: Env, st: State): void {
  const a = words(args)
  const value = (x: string, i: number) => (x.includes('=') ? x.slice(x.indexOf('=') + 1) : (a[i + 1] ?? ''))
  const open = a.some(
    (x, i) =>
      x === '--privileged' ||
      x === '--use-api-socket' ||
      /^--device(?:=|$)/.test(x) ||
      (/^--(?:pid|ipc|userns|uts)(?:=|$)/.test(x) && value(x, i) === 'host') ||
      (/^--cap-add(?:=|$)/.test(x) &&
        /^(?:CAP_)?(?:ALL|SYS_ADMIN|SYS_PTRACE|SYS_MODULE|SYS_RAWIO|DAC_READ_SEARCH)$/i.test(value(x, i))),
  )
  const outside = mountSources(args).some((w) => {
    if (w.dyn) return true
    // A plain word is a named volume.
    if (!/^[/.~]/.test(w.text)) return false
    const abs = resolvePath(w.text, env.cwd, st.ctx)
    return !abs || (!inProject(abs, st.ctx) && !isTempPath(abs))
  })
  if (open || outside) add(st, `Gives a container access to the host (${label})`)
}

/** The command a container runs. In a fresh container only what gets out of it matters (`gets`). */
function containerCommand(argv: XWord[], gets: RegExp | undefined, env: Env, st: State, io: IO): void {
  if (!argv.length) return
  const inner: IO = { piped: io.piped, prev: io.prev }
  if (io.stdinText !== undefined) inner.stdinText = io.stdinText
  const own: State = { ...newState(st.ctx, st.walker), depth: st.depth, background: st.background }
  st.walker.argv(argv, cloneEnv(env), own, inner)
  if (!gets && own.taint) addTaint(st, own.taint)
  for (const r of own.reasons) if ((!gets || gets.test(r)) && !ABOUT_ITS_PATHS.test(r)) add(st, r)
}

/** docker run/exec and compose run/exec: options, then the image or service, then the command. */
function containerRun(label: string, verb: string, args: XWord[], env: Env, st: State, io: IO): void {
  containerAccess(label, args, env, st)
  const i = firstPositional(args, CONTAINER_VALUE)
  const at = args.findIndex((w, k) => k < i && /^--entrypoint(?:=|$)/.test(w.text))
  const entry = at >= 0 ? (args[at]?.text.split('=')[1] ?? args[at + 1]?.text) : undefined
  const command = args.slice(i + 1)
  if (entry && /\s/.test(entry)) {
    // compose splits the text into words
    const code = [entry, ...command.splice(0).map((w) => shellQuote(w.text))].join(' ')
    command.push(...['sh', '-c', code].map(textWord))
  } else if (entry) command.unshift(textWord(entry))
  // The image starts composer itself: docker run composer:2 install.
  else if (
    /^composer(?::|$)/.test(args[i]?.text ?? '') &&
    !/^(?:composer|sh|bash)$/.test(command[0]?.text ?? '')
  )
    command.unshift(textWord('composer'))
  // The services of compose usually get the project folder.
  const folders = /\bcompose\b/.test(label) || mountSources(args.slice(0, i)).length > 0
  const gets = verb === 'run' ? (folders ? REACHES_FOLDERS : REACHES_OUT) : undefined
  if (/^(?:run|exec)$/.test(verb)) containerCommand(command, gets, env, st, io)
}

/** docker cp CONTAINER:PATH DEST writes on this machine. */
function containerCopy(label: string, args: XWord[], env: Env, st: State): void {
  const [src, dest] = parseFlags(args, setOf('--index')).positional
  if (!src || !dest || dest.text === '-' || /^[^/.~][^/]*:/.test(dest.text)) return
  const covers = !dest.dyn && coversSession(dest.text, env, st)
  checkWriteTarget(dest, env, st, !covers)
  if (!dest.dyn && (covers || /\/\.{0,2}$/.test(dest.text))) copiesInto(dest.text, [src], label, env, st)
}

function kubectlRules({ name, args, st }: Call): void {
  const global = wordSet(`
  -n --namespace --context --cluster --kubeconfig -s --server --user --token --as --as-group
  --request-timeout --certificate-authority --client-certificate --client-key
`)
  const i = firstPositional(args, global)
  const sub = args[i]?.text ?? ''
  const r = words(args.slice(i + 1))
  const mutating =
    /^(?:delete|apply|exec|scale|patch|replace|create|edit|drain|cordon|uncordon|taint|rollout|set|cp|run|expose|autoscale|label|annotate|attach|debug|certificate)$/
  if (mutating.test(sub)) add(st, `Changes or runs things in a Kubernetes cluster (${name} ${sub})`)
  else if (sub === 'krew' && /^(?:install|upgrade)$/.test(r[0] ?? ''))
    add(st, `Adds a kubectl plugin, which is code from the internet (${name} krew ${r[0]})`)
  else if (
    (sub === 'get' || sub === 'describe') &&
    r.some((x) => /^secrets?(?:\/|$)/.test(x) || x === 'secret' || x === 'secrets')
  ) {
    add(st, `Reads Kubernetes secrets (${name} ${sub} secret)`)
  }
}
