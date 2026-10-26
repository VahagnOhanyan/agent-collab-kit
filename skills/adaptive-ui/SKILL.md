---
name: adaptive-ui
description: Adaptive SwiftUI layouts for iPhone, including iPhone Duo (foldable) — decide layout by available space and capabilities, not device names; safe areas and cutouts; Dynamic Type up to accessibility sizes; flexible grids and stacks; keyboard; layout transitions that keep state; reserved regions and the hinge. Facts checked against the installed iOS 27.0/27.1 SDKs (16.10.2026). Use when designing, reviewing, implementing or validating any screen that must work on compact, large and foldable iPhones and at large text sizes, and in Visual Design Studio tournaments (device matrix).
---

# Adaptive UI — what to decide, with which API, and how it is checked

This skill is the baseline every agent gets. **Apple's own skills come first** (registry kind `xcode`, exported by `xcrun agent skills export`): `app-resizability` (Xcode 27.1 beta only — the 27.0 release Xcode does not ship it) for resizing and iPhone Duo — five tasks: `UIScreen.main`, interface orientation, scene lifecycle, asymmetric/changing safe areas, idiom — plus three read-only `Info.plist` checks (launch screen, else upload rejected `ITMS-90870` on the iOS 27 SDK; iPad orientations; `UIRequiresFullScreen`, which iOS 27 ignores — TN3192); `swiftui-specialist` and `swiftui-whats-new-27` for SwiftUI. Where any other skill, this one included, disagrees with them, Apple wins. `app-resizability` tells an agent to edit every file that holds a target API: in a project with an approval gate it is an audit checklist until the owner approves the change. Deeper material: `swiftui-expert-skill` (`references/layout-best-practices.md`, `iphone-duo.md`), `swiftui-iphone-duo` (rules 9–19), and the Duo skills from mirzaaghazadeh (`iphone-duo-adaptive-layout`, `iphone-duo-dual-pane-patterns`, `iphone-duo-vertical-bars`). The project's design system and confirmed decisions win over all of them.

## 1. Decide by space, never by device
- Inputs: `@Environment(\.horizontalSizeClass)` / `verticalSizeClass`; container size from `onGeometryChange(for:of:action:)` or `containerRelativeFrame`; `@Environment(\.dynamicTypeSize)` (`.isAccessibilitySize`); `GeometryProxy.safeAreaInsets` per edge; on 27.1 `reservedRegions(kind:)`.
- Never: `UIDevice.current.model`, `UIScreen.main.bounds`, `UIScreen.main`, orientation checks for layout, "regular width = iPad", hard-coded screen heights.
- One layout per **size class / space band**, not per posture or model. On the Duo: compact width outside, regular width inside (Apple HIG «Designing for iPhone Duo»).

## 2. Switch layouts without losing state
- `AnyLayout` (`HStackLayout` ↔ `VStackLayout`, `GridLayout`) keeps view identity, so `@State`, focus, scroll position and selection survive the switch; an `if/else` between two stacks rebuilds the subtree and loses them.
- `ViewThatFits(in: .horizontal)` for "show the long form if it fits, else the short form" (labels, button rows); not for whole screens.
- Large Dynamic Type: rows of chips/buttons become wrapping or vertical (`AnyLayout` keyed on `dynamicTypeSize.isAccessibilitySize`); essential text wraps (`lineLimit(nil)` / `.fixedSize(horizontal: false, vertical: true)`), never truncates; icons scale with `@ScaledMetric(relativeTo:)`.
- What must survive a size change or a fold: selected item, sheet detent, scroll position, playback position, half-entered text. Keep it in the model, not in the view that is swapped.

## 3. Safe areas, cutouts, bars, keyboard
- Content (map, photo, video) may extend under bars: `.ignoresSafeArea(edges:)` on the **background layer only**; controls and text stay inside `safeAreaInsets`. Add space with `safeAreaInset(edge:)` / `safeAreaPadding`, not with fixed paddings for a notch.
- System bars (`.toolbar` on `NavigationStack`/`NavigationSplitView`/`TabView`) move to the trailing vertical edge on the Duo outer display by themselves; a hand-made floating bar does not — prefer the system bar or read insets per edge.
- Keyboard: an input bar is a `safeAreaInset(edge: .bottom)` (rises with the keyboard); scrolling content uses `.scrollDismissesKeyboard(.interactively)`; a full-screen map with an overlay that must not jump: `.ignoresSafeArea(.keyboard, edges: .bottom)` on that layer only.

## 4. iPhone Duo — facts from the SDK (27.1 beta only)
| API | Fact (iOS 27.1 SDK `.swiftinterface`) |
|---|---|
| `ReservedRegion` | `Equatable, Hashable, Identifiable, Sendable`; `kind` (`.division` = the fold, `.occlusion` = camera), `frame`, `isActive`, `margins`; option `.includeInactive` |
| Query | **method** `GeometryProxy.reservedRegions(kind:options:layoutDirectionBehavior:)` — not a property |
| `ArrangementView<Primary, Secondary>` | two-region arrangement (`.split` / `.overlay` styles via `arrangementViewStyle(_:)`); navigation containers stay outside it; not inside `List`/`ScrollView` |
| `onHingeChange(isEnabled:_:)` | `(DeviceHingeContext, DeviceHingeContext)`; `DeviceHingeContext.hinge` is optional — **effects and interactions only, never layout** |
| Availability | **None of these exist in the iOS 27.0 SDK** (release toolchain). Gate at compile time: `#if canImport(SwiftUI, _version: 8.0.85)` … `#endif` (as the project already does), then `#available(iOS 27.1, *)` at run time. `#available` alone does not compile on 27.0. |
| Geometry (simulator, measured 16.10.2026) | outer display 466×678 pt; unfolded inner display is **landscape 951×669 pt** with the system bar vertical on the trailing edge (app window 871×669); the fold is the **vertical** line at 475.5 pt (agrees with mirzaaghazadeh's figures). The fold band's width is not an Apple number — measure `ReservedRegion(.division).frame` |

What the SDK an app is built with means on iPhone Duo (developer.apple.com/iphone-duo/prepare, read 26.10.2026): iOS 26 SDK or earlier — centred window with empty space around it when open; iOS 27 SDK — resized to fill most of the inner display, avoiding the status bar on the right edge; iOS 27.1 SDK — full display, toolbars and tab bars vertical below the status bar. The inner display does not follow the device's orientation or a portrait-only declaration — any combination of size classes can occur. Duo screenshots become required in App Store Connect from April 2027 (outer 1398×2034, inner 2007×2853 px; Apple's news post and the screenshot page differ on whether that is every app or apps on the 27.1 SDK).

Rules (HIG): the fold is reserved only in the half-open posture (division inactive when flat) — nothing interactive and no text on it there; outer camera occlusion is always active; even column counts in grids on the inner display; avoid extreme layout changes when folding — the same functions and state in every posture; an extra hierarchy level inside is allowed (map + detail, map + media), it is a behaviour change to approve; split view collapses to one column outside.

## 5. Visual Design Studio — the device matrix contract
In a tournament the concept HTML is rendered at every configuration of the matrix and measured (off-screen, overlap, < 44 pt, under status bar / home indicator, clipped text, on an active fold). The renderer sets `<html data-vd-config data-vd-class="compact|regular" [data-vd-hinge data-vd-hinge-axis]>` and `--vd-width`, `--vd-height`, `--vd-type-scale`, `--vd-safe-top`, `--vd-safe-bottom`, `--vd-hinge-at`, `--vd-hinge-width`. Adapt with CSS on those; mark custom controls `data-vd-control`, larger hit areas `data-vd-hit-width/height`, layers allowed under the fold/bars `data-vd-span` / `data-vd-safe="ignore"` (maps, media only). The app itself is checked on simulators from the accessibility tree (`adaptive.sh`) — simulator evidence, not a physical device; clipped text and motion across a fold stay visual/recorded checks.

## 6. Review checklist (adaptive)
Compact-screen usability · expanded composition (does the extra space help?) · Dynamic Type to AX5 · safe areas per edge · fold awareness (nothing on the active fold) · navigation consistency across layouts · gesture conflicts (sheet drag vs map pan vs paging) · layout stability (no jumps on size change) · state preserved · accessibility (labels, 44 pt, contrast).
