// Rules for tools that change things in the cloud or on GitHub: terraform and similar, the CLIs of cloud providers,
// gh. Containers and clusters are in containers.ts.

import { parseFlags } from '../shell/options'
import { textWord } from '../shell/words'
import { add } from '../state'
import { wordSet } from '../text'
import type { Call, RuleTable } from '../types'
import { bringsFiles } from './git-imports'

export const INFRASTRUCTURE_RULES: RuleTable = [
  ['terraform tofu terragrunt', terraformRules],
  ['pulumi', pulumiRules],
  ['cdk serverless sls sam', deployToolRules],
  ['ansible ansible-playbook', ({ name, st }) => add(st, `Runs automation on other computers (${name})`)],
  ['gh', ghRules],
  [
    `
    aws gcloud gsutil bq az azd eksctl doctl hcloud linode-cli oci ibmcloud vercel netlify firebase wrangler
    fly flyctl heroku railway s3cmd rclone aliyun scw supabase
  `,
    cloudRules,
  ],
]

function terraformRules({ name, args, st }: Call): void {
  const pos = parseFlags(args).positional.map((w) => w.text)
  const hit = pos.find((x) => /^(?:apply|destroy|import|taint|untaint|force-unlock|refresh)$/.test(x))
  if (hit) add(st, `Changes real infrastructure (${name} ${hit})`)
  else if (pos[0] === 'state' && /^(?:rm|mv|push|replace-provider)$/.test(pos[1] ?? '')) {
    add(st, `Changes infrastructure state (${name} state ${pos[1]})`)
  } else if (pos[0] === 'workspace' && pos[1] === 'delete')
    add(st, `Deletes a workspace (${name} workspace delete)`)
}

function pulumiRules({ a, st }: Call): void {
  if (
    /^(?:up|update|destroy|refresh|import|cancel)$/.test(a[0] ?? '') ||
    (a[0] === 'stack' && a[1] === 'rm')
  ) {
    add(st, `Changes real infrastructure (pulumi ${a[0]})`)
  }
}

function deployToolRules({ name, a, st }: Call): void {
  if (/^(?:deploy|destroy|remove|delete|rollback|sync|bootstrap)$/.test(a[0] ?? '')) {
    add(st, `Changes real infrastructure (${name} ${a[0]})`)
  }
}

function ghRules({ args, a, env, st, io }: Call): void {
  const pos = parseFlags(
    args,
    wordSet(`
  -R --repo -X --method -f -F --field --raw-field -H --header --input -q --jq -t --template -b --body -B
  --base --title
`),
  ).positional.map((w) => w.text)
  const sub = pos[0] ?? ''
  const action = pos[1] ?? ''
  if (sub === 'secret' || sub === 'variable') {
    add(st, `Reads or changes GitHub ${sub}s (gh ${sub}${action ? ` ${action}` : ''})`)
    return
  }
  if (sub === 'auth') {
    if (action === 'token' || (action === 'status' && a.some((x) => x === '-t' || x === '--show-token'))) {
      add(st, 'Reveals the GitHub token (gh auth)')
    }
    return
  }
  if (sub === 'api') {
    const methodIdx = a.findIndex((x) => x === '-X' || x === '--method')
    const method =
      methodIdx >= 0
        ? (a[methodIdx + 1] ?? '').toUpperCase()
        : (a
            .find((x) => x.startsWith('--method='))
            ?.slice(9)
            .toUpperCase() ?? '')
    const fields = a.some(
      (x) => /^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/.test(x) || /^-[fF].+/.test(x),
    )
    if ((method && method !== 'GET') || (fields && method !== 'GET'))
      add(st, 'Sends a write request to the GitHub API (gh api)')
    return
  }
  if (sub === 'pr' && (action === 'checkout' || action === 'co'))
    bringsFiles('gh pr checkout', env.cwd, env, st)
  // gh repo clone owner/name [folder] [-- git options]
  if (sub === 'repo' && action === 'clone')
    st.walker.argv([textWord('git'), ...args.slice(1).filter((w) => w.text !== '--')], env, st, io)
  const re = GH_MUTATIONS[sub]
  if (re?.test(action)) add(st, `Changes things on GitHub (gh ${sub} ${action})`)
}

const GH_MUTATIONS: Record<string, RegExp> = {
  release: /^(?:create|delete|delete-asset|upload|edit)$/,
  pr: /^(?:merge|close|create|comment|review|edit|ready|reopen|lock|unlock)$/,
  issue: /^(?:create|comment|close|delete|edit|transfer|reopen|lock|unlock|pin|unpin|develop)$/,
  repo: /^(?:delete|create|edit|rename|archive|unarchive|fork|sync|deploy-key|set-default)$/,
  gist: /^(?:create|new|edit|delete|rename)$/,
  workflow: /^(?:run|enable|disable)$/,
  run: /^(?:rerun|cancel|delete)$/,
  'ssh-key': /^(?:add|delete)$/,
  'gpg-key': /^(?:add|delete)$/,
  codespace: /^(?:ssh|cp|delete|create|edit|ports)$/,
  extension: /^(?:install|upgrade|exec)$/,
  extensions: /^(?:install|upgrade|exec)$/,
  ext: /^(?:install|upgrade|exec)$/,
  alias: /^(?:set|import|delete)$/,
  config: /^(?:set)$/,
  label: /^(?:create|delete|edit|clone)$/,
  cache: /^(?:delete)$/,
  project:
    /^(?:create|delete|edit|close|item-add|item-create|item-delete|item-edit|field-create|field-delete)$/,
}

function cloudRules({ name, a, st }: Call): void {
  if (a.length === 1 && /^(?:--?version|version|--?help|help)$/.test(a[0] ?? '')) return
  add(st, `Runs a cloud CLI (${name})`)
}
