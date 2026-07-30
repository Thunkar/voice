import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const card = style({
  background: vars.color.surface,
  border: `1px dashed ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  padding: "10px 18px 14px",
  display: "flex",
  flexDirection: "column",
  gap: "12px",
});

export const header = style({
  display: "flex",
  flexDirection: "column",
  gap: "2px",
  padding: "4px 44px 0 0", // right room for the floating "hide" control
});

export const title = style({
  fontSize: "14px",
  fontWeight: 700,
});

export const subtitle = style({
  fontSize: "12px",
  color: vars.color.muted,
});

/** The two lanes, side by side and equally weighted — the whole point. */
export const tabs = style({
  display: "grid",
  gridTemplateColumns: "repeat(3, 1fr)",
  gap: "8px",
});

const tabBase = style({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "2px",
  background: "none",
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.md,
  padding: "8px 10px",
  textAlign: "left",
  cursor: "pointer",
});

export const tab = style([
  tabBase,
  {
    color: vars.color.muted,
    ":hover": { color: vars.color.text, borderColor: vars.color.muted },
  },
]);

export const tabActive = style([
  tabBase,
  {
    color: vars.color.text,
    borderColor: vars.color.accent,
    background: vars.color.bg,
  },
]);

export const tabName = style({
  fontSize: "13px",
  fontWeight: 700,
});

export const tabHint = style({
  fontFamily: vars.font.mono,
  fontSize: "10px",
  opacity: 0.8,
});

export const lane = style({
  display: "flex",
  flexDirection: "column",
  gap: "11px",
});

/** Lane intro, set off from the rows so it reads as guidance, not a stray line. */
export const callout = style({
  margin: 0,
  padding: "9px 11px",
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.md,
  fontSize: "12px",
  lineHeight: 1.55,
  color: vars.color.muted,
});

export const empty = style({
  fontSize: "12px",
  lineHeight: 1.6,
  color: vars.color.muted,
  paddingTop: "2px",
});
