// The rule for each program, collected from the tables of the other files in this folder. A program without a rule
// gets only the checks that apply to every command.

import { wordSet } from '../text'
import type { Call, Rule, RuleTable } from '../types'
import { AGENT_RULES } from './agents'
import { ARCHIVE_RULES } from './archives'
import { CONTAINER_RULES } from './containers'
import { COPY_RULES } from './copies'
import { DATABASE_RULES } from './databases'
import { DISK_RULES } from './disks'
import { FILE_RULES } from './files'
import { GIT_RULES } from './git'
import { INFRASTRUCTURE_RULES } from './infrastructure'
import { INTERPRETER_RULES } from './interpreters'
import { NETWORK_RULES } from './network'
import { installsByName, NEW_PACKAGE_RULES } from './new-packages'
import { OTHER_LANGUAGE_RULES } from './other-languages'
import { PACKAGE_RULES } from './packages'
import { PATCH_RULES } from './patches'
import { PERMISSION_RULES } from './permissions'
import { PROCESS_RULES } from './processes'
import { PYTHON_PACKAGE_RULES } from './python-packages'
import { SCRIPTED_TOOL_RULES } from './scripted-tools'
import { SEARCH_RULES } from './search'
import { SECRET_RULES } from './secrets'
import { SHELL_RULES } from './shell-builtins'

/** All tables. A program may be listed only once (test/daemon/policy/rules.test.ts checks that). */
export const RULE_TABLES: readonly RuleTable[] = [
  FILE_RULES,
  PERMISSION_RULES,
  DISK_RULES,
  COPY_RULES,
  ARCHIVE_RULES,
  PATCH_RULES,
  GIT_RULES,
  NETWORK_RULES,
  CONTAINER_RULES,
  INFRASTRUCTURE_RULES,
  PACKAGE_RULES,
  PYTHON_PACKAGE_RULES,
  NEW_PACKAGE_RULES,
  DATABASE_RULES,
  PROCESS_RULES,
  SHELL_RULES,
  INTERPRETER_RULES,
  OTHER_LANGUAGE_RULES,
  SCRIPTED_TOOL_RULES,
  SEARCH_RULES,
  SECRET_RULES,
  AGENT_RULES,
]

const RULES: ReadonlyMap<string, Rule> = new Map(
  RULE_TABLES.flat().flatMap(([programs, rule]) =>
    [...(typeof programs === 'string' ? wordSet(programs) : programs)].map((name) => [name, rule] as const),
  ),
)

/** Runs the rule for a command. */
export function runRule(call: Call): void {
  // mkfs.ext4, newfs_apfs and the like: one program per file system
  const name = /^(?:mkfs\.|newfs_)/.test(call.name) ? 'mkfs' : call.name
  const rule = RULES.get(name) ?? installsByName
  rule(call)
}
