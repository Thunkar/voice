import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const header = style({
  display: "flex",
  alignItems: "center",
  gap: "10px",
  padding: "18px 0",
  flexWrap: "wrap",
});

export const logo = style({
  fontSize: "22px",
  fontWeight: 800,
  letterSpacing: "-0.02em",
  margin: 0,
});

export const spacer = style({ flex: 1 });

export const logoAccent = style({ color: vars.color.accent });

export const network = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.muted,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.sm,
  padding: "3px 8px",
});

/** Network switcher: a native <select> stripped of its OS chrome and dressed
 * to match the `network` badge, with a custom chevron. */
export const networkSelect = style({
  appearance: "none",
  WebkitAppearance: "none",
  MozAppearance: "none",
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.muted,
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.sm,
  padding: "3px 22px 3px 8px",
  cursor: "pointer",
  backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6' width='10' height='6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%239d9da8' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")`,
  backgroundRepeat: "no-repeat",
  backgroundPosition: "right 7px center",
  ":hover": { borderColor: vars.color.accent, color: vars.color.text },
  ":focus-visible": { outline: "none", borderColor: vars.color.accent },
});

export const handle = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  fontWeight: 600,
  color: vars.color.text,
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "999px",
  padding: "6px 12px",
});

/** Click-to-copy chip for the connected account address. Mono like `handle`,
 * but visibly interactive (pointer + accent hover). */
export const addressButton = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  fontWeight: 600,
  color: vars.color.muted,
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "999px",
  padding: "6px 12px",
  cursor: "pointer",
  ":hover": { color: vars.color.text, borderColor: vars.color.accent },
  ":focus-visible": { outline: "none", borderColor: vars.color.accent },
});

export const org = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  fontWeight: 600,
  color: vars.color.ok,
  background: vars.color.surface,
  border: `1px solid ${vars.color.ok}`,
  borderRadius: "999px",
  padding: "6px 12px",
});

export const badge = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  fontWeight: 600,
  color: vars.color.muted,
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: "999px",
  padding: "6px 12px",
});

/** "collect N dB" — appears when you have uncollected earnings. Accent-outlined
 * to read as an action, distinct from the filled balance pill. */
export const getDb = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  fontWeight: 700,
  color: vars.color.accentText,
  background: vars.color.accent,
  border: `1px solid ${vars.color.accent}`,
  borderRadius: "999px",
  padding: "5px 12px",
  cursor: "pointer",
  whiteSpace: "nowrap",
  ":hover": { filter: "brightness(1.08)" },
});

export const collect = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  fontWeight: 700,
  color: vars.color.accent,
  background: "transparent",
  border: `1px solid ${vars.color.accent}`,
  borderRadius: "999px",
  padding: "5px 12px",
  cursor: "pointer",
  ":hover": { background: vars.color.accent, color: vars.color.accentText },
  ":focus-visible": { outline: "none", background: vars.color.accent, color: vars.color.accentText },
});

export const balance = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  fontWeight: 700,
  color: vars.color.accentText,
  background: vars.color.accent,
  borderRadius: "999px",
  padding: "6px 12px",
});

export const exportButton = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.muted,
  background: "transparent",
  border: `1px solid ${vars.color.border}`,
  borderRadius: "999px",
  padding: "6px 10px",
  ":hover": { color: vars.color.text, borderColor: vars.color.muted },
});
