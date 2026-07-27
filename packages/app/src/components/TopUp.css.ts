import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

/** Frameless: this panel always renders inside the Fund switch's card, so the
 *  frame (and the heading) come from there. */
export const card = style({
  display: "flex",
  alignItems: "center",
  gap: "12px",
  flexWrap: "wrap",
});

export const blurb = style({
  flex: "1 1 260px",
  fontSize: "13px",
  lineHeight: 1.5,
  color: vars.color.muted,
});

export const inlineRow = style({
  display: "inline-flex",
  alignItems: "center",
  gap: "8px",
});

export const input = style({
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  color: vars.color.text,
  borderRadius: vars.radius.sm,
  fontSize: "13px",
  padding: "7px 9px",
  width: "90px",
  ":focus": { borderColor: vars.color.accent, outline: "none" },
});

export const unit = style({
  fontSize: "12px",
  color: vars.color.muted,
});

export const button = style({
  background: "transparent",
  border: `1px solid ${vars.color.accent}`,
  color: vars.color.accent,
  borderRadius: vars.radius.md,
  fontSize: "13px",
  fontWeight: 700,
  padding: "8px 14px",
  whiteSpace: "nowrap",
});

export const status = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.accent,
});

export const error = style({
  flexBasis: "100%",
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.error,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});

/** Real networks: the top-up size is fixed, so it reads as a value, not a box. */
export const fixedAmount = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  fontWeight: 700,
  color: vars.color.ok,
  whiteSpace: "nowrap",
});

export const note = style({
  flexBasis: "100%",
  fontSize: "11px",
  lineHeight: 1.5,
  color: vars.color.muted,
});
