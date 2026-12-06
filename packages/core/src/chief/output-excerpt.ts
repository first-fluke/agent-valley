/**
 * Bounds command evidence without losing its end. The start names what ran; the end is where a chained command or
 * test runner reports its failing step and final summary, so a cut always falls between the two and is marked.
 */
export function excerptEnds(text: string, maxLength: number, headLength = Math.floor(maxLength / 5)): string {
  if (text.length <= maxLength) return text
  // Sized for the largest count it can show, so the excerpt never exceeds maxLength.
  const marker = (omitted: number | string) => `\n[… ${omitted} characters omitted …]\n`
  const reserved = marker("9".repeat(String(text.length).length)).length
  const head = Math.max(0, Math.min(headLength, maxLength - reserved))
  const tail = Math.max(0, maxLength - reserved - head)
  let start = text.slice(0, head)
  let end = tail ? text.slice(-tail) : ""
  // Never split a surrogate pair at either cut.
  const last = start.charCodeAt(start.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) start = start.slice(0, -1)
  const first = end.charCodeAt(0)
  if (first >= 0xdc00 && first <= 0xdfff) end = end.slice(1)
  return `${start}${marker(text.length - start.length - end.length)}${end}`
}
