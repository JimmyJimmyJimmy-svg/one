import type { Config } from "tailwindcss";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const preset = require("@one/ui/tailwind-preset");

export default {
  presets: [preset],
  content: ["./app/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}", "../../packages/*/src/**/*.{ts,tsx}"],
} satisfies Config;
