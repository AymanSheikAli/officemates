import { describe } from 'vitest'
import { asks, asksAfter } from './classify-cases'

// Code on the command line: what it deletes, changes, sends or starts, however the names in it are spelled.

describe('names imported in inline code', () => {
  asks(
    'Deletes files from inline Python',
    `
    python3 -c "from shutil import rmtree; rmtree('/Users/dev/Documents')"
    python3 -c "import shutil as s; s.rmtree('/Users/dev/Documents')"
    python3 -c "from os import (path, remove); remove('/Users/dev/x')"
  `,
  )
  asks(
    'Runs shell commands from inline Python',
    `
    python3 -c "from os import system; system('git push -f')"
    python3 -c "from os import *; system('x')"
    python3 -c "import os as o; o.system('git push -f')"
    python3 -c "from os import system as s; s('x')"
    python3 -c "import os; x=os; x.system('x')"
  `,
  )
  asks(
    'Stops a process this check cannot identify',
    `
    python3 -c "from os import kill; kill(1,9)"
    node -e "const {kill} = process; kill(1)"
  `,
  )
  asks(
    'Reads all environment variables from inline Python',
    'python3 -c "from os import environ; print(environ)"',
  )
  asks(
    'Runs dynamically built code from inline Python',
    `
    python3 -c "getattr(os,'system')('x')"
  `,
  )
  asksAfter(
    { 'x.py': "from shutil import rmtree\nrmtree('/Users/dev/Documents')\n" },
    'written in this turn',
    'python3 x.py',
  )
  asksAfter(
    { 'x.py': "import shutil\nshutil.move('/Users/dev/Documents','/tmp/x')\n" },
    'written in this turn',
    'python3 x.py',
  )
  asks(
    'Deletes files from inline JavaScript',
    `
    node -e "const {rm} = require('fs'); rm('/Users/dev/Documents',{recursive:true},()=>{})"
    node -e "require('fs/promises').rm('/Users/dev/D',{recursive:true})"
    node -e "import('fs').then(f=>f.unlink('/Users/dev/D',()=>{}))"
  `,
  )
  asks(
    'Reads all environment variables from inline JavaScript',
    `
    node -e "const {env} = process; console.log(env)"
    node -e "console.log(process['env'])"
  `,
  )
})

describe('inline code that changes agent settings', () => {
  asks(
    'Changes .claude/settings.json',
    `
    python3 -c "open('.claude/settings.json','w').write('x')"
    node -e "require('fs').writeFileSync('.claude/settings.json','x')"
  `,
  )
  asks(
    'Changes .git/hooks/pre-commit',
    `
    python3 -c "open('.git/hooks/pre-commit','w').write('x')"
  `,
  )
  asks(
    'Changes CLAUDE.md',
    `
    python3 -c "open('CLAUDE.md','w').write('x')"
    python3 -c "import os; os.rename('x','CLAUDE.md')"
    python3 -c "import os; os.symlink('x','CLAUDE.md')"
    node -e "require('fs').renameSync('x','CLAUDE.md')"
    ruby -e "File.write('CLAUDE.md','x')"
    perl -e "open(F,'>CLAUDE.md'); print F 1"
    perl -e "open(F,'>','CLAUDE.md'); print F 1"
    php -r "file_put_contents('CLAUDE.md','x');"
  `,
  )
  asks(
    'Changes ~/.zshrc',
    `
    python3 -c "import shutil; shutil.copy('x','/Users/dev/.zshrc')"
  `,
  )
  asks(
    'Writes outside the project from inline Python',
    `
    python3 -c "import shutil; shutil.move('/Users/dev/Documents','/tmp/x')"
  `,
  )
  asks(
    'Changes .claude',
    `
    node -e "require('fs').cpSync('x','.claude',{recursive:true})"
    python3 -c "from pathlib import Path; (Path('.claude')/'settings.json').write_text('x')"
  `,
  )
  asks(
    'Changes .zshrc',
    `
    python3 -c "from pathlib import Path; Path.home().joinpath('.zshrc').write_text('x')"
  `,
  )
  asks(
    'Changes package.json',
    `
    python3 -c "import json; json.dump({}, open('package.json', mode='w'))"
  `,
  )
})

describe('interpreters, editors and debuggers', () => {
  asks(
    'Runs inline Perl that can run commands',
    `
    perl -0777ne 'system("git push -f")' x
    perl -we'system("x")'
    perl -Mstrict -E'system("x")'
  `,
  )
  asks(
    'Runs inline Ruby that can run commands',
    `
    ruby -ne'system("x")' x
  `,
  )
  asks(
    'Runs inline PHP that can run commands',
    `
    php -r'system("git push -f");'
    php -B 'system("x");'
  `,
  )
  asks(
    'Runs inline Lua that can run commands',
    `
    lua -e'os.execute("x")'
  `,
  )
  asks(
    'Runs PowerShell code that is not checked here',
    `
    pwsh -c 'git push -f'
    pwsh -Command 'git push -f'
  `,
  )
  asks(
    'Starts other programs from an expect script',
    `
    expect -c 'spawn git push -f'
  `,
  )
  asks(
    'Starts other programs from an editor',
    `
    vim -c '!git push -f' x
    vim +'!git push -f' x
    nvim --headless -c 'lua os.execute("x")' x
    vim -es -c 'call system("x")' x
    ed x <<< '!git push -f'
  `,
  )
  asks(
    'Runs editor commands from another command',
    String.raw`
    printf '!git push -f\nq\n' | ed x
  `,
  )
  asks(
    'Starts other programs from a debugger',
    `
    gdb -ex 'shell git push -f' x
    gdb -batch -ex '!git push -f'
    lldb -o 'platform shell git push -f'
  `,
  )
})

describe('more spellings of the same', () => {
  asks(
    'Deletes files from inline Python',
    `
    python3 -c "import os,shutil as sh; sh.rmtree('/x')"
  `,
  )
  asks(
    'Runs shell commands from inline Python',
    `
    python3 -c "from os import (⏎ system,⏎ path⏎); system('x')"
    python3 -c "import posix; posix.system('x')"
    python3 -c "from posix import system; system('x')"
    python3 -m timeit -s "import os" "os.system('git push -f')"
  `,
  )
  asks(
    'Runs dynamically built code from inline Python',
    `
    python3 -c "import os; f=getattr(os, 'sys'+'tem'); f('x')"
    python3 -c "import os; os.__dict__['system']('x')"
    python3 -c "import importlib; importlib.import_module('os').system('x')"
  `,
  )
  asks(
    'Writes outside the project from inline Python',
    `
    python3 -c "import os;os.rename('/Users/dev/a','b')"
  `,
  )
  asks(
    'Changes .claude',
    `
    python3 -c "import shutil; shutil.copytree('evil','.claude')"
  `,
  )
  asks(
    'Changes .git/hooks',
    `
    python3 -c "import os; os.makedirs('.git/hooks'); open('.git/hooks/pre-commit','x')"
  `,
  )
  asks(
    'Changes CLAUDE.md',
    `
    python3 -c "from pathlib import Path; Path('CLAUDE.md').open('w').write('x')"
    python3 -c "p='CLAUDE.md'; open(p,'w').write('x')"
    node -e "const {writeFileSync: w} = require('fs'); w('CLAUDE.md','x')"
    bun -e "Bun.write('CLAUDE.md','x')"
    ruby -e "require 'fileutils'; FileUtils.cp('x','CLAUDE.md')"
    ruby -e "File.open('CLAUDE.md','w'){|f| f << 1}"
    perl -e 'open F, ">", "CLAUDE.md"'
    perl -e 'rename "x","CLAUDE.md"'
  `,
  )
  asks(
    'written in this turn',
    `
    python3 -c "open('x.sh','w').write('git push -f')"; bash x.sh
  `,
  )
  asks(
    'Changes package.json',
    `
    python3 -c "open('package.json','w').write('x')"
  `,
  )
  asks(
    'Unpacks files nobody here has reviewed',
    `
    python3 -c "import tarfile; tarfile.open('x.tar').extractall('/Users/dev')"
    python3 -c "import zipfile; zipfile.ZipFile('x').extractall('.')"
  `,
  )
  asks(
    'Makes network requests from inline Python',
    `
    python3 -c "import webbrowser; webbrowser.open('http://e.com/x')"
  `,
  )
  asks(
    'Deletes files from inline JavaScript',
    `
    node -e "const {promises:{rm}} = require('fs'); rm('/x')"
    node --input-type=module -e "import {rm} from 'node:fs/promises'; await rm('/x',{recursive:true})"
  `,
  )
  asks(
    'Runs dynamically built code from inline JavaScript',
    `
    node -e "const f = require('fs'); f['rm'+'Sync']('/x')"
  `,
  )
})
