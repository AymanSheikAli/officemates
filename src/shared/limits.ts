export const LIMITS = {
  TEXT_MAX: 16_384,
  /** One decoded tool-input field on an approval card (the command, a file's content, ...). */
  APPROVAL_FIELD_MAX: 16_000,
  APPROVAL_FIELDS_MAX: 20,
  /** All approval fields together; past this the card is marked incomplete and cannot be allowed. */
  APPROVAL_FIELDS_TOTAL_MAX: 64_000,
  ARTIFACT_MAX: 1_048_576,
  /** Largest frame a machine may send the hub. */
  FRAME_MAX: 2_097_152,
  /**
   * Largest frame the hub sends a machine. Bigger than FRAME_MAX: JSON escaping can make a reply (an
   * artifact.get of a stored artifact) larger than the frame that stored it.
   */
  DEVICE_FRAME_MAX: 8_388_608,
  HTTP_BODY_SMALL: 65_536,
  HTTP_BODY_MAX: 2_097_152,
  TOPIC_MAX: 120,
  AGENDA_MAX: 2_000,
  SUMMARY_MAX: 8_000,
  STATUS_NOTE_MAX: 80,
  ACTIVITY_LABEL_MAX: 80,
  ROLE_MAX: 200,
  NAME_MAX: 48,
  MEETING_INVITE_MAX: 20,
  ACK_BATCH_MAX: 500,
  IPC_LINE_MAX: 4_194_304,
  CLOCK_SKEW_MS: 10 * 60 * 1000,
  INVITE_TTL_DEFAULT_MS: 15 * 60 * 1000,
  INVITE_TTL_MAX_MS: 7 * 24 * 60 * 60 * 1000,
  APPROVAL_TTL_DEFAULT_MS: 5 * 60 * 1000,
  /**
   * How long the office can answer what a session also asks in its own window. The session waits there anyway,
   * so this may take as long as a person is away.
   */
  WINDOW_APPROVAL_TTL_MS: 12 * 60 * 60 * 1000,
  /** How long the hub keeps messages, and tries to deliver one to an agent that is not there. */
  MESSAGE_KEEP_MS: 30 * 24 * 60 * 60_000,
  HEARTBEAT_MS: 25_000,
  HEARTBEAT_TIMEOUT_MS: 60_000,
} as const

export const DEFAULTS = {
  HUB_PORT: 7777,
  HUB_HOST: '127.0.0.1',
  MEETING_MAX_TURNS: 40,
  MEETING_MAX_MINUTES: 30,
  MEETING_IDLE_MINUTES: 10,
  RATE_PER_AGENT_PER_MINUTE: 20,
  MEETING_HOLD_SECONDS: 240,
  ASK_WAIT_SECONDS: 120,
  WAIT_MAX_SECONDS: 600,
} as const
