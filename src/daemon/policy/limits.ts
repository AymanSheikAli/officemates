// How much of a tool call is looked at. Whatever goes past a limit is reported as not reviewed, never as
// harmless, so a limit can make the classifier ask too often but not too rarely.

/** Fits the hub's ApprovalRequest.reasons (at most 10 entries of 200 chars). */
export const MAX_REASONS = 8
/** Characters of one reason. */
export const REASON_MAX = 160
/** Files of one call that are reported as written. */
export const MAX_WRITES = 32
/** Longer commands are analysed up to this size and flagged as not fully reviewed. */
export const COMMAND_MAX = 256 * 1024
/** The same for scripts and for files written in the conversation. */
export const SCRIPT_CONTENT_MAX = 64 * 1024

/** Nesting of command text inside command text: $(..) in $(..), sh -c in sh -c. */
export const MAX_DEPTH = 8

/** How many blocks without separators (`if [[ a ]] if [[ b ]] ..`) and wrappers (`sudo env nice ..`) are followed. */
export const MAX_BLOCKS = 32

/** Words one brace expansion may give; past it the word counts as known only at run time. */
export const MAX_BRACE_WORDS = 64
