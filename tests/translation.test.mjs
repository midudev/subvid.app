import assert from "node:assert/strict"
import test from "node:test"
import { translateInContext } from "../src/scripts/translationCues.ts"

const lines = (texts) => texts.map((text, i) => ({ text, start: i * 2, end: i * 2 + 1.9 }))

test("Marian receives complete phrases and maps the translation back to the original cues", async () => {
  const texts = [
    "Thinking about our solar system,",
    "let's imagine you could get in a car",
    "and drive to Pluto at highway speeds.",
    "It would take you about",
    "6,000 years to get there.",
  ]
  const cues = lines(texts)
  const sentences = [
    "Pensando en nuestro sistema solar, imaginemos que podrías subir a un coche y conducir hasta Plutón a velocidades de autopista.",
    "Te llevaría unos 6.000 años llegar allí.",
  ]
  const result = await translateInContext(texts, cues, async (batch) => {
    assert.deepEqual(batch, [texts.slice(0, 3).join(" "), texts.slice(3).join(" ")])
    return sentences
  })
  assert.equal(result.length, cues.length)
  assert.equal(result.join(" "), sentences.join(" "))
  assert.deepEqual(result.slice(-2), ["Te llevaría unos", "6.000 años llegar allí."])
  assert.deepEqual(cues, lines(texts))
})

test("pauses, sound cues, speaker changes and finished sentences stay separate", async () => {
  for (const texts of [
    ["Wait", "[Music] starts."],
    ["[APPLAUSE]", "thank you."],
    ["Hello", "— hello."],
    ["Hello.", "again."],
    ["A".repeat(114), "long sentence."],
    ["After a pause", "a new thought."],
  ]) {
    const cues = lines(texts)
    if (texts[0] === "After a pause") cues[1].start = 3
    const result = await translateInContext(texts, cues, async (batch) => {
      assert.deepEqual(batch, texts)
      return batch
    })
    assert.deepEqual(result, texts)
  }
})

test("an indivisible translation retries just that phrase one line at a time", async () => {
  const texts = ["Okay.", "Thank", "you."]
  const batches = []
  const result = await translateInContext(texts, lines(texts), async (batch) => {
    batches.push(batch)
    return batches.length === 1 ? ["Vale.", "Gracias."] : ["Gracias", "a ti."]
  })
  assert.deepEqual(batches, [
    ["Okay.", "Thank you."],
    ["Thank", "you."],
  ])
  assert.deepEqual(result, ["Vale.", "Gracias", "a ti."])
})
