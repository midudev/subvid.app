// Some platforms report support for mp4a.40.2 but fail on the first frame.
// Test the actual channel layout before beginning a potentially long render.
export async function canEncodeNativeAac(numberOfChannels: number, sampleRate: number) {
  if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") return false
  let encoder: AudioEncoder | undefined
  let sample: AudioData | undefined
  let encoded = false
  try {
    const config = { codec: "mp4a.40.2", numberOfChannels, sampleRate, bitrate: 192000 }
    if (!(await AudioEncoder.isConfigSupported(config)).supported) return false
    encoder = new AudioEncoder({
      output: (chunk) => {
        if (chunk.byteLength) encoded = true
      },
      error: () => {
        encoded = false
      },
    })
    encoder.configure(config)
    const numberOfFrames = 2048
    sample = new AudioData({
      format: "f32-planar",
      sampleRate,
      numberOfChannels,
      numberOfFrames,
      timestamp: 0,
      data: new Float32Array(numberOfFrames * numberOfChannels),
    })
    encoder.encode(sample)
    await encoder.flush()
    return encoded
  } catch {
    return false
  } finally {
    sample?.close()
    if (encoder && encoder.state !== "closed") encoder.close()
  }
}
