import editorStyles from "@/styles/editor.css?url";
import { $ } from "@/scripts/dom.ts";
import type { AppSession } from "@/scripts/session.ts";
import { wireUploadStage } from "@/scripts/stages/uploadStage.ts";

const template = $<HTMLTemplateElement>("#session-ui");
let pending: Promise<AppSession> | undefined;

let stylesReady: Promise<void> | undefined;
function loadStyles() {
  stylesReady ??= new Promise<void>((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = editorStyles;
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      stylesReady = undefined;
      reject(new Error("Could not load editor styles"));
    };
    document.head.append(link);
  });
  return stylesReady;
}

async function loadMarkup() {
  const url = template.dataset.src;
  if (!url) return; // Astro dev serves the template inline.
  const response = await fetch(url, { mode: "same-origin" });
  if (!response.ok) throw new Error(`Session UI: ${response.status}`);
  template.innerHTML = await response.text();
}

function loadSession() {
  pending ??= Promise.all([
    import("@/scripts/session.ts"),
    loadMarkup(),
    loadStyles(),
  ])
    .then(([{ createAppSession }]) => {
      const strings = template.content.querySelector("#session-strings");
      if (!strings?.textContent) throw new Error("Missing session strings");
      const messages = JSON.parse(strings.textContent);
      strings.remove();
      template.replaceWith(template.content);
      return createAppSession(messages);
    })
    .catch((error) => {
      pending = undefined;
      throw error;
    });
  return pending;
}

wireUploadStage(loadSession);

// Keep the animation and its renderer off the critical path on short screens.
const demo = $<HTMLElement>("[data-demo]");
const observer = new IntersectionObserver(
  ([entry]) => {
    if (!entry.isIntersecting) return;
    observer.disconnect();
    const sprite = $<HTMLLinkElement>("#demo-sprite");
    const source = new Image();
    source.decoding = "async";
    source.src = sprite.href;
    void import("@/scripts/demo/homeDemo.ts")
      .then(({ initHomeDemo }) => initHomeDemo(demo, source))
      .catch(() => {
        demo.hidden = true;
      });
  },
  { rootMargin: "48px" },
);
observer.observe(demo);

// Returning visitors can manage cached models without starting inference
// or fetching the editor until they actually open the panel.
const dock = $("#status-dock");
const label = $("#downloads-label");
async function showSavedModels() {
  if (typeof caches === "undefined") return;
  for (const key of await caches.keys()) {
    if (!/transformers/i.test(key)) continue;
    const cache = await caches.open(key);
    if (!(await cache.keys()).length) continue;
    if (dock.classList.contains("is-idle")) {
      label.textContent = dock.dataset.storedLabel || "";
      dock.classList.remove("is-idle");
    }
    break;
  }
}
void showSavedModels().catch(() => {}); // Storage can be disabled.
$("#downloads-toggle").addEventListener("click", async () => {
  try {
    (await loadSession()).toggleDownloads();
  } catch (error) {
    label.textContent = $("#dropzone").dataset.loadError || "";
    console.error("[downloads] Could not open panel", error);
  }
});
