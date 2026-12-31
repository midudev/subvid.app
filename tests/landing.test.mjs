import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

// Exercise the final HTML after Astro's build hooks, including asset extraction.
const assets = [
  new URL("../.cloudflare/output/v1/workers/default/assets/", import.meta.url),
  new URL("../dist/client/", import.meta.url),
].find((dir) => existsSync(new URL("index.html", dir)))
const skip = !assets && "Run `bun run build` to check the generated pages"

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
    assert.match(content, /id="vocabulary"/)
    assert.match(content, /id="config-partial"/)
    assert.match(content, /id="stage-editor"/)
    const strings = content.match(/id="session-strings">([\s\S]*?)<\/script>/)
    assert.ok(strings)
    const messages = JSON.parse(strings[1])
    assert.ok(messages.videoLoaded)
    assert.match(messages.steps.transcribingBlock, /\{current\}.*\{total\}/)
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

test("documents and dedicated workers can use threaded WASM", { skip }, () => {
  const headers = readFileSync(new URL("_headers", assets), "utf8")
  const common = headers.split(/\n\s*\n/)[0]
  assert.match(common, /^\/\*\s/)
  assert.match(common, /Cross-Origin-Opener-Policy: same-origin/)
  assert.match(common, /Cross-Origin-Embedder-Policy: require-corp/)
})


test("localized metadata matches each page and its sitemap entry", { skip }, () => {
  const read = (file) => readFileSync(new URL(file, assets), "utf8")
  const urls = { en: "https://subvid.app/", es: "https://subvid.app/es/" }
  const sitemap = read("sitemap-0.xml")
  assert.ok(read("robots.txt").includes(`Sitemap: ${urls.en}sitemap-index.xml`))
  assert.ok(read("sitemap-index.xml").includes(`<loc>${urls.en}sitemap-0.xml</loc>`))
  const titles = new Set()
  const descriptions = new Set()
  for (const [lang, url] of Object.entries(urls)) {
    const html = read(lang === "en" ? "index.html" : "es/index.html")
    assert.ok(html.includes(`<html lang="${lang}">`))
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`))
    assert.ok(html.includes(`<meta property="og:url" content="${url}">`))
    assert.ok(html.includes(`hreflang="x-default" href="${urls.en}"`))
    assert.doesNotMatch(html, /noindex/)
    assert.equal(html.match(/<h1\b/g)?.length, 1)
    assert.match(html, /<details[^>]*><summary>[^<]+<\/summary><dl><dt>/)
    const entry = sitemap.split("<url>")
      .find((item) => item.startsWith(`<loc>${url}</loc>`))?.split("</url>")[0]
    for (const [code, href] of Object.entries(urls)) {
      const alternate = `rel="alternate" hreflang="${code}" href="${href}"`
      assert.ok(html.includes(alternate))
      assert.ok(entry?.includes(alternate))
    }
    const schema = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)[1])
    assert.equal(schema.url, url)
    assert.equal(schema.inLanguage, lang)
    assert.equal(schema.isAccessibleForFree, true)
    assert.equal(schema.offers.price, "0")
    assert.ok(html.includes(`<meta name="description" content="${schema.description}">`))
    titles.add(html.match(/<title>(.+?)<\/title>/)[1])
    descriptions.add(schema.description)
  }
  assert.equal(titles.size, 2)
  assert.equal(descriptions.size, 2)
})

test("only wide screens preload the demo and the upload button is native", { skip }, () => {
  for (const file of ["index.html", "es/index.html"]) {
    const html = readFileSync(new URL(file, assets), "utf8")
    assert.match(html, /<button [^>]*id="dropzone"/)
    assert.match(html, /<button [^>]*class="demo-toggle"/)
    const hints = [...html.matchAll(/<link rel="(?:modulepreload|preload)"[^>]*>/g)]
      .map(([tag]) => tag)
      .filter((tag) => /\/(homeDemo|interview)\./.test(tag))
    assert.equal(hints.length, 2)
    for (const tag of hints) {
      assert.match(tag, /media="\(min-width: 960px\)"/)
      assert.ok(existsSync(new URL(tag.match(/href="\/(.*?)"/)[1], assets)))
    }
    assert.doesNotMatch(html, /<script [^>]*src="[^"]*(?:homeDemo|dither|session|editor|transcriber)/)
  }
})
