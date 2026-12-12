import type { SubtitleSegment } from "@/scripts/subtitles.ts"

// Words explicitly cut in the transcript editor are removed from the video. Cuts are
// time ranges on the source media, derived from the transcription track words.
export type TimeRange = { start: number; end: number }

export function cutRangesFromSegments(
  segments: SubtitleSegment[] | undefined,
): TimeRange[] {
  if (!segments?.some((segment) => segment.words?.some((word) => word.cut))) return []
  const words = segments
    .flatMap((segment) => segment.words || [])
    .sort((a, b) => (a.media ?? a).start - (b.media ?? b).start)
  const ranges: TimeRange[] = []
  let run: TimeRange | null = null

  // Consecutive cut words make a single range, so the silence between them
  // goes away too.
  for (const word of words) {
    const media = word.media ?? word
    if (media.end <= media.start) continue
    if (!word.cut) {
      run = null
      continue
    }
    if (run) run.end = Math.max(run.end, media.end)
    else {
      run = { start: media.start, end: media.end }
      ranges.push(run)
    }
  }

  return ranges.reduce<TimeRange[]>((merged, range) => {
    const previous = merged[merged.length - 1]
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end)
    } else if (range.end > range.start) {
      merged.push({ ...range })
    }
    return merged
  }, [])
}

// The ranges produced above are sorted and disjoint. A cut includes its
// start, but the sample at its end belongs to the kept part.
function firstCutEndingAfter(ranges: TimeRange[], time: number) {
  let lo = 0
  let hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ranges[mid].end <= time) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function cutAt(ranges: TimeRange[], time: number) {
  const range = ranges[firstCutEndingAfter(ranges, time)]
  return range && range.start <= time ? range : undefined
}

export function cutDuration(ranges: TimeRange[]) {
  return ranges.reduce((total, range) => total + range.end - range.start, 0)
}

/** Index one export's cuts once, shared by every audio packet and video frame. */
export function createCutTimeline(ranges: TimeRange[]) {
  const removed = new Float64Array(ranges.length + 1)
  for (let i = 0; i < ranges.length; i++)
    removed[i + 1] = removed[i] + (ranges[i].end - ranges[i].start)

  function mapTime(time: number) {
    const i = firstCutEndingAfter(ranges, time)
    const range = ranges[i]
    const partial = range && time > range.start ? time - range.start : 0
    return time - (removed[i] + partial)
  }

  /** Kept parts of [start, end), already mapped to the output timeline. */
  function keptParts(start: number, end: number) {
    const parts: Array<TimeRange & { outputStart: number }> = []
    let i = firstCutEndingAfter(ranges, start)
    let cursor = start
    while (cursor < end) {
      const cut = ranges[i]
      const until = cut ? Math.min(cut.start, end) : end
      if (cursor < until)
        parts.push({ start: cursor, end: until, outputStart: cursor - removed[i] })
      if (!cut || cut.start >= end) break
      cursor = cut.end
      i++
    }
    return parts
  }

  return { mapTime, keptParts, duration: removed[ranges.length] }
}

/** Subtitle timings for the cut video (segments fully inside a cut are dropped). */
export function segmentsThroughCuts<T extends SubtitleSegment>(
  segments: T[],
  ranges: TimeRange[],
): T[] {
  if (!ranges.length) return segments
  const { mapTime } = createCutTimeline(ranges)
  return segments
    .filter(({ start, end }) => end > start && (cutAt(ranges, start)?.end ?? -Infinity) < end)
    .map((segment) => ({
      ...segment,
      start: mapTime(segment.start),
      end: mapTime(segment.end),
      words: segment.words?.map((word) => ({
        ...word,
        start: mapTime(word.start),
        end: mapTime(word.end),
      })),
    }))
}
