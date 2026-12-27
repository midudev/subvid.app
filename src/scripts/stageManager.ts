import type { AppUi } from "@/scripts/ui.ts"

export type Stage = "upload" | "config" | "editor"

type StageManagerOptions = {
  ui: AppUi
}

export function createStageManager({ ui }: StageManagerOptions) {
  function setStage(stage: Stage) {
    ui.stageUpload.hidden = stage !== "upload"
    ui.stageConfig.hidden = stage !== "config"
    ui.stageEditor.hidden = stage !== "editor"
    if (ui.statusDock) ui.statusDock.hidden = stage === "editor"
    if (stage === "editor") {
      ui.downloadsPanel.hidden = true
      ui.downloadsToggle.setAttribute("aria-expanded", "false")
      ui.statusDock.classList.remove("panel-open")
    }
  }

  return { setStage }
}
