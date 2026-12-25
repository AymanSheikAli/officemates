// Stable character looks. Each agent gets a body colour, skin, hair and accessory from its pod index and
// seat, so desks keep their people across reloads and neighbours rarely share a colour. Pure.

export type Accessory = 'tuft' | 'beret' | 'headphones' | 'beanie' | 'glasses' | 'bun' | 'cap'

export interface Look {
  color: string
  skin: string
  hair: string
  acc: Accessory
  /** Small integer used to de-synchronise idle loops (breathing, blinking). */
  idx: number
}

const BODY = [
  '#e27a5c',
  '#a68bd2',
  '#4ea595',
  '#e5ad43',
  '#6a91cf',
  '#d9708f',
  '#7fae5c',
  '#cf8a4c',
  '#4fa3c4',
  '#b07ad0',
]
const SKIN = ['#f3d0b5', '#e4b48f', '#c48c67', '#f3d8c3', '#a06d4d', '#8d5a3c', '#efc4a2', '#d7a17c']
const HAIR = ['#5b3a2b', '#3b2a35', '#2a2220', '#7a4e33', '#221b19', '#a8743f', '#4a3b5c', '#c46a3d']
const ACC: Accessory[] = ['tuft', 'beret', 'headphones', 'beanie', 'glasses', 'bun', 'cap']

export function lookFor(podIndex: number, seat: number): Look {
  const i = Math.max(0, podIndex) * 2 + Math.max(0, seat) + (seat >= 2 ? 5 : 0)
  return {
    color: BODY[i % BODY.length] as string,
    skin: SKIN[i % SKIN.length] as string,
    hair: HAIR[i % HAIR.length] as string,
    acc: ACC[i % ACC.length] as Accessory,
    idx: i,
  }
}

/** For an agent without a desk, such as one that was removed: the same looks every time, from its id. */
export function strangerLook(id: string): Look {
  let h = 0
  for (let k = 0; k < id.length; k++) h = (h * 31 + id.charCodeAt(k)) >>> 0
  return lookFor(h % BODY.length, 0)
}
