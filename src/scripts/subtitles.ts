import type { SpeechRun } from "./media/speech.ts"
import { LANGS } from "./languages.ts"

export type SubtitleSegment = {
  start: number
  end: number
  text: string
  words?: SubtitleWord[]
}

export type SubtitleWord = {
  start: number
  end: number
  /** Empty text retains an uncut time interval after a subtitle-only deletion. */
  text: string
  /** Original media interval when caption timing differs (used for video cuts). */
  media?: { start: number; end: number }
  /** Cut from the video in the transcript editor: kept for restoring, never shown. */
  cut?: boolean
}

type NormalizeSegmentsOptions = {
  runs?: SpeechRun[]
  duration?: number
  aspectRatio?: number
}

const SILENCE_BREAK_SECONDS = 0.55
export const MIN_SUBTITLE_DURATION = 0.3

/** Locate an editable row or a free interval on a track sorted by start time. */
export function subtitleSlotAt(
  segments: SubtitleSegment[], time: number, duration: number,
) {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || time < 0 || time >= duration)
    return null

  const next = segments.findIndex((seg) => seg.start > time)
  const index = next < 0 ? segments.length : next
  const preceding = segments[index - 1]
  // Clicking a word or block seeks 1 ms past its start to show its first frame.
  if (preceding && time <= preceding.start + 0.001)
    return { kind: "existing" as const, index: index - 1 }

  // A dragged block can overlap an earlier one. Shorten the row active here.
  const covering = segments.findLastIndex((seg, i) => i < index && seg.end > time)
  const current = segments[covering]
  const end = Math.min(current?.end ?? time + 2, segments[index]?.start ?? duration, duration)
  const tooShort = (length: number) => length + 1e-9 < MIN_SUBTITLE_DURATION
  if (tooShort(end - time) || (current && tooShort(time - current.start))) return null
  return { kind: "insert" as const, index, covering, end }
}

// Binary search for the segment containing `time` (segments are sorted by start).
// Falls back to scanning neighbors if overlapping segments exist.
export function findSegmentIndexAt(
  segments: SubtitleSegment[],
  time: number,
  requireText = false,
): number {
  let lo = 0
  let hi = segments.length - 1
  let candidate = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (segments[mid].start <= time) {
      candidate = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  for (let i = candidate; i >= 0; i--) {
    const seg = segments[i]
    if (time <= seg.end) {
      if (!requireText || seg.text?.trim()) return i
    }
  }
  return -1
}

export function formatSrtTime(seconds: number): string {
  // Round once, before splitting units. 7.38 - 7 is slightly below 0.38.
  const total = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : 0
  const h = Math.floor(total / 3600000)
  const m = Math.floor(total / 60000) % 60
  const s = Math.floor(total / 1000) % 60
  const ms = total % 1000
  const p = (n: number, l = 2) => String(n).padStart(l, "0")
  return `${p(h)}:${p(m)}:${p(s)},${p(ms, 3)}`
}

export function formatClock(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 100)) : 0
  const m = Math.floor(total / 6000)
  const s = Math.floor(total / 100) % 60
  const cs = total % 100
  const p = (n: number) => String(n).padStart(2, "0")
  return `${m}:${p(s)}.${p(cs)}`
}

export function parseClock(value: string): number | null {
  const match = String(value)
    .trim()
    .match(/^(\d+):(\d{1,2})(?:[.,](\d{1,3}))?$/)
  if (!match) return null
  const m = Number(match[1])
  const s = Number(match[2])
  const frac = match[3] ? Number(`0.${match[3]}`) : 0
  return m * 60 + s + frac
}

function nearestRunEdge(
  runs: SpeechRun[],
  time: number,
  edge: "start" | "end",
  before: number,
  after: number,
) {
  let best: { value: number; distance: number } | null = null
  // Runs are merged and ordered. Skip everything before this cue's window.
  let lo = 0
  let hi = runs.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (runs[mid][edge] < time - before) lo = mid + 1
    else hi = mid
  }
  for (let i = lo; i < runs.length; i++) {
    const value = runs[i][edge]
    if (value > time + after) break
    const distance = Math.abs(value - time)
    if (!best || distance < best.distance) best = { value, distance }
  }
  return best?.value
}

function refineSegmentsWithSpeechRuns(
  segments: SubtitleSegment[],
  { runs = [], duration }: NormalizeSegmentsOptions,
) {
  const audioEnd = duration && duration > 0 ? duration : Infinity
  for (const segment of segments) {
    const startEdge = nearestRunEdge(runs, segment.start, "start", 0.35, 0.65)
    const endEdge = nearestRunEdge(runs, segment.end, "end", 0.65, 0.35)
    const first = segment.words?.[0]
    const last = segment.words?.at(-1)
    // An energy threshold can miss quiet words. Never snap past them.
    if (startEdge != null && (!first || startEdge - 0.04 < first.end))
      segment.start = startEdge - 0.04
    if (endEdge != null && (!last || endEdge + 0.08 > last.start))
      segment.end = endEdge + 0.08
    segment.start = Math.max(0, Math.min(segment.start, audioEnd - 0.08))
    segment.end = Math.min(audioEnd, Math.max(segment.start + 0.35, segment.end))
  }

  for (let i = 1; i < segments.length; i++) {
    const previous = segments[i - 1]
    const current = segments[i]
    if (current.start >= previous.end) continue
    const span = current.end - previous.start
    if (span <= 0) continue
    const gap = Math.min(0.02, span / 10)
    const min = Math.min(0.25, (span - gap) / 2)
    const boundary = (previous.end + current.start - gap) / 2
    previous.end = Math.max(previous.start + min, Math.min(boundary, current.end - min - gap))
    current.start = previous.end + gap
  }

  // Resolve word bounds only after neighboring lines have their final times.
  // These are newly assembled ASR words, never the caller's input chunks.
  for (const segment of segments) {
    const { words, start, end } = segment
    if (!words?.length) continue
    // Reserve one Whisper tick per remaining word, less for very short
    // clips. Keep existing pauses when the observed bounds already fit.
    const tick = Math.min(0.02, (end - start) / words.length)
    let cursor = start
    for (const [i, word] of words.entries()) {
      const remaining = words.length - i - 1
      const latestEnd = end - remaining * tick
      word.start = i ? Math.max(cursor, Math.min(word.start, latestEnd - tick)) : start
      word.end = remaining
        ? Math.min(latestEnd, Math.max(word.start + tick, Math.min(word.end, words[i + 1].start)))
        : end
      cursor = word.end
    }
  }
  return segments
}

type SpeechChunk = { text?: string; timestamp?: (number | null)[] }

function normalizedRange(chunk: SpeechChunk, index: number) {
  const range = Array.isArray(chunk?.timestamp)
    ? chunk.timestamp
    : [index * 2, index * 2 + 2]
  const start = Number.isFinite(range[0]) ? range[0]! : index * 2
  const end = Number.isFinite(range[1]) ? range[1]! : start + 2
  return {
    start,
    end: Math.max(start + 0.08, end),
  }
}

function normalizeWordChunk(chunk: SpeechChunk, index: number): SubtitleWord | null {
  const text = String(chunk?.text || "").trim()
  if (!text) return null
  const { start, end } = normalizedRange(chunk, index)
  return { start, end, text }
}

function isWordLevelChunks(chunks: SpeechChunk[]) {
  const textChunks = chunks
    .map((chunk) => String(chunk?.text || "").trim())
    .filter(Boolean)
  if (textChunks.length < 2) return false
  const singleWordChunks = textChunks.filter((text) => !/\s/.test(text)).length
  return singleWordChunks / textChunks.length > 0.82
}

export function wordsText(words: SubtitleWord[]) {
  return words
    .reduce(
      (text, word) => word.text.trim() ? appendWordText(text, word.text) : text,
      "",
    )
    .trim()
}

function appendWordText(text: string, word: string) {
  if (!text) return word
  if (shouldJoinWithoutSpace(text, word)) return `${text}${word}`
  return `${text} ${word}`
}

function shouldJoinWithoutSpace(previous: string, next: string) {
  const cjk = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/
  return (
    /^[,.;:!?%)\]}\u2026]/.test(next) ||
    /[([{]$/.test(previous) ||
    (cjk.test(previous.at(-1) || "") && cjk.test(next.charAt(0)))
  )
}

function tokenizeSubtitleText(text: string) {
  if (/\s/.test(text)) return text.split(/\s+/).filter(Boolean)
  if (/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(text))
    return Array.from(text)
  return text ? [text] : []
}

function buildWordSegment(words: SubtitleWord[]): SubtitleSegment {
  const start = words[0]?.start || 0
  const end = words[words.length - 1]?.end || start + 2
  return {
    start,
    end: Math.max(start + 0.35, end),
    text: wordsText(words),
    words,
  }
}

function lineLimitsForAspectRatio(aspectRatio: number) {
  // For portrait videos (< 1.0) shorten lines proportionally so text fits the narrow frame.
  // For landscape (>= 1.0) keep the defaults.
  const ratio = Math.min(1, aspectRatio * 1.2)
  return {
    maxChars: Math.max(24, Math.round(46 * ratio)),
    maxWords: Math.max(4, Math.round(8 * ratio)),
  }
}

function normalizeWordLevelSegments(chunks: SpeechChunk[], aspectRatio = 16 / 9): SubtitleSegment[] {
  const { maxChars, maxWords } = lineLimitsForAspectRatio(aspectRatio)
  const ordered = chunks
    .map((chunk, index) => normalizeWordChunk(chunk, index))
    .filter((word): word is SubtitleWord => !!word)
    .sort((a, b) => a.start - b.start)

  const words: SubtitleWord[] = []
  for (const word of ordered) {
    // Whisper can split "6,000" into "6" and ",000". Treat the number
    // as one highlight and one cut, even at a subtitle line break.
    const prev = words.at(-1)
    if (prev && word.start - prev.end <= SILENCE_BREAK_SECONDS &&
        /\p{N}$/u.test(prev.text) && /^[.,:\u066b\u066c]\p{N}/u.test(word.text)) {
      prev.text += word.text
      prev.end = Math.max(prev.end, word.end)
    } else words.push(word)
  }

  // Score at most eight possible endings per word, including the cost of
  // the remaining lines. Greedily filling each line can leave a single
  // word on screen for a fraction of a second at the end of a sentence.
  const costs = new Float64Array(words.length + 1)
  const lengths = new Uint8Array(words.length)
  const sentenceEnd = /[.!?…。？！؟]["'”’»)]?$/u
  const weakEnd = /^(the|a|an|to|of|in|and|or|but|el|la|los|las|un|una|de|del|al|en|y|o|para|con)$/i
  for (let i = words.length - 1; i >= 0; i--) {
    let line = ""
    let crossed = 0
    costs[i] = Infinity
    for (let j = i; j < Math.min(i + maxWords, words.length); j++) {
      const word = words[j]
      const duration = word.end - words[i].start
      line = appendWordText(line, word.text)
      if (j > i && (line.length > maxChars || duration > 5.2)) break
      const next = words[j + 1]
      const gap = next ? next.start - word.end : Infinity
      const stop = sentenceEnd.test(word.text)
      const pause = gap > SILENCE_BREAK_SECONDS
      const short = Math.max(0, 0.9 - duration)
      let cost = costs[j + 1] + 1 + (1 - line.length / maxChars) ** 2 + crossed
      cost += short * 2 + (j === i ? 0.7 : 0)
      if (!pause && !stop) {
        if (weakEnd.test(word.text)) cost += 1
        if (/[,;:，、؛]$/.test(word.text) || /^(and|but|or|y|pero|o)$/i.test(next.text)) cost -= 0.5
        cost -= Math.max(0, gap)
      }
      if (j === i || cost < costs[i]) {
        costs[i] = cost
        lengths[i] = j + 1 - i
      }
      if (pause) break
      if (stop) crossed += 2
    }
  }

  const segments: SubtitleSegment[] = []
  for (let i = 0; i < words.length; i += lengths[i]) {
    segments.push(buildWordSegment(words.slice(i, i + lengths[i])))
  }
  return segments
}

/** Keep media ownership when a display interval moves or lends time to a new word. */
export function retimeWord(
  word: SubtitleWord, start: number, end: number,
): SubtitleWord {
  if (start === word.start && end === word.end) return word
  const media = word.media ?? { start: word.start, end: word.end }
  return { ...word, start, end, media }
}

function wordWeight(text: string) {
  return Math.max(1, text.replace(/[^\p{L}\p{N}]/gu, "").length)
}

/** Fit the spoken part of a dragged line to the block; media cuts keep their source times. */
export function wordsForDraggedBlock(
  original: SubtitleSegment,
  start: number,
  end: number,
): SubtitleWord[] | undefined {
  const words = original.words
  if (!words?.length) return words
  const isVisible = (word: SubtitleWord) => !word.cut && !!word.text.trim()
  const visible = words.filter(isVisible)
  const from = visible[0]?.start ?? original.start
  const to = visible.at(-1)?.end ?? original.end
  const usable = to > from && visible.every((word, i) =>
    Number.isFinite(word.start) && Number.isFinite(word.end) &&
    word.end > word.start && (i === 0 || word.start > visible[i - 1].start) &&
    word.end <= to,
  )
  if (usable) {
    const mapTime = (time: number) => {
      if (time <= from) return start
      if (time >= to) return end
      return start + ((time - from) / (to - from)) * (end - start)
    }
    return words.map((word) => retimeWord(word, mapTime(word.start), mapTime(word.end)))
  }

  const slots = splitWord({ start, end, text: "" }, visible.map((word) => word.text))
  let index = 0
  let cursor = start
  return words.map((word) => {
    if (!isVisible(word)) return retimeWord(word, cursor, cursor)
    const slot = slots[index++]
    cursor = slot.end
    return retimeWord(word, slot.start, slot.end)
  })
}

/** Share an interval by text length, even when it is shorter than a video frame. */
export function splitWord(word: SubtitleWord, parts: string[]): SubtitleWord[] {
  const total = parts.reduce((sum, text) => sum + wordWeight(text), 0)
  let used = 0
  return parts.map((text) => {
    const from = used / total
    used += wordWeight(text)
    const to = used / total
    const slice = (range: { start: number; end: number }) => ({
      start: range.start + (range.end - range.start) * from,
      end: to === 1 ? range.end : range.start + (range.end - range.start) * to,
    })
    const part: SubtitleWord = { text, ...slice(word) }
    if (word.media) part.media = slice(word.media)
    return part
  })
}

/** Give consecutive untimed words the gap, or borrow from one adjacent word. */
export function timeInsertedWords(words: SubtitleWord[], start: number, end: number) {
  const untimed = (word: SubtitleWord) =>
    !word.cut && !!word.text.trim() && word.end <= word.start
  const result = words.slice()
  let i = 0
  while (i < result.length) {
    if (!untimed(result[i])) {
      i++
      continue
    }
    let first = i
    while (i < result.length && untimed(result[i])) i++
    let last = i
    const previous = result[first - 1]
    const following = result[last]
    let from = previous?.end ?? start
    let to = following?.start ?? end
    // A cut or a deleted-word anchor reserves its interval. Only visible
    // neighbours can lend time when the insertion touches that boundary.
    if (to <= from && previous?.text.trim() && !previous.cut) {
      first--
      from = previous.start
      to = Math.min(previous.end, following?.start ?? end)
    } else if (to <= from && following?.text.trim() && !following.cut) {
      last++
      from = Math.max(following.start, previous?.end ?? start)
      to = following.end
    }
    if (to <= from) continue
    const parts = result.slice(first, last).map((word) => word.text)
    const slots = splitWord({ start: from, end: to, text: "" }, parts)
    slots.forEach((slot, offset) => {
      const index = first + offset
      result[index] = retimeWord(result[index], slot.start, slot.end)
    })
  }
  return result
}

export function estimatedWordsForSegment(segment: SubtitleSegment): SubtitleWord[] {
  const text = String(segment.text || "").trim()
  if (!text) return []
  const start = Number.isFinite(segment.start) ? segment.start : 0
  const end = Number.isFinite(segment.end) && segment.end > start ? segment.end : start + 2
  const stored = segment.words?.filter((word) => !word.cut && word.text.trim())
  const normalized = text.replace(/\s+/g, " ")
  if (
    stored?.length &&
    (wordsText(stored) === normalized || stored.map((w) => w.text).join(" ") === normalized)
  ) {
    // Speech refinement may trim a line past its first or last word.
    const bounded = stored.map((word) => {
      const wordStart = Math.max(start, Math.min(end, word.start))
      const wordEnd = Math.max(wordStart, Math.min(end, word.end))
      return retimeWord(word, wordStart, wordEnd)
    })
    return bounded.some((word) => word.end <= word.start)
      ? timeInsertedWords(bounded, start, end)
      : bounded
  }
  return splitWord({ start, end, text }, tokenizeSubtitleText(text))
}

/** Plain translated lines have no ASR word spans. Align the portion the user edited. */
export function editTranslatedWords(
  segment: SubtitleSegment, text: string, caret: number,
) {
  const words = segment.words ?? estimatedWordsForSegment(segment)
  const old = words.filter((word) => word.text.trim())
  const parts = tokenizeSubtitleText(text.trim())
  // Match from the caret outward so deleting one of two identical words keeps
  // the timing of the occurrence the user actually left in the document.
  const afterCaret = tokenizeSubtitleText(text.slice(caret).trim()).length
  let suffix = 0
  const maxSuffix = Math.min(afterCaret, parts.length, old.length)
  while (suffix < maxSuffix && parts.at(-suffix - 1) === old.at(-suffix - 1)?.text)
    suffix++
  let prefix = 0
  const maxPrefix = Math.min(parts.length, old.length) - suffix
  while (prefix < maxPrefix && parts[prefix] === old[prefix].text)
    prefix++

  const first = prefix ? words.indexOf(old[prefix - 1]) + 1 : 0
  const last = suffix ? words.indexOf(old[old.length - suffix]) : words.length
  const slots = words.slice(first, last)
  const replacement = parts.slice(prefix, parts.length - suffix)
  // For a correction, keep the edited words' slots. For a fresh insertion,
  // reuse any empty slots left at the caret by an earlier deletion.
  const hasReplacedWords = slots.some((word) => word.text.trim())
  let index = 0
  let lastAssigned = -1
  const changed = slots.map((word, slotIndex) => {
    if (hasReplacedWords && !word.text.trim()) return word
    if (index < replacement.length) lastAssigned = slotIndex
    return { ...word, text: replacement[index++] ?? "" }
  })
  const overflow = replacement.slice(index)
  if (overflow.length) {
    const insertAt = lastAssigned >= 0 ? lastAssigned + 1 : 0
    const at =
      (lastAssigned >= 0 ? changed[lastAssigned].end : words[first - 1]?.end) ??
      segment.start
    changed.splice(
      insertAt,
      0,
      ...overflow.map((part) => ({ start: at, end: at, text: part })),
    )
  }

  const next = [...words.slice(0, first), ...changed, ...words.slice(last)]
  return timeInsertedWords(next, segment.start, segment.end)
}

export function normalizeSegments(
  output: { chunks?: SpeechChunk[]; text?: string } | null,
  options: NormalizeSegmentsOptions = {},
): SubtitleSegment[] {
  if (!output || !Array.isArray(output.chunks)) {
    const text = output?.text?.trim()
    return text ? [{ start: 0, end: Math.min(options.duration ?? 6, 6), text }] : []
  }
  if (isWordLevelChunks(output.chunks)) {
    return refineSegmentsWithSpeechRuns(
      normalizeWordLevelSegments(output.chunks, options.aspectRatio),
      options,
    )
  }

  const segments = output.chunks
    .map((chunk: SpeechChunk, index: number) => {
      const { start, end } = normalizedRange(chunk, index)
      return {
        start,
        end: Math.max(start + 0.35, end),
        text: (chunk.text || "").trim(),
      }
    })
    .filter((s: SubtitleSegment) => s.text.length > 0)

  return refineSegmentsWithSpeechRuns(segments, options)
}

export function buildSrt(segments: SubtitleSegment[]): string {
  return segments
    .filter((s) => s.text.trim())
    .map(
      (s, i) =>
        `${i + 1}\n${formatSrtTime(s.start)} --> ${formatSrtTime(s.end)}\n${s.text}`,
    )
    .join("\n\n")
}

export function normalizeLanguageCode(code: string): string {
  if (!code) return ""
  const short = String(code).toLowerCase().slice(0, 2)
  return short in LANGS ? short : ""
}
