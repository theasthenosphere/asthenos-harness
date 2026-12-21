import { defineConfig } from "vite"
import { gui } from "@opencode/plugin/gui/vite"

// Build to the preset's default `dist/gui-experimental.cjs`, then copy one level
// up to the plugin root (the file name the desktop app resolves for a local
// plugin directory without a package.json `exports` map).
//
// Writing directly to `../gui-experimental.cjs` also works today, but Vite warns
// that the output directory is a parent of the project root, and a future Vite
// could refuse it outright. `bun run build` performs the copy.
export default defineConfig({
  plugins: [gui()],
})
