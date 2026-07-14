import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const shell = style({
  display: "flex",
  flexDirection: "column",
  gap: "14px",
});

export const headerRow = style({
  display: "flex",
  alignItems: "baseline",
  gap: "14px",
  flexWrap: "wrap",
});

export const title = style({
  margin: 0,
  fontSize: "18px",
  fontWeight: 800,
  flex: 1,
});

export const linkButton = style({
  background: "none",
  border: "none",
  color: vars.color.muted,
  fontSize: "12px",
  fontFamily: vars.font.mono,
  textDecoration: "underline",
  padding: 0,
  ":hover": { color: vars.color.text },
});

export const cards = style({
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
  gap: "10px",
});

export const card = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.md,
  padding: "12px 14px",
  display: "flex",
  flexDirection: "column",
  gap: "4px",
});

export const cardLabel = style({
  fontSize: "10px",
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: vars.color.muted,
});

export const cardValue = style({
  fontFamily: vars.font.mono,
  fontSize: "16px",
  fontWeight: 700,
});

export const cardValueBad = style([cardValue, { color: vars.color.error }]);

export const cardHint = style({
  fontSize: "11px",
  color: vars.color.muted,
});

export const panel = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  padding: "14px 18px",
  display: "flex",
  flexDirection: "column",
  gap: "10px",
});

export const panelTitle = style({
  margin: 0,
  fontSize: "13px",
  fontWeight: 700,
  display: "flex",
  alignItems: "baseline",
  gap: "10px",
  flexWrap: "wrap",
});

export const pendingTag = style({
  fontSize: "11px",
  fontWeight: 400,
  fontFamily: vars.font.mono,
  color: vars.color.accent,
});

export const registry = style({
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: "6px",
});

export const registryRow = style({
  display: "flex",
  alignItems: "center",
  gap: "8px",
  fontSize: "12px",
});

export const registryName = style({ flex: 1 });

export const registryReward = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.muted,
});

export const ok = style({ color: vars.color.ok });
export const bad = style({ color: vars.color.error });

export const configGrid = style({
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: "10px",
});

export const configField = style({
  display: "flex",
  flexDirection: "column",
  gap: "4px",
});

export const configLabel = style({
  fontSize: "11px",
  color: vars.color.muted,
});

export const configPending = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.accent,
});

export const row = style({
  display: "flex",
  gap: "8px",
  flexWrap: "wrap",
  alignItems: "center",
});

export const input = style({
  flex: 1,
  minWidth: "180px",
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  color: vars.color.text,
  borderRadius: vars.radius.sm,
  fontSize: "12px",
  fontFamily: vars.font.mono,
  padding: "8px 10px",
  ":focus": { borderColor: vars.color.accent, outline: "none" },
});

export const inputSmall = style([input, { flex: "0 0 90px", minWidth: "90px" }]);

export const action = style({
  background: "transparent",
  border: `1px solid ${vars.color.accent}`,
  color: vars.color.accent,
  borderRadius: vars.radius.md,
  fontSize: "12px",
  fontWeight: 700,
  padding: "8px 14px",
  whiteSpace: "nowrap",
});

export const hint = style({
  margin: 0,
  fontSize: "11px",
  lineHeight: 1.5,
  color: vars.color.muted,
});

export const status = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.accent,
});

export const okBanner = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.ok,
});

export const error = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.error}`,
  borderRadius: vars.radius.md,
  color: vars.color.error,
  fontFamily: vars.font.mono,
  fontSize: "12px",
  padding: "10px 12px",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});
