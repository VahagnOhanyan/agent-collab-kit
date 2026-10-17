---
name: travel-design-intelligence
description: Design knowledge for travel applications that tell stories — trips, routes, maps, photographs, shared memories — as opposed to booking, hotel search or a generic social feed. Editorial photography-first layouts, cartographic UI and route legibility, journeys on a timeline, immersive media, cinematic map-and-media transitions, memory preservation, social travel with companions, premium iOS interaction. Three complementary pillars (Travel Editorial, Cinematic Journey, Modern Explorer) applied by the function of each screen. Use when designing, reviewing or judging any screen of a travel storytelling app, and in Visual Design tournaments of such an app. The project's own design profile and design system always win.
---

# Travel Design Intelligence

A travel storytelling app is judged by one feeling: **"this is my trip, and it was worth it."** Everything here
serves that. It is not a booking funnel (no price-first cards, no filters-first screens), not a hotel catalogue
and not a generic social feed with travel photos in it. The project's own design profile (its "design DNA")
and design system win over anything below; this is the domain knowledge they are applied with.

## 0. Read the screen's job first

Before any styling, write one sentence: *what does the traveller do here, at which moment of the trip?*
- **Before** — planning, dreaming, deciding where (discovery, inspiration, a route sketch).
- **During** — on the move, one hand, bad network, sun glare, 10 seconds of attention (live tracking, adding a
  step, a quick photo, "where are my companions").
- **After** — remembering, retelling, sharing (albums, playback, stories, the trip as a finished object).
- **With others** — the same trip seen by several people: whose photo, whose moment, who was there.
The moment decides the pillar (§2), the density and how much ceremony the screen can afford. A "during" screen
that looks like a magazine spread is a beautiful failure.

## 1. Principles that hold on every screen

1. **The traveller's own media is the hero.** Their photograph beats any decoration: no chrome on top of a
   face, no gradient that muddies the sky, no crop that cuts the subject. Show media at its own aspect within
   sane bounds; letterbox before you crop. Never retouch, re-colour or replace a user's photo in a mock-up.
2. **Place is information, not ornament.** A place name, a country, a date and a distance are the facts that
   make a memory findable. Set them like a caption in a good magazine: small, precise, consistent, always in the
   same position relative to the image.
3. **Time is the spine.** A trip is a sequence. Whatever the layout, the user must be able to answer "what came
   before, what came after" without thinking: order, dates, day numbers, the position on the route.
4. **One map language.** Route colour, line weight, the marker for a stop, the glyph for each mode of travel, the
   way the current position is shown — identical on every screen that shows a map (list thumbnail, detail,
   playback, story export). Users read maps by pattern; changing the pattern on one screen breaks all of them.
5. **Calm by default, cinematic on purpose.** Motion and immersion are reserved for moments that earn them
   (opening a trip, playing a journey, entering a story). Everyday screens stay quiet so those moments land.
6. **Real-world use wins.** Outdoors, in transit, one hand, glare, poor network: 44 pt targets, high contrast for
   text over media (scrims, not hope), graceful loading of photos and maps, nothing essential hidden behind a
   gesture only.
7. **Group-aware.** In shared trips every photo and moment has an author; the interface says whose it is
   without making it a popularity contest, and lets a person use companions' moments for their own story.

## 2. The three pillars — apply by function, never mechanically

| Pillar | What it is | Where it leads | Where it must not lead |
|---|---|---|---|
| **Travel Editorial** | The calm of a travel magazine: a strong photograph, a sophisticated type scale, generous whitespace, unmistakable hierarchy, elegant cards and albums | albums, trip overview, profile/library, a finished trip as an object, sharing previews | live/in-transit screens (too slow to read), dense editing forms |
| **Cinematic Journey** | The trip as a film: fullscreen media, choreographed motion, continuity between map, route and media, overlays that frame instead of cover | playback, stories (viewing and creating), opening a trip, transitions from map to photo and back | everyday lists, settings, anything the user repeats 20 times a day |
| **Modern Explorer** | Contemporary cartography: beautiful, legible maps, clear routes, contextual controls that appear when the map needs them, destinations presented with geography | trip map, route and step detail, discovery by place, live tracking | screens where the map is decoration (a map behind a list is noise) |

Most screens combine two pillars with one leading. Say which leads and why. The three must still read as ONE
product: one type family and scale, one colour system, one radius family, one motion vocabulary, one map
language. If two parts of a screen feel like two apps, the pillars were applied as styles instead of as roles.

## 3. Photography-first layout

- **Hierarchy:** image → place/moment → people → actions. Actions (like, comment, share, save) are quiet and
  grouped; they never sit on top of the subject.
- **Edge-to-edge or framed — decide per surface,** then keep it: a feed of edge-to-edge images and an album of
  framed prints are both valid; mixing them on one screen is not.
- **Aspect:** respect the photo's aspect within a clamp (e.g. 9:16…1.91:1); letterbox on the page colour;
  never crop faces or horizons to fit a slot.
- **Text over media:** only with a scrim proportional to the image's brightness, and only short text (a place,
  a date). Long text goes below the image.
- **Sets:** a carousel shows its count and position; a grid keeps one gutter; the first image of a set is the
  one the author chose, not the first by time.
- **Empty and loading:** a placeholder of the same aspect (no layout jump), a neutral tone of the page — not a
  grey brick with a spinner.

## 4. Cartographic UI and routes

- **Legibility first:** a dark or muted base map lets routes and markers carry the colour; labels of the user's
  places must win over the base map's labels.
- **Route line:** one stroke system — travelled vs planned vs uncertain (e.g. solid / dashed / dotted), a mode
  glyph at the leg (plane, train, ship, car, walk), weight that survives zoom-out. Geodesic arcs for flights,
  real geometry for ground legs; never a straight line pretending to be a road.
- **Stops and places:** one marker family; the selected stop is obvious; photos pinned to the map are small,
  framed thumbnails, clustered when crowded, never covering the route.
- **Controls:** contextual and few — recentre, layers/3D, play — appearing near the map's edge, out of the
  route's way, above any sheet. Do not cover the map with permanent chrome.
- **Camera:** frame the whole trip first, then move with purpose (fly to the next leg, tilt for terrain); the
  user can always interrupt. Motion respects Reduce Motion (cut or cross-fade instead of fly).
- **Map + sheet:** the sheet's detents decide how much map is visible; the map's framing adapts to the visible
  part, not to the full screen.

## 5. Journeys and timelines

- A trip reads as **days and legs**: a day header, the legs (transport) and stays (places) in order, each with
  its time and place, photos attached where they happened.
- Transport legs and places look different (a leg is a connection: from → to, duration, mode; a place is a
  destination: name, dates, photos). The difference is structural, not just an icon.
- The current position in the trip (today, the live leg) is unmistakable while the trip is live; afterwards
  the trip becomes a finished object (editorial) instead of a dashboard.
- Gaps are honest: a day without photos or a leg without a track is shown as such, calmly — not hidden, not
  filled with stock content.

## 6. Immersive media and cinematic transitions

- **Continuity:** an image that opens fullscreen grows from where it was (matched geometry / zoom transition);
  closing returns it there. The map-to-photo hand-off keeps the place on screen during the move.
- **Playback** (a trip played over the map): the camera, the route drawing and the photos are one
  choreography with a clear rhythm (approach → arrive → show the moments → depart). Transport controls are
  minimal and familiar (play/pause, scrub by day/leg, speed). Text on top of playback is a caption, not a panel.
- **Stories:** fullscreen, tap to advance, hold to pause, swipe to leave; the author and the place are always
  readable; overlays use the over-media ink and a scrim.
- **Timing:** short and physical (springs ~0.3–0.5 s) for UI; slower, eased motion only for cinematic moments;
  every animation has a Reduce Motion alternative.

## 7. Memory preservation

- Memories outlive the session: favour stable, revisitable objects (a trip, an album, a story) over ephemeral
  feeds.
- Every memory answers *where, when, with whom*. Make those three findable in the UI (place, date, people).
- Exports (story video, shared album, link) look like the app — same type, same map language — so the memory
  stays recognisable outside it.

## 8. Social travel

- **Companions, not followers, come first** in a trip: who was there, whose photos, whose moments. Authorship is
  visible (a small avatar or name), credit is natural, and using a companion's moment in your own story is a
  first-class action.
- **Sharing is for people you know:** private by default in tone; public discovery is a separate, calmer surface.
- Reactions are light and secondary; counts never dominate an image.
- A person who took no photos still has a full trip: the group's media is theirs to view, collect and retell.

## 9. Destination discovery

- Lead with places and moments (a photograph of the place, its name, why someone loved it), not with prices,
  ratings or filters.
- Geography gives context: a small map or a region line, distance from the user's trips, season.
- Discovery is inspiration, not a booking funnel — avoid conversion patterns (urgency badges, scarcity).

## 10. Premium iOS interaction

- System navigation and gestures as users expect them (swipe back, sheets with detents, the tab bar, context
  menus); premium comes from restraint, typography and motion quality — not from custom chrome.
- Materials: glass and translucency only where they float over content (bars, controls over map/media); content
  surfaces stay solid.
- Haptics are rare and meaningful (arriving at a stop in playback, a successful share).
- Accessibility is part of quality: Dynamic Type without truncating essentials, VoiceOver labels that say place
  and date, contrast over media, Reduce Motion, 44 pt targets.

## 11. Judging a travel screen (review rubric)

For each, point at the region of the render or the spec field — no claim without evidence:
1. Does it evoke exploration and travel (not a generic app with travel photos)?
2. Does it prioritise the traveller's memories and experiences?
3. Are photographs presented effectively (hero, aspect respected, nothing on the subject)?
4. Does the map support geographic understanding (route, places, orientation)?
5. Are routes and locations visually understandable at a glance?
6. Does it support storytelling (sequence, moments, people)?
7. Is it emotionally engaging without being visually overwhelming?
8. Does it feel premium and distinctive (would you recognise the product without its logo)?
9. Is it practical for real-world travel use (one hand, outdoors, poor network)?
10. Is it consistent with the product's identity (its design profile and existing system)?
Each weakness comes with a concrete, drawable recommendation.

## 12. Anti-patterns

Booking-app cards (price, stars, "book now"); a social-feed clone that would fit any app; decorative maps with
no information; gradients over photos; cropped faces and horizons; motion everywhere; glass on content; a
different route style per screen; stock imagery in place of the user's empty state; dashboards for a finished
trip; hiding whose photo it is in a shared trip.
