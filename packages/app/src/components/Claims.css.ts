import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const card = style({
  background: vars.color.surface,
  border: `1px dashed ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  padding: "10px 18px 14px",
  display: "flex",
  flexDirection: "column",
  gap: "10px",
});

/** Frameless variant: the rows only, for nesting inside the Fund switch. */
export const bare = style({
  display: "flex",
  flexDirection: "column",
  gap: "10px",
});

export const headerRow = style({
  display: "flex",
  flexDirection: "column",
  gap: "2px",
  padding: "4px 0 6px",
});

export const title = style({
  fontSize: "14px",
  fontWeight: 700,
});

export const subtitle = style({
  fontSize: "12px",
  color: vars.color.muted,
});

export const chevron = style({
  color: vars.color.muted,
  fontSize: "12px",
});

export const list = style({
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: "8px",
});

/** Every claim reads the same: name + reward on top, description + action
 * below, and any inputs revealed underneath once the action is clicked. */
export const row = style({
  display: "flex",
  flexDirection: "column",
  gap: "3px",
  paddingBottom: "11px",
  borderBottom: `1px solid ${vars.color.border}`,
  selectors: {
    "&:last-child": { borderBottom: "none", paddingBottom: 0 },
  },
});

export const rowHead = style({
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: "8px",
});

export const claimName = style({
  fontSize: "13px",
  fontWeight: 600,
  minWidth: 0,
});

export const reward = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.ok,
  whiteSpace: "nowrap",
  flexShrink: 0,
});

export const rowFoot = style({
  display: "flex",
  alignItems: "baseline",
  justifyContent: "space-between",
  gap: "10px",
  minHeight: "20px",
});

export const description = style({
  fontSize: "11.5px",
  lineHeight: 1.45,
  color: vars.color.muted,
  minWidth: 0,
});

export const action = style({
  background: "transparent",
  border: "none",
  padding: 0,
  color: vars.color.accent,
  fontSize: "12px",
  fontWeight: 700,
  whiteSpace: "nowrap",
  flexShrink: 0,
  cursor: "pointer",
  ":hover": { textDecoration: "underline" },
});

/** Inputs revealed under a row once its action is clicked. */
export const form = style({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "7px",
  paddingTop: "8px",
});

export const submit = style({
  background: vars.color.accent,
  border: `1px solid ${vars.color.accent}`,
  color: vars.color.accentText,
  borderRadius: vars.radius.md,
  fontSize: "12px",
  fontWeight: 700,
  padding: "6px 12px",
  whiteSpace: "nowrap",
  cursor: "pointer",
});

export const wideInput = style({
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  color: vars.color.text,
  borderRadius: vars.radius.sm,
  fontSize: "12px",
  padding: "6px 8px",
  width: "100%",
  ":focus": { borderColor: vars.color.accent, outline: "none" },
});

export const button = style({
  background: "transparent",
  border: `1px solid ${vars.color.accent}`,
  color: vars.color.accent,
  borderRadius: vars.radius.md,
  fontSize: "12px",
  fontWeight: 700,
  padding: "6px 12px",
  whiteSpace: "nowrap",
});

export const inlineRow = style({
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
});

export const smallInput = style({
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  color: vars.color.text,
  borderRadius: vars.radius.sm,
  fontSize: "12px",
  padding: "6px 8px",
  width: "110px",
  ":focus": { borderColor: vars.color.accent, outline: "none" },
});

export const unit = style({
  fontSize: "12px",
  color: vars.color.muted,
});

/** SSH row: username + a multiline armored-signature paste stack full width. */
export const sshForm = style({
  display: "flex",
  flexDirection: "column",
  gap: "6px",
  width: "100%",
  alignItems: "stretch",
});

export const sshPaste = style({
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  color: vars.color.text,
  borderRadius: vars.radius.sm,
  fontFamily: vars.font.mono,
  fontSize: "11px",
  lineHeight: 1.35,
  padding: "6px 8px",
  width: "100%",
  minHeight: "72px",
  resize: "vertical",
  ":focus": { borderColor: vars.color.accent, outline: "none" },
});

/** The "run this to sign" command block + its copy affordance. */
export const sshCmd = style({
  display: "flex",
  flexDirection: "column",
  gap: "4px",
});

export const sshCmdHead = style({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "8px",
  fontSize: "11px",
  color: vars.color.muted,
});

export const provider = style({
  background: "transparent",
  border: `1px solid ${vars.color.border}`,
  color: vars.color.muted,
  borderRadius: vars.radius.sm,
  fontSize: "12px",
  padding: "4px 8px",
  cursor: "pointer",
  whiteSpace: "nowrap",
  ":hover": { color: vars.color.text, borderColor: vars.color.muted },
});

export const copyButton = style({
  background: "transparent",
  border: `1px solid ${vars.color.border}`,
  color: vars.color.accent,
  borderRadius: vars.radius.sm,
  fontSize: "11px",
  fontWeight: 700,
  padding: "2px 8px",
  cursor: "pointer",
  whiteSpace: "nowrap",
  ":hover": { borderColor: vars.color.accent },
});

export const sshCmdText = style({
  display: "block",
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.sm,
  fontFamily: vars.font.mono,
  fontSize: "11px",
  lineHeight: 1.4,
  padding: "6px 8px",
  whiteSpace: "pre-wrap",
  wordBreak: "break-all",
  color: vars.color.text,
});

export const status = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.accent,
});

export const error = style({
  fontFamily: vars.font.mono,
  fontSize: "12px",
  color: vars.color.error,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});

export const soon = style({
  fontSize: "12px",
  color: vars.color.muted,
  fontStyle: "italic",
});

export const walletPicker = style({
  display: "flex",
  gap: "8px",
  flexWrap: "wrap",
});

export const walletOption = style({
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  background: vars.color.bg,
  border: `1px solid ${vars.color.border}`,
  color: vars.color.text,
  borderRadius: vars.radius.md,
  fontSize: "12px",
  padding: "6px 10px",
  ":hover": { borderColor: vars.color.accent },
});
