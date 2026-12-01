/** @one/ui Tailwind preset (Daylight, W6): all colors come from CSS variables in src/styles.css (light + dark).
 *  Container queries: <main id="one-main"> is `@container/main`; compact (phone card layout) = main < 960px (`@lg/main:`). */
const v = (name) => `rgb(var(--one-${name}) / <alpha-value>)`;
module.exports = {
  darkMode: "media",
  theme: {
    extend: {
      colors: {
        bg: v("bg"), surface: v("surface"), subtle: v("subtle"), border: v("border"), control: v("control"),
        fg: v("fg"), muted: v("muted"), faint: v("faint"),
        accent: { DEFAULT: v("accent"), fg: v("accent-fg"), soft: v("accent-soft") },
        success: { DEFAULT: v("success"), soft: v("success-soft") },
        warning: { DEFAULT: v("warning"), soft: v("warning-soft") },
        danger: { DEFAULT: v("danger"), soft: v("danger-soft"), fg: v("danger-fg") },
        ink: { DEFAULT: v("ink"), fg: v("ink-fg") },
        scrim: v("scrim"),
      },
      fontFamily: {
        sans: ["var(--one-font-sans)"],
        display: ["var(--one-font-display)"],
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      fontSize: {
        "2xs": ["12px", { lineHeight: "16px" }],
        xs: ["13px", { lineHeight: "18px" }],
        sm: ["14px", { lineHeight: "21px" }],
        base: ["15px", { lineHeight: "23px" }],
        lg: ["17px", { lineHeight: "24px" }],
        xl: ["20px", { lineHeight: "26px", letterSpacing: "-0.01em" }],
        "2xl": ["26px", { lineHeight: "31px", letterSpacing: "-0.02em" }],
        "3xl": ["32px", { lineHeight: "38px", letterSpacing: "-0.025em" }],
        "4xl": ["40px", { lineHeight: "44px", letterSpacing: "-0.03em" }],
        "5xl": ["52px", { lineHeight: "56px", letterSpacing: "-0.035em" }],
      },
      borderRadius: { sm: "8px", DEFAULT: "12px", md: "12px", lg: "20px", xl: "24px" },
      boxShadow: { card: "var(--one-shadow-card)", pop: "var(--one-shadow-pop)" },
      transitionTimingFunction: { one: "var(--one-ease)" },
      containers: { sm: "640px", md: "768px", lg: "960px", xl: "1120px" },
      keyframes: {
        "fade-in": { from: { opacity: "0", transform: "translateY(6px)" }, to: { opacity: "1", transform: "none" } },
        skeleton: { from: { opacity: ".6" }, to: { opacity: "1" } },
      },
      animation: {
        "fade-in": "fade-in 160ms var(--one-ease)",
        skeleton: "skeleton 1.2s ease-in-out infinite alternate",
      },
    },
  },
  plugins: [require("@tailwindcss/container-queries")],
};
