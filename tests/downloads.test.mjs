import assert from "node:assert/strict"
import test from "node:test"
import { createDownloadsController } from "../src/scripts/downloads.ts"

test("model progress counts each file once, ignores late events and resets on retry", (t) => {
  const original = globalThis.requestAnimationFrame
  t.after(() => {
    if (original) globalThis.requestAnimationFrame = original
    else delete globalThis.requestAnimationFrame
  })
  let paint
  globalThis.requestAnimationFrame = (callback) => {
    paint = callback
    return 1
  }
  const classList = { toggle() {}, remove() {} }
  const ui = {
    downloadsPanel: { hidden: true, classList },
    downloadsToggle: { classList },
    statusDock: { classList },
    downloadsLabel: { dataset: {} },
    downloadsSummary: {},
    downloadsRing: { style: {} },
    downloadsPct: {},
    downloadsOverall: { style: {} },
  }
  const { downloads, makeTransformersTracker, updateDownloadStatus } =
    createDownloadsController({
      ui,
      tt: (key) => key,
      hasBuiltInTranslationSupport: () => false,
    })
  const progress = makeTransformersTracker("asr")
  const chunk = (file, loaded, total) => progress({ status: "progress", file, loaded, total })
  updateDownloadStatus("asr", "downloading")
  chunk("encoder", 10, 50)
  chunk("decoder", 15, 50)
  chunk("encoder", 35, 50)
  paint()
  assert.equal(downloads.asr.loaded, 50)
  assert.equal(downloads.asr.total, 100)
  assert.equal(ui.downloadsPct.textContent, "50%")
  updateDownloadStatus("asr", "error")
  chunk("encoder", 50, 50)
  paint()
  assert.equal(ui.downloadsLabel.dataset.state, "error")
  updateDownloadStatus("asr", "downloading")
  chunk("decoder", 50, 50)
  paint()
  assert.equal(downloads.asr.total, 50)
  assert.equal(ui.downloadsPct.textContent, "99%")
  updateDownloadStatus("asr", "ready")
  paint()
  assert.equal(ui.downloadsPct.textContent, "100%")
})
