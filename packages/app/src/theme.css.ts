import { createGlobalTheme, globalStyle } from "@vanilla-extract/css";

/** Voice: near-black stage, warm amber spotlight. Loudness costs decibels. */
export const vars = createGlobalTheme(":root", {
  color: {
    bg: "#0a0a0e",
    surface: "#14141b",
    surfaceHover: "#1a1a23",
    border: "#26262f",
    text: "#f4f2ee",
    muted: "#9d9da8",
    accent: "#ffb454",
    accentText: "#171207",
    ok: "#4ade80",
    error: "#f87171",
  },
  font: {
    body: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
    mono: "ui-monospace, 'SF Mono', 'Cascadia Code', monospace",
  },
  radius: { sm: "6px", md: "10px", lg: "16px" },
});

globalStyle("html, body, #root", {
  margin: 0,
  height: "100%",
  background: vars.color.bg,
  color: vars.color.text,
  fontFamily: vars.font.body,
});

globalStyle("*", { boxSizing: "border-box" });

globalStyle("button", {
  fontFamily: "inherit",
  cursor: "pointer",
});

globalStyle("button:disabled", {
  cursor: "not-allowed",
  opacity: 0.55,
});

// Keyboard focus is always visible; mouse focus stays subtle.
globalStyle("button:focus-visible, input:focus-visible, textarea:focus-visible", {
  outline: `2px solid ${vars.color.accent}`,
  outlineOffset: "2px",
});
