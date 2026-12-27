import type { SubtitleSegment } from "./subtitles.ts"

const sentenceEnd = /[.!?…]["'”’»)]?$/u
const separateCue = /\[|\]|^[-–—♪]|https?:\/\//u

// Marian translates each input independently. Give it complete sentences
// split over 2–3 consecutive cues, never across pauses or speaker changes.
function sentenceLength(texts: string[], cues: SubtitleSegment[], start: number) {
  const first = texts[start]
  if (!first || separateCue.test(first) || sentenceEnd.test(first)) return 1
  let size = first.length
  for (let i = start + 1; i < Math.min(start + 3, texts.length); i++) {
    const next = texts[i]
    size += 1 + next.length
    if (
      size > 120 ||
      cues[i].start - cues[i - 1].end > 0.5 ||
      cues[i].end - cues[start].start > 10 ||
      separateCue.test(next) ||
      !/^[\p{Ll}\p{N}]/u.test(next)
    )
      break
    if (sentenceEnd.test(next)) return i + 1 - start
  }
  return 1
}

// Restore the exact cue count and timing. Prefer a nearby phrase break
// over separating an article from its noun or a number from its unit.
function splitSentence(text: string, source: string[]) {
  const words = text.trim().split(/\s+/)
  if (words.length < source.length || !text.trim()) return null
  const lines: string[] = []
  const total = source.join(" ").length
  let at = 0
  let sourceLength = 0
  let chars = 0
  for (let i = 0; i < source.length - 1; i++) {
    sourceLength += source[i].length + Number(i > 0)
    const target = (text.length * sourceLength) / total
    let best = Infinity
    let end = at + 1
    let length = chars
    const limit = words.length - (source.length - i - 1)
    for (let j = at; j < limit; j++) {
      length += words[j].length + Number(j > 0)
      let cost = Math.abs(length - target)
      if (/^(a|an|the|of|to|and|el|la|los|las|un|una|de|del|y)$/i.test(words[j])) cost += 5
      if (/[,;:]$/.test(words[j]) || /^(and|but|or|y|pero|o)$/i.test(words[j + 1])) cost -= 4
      if (/\d$/.test(words[j])) cost += 3
      if (cost < best) {
        best = cost
        end = j + 1
        chars = length
      }
    }
    lines.push(words.slice(at, end).join(" "))
    at = end
  }
  lines.push(words.slice(at).join(" "))
  return lines
}

export async function translateInContext(
  texts: string[],
  cues: SubtitleSegment[],
  translate: (texts: string[]) => Promise<string[]>,
) {
  const groups: string[][] = []
  for (let i = 0; i < texts.length;) {
    const count = sentenceLength(texts, cues, i)
    groups.push(texts.slice(i, i + count))
    i += count
  }

  const translated = await translate(groups.map((group) => group.join(" ")))
  const result: string[] = []
  for (const [i, group] of groups.entries()) {
    if (group.length === 1) result.push(translated[i] || group[0])
    else {
      const split = splitSentence(translated[i] || "", group)
      // Some languages express a sentence in just one word. Translate
      // the original lines separately if the result cannot be divided.
      result.push(...(split ?? (await translate(group))))
    }
  }
  return result
}
