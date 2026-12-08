---
title: Relay v3 frontend
paths: [relay-v3/packages/web/**]
roles: []
everyone: false
---
# Relay v3 frontend

## Layers

- `styles/`, `transport/`, `ui/`, `layouts/`, `components/`, `screens/`, acyclic. Screens compose layouts, components
  and transport; no screen imports a screen. `web` imports `contract` only.
- One left sidebar, contextual slide-overs (`Sheet`), no permanent right panel.

## Primitives

- Build controls from the owned shadcn/ui primitives in `src/ui/` (`Button`, `ButtonGroup`, `Modal`, `Sheet`,
  `Select`, `Popover`, `Switch`, `Badge`, `Input`, `Card`, `Tooltip`…). Add a standard shadcn primitive there when one
  is missing; never hand-roll a one-off control.
- Merge classes with `cn` from `src/ui/cn.ts`.

## Tokens

- Dark theme only. Colours come from `src/styles/tokens.css`: `primary` / `primary-foreground` for the one highlight
  and every active or selected state; calm surfaces; status colours only for status.
- Charts use `--series-1` … `--series-8` in order, never a status colour; text in text tokens, grid and axes in
  `--border`.

## Slice status

- Show a slice's status with `SliceStatusBadge` (and `SLICE_STATUS_DOT`) fed by `sliceStatusOf`; never write a status
  label or colour in a screen.

## Layout

- Every screen works at 390 px wide with no sideways scroll; long lists use `VirtualList`.
- State each fact once per screen, popover or panel: no repeated titles, labels or messages.
- Every view has its empty, loading and error state.

## Chat

- Screens load lazily (`React.lazy` in `App.tsx`), so the chat and its renderers cost nothing until opened.
- Closed ```` ```chart ```` blocks draw through `ChartBlock`; ```` ```html ```` blocks through the sandboxed, themed
  `InlineHtmlPreview`; a block still streaming shows as code so it is drawn once.
