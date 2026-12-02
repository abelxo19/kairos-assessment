import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The read-only panel lives in ./panel and reads panel/public/snapshot.json.
export default defineConfig({
  root: "panel",
  plugins: [react()],
  build: { outDir: "../dist-panel", emptyOutDir: true },
});
