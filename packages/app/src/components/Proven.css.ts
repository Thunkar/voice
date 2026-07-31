import { style } from "@vanilla-extract/css";
import { vars } from "../theme.css.ts";

export const list = style({
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: "8px",
});

export const row = style({
  display: "flex",
  alignItems: "center",
  gap: "8px",
  background: "rgba(255, 180, 84, 0.08)",
  border: `1px solid rgba(255, 180, 84, 0.35)`,
  borderRadius: vars.radius.md,
  padding: "8px 10px",
});

export const rowNew = style([
  row,
  {
    background: "rgba(255, 180, 84, 0.16)",
    borderColor: vars.color.accent,
  },
]);

export const label = style({
  flex: 1,
  minWidth: 0,
  fontSize: "13px",
  fontWeight: 700,
  color: vars.color.accent,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

export const reward = style({
  fontFamily: vars.font.mono,
  fontSize: "11px",
  color: vars.color.muted,
  whiteSpace: "nowrap",
});

export const fresh = style({
  fontFamily: vars.font.mono,
  fontSize: "10px",
  fontWeight: 700,
  color: vars.color.accentText,
  background: vars.color.accent,
  borderRadius: "999px",
  padding: "2px 7px",
  whiteSpace: "nowrap",
});

export const check = style({
  fontSize: "13px",
  fontWeight: 700,
  color: vars.color.ok,
});

export const empty = style({
  fontSize: "12px",
  lineHeight: 1.6,
  color: vars.color.muted,
});
