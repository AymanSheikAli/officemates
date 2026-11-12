declare const __OFFICEMATES_VERSION__: string | undefined

export const VERSION: string =
  typeof __OFFICEMATES_VERSION__ === 'string' ? __OFFICEMATES_VERSION__ : '0.0.0-dev'

export const PROTOCOL_VERSION = 1
