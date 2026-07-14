import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const list = style({
  display: "flex",
  flexDirection: "column",
  gap: "12px",
});

export const empty = style({
  fontSize: "13px",
  color: vars.color.muted,
  fontFamily: vars.font.mono,
  textAlign: "center",
  padding: "32px 0",
});

export const card = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  padding: "16px 18px",
  display: "flex",
  flexDirection: "column",
  gap: "10px",
});

/** Optimistic (not-yet-confirmed) post — dashed border, dimmed. */
export const pendingCard = style({
  borderStyle: "dashed",
  borderColor: vars.color.accent,
  opacity: 0.7,
});

export const meta = style({
  display: "flex",
  alignItems: "center",
  gap: "10px",
  flexWrap: "wrap",
});

export const author = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  fontWeight: 700,
  color: vars.color.accent,
  background: "none",
  border: "none",
  padding: 0,
  ":hover": { textDecoration: "underline" },
});

export const orgBadge = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.ok,
});

export const mine = style({
  fontFamily: vars.font.mono,
  fontSize: "10px",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: vars.color.accentText,
  background: vars.color.accent,
  borderRadius: "4px",
  padding: "2px 6px",
});

export const block = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.muted,
  marginLeft: "auto",
});

export const content = style({
  margin: 0,
  fontSize: "15px",
  lineHeight: 1.55,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});

export const actions = style({
  display: "flex",
  alignItems: "center",
  gap: "10px",
  flexWrap: "wrap",
});

export const upvotedMark = style({
  color: vars.color.accent,
});

export const postError = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.error,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});

export const upvote = style({
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  background: "transparent",
  border: `1px solid ${vars.color.border}`,
  borderRadius: "999px",
  color: vars.color.text,
  fontFamily: vars.font.mono,
  fontSize: "13px",
  padding: "5px 12px",
  transition: "border-color 120ms ease",
  selectors: {
    "&:hover:not(:disabled)": { borderColor: vars.color.accent },
  },
});

export const upvoted = style({
  borderColor: vars.color.accent,
  color: vars.color.accent,
});

export const anon = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.muted,
});

export const collect = style({
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  background: vars.color.accent,
  border: "none",
  borderRadius: "999px",
  color: vars.color.accentText,
  fontFamily: vars.font.mono,
  fontSize: "12px",
  fontWeight: 700,
  padding: "6px 12px",
});
