import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

// Exercise the final HTML after Astro's build hooks, including asset extraction.
const assets = [
  new URL("../.cloudflare/output/v1/workers/default/assets/", import.meta.url),
  new URL("../dist/client/", import.meta.url),
].find((dir) => existsSync(new URL("index.html", dir)))
const skip = !assets && "Run pnpm build to check the generated pages"

test("the landing pages defer localized controls and serve responsive posters", { skip }, () => {
  const translations = new Set()
  for (const page of ["index.html", "es/index.html"]) {
    const html = readFileSync(new URL(page, assets), "utf8")
    assert.match(html, /id="video-input"/)
    assert.doesNotMatch(html, /id="(?:stage-config|stage-editor|session-strings)"|href="[^"]*editor\.[^"]*\.css"/)

    const match = html.match(/id="session-ui" data-src="\/(.*?)"/)
    assert.ok(match, `Missing deferred UI in ${page}`)
    const content = readFileSync(new URL(match[1], assets), "utf8")
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 16)
    assert.equal(match[1], `_astro/session-${hash}.txt`)
    assert.match(content, /id="stage-config"/)
    assert.match(content, /id="stage-editor"/)
    const strings = content.match(/id="session-strings">([\s\S]*?)<\/script>/)
    assert.ok(strings)
    const messages = JSON.parse(strings[1])
    assert.ok(messages.videoLoaded)
    translations.add(messages.videoLoaded)

    const posters = [...html.matchAll(/<img [^>]*srcset="([^"]+)"[^>]*>/g)]
    assert.equal(posters.length, 3)
    for (const [, candidates] of posters) {
      assert.match(candidates, / 144w,/)
      for (const candidate of candidates.split(", ")) {
        const [url] = candidate.split(" ")
        assert.ok(existsSync(new URL(url.slice(1), assets)), url)
      }
    }
  }
  assert.equal(translations.size, 2)
})
