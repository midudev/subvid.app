import { $, $$ } from "@/scripts/dom.ts";
import type { AppSession } from "@/scripts/session.ts";

function isVideoFile(file: File) {
  return (
    file.type.startsWith("video/") ||
    /\.(mp4|mov|webm|mkv|avi|m4v|ogv|wmv)$/i.test(file.name)
  );
}

function isAudioFile(file: File) {
  return (
    file.type.startsWith("audio/") ||
    /\.(mp3|wav|ogg|m4a|aac|flac|wma|opus)$/i.test(file.name)
  );
}

function isMediaFile(file: File) {
  return isVideoFile(file) || isAudioFile(file);
}

export function wireUploadStage(loadSession: () => Promise<AppSession>) {
  const ui = {
    app: $("#app"),
    stageUpload: $("#stage-upload"),
    input: $<HTMLInputElement>("#video-input"),
    dropzone: $("#dropzone"),
    dropzoneLabel: $("#dropzone-label"),
    dropzoneHint: $("#dropzone-hint"),
  };
  let selection = 0;
  const warm = () => {
    void loadSession().catch(() => {});
  };
  let dragDepth = 0;
  let unsupportedTimer: number | undefined;
  const dropzoneCopy = {
    defaultLabel:
      ui.dropzone.dataset.defaultLabel || ui.dropzoneLabel.textContent || "",
    defaultHint:
      ui.dropzone.dataset.defaultHint || ui.dropzoneHint.textContent || "",
    unsupportedLabel:
      ui.dropzone.dataset.unsupportedLabel ||
      ui.dropzoneLabel.textContent ||
      "",
    unsupportedHint:
      ui.dropzone.dataset.unsupportedHint || ui.dropzoneHint.textContent || "",
  };

  function getDraggedFileSupport(dataTransfer: DataTransfer | null) {
    const file = dataTransfer?.files[0];
    if (file) return isMediaFile(file);

    const item = Array.from(dataTransfer?.items || []).find(
      (dataTransferItem) => dataTransferItem.kind === "file",
    );
    if (!item) return null;
    if (item.type)
      return item.type.startsWith("video/") || item.type.startsWith("audio/");

    const itemFile = item.getAsFile();
    return itemFile ? isMediaFile(itemFile) : null;
  }

  function clearUnsupportedTimer() {
    if (!unsupportedTimer) return;
    window.clearTimeout(unsupportedTimer);
    unsupportedTimer = undefined;
  }

  function setDropzoneCopy(isUnsupported: boolean) {
    ui.dropzoneLabel.textContent = isUnsupported
      ? dropzoneCopy.unsupportedLabel
      : dropzoneCopy.defaultLabel;
    ui.dropzoneHint.textContent = isUnsupported
      ? dropzoneCopy.unsupportedHint
      : dropzoneCopy.defaultHint;
  }

  function resetDropzoneState() {
    clearUnsupportedTimer();
    ui.dropzone.classList.remove("over", "is-unsupported");
    ui.app.classList.remove("is-dragging", "is-dragging-unsupported");
    ui.dropzone.removeAttribute("aria-invalid");
    setDropzoneCopy(false);
  }

  function showSupportedDrag() {
    clearUnsupportedTimer();
    ui.dropzone.classList.add("over");
    ui.dropzone.classList.remove("is-unsupported");
    ui.app.classList.add("is-dragging");
    ui.app.classList.remove("is-dragging-unsupported");
    ui.dropzone.removeAttribute("aria-invalid");
    setDropzoneCopy(false);
  }

  function showUnsupportedFile({ dragging = false, persist = false } = {}) {
    clearUnsupportedTimer();
    ui.dropzone.classList.toggle("over", dragging);
    ui.dropzone.classList.add("is-unsupported");
    ui.app.classList.toggle("is-dragging", dragging);
    ui.app.classList.toggle("is-dragging-unsupported", dragging);
    ui.dropzone.setAttribute("aria-invalid", "true");
    setDropzoneCopy(true);

    if (persist) {
      unsupportedTimer = window.setTimeout(resetDropzoneState, 2400);
    }
  }

  function showLoadError(error: unknown) {
    console.error("[upload] Could not open file", error);
    resetDropzoneState();
    ui.dropzoneHint.textContent = ui.dropzone.dataset.loadError || "";
  }

  async function handleSelectedFile(file?: File) {
    if (!file) return;
    if (!isMediaFile(file)) {
      showUnsupportedFile({ persist: true });
      return;
    }
    const current = ++selection;
    resetDropzoneState();
    ui.dropzone.setAttribute("aria-busy", "true");
    try {
      const session = await loadSession();
      if (current === selection) session.openFile(file, isAudioFile(file));
    } catch (error) {
      if (current === selection) showLoadError(error);
    } finally {
      if (current === selection) ui.dropzone.removeAttribute("aria-busy");
    }
  }

  function attachGlobalDrop() {
    const hasFiles = (event: DragEvent) =>
      event.dataTransfer?.types.includes("Files");

    document.addEventListener("dragenter", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      const isSupported = getDraggedFileSupport(event.dataTransfer);
      if (!dragDepth && isSupported !== false) warm();
      dragDepth += 1;
      if (isSupported === false) showUnsupportedFile({ dragging: true });
      else showSupportedDrag();
    });
    document.addEventListener("dragover", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      const isSupported = getDraggedFileSupport(event.dataTransfer);
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = isSupported === false ? "none" : "copy";
      }
      if (ui.dropzone.classList.contains("is-unsupported") === (isSupported === false)) return;
      if (isSupported === false) showUnsupportedFile({ dragging: true });
      else showSupportedDrag();
    });
    document.addEventListener("dragleave", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) resetDropzoneState();
    });
    document.addEventListener("drop", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth = 0;
      resetDropzoneState();
      handleSelectedFile(event.dataTransfer?.files?.[0]);
    });
  }

  function wireSamples() {
    for (const button of $$<HTMLButtonElement>("[data-sample]", ui.stageUpload)) {
      button.addEventListener("pointerdown", warm);
      button.addEventListener("focus", warm);
      button.addEventListener("click", async () => {
        if (button.getAttribute("aria-busy") === "true") return;
        const current = ++selection;
        ui.dropzone.removeAttribute("aria-busy");
        button.setAttribute("aria-busy", "true");
        try {
          const url = button.dataset.sample!;
          const [session, blob] = await Promise.all([
            loadSession(),
            fetch(url).then((response) => {
              if (!response.ok) throw new Error(`Sample ${url}: ${response.status}`);
              return response.blob();
            }),
          ]);
          // A later click or a file dropped during the download wins.
          if (current !== selection || ui.stageUpload.hidden) return;
          const name = url.slice(url.lastIndexOf("/") + 1);
          session.openFile(new File([blob], name, { type: blob.type || "video/mp4" }), false);
          void session.generate();
        } catch (error) {
          if (current === selection) showLoadError(error);
        } finally {
          button.removeAttribute("aria-busy");
        }
      });
    }
  }

  attachGlobalDrop();
  wireSamples();
  ui.dropzone.addEventListener("pointerdown", warm);
  ui.dropzone.addEventListener("focus", warm);
  ui.dropzone.addEventListener("click", () => ui.input.click());
  ui.dropzone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      ui.input.click();
    }
  });
  ui.input.addEventListener("change", () => {
    const file = ui.input.files?.[0];
    ui.input.value = "";
    void handleSelectedFile(file);
  });
}
