import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const card = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  padding: "32px",
  display: "flex",
  flexDirection: "column",
  gap: "18px",
  maxWidth: "480px",
  margin: "48px auto",
});

export const title = style({
  margin: 0,
  fontSize: "24px",
  fontWeight: 800,
  letterSpacing: "-0.02em",
});

export const blurb = style({
  margin: 0,
  fontSize: "14px",
  lineHeight: 1.6,
  color: vars.color.muted,
});

export const row = style({ display: "flex", gap: "10px" });

export const input = style({
  flex: 1,
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.md,
  color: vars.color.text,
  fontSize: "15px",
  fontFamily: vars.font.mono,
  padding: "12px 14px",
  outline: "none",
  ":focus": { borderColor: vars.color.accent },
});

export const button = style({
  background: vars.color.accent,
  color: vars.color.accentText,
  border: "none",
  borderRadius: vars.radius.md,
  fontSize: "15px",
  fontWeight: 700,
  padding: "12px 20px",
});

export const status = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  color: vars.color.muted,
});

export const error = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  color: vars.color.error,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});

export const providerRow = style({
  display: "flex",
  gap: "8px",
  flexWrap: "wrap",
  alignItems: "center",
});

export const provider = style({
  background: "transparent",
  border: `1px solid ${vars.color.accent}`,
  color: vars.color.accent,
  borderRadius: vars.radius.md,
  fontSize: "13px",
  fontWeight: 700,
  padding: "9px 14px",
});

export const hint = style({
  fontSize: "12px",
  color: vars.color.muted,
});

export const importLink = style({
  background: "none",
  border: "none",
  color: vars.color.muted,
  fontSize: "12px",
  textDecoration: "underline",
  padding: 0,
  alignSelf: "flex-start",
  ":hover": { color: vars.color.text },
});

export const importRow = style({ display: "flex", gap: "10px" });

/** Visually hidden, screen-reader accessible. */
export const srOnly = style({
  position: "absolute",
  width: "1px",
  height: "1px",
  padding: 0,
  margin: "-1px",
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
});
