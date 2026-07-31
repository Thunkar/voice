import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const overlay = style({
  position: "fixed",
  inset: 0,
  // Above the job tray (50), below the ZKPassport QR modal (1000) — a passport
  // claim started from a row in here has to render on top of it.
  zIndex: 900,
  display: "flex",
  alignItems: "flex-start",
  justifyContent: "center",
  padding: "48px 16px",
  overflowY: "auto",
  background: "rgba(0, 0, 0, 0.62)",
  // Author CSS outranks the UA stylesheet, so `display` above would keep the
  // overlay visible while it is marked hidden.
  selectors: { "&[hidden]": { display: "none" } },
  "@media": {
    "(max-width: 480px)": { padding: "16px 8px" },
  },
});

export const panel = style({
  position: "relative",
  width: "100%",
  maxWidth: "460px",
  display: "flex",
  flexDirection: "column",
  gap: "12px",
  outline: "none",
});

export const close = style({
  position: "absolute",
  top: "10px",
  right: "12px",
  zIndex: 1,
  background: "transparent",
  border: "none",
  color: vars.color.muted,
  fontSize: "15px",
  fontFamily: vars.font.mono,
  lineHeight: 1,
  padding: "4px 6px",
  borderRadius: vars.radius.sm,
  cursor: "pointer",
  ":hover": { color: vars.color.text },
});
