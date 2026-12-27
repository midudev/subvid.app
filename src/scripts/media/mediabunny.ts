import { MATROSKA, MP4, MPEG_TS, QTFF, WEBM } from "mediabunny"

// Local video containers only. HLS playlists require a network-backed source.
export const VIDEO_FORMATS = [MP4, QTFF, MATROSKA, WEBM, MPEG_TS]

export {
  BlobSource,
  BufferTarget,
  canEncodeVideo,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  VideoSample,
  WebMOutputFormat,
} from "mediabunny"
