import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const card = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  padding: "12px 18px",
  display: "flex",
  alignItems: "center",
  gap: "14px",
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

export const collapsed = style({
  background: "none",
  border: `1px dashed ${vars.color.border}`,
  borderRadius: vars.radius.md,
  color: vars.color.muted,
  fontFamily: vars.font.mono,
  fontSize: "12px",
  padding: "8px 12px",
  textAlign: "left",
  ":hover": { color: vars.color.text, borderColor: vars.color.muted },
});
