import { style, keyframes } from "@vanilla-extract/css";
import { vars } from "./theme.css.ts";

const spin = keyframes({
  to: { transform: "rotate(360deg)" },
});

export const shell = style({
  maxWidth: "1080px",
  margin: "0 auto",
  padding: "0 20px 64px",
  display: "flex",
  flexDirection: "column",
  gap: "16px",
  "@media": {
    "(max-width: 480px)": {
      padding: "0 10px 48px",
      gap: "12px",
    },
  },
});

/** Centered single-column wrapper for the pre-registration / transient views,
 * so they don't stretch across the wide shell. */
export const narrow = style({
  width: "100%",
  maxWidth: "640px",
  margin: "0 auto",
  display: "flex",
  flexDirection: "column",
  gap: "16px",
});

/** The registered workspace: prominent feed column + docked verify/top-up
 * sidebar on the right (stacks below on narrow screens). */
export const workspace = style({
  display: "flex",
  gap: "20px",
  alignItems: "flex-start",
  "@media": {
    "(max-width: 900px)": { flexDirection: "column" },
  },
});

export const main = style({
  flex: 1,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  gap: "16px",
});

export const sidebar = style({
  position: "sticky",
  top: "16px",
  width: "360px",
  flexShrink: 0,
  display: "flex",
  flexDirection: "column",
  gap: "12px",
  "@media": {
    "(max-width: 900px)": { width: "100%", position: "static" },
  },
});

/** Floating "hide" control — absolutely placed at the panel's top-right so the
 * Verify card top-aligns with the composer (no toggle row pushing it down). */
export const sidebarToggle = style({
  position: "absolute",
  top: "12px",
  right: "14px",
  zIndex: 1,
  background: "transparent",
  border: "none",
  color: vars.color.muted,
  fontSize: "12px",
  fontFamily: vars.font.mono,
  padding: "2px 4px",
  cursor: "pointer",
  ":hover": { color: vars.color.text },
});

/** Slim tab shown when the sidebar is collapsed. */
export const sidebarShow = style({
  flexShrink: 0,
  alignSelf: "flex-start",
  writingMode: "vertical-rl",
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.sm,
  color: vars.color.muted,
  fontSize: "12px",
  fontFamily: vars.font.mono,
  padding: "12px 6px",
  cursor: "pointer",
  position: "sticky",
  top: "16px",
  "@media": {
    "(max-width: 900px)": { writingMode: "horizontal-tb", alignSelf: "stretch", position: "static", textAlign: "center" },
  },
});

export const connecting = style({
  fontFamily: vars.font.mono,
  fontSize: "14px",
  color: vars.color.muted,
  textAlign: "center",
  padding: "64px 0",
});

export const settingUp = style({
  display: "flex",
  alignItems: "center",
  gap: "14px",
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.md,
  padding: "18px 20px",
});

export const settingUpSpinner = style({
  flexShrink: 0,
  width: "20px",
  height: "20px",
  borderRadius: "50%",
  border: `2px solid ${vars.color.border}`,
  borderTopColor: vars.color.accent,
  animation: `${spin} 0.8s linear infinite`,
});

// Larger centerpiece spinner for the (forced-light) ZKPassport modal — explicit
// colors so it reads on the modal's white background regardless of theme.
export const zkpSpinner = style({
  width: "44px",
  height: "44px",
  margin: "8px auto 4px",
  borderRadius: "50%",
  border: "4px solid rgba(0, 0, 0, 0.12)",
  borderTopColor: vars.color.accent,
  animation: `${spin} 0.8s linear infinite`,
});

export const settingUpHint = style({
  margin: "4px 0 0",
  fontSize: "13px",
  color: vars.color.muted,
});

export const error = style({
  background: vars.color.surface,
  border: `1px solid ${vars.color.error}`,
  borderRadius: vars.radius.md,
  color: vars.color.error,
  fontFamily: vars.font.mono,
  fontSize: "13px",
  padding: "14px 16px",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});

export const retry = style({
  background: "transparent",
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.sm,
  color: vars.color.text,
  fontSize: "13px",
  padding: "6px 14px",
  alignSelf: "flex-start",
});

export const hint = style({
  fontFamily: vars.font.mono,
  fontSize: "13px",
  lineHeight: 1.7,
  color: vars.color.muted,
  textAlign: "center",
  padding: "64px 0",
});

export const filterBanner = style({
  background: vars.color.surface,
  border: `1px dashed ${vars.color.accent}`,
  borderRadius: vars.radius.md,
  color: vars.color.accent,
  fontFamily: vars.font.mono,
  fontSize: "12px",
  padding: "8px 12px",
});

export const footer = style({
  fontSize: "11px",
  lineHeight: 1.6,
  color: vars.color.muted,
  textAlign: "center",
  padding: "24px 12px 0",
  borderTop: `1px solid ${vars.color.border}`,
  marginTop: "16px",
});

export const footerLink = style({
  color: vars.color.muted,
  textDecoration: "underline",
  ":hover": { color: vars.color.text },
});
