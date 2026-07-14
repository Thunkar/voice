import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const card = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  padding: "18px",
  display: "flex",
  flexDirection: "column",
  gap: "12px",
});

export const textarea = style({
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.md,
  color: vars.color.text,
  fontSize: "15px",
  fontFamily: "inherit",
  lineHeight: 1.5,
  padding: "12px 14px",
  minHeight: "72px",
  resize: "vertical",
  outline: "none",
  ":focus": { borderColor: vars.color.accent },
});

export const row = style({
  display: "flex",
  alignItems: "center",
  gap: "12px",
});

export const price = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.muted,
  flex: 1,
});

export const button = style({
  background: vars.color.accent,
  color: vars.color.accentText,
  border: "none",
  borderRadius: vars.radius.md,
  fontSize: "14px",
  fontWeight: 700,
  padding: "10px 22px",
});

export const error = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  color: vars.color.error,
});
