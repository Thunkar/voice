import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const tray = style({
  position: "fixed",
  right: "16px",
  bottom: "16px",
  width: "320px",
  maxWidth: "calc(100vw - 32px)",
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.lg,
  boxShadow: "0 8px 30px rgba(0,0,0,0.45)",
  // Above the Get dB dialog (900): the tray is the only per-phase progress
  // surface, so a dialog covering it strands the user mid-claim.
  zIndex: 950,
  overflow: "hidden",
  "@media": {
    "(max-width: 480px)": { right: "8px", bottom: "8px", left: "8px", width: "auto" },
  },
});

export const trayHead = style({
  width: "100%",
  display: "flex",
  alignItems: "center",
  gap: "8px",
  background: vars.color.surfaceHover,
  border: "none",
  color: vars.color.text,
  padding: "8px 12px",
  fontSize: "12px",
});

export const trayTitle = style({
  flex: 1,
  textAlign: "left",
  fontWeight: 700,
  fontFamily: vars.font.mono,
});

export const trayChevron = style({ color: vars.color.muted });

export const trayBody = style({
  display: "flex",
  flexDirection: "column",
  maxHeight: "50vh",
  overflowY: "auto",
});

export const job = style({
  display: "flex",
  flexDirection: "column",
  gap: "6px",
  padding: "10px 12px",
  borderTop: `1px solid ${vars.color.border}`,
});

export const jobHead = style({
  display: "flex",
  alignItems: "center",
  gap: "8px",
});

export const jobLabel = style({
  fontSize: "12px",
  fontWeight: 700,
});

export const jobSummary = style({
  flex: 1,
  fontSize: "12px",
  color: vars.color.muted,
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

export const detailToggle = style({
  background: "none",
  border: "none",
  color: vars.color.muted,
  fontSize: "11px",
  padding: 0,
});

export const iconButton = style({
  background: "none",
  border: `1px solid ${vars.color.border}`,
  borderRadius: vars.radius.sm,
  color: vars.color.muted,
  fontSize: "10px",
  fontFamily: vars.font.mono,
  padding: "2px 6px",
  ":hover": { color: vars.color.text, borderColor: vars.color.muted },
});

export const toneMuted = style({ color: vars.color.muted });
export const toneActive = style({ color: vars.color.accent });
export const toneOk = style({ color: vars.color.ok });
export const toneError = style({ color: vars.color.error });

export const stepper = style({
  display: "flex",
  alignItems: "center",
  gap: "4px",
});

export const step = style({
  height: "3px",
  flex: 1,
  borderRadius: "2px",
  background: vars.color.border,
});

export const stepDone = style({ background: vars.color.ok });
export const stepActive = style({
  background: vars.color.accent,
  animation: "none",
  opacity: 0.9,
});
export const stepTodo = style({ background: vars.color.border });

export const stepLabel = style({
  fontFamily: vars.font.mono,
  fontSize: "10px",
  color: vars.color.muted,
  minWidth: "54px",
  textAlign: "right",
});

export const errorLine = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.error,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
});

export const timings = style({
  display: "flex",
  flexDirection: "column",
  gap: "2px",
  paddingLeft: "18px",
});

export const timingRow = style({
  display: "flex",
  justifyContent: "space-between",
  fontFamily: vars.font.mono,
  fontSize: "10px",
  color: vars.color.muted,
});

export const timingName = style({});
export const timingDur = style({ color: vars.color.text });
