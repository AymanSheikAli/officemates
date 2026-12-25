import { TEAM_ROOM_ID } from '../shared/protocol'

/** Marks the team chat's row in `rooms`: a DM room by kind, but one without members, brakes or an end. */
export const TEAM_DM_KEY = 'team'

/** The one place that says which room is the team chat. */
export function isTeamRoom(roomId: string | null | undefined): boolean {
  return roomId === TEAM_ROOM_ID
}
