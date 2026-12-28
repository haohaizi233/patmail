# PatMail Phase 12.1 Design System

All visual tokens are centralized in `patmail-observability-web/src/styles/tokens.css`.

## Color Palette

| Token | Value | Usage |
|---|---|---|
| `--bg-canvas` | `#F6F7FB` | Page canvas |
| `--bg-card` | `#FFFFFF` | Cards, panels, tables |
| `--text-primary` | `#172033` | Titles, KPI values, primary text |
| `--text-secondary` | `#64748B` | Subtitles, labels |
| `--text-muted` | `#94A3B8` | Hints, footnotes |
| `--border-default` | `#E5E9F0` | Card and table borders |
| `--brand-primary` | `#C9367B` | PatMail rose accent |
| `--brand-hover` | `#B52B6C` | Primary hover state |
| `--brand-soft` | `#FDF0F6` | Active nav, filter chips |
| `--data-blue` | `#4779ED` | Primary execution series |
| `--data-cyan` | `#14A6A6` | Partial completion / coverage |
| `--status-success` | `#16A36A` | Completed / healthy |
| `--status-warn` | `#E79822` | Warnings / delayed / insufficient sample |
| `--status-error` | `#E24A5A` | Failed / critical |
| `--data-purple` | `#8564E8` | Identity / WAL markers |

## Layout, Typography & Motion

- 12-column responsive CSS grid (`layout.css`) optimized for `1280px`, `1366×768`, `1440×900`, `1536×864`, `1920×1080`, `2560×1440`.
- Sidebar: `228px` expanded / `68px` collapsed; sticky header: `64px` min-height.
- Numeric data strictly uses `font-variant-numeric: tabular-nums`.
- Motion: `150–250ms` UI transitions, `380ms` chart intro, respecting `@media (prefers-reduced-motion: reduce)`.
