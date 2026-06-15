// The text for the aggregate "deciding" presence line (see ReadingRow): the agents that received a
// message but haven't started replying yet, named compactly.
//   "Nomik is reading…" · "Nomik and Atlas are reading…" · "Nomik, Atlas and 3 others are reading…"
export function readingLabel(names: string[]): string {
  if (names.length === 0) return ''
  if (names.length === 1) return `${names[0]} is reading…`
  if (names.length === 2) return `${names[0]} and ${names[1]} are reading…`
  return `${names[0]}, ${names[1]} and ${names.length - 2} others are reading…`
}
