// The prompt can influence spelling, but Whisper still lowercases some proper
// names. Only adjust case for complete, literal matches. Leave punctuation,
// token boundaries and the user's original audio timings alone.
export function matchTermCase(vocabulary: string, text: string, words: { text: string }[]) {
  const names = new Map<string, string>()
  for (const entry of vocabulary.split(",")) {
    const term = entry.trim()
    if (/\p{Lu}/u.test(term)) names.set(term.toLowerCase(), term)
  }
  if (!names.size) return text

  // Longest match first so "New York" wins over "New". Escape metacharacters
  // in technical terms like C++, .NET or Node.js.
  const alternatives = [...names.values()]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{M}\\p{N}_])(?:${alternatives.join("|")})(?![\\p{L}\\p{M}\\p{N}_])`,
    "giu",
  )
  const format = (source: string) =>
    source.replace(pattern, (match) => {
      const name = names.get(match.toLowerCase())
      return name?.length === match.length ? name : match
    })

  const formatted = format(text)
  const joined = words.map((word) => word.text).join("")
  const timed = joined === text ? formatted : format(joined)
  if (timed !== joined) {
    let start = 0
    for (const word of words) {
      word.text = timed.slice(start, start + word.text.length)
      start += word.text.length
    }
  }
  return formatted
}
