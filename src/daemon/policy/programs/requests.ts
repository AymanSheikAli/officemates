// Hosts, URLs and the file names downloads are saved under. Only the text of an address is looked at; no name is
// resolved.

import { posix } from 'node:path'
import { type Flags, parseFlags, valuesOf } from '../shell/options'
import { wordSet } from '../text'
import type { XWord } from '../types'

export const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0|[a-z0-9-]+\.localhost)$/i

export function urlHost(u: string): string | null {
  try {
    const url = new URL(u)
    if (
      url.protocol !== 'http:' &&
      url.protocol !== 'https:' &&
      url.protocol !== 'ws:' &&
      url.protocol !== 'wss:'
    ) {
      return url.protocol === 'file:' ? '' : null
    }
    return url.hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Where developers get code and packages. Nobody outside can see which addresses are asked for there, so a request
 * carries nothing to a stranger.
 */
const CODE_HOSTS = wordSet(`
  github.com api.github.com gist.github.com codeload.github.com raw.githubusercontent.com gist.githubusercontent.com
  objects.githubusercontent.com release-assets.githubusercontent.com gitlab.com bitbucket.org codeberg.org
  registry.npmjs.org registry.yarnpkg.com repo.yarnpkg.com pypi.org files.pythonhosted.org crates.io index.crates.io
  static.crates.io rubygems.org repo.maven.apache.org repo1.maven.org repo.packagist.org hex.pm repo.hex.pm nodejs.org
`)

/** A request to this host tells nobody outside anything: this computer, or a place to get code from. */
export const keepsToItself = (host: string) => LOCAL_HOST.test(host) || CODE_HOSTS.has(host.toLowerCase())

/**
 * The host of an address, with or without a scheme: https://example.com:8080/x, localhost:3000, git@github.com:a/b.
 * Undefined when two programs could read it differently (a user name, a backslash) or when it is only known at run
 * time, so that no address passes for another one.
 */
export function plainHost(address: string): string | undefined {
  return PLAIN_ADDRESS.exec(address)?.[1]
}
const PLAIN_ADDRESS =
  /^(?:[a-z][a-z0-9+.-]*:\/\/|(?![a-z][a-z0-9+.-]*:\/\/))(?:git@)?([\w.-]+|\[[\da-f:.]+\])(?::[^/?#@\\]*)?(?:\/.*|[?#][^@\\]*)?$/is

/** Text that is an address on the network, for programs that are given all kinds of words. */
export const isAddress = (text: string) => /^(?:https?|wss?|ftps?|sftp):\/\/./i.test(text)

export const withScheme = (t: string) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`)

/** Names a URL may be saved under: as written, and with %2E and similar decoded (wget does that). */
export function urlFileNames(url: string): string[] {
  const name = urlBasename(url)
  try {
    return [...new Set([name, posix.basename(decodeURIComponent(name))])]
  } catch {
    return [name]
  }
}

/** File name curl -O / wget would save a URL under. */
function urlBasename(u: string): string {
  try {
    const url = new URL(withScheme(u))
    return posix.basename(url.pathname) || 'index.html'
  } catch {
    return posix.basename(u)
  }
}

export const CURL_VALUE = wordSet(`
  -d -F -T -X -H -o -u -A -e -b -c -K -x -w -m -r -E -U -Y -y -z -C -D -t -Q --data --data-ascii
  --data-binary --data-raw --data-urlencode --json --form --form-string --upload-file --request --header
  --output --user --user-agent --referer --cookie --cookie-jar --config --proxy --write-out
  --connect-timeout --max-time --retry --range --cert --key --cacert --capath --resolve --connect-to
  --url --proxy-user --oauth2-bearer --unix-socket --interface --dump-header --trace --trace-ascii
  --stderr --limit-rate --variable --mail-from --mail-rcpt --output-dir --netrc-file --ciphers --pinnedpubkey
  --noproxy --socks4 --socks4a --socks5 --socks5-hostname --preproxy --pass --key-type --cert-type
  --dns-servers --doh-url --engine --etag-save --etag-compare --expect100-timeout --happy-eyeballs-timeout-ms
  --hostpubmd5 --hostpubsha256 --keepalive-time --krb --libcurl --local-port --max-filesize --max-redirs
  --quote --postquote --prequote --proto --proto-default --proto-redir --random-file --egd-file --retry-delay
  --retry-max-time --speed-limit --speed-time --telnet-option --tftp-blksize --time-cond --tls-max
  --tls13-ciphers --tlsuser --tlspassword --abstract-unix-socket --alt-svc --hsts --aws-sigv4 --continue-at
  --create-file-mode --crlfile --curves --delegation --ftp-account --ftp-method --ftp-port -P
  --login-options --mail-auth --rate --request-target --url-query --trace-config --proxy-header
  --proxy-cacert --proxy-cert --proxy-key --proxy1.0 --service-name --sasl-authzid
`)

const CURL_PROXIES = ['x', 'proxy', 'preproxy', 'socks4', 'socks4a', 'socks5', 'socks5-hostname']
const CURL_REROUTES = ['resolve', 'connect-to', 'doh-url', 'dns-servers']

/** The curl option that sends a request for one address to another machine, if there is one. */
export function curlReroute(f: Flags): string | undefined {
  const away = (option: string) =>
    CURL_REROUTES.includes(option) ||
    valuesOf(f, option).some((proxy) => !LOCAL_HOST.test(plainHost(proxy) ?? ''))
  const option = [...CURL_PROXIES, ...CURL_REROUTES].find((x) => f.values.has(x) && away(x))
  return option && (option.length === 1 ? `-${option}` : `--${option}`)
}

/** True when a request surely stays on this machine: every address starts with a literal local host. */
export function staysLocal(name: string, args: XWord[]): boolean {
  const curl = name === 'curl' ? parseFlags(args, CURL_VALUE) : undefined
  if (curl && curlReroute(curl)) return false
  const urls = args.filter((a) => /^(?:https?:\/\/|localhost\b|127\.|:\d)/i.test(a.text))
  return (
    urls.length > 0 &&
    // httpie: `:3000/x` is a port of this computer.
    [...urls, ...(curl?.positional ?? [])].every(
      (a) => /^:\d+(?:\/|$)/.test(a.text) || LOCAL_HOST.test(plainHost(a.text) ?? ''),
    )
  )
}
