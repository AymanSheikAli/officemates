/**
 * Pure brake logic: loop detection, turn limits and meeting timers. The hub applies the results.
 */

export const LOOP = {
  /** Agent messages considered per room. */
  WINDOW: 6,
  /** Consecutive low-content messages that count as a loop. */
  RUN: 3,
  LOW_CONTENT_MAX_CHARS: 60,
  SIMILARITY: 0.85,
  /** Same-sender messages compared for near-duplicates. */
  SIMILARITY_LOOKBACK: 4,
} as const

const EMOJI_TOKEN = 'xemojix'

const PLEASANTRIES: readonly string[] = [
  'thank you',
  'thanks',
  'thx',
  'ty',
  'tysm',
  'sounds good',
  'sounds great',
  'sounds perfect',
  'great',
  'perfect',
  'got it',
  'gotcha',
  'youre welcome',
  'you are welcome',
  'no problem',
  'no worries',
  'np',
  'will do',
  'ok',
  'okay',
  'okey',
  'kk',
  'cheers',
  'awesome',
  'nice',
  'cool',
  'excellent',
  'glad to help',
  'happy to help',
  'glad i could help',
  'my pleasure',
  'anytime',
  'any time',
  'likewise',
  'appreciate it',
  'much appreciated',
  'appreciated',
  'great work',
  'great job',
  'good job',
  'nice work',
  'well done',
]

/** Words that carry no information next to a pleasantry ("thanks a lot for the update!"). */
const FILLER = new Set([
  'a',
  'an',
  'the',
  'so',
  'very',
  'much',
  'lot',
  'lots',
  'again',
  'for',
  'that',
  'this',
  'it',
  'its',
  'all',
  'everything',
  'too',
  'and',
  'i',
  'we',
  'you',
  'me',
  'us',
  'your',
  'my',
  'our',
  'to',
  'of',
  'with',
  'on',
  'in',
  'from',
  'as',
  'is',
  'are',
  'was',
  'be',
  'just',
  'also',
  'really',
  'man',
  'mate',
  'buddy',
  'friend',
  'friends',
  'team',
  'everyone',
  'folks',
  'guys',
  'there',
  'here',
  'now',
  'then',
  'indeed',
  'totally',
  'definitely',
  'help',
  'oh',
  'ah',
  'hey',
  'hi',
  'hello',
  'haha',
  'lol',
  'both',
  'super',
  'quite',
  'pretty',
  'update',
  'info',
  'feedback',
  'reply',
  'response',
  'heads',
  'up',
])

const PHRASES: readonly (readonly string[])[] = PLEASANTRIES.map((p) => p.split(' ')).sort(
  (a, b) => b.length - a.length,
)

/** Lowercases, folds apostrophes, turns emoji into a marker token and strips punctuation. */
export function normalizeForBrakes(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{Extended_Pictographic}/gu, ` ${EMOJI_TOKEN} `)
    .replace(/['’‘`´]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function tokenize(text: string): string[] {
  const n = normalizeForBrakes(text)
  return n ? n.split(' ') : []
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1
  let inter = 0
  for (const t of a) if (b.has(t)) inter++
  return inter / (a.size + b.size - inter)
}

/** Name tokens of colleagues, so "Thanks, frontend!" still reads as a pleasantry. */
export function nameTokens(names: Iterable<string>): Set<string> {
  const out = new Set<string>()
  for (const n of names) for (const t of tokenize(n)) out.add(t)
  return out
}

/** True when the text is nothing but pleasantries, emoji, filler words and colleague names. */
export function isPleasantry(text: string, names: ReadonlySet<string> = new Set()): boolean {
  const tokens = tokenize(text)
  if (tokens.length === 0) return true
  let saw = false
  let i = 0
  outer: while (i < tokens.length) {
    for (const phrase of PHRASES) {
      if (phrase.every((w, k) => tokens[i + k] === w)) {
        saw = true
        i += phrase.length
        continue outer
      }
    }
    const t = tokens[i] as string
    if (t === EMOJI_TOKEN) saw = true
    else if (!FILLER.has(t) && !names.has(t)) return false
    i++
  }
  return saw
}

export function isShortPleasantry(text: string, names?: ReadonlySet<string>): boolean {
  const compact = text.trim().replace(/\s+/g, ' ')
  return [...compact].length <= LOOP.LOW_CONTENT_MAX_CHARS && isPleasantry(compact, names)
}

export interface LoopMessage {
  senderId: string
  text: string
}

/** For each message: low content (short pleasantry, or a near-duplicate of the same sender's recent messages). */
export function lowContentFlags(
  history: readonly LoopMessage[],
  names: ReadonlySet<string> = new Set(),
): boolean[] {
  const sets = history.map((m) => new Set(tokenize(m.text)))
  return history.map((m, i) => {
    if (isShortPleasantry(m.text, names)) return true
    const own = sets[i] as Set<string>
    let compared = 0
    for (let j = i - 1; j >= 0 && compared < LOOP.SIMILARITY_LOOKBACK; j--) {
      if (history[j]?.senderId !== m.senderId) continue
      compared++
      if (jaccard(own, sets[j] as Set<string>) >= LOOP.SIMILARITY) return true
    }
    return false
  })
}

/**
 * Loop = within the last WINDOW agent messages, a run of RUN consecutive low-content messages that ends
 * with the newest one (so one loop fires once instead of on every later message), written by at least two
 * agents: one agent repeating itself is not a conversation looping, and must not be able to pause or end
 * a meeting on its own.
 * `history` is chronological; pass more than WINDOW messages so near-duplicate checks have context.
 */
export function detectLoop(history: readonly LoopMessage[], names?: ReadonlySet<string>): boolean {
  const flags = lowContentFlags(history, names).slice(-LOOP.WINDOW)
  if (flags.length < LOOP.RUN) return false
  if (!flags.slice(-LOOP.RUN).every(Boolean)) return false
  return new Set(history.slice(-LOOP.RUN).map((m) => m.senderId)).size >= 2
}

/** Turn count at which the "wrap up" warning goes out (80 % of the limit). */
export function warnAtTurn(maxTurns: number): number {
  return Math.max(1, Math.floor(maxTurns * 0.8))
}

export function turnBrake(turns: number, maxTurns: number, warned: boolean): 'end' | 'warn' | null {
  if (turns >= maxTurns) return 'end'
  if (!warned && turns >= warnAtTurn(maxTurns)) return 'warn'
  return null
}

export function timeBrake(
  meeting: { deadline: number; lastMessageAt: number },
  now: number,
  idleMs: number,
): 'max-duration' | 'idle' | null {
  if (now >= meeting.deadline) return 'max-duration'
  if (now - meeting.lastMessageAt >= idleMs) return 'idle'
  return null
}
