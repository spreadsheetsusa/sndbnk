# Data model

SQLite through Drizzle, opened with Bun's native driver. One client, exported once:

```js
// src/lib/server/db/index.js
export const db = drizzle(DATABASE_URL, { schema });
```

`DATABASE_URL` is a **filesystem path** (`local.db`), not a connection string. The module throws at
import time if it is missing, so a misconfigured deploy fails immediately rather than on first query.

Import tables from `#lib/server/db/schema` — it re-exports the auth tables, so one import covers
everything.

## Naming

| Layer       | Case                | Example                  |
| ----------- | ------------------- | ------------------------ |
| JS property | camelCase           | `customDomainStatus`     |
| SQL column  | snake_case          | `custom_domain_status`   |
| Table name  | singular snake_case | `track`, `track_comment` |

Always pass the snake_case name explicitly as the column-builder argument:
`customDomain: text('custom_domain')`. Never rely on inference.

## Column conventions

```js
id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
createdAt: integer('created_at', { mode: 'timestamp_ms' }).$defaultFn(() => new Date()).notNull(),
updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
	.$defaultFn(() => new Date())
	.$onUpdate(() => new Date())
	.notNull()
```

- **IDs** are `text` UUIDs from `crypto.randomUUID()`, generated in JS, not by SQLite.
- **Timestamps** are `integer` with `mode: 'timestamp_ms'`, so Drizzle hands you a `Date`. Serialize
  to `.getTime()` at the route boundary — never ship a `Date` to the client.
- **Booleans** are `integer` with `mode: 'boolean'`.
- **Every user-owned row cascades**: `.references(() => user.id, { onDelete: 'cascade' })`. Deleting
  a user removes their profile, storage setting, tracks, comments, and likes with no cleanup code.
- **Enums are `text` plus a JSDoc typedef**, not a SQL constraint:
  `/** @typedef {'free' | 'vault' | 'studio' | 'label'} Plan */`. Entitlement helpers live in
  ([`billing/plans.js`](../src/lib/server/billing/plans.js)).

## Tables

### Auth — generated, do not edit

[`src/lib/server/db/auth.schema.js`](../src/lib/server/db/auth.schema.js) is written by the
better-auth CLI. Regenerate with `bun run auth:schema`; hand edits are lost. The CLI emits double
quotes and spaces, so **follow it with `bun run format`** or the file will fail lint.

| Table          | Notes                                                                     |
| -------------- | ------------------------------------------------------------------------- |
| `user`         | `id`, `name`, `email` (unique), `emailVerified`, `image`, timestamps      |
| `session`      | `token` (unique), `expiresAt`, `ipAddress`, `userAgent`, `userId` → index |
| `account`      | credential + OAuth fields; `password` hash lives here, not on `user`      |
| `verification` | `identifier` → index, `value`, `expiresAt`                                |

These tables have no `$defaultFn` on IDs or timestamps — better-auth supplies them.

### `profile` — one per user, created at signup

`userId` is both primary key and foreign key, so the 1:1 relationship is enforced by the schema.

| Column                                     | Purpose                                                    |
| ------------------------------------------ | ---------------------------------------------------------- |
| `username`                                 | unique; the subdomain label and path segment               |
| `bio` / `location`                         | public profile copy; nullable                              |
| `avatarFilename` / `avatarMime`            | profile image served from `/api/avatar/[userId]`           |
| `plan`                                     | `'free' \| 'vault' \| 'studio' \| 'label'`, default `free` |
| `customDomain`                             | unique, nullable; apex↔`www` paired at lookup time         |
| `customDomainStatus`                       | `'none' \| 'pending' \| 'active'`                          |
| `domainVerifyToken`                        | the `sndbnk-verify=…` value the owner puts in DNS TXT      |
| `customDomainVerifiedAt`                   | timestamp of the last successful verification              |
| `publishToSndbnk`                          | default off; Studio+ pool opt-in, see below                |
| `stripeCustomerId`, `stripeSubscriptionId` | Stripe customer / active subscription ids                  |
| `planInterval`, `subscriptionStatus`, …    | billing interval, Stripe status, or `grandfathered`        |

A user without a `profile` row is in a broken half-registered state. Loaders that need one
redirect to `/signup` rather than rendering.

`publishToSndbnk` applies only when the plan allows a custom domain and `customDomainStatus` is
`active`. While a custom domain is active, `{username}.{base}` 301s to it, so the tenant site has
one public host. While the flag is off, that catalog also stays out of the sndbnk.com pool: feed,
search, the landing hero, sitemap, and apex profile, track, and playlist URLs (those apex URLs
redirect to the custom domain). Landing stat badges still count every listed track, so the strip is
the whole bank. Turning it on shares the catalog in the pool. Removing the domain or leaving
Studio/Label ignores the flag, so the catalog is not stranded, and the subdomain serves the site
again.

### `profile_link` — labeled external URLs

`label`, `url`, and `position`, many per user. Edited from Settings → Profile. The public profile
lists them in the hero and, when the sidebar is on, in a Links panel under Stats.

### `site` — optional 1:1 tenant branding

Keyed on `userId`, lazy-created on first Settings → Site save or site-builder entry. Missing row
means fall back to profile name / bio / avatar and SNDBNK defaults. Applied on subdomain and
custom-domain hosts only; apex `/users/{username}` ignores it. Owner management lives at
`/sites/{id}` (apex only).

| Column                                      | Purpose                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `id`                                        | UUID route key for `/sites/{id}` (unique; `userId` remains PK)                                                        |
| `name` / `description`                      | Tenant title and meta description                                                                                     |
| `logoFilename` / `logoMime`                 | Uploaded logo (`site-logo/`); used when no site-library image is chosen                                               |
| `logoTrackId`                               | Site-media image id for the logo. Older rows may be a track id; that cover is used when the id is not a site image    |
| `ogImageFilename` / `ogImageMime`           | Social share image (`site-og/`); falls back to logo then avatar                                                       |
| `accentColor`                               | `#RRGGBB` tenant accent; null keeps listener/default accent                                                           |
| `headerAccent` / `footerAccent`             | `#RRGGBB` navbar and footer accents; null falls back to the site theme accent                                         |
| `appearance`                                | `light` \| `dark` \| `user` — locked modes, or visitor toggle via header blocks                                       |
| `themePersona`                              | Persona id (`mono` \| `analogous` \| `complementary` \| `split` \| `soft` \| `vivid`); seeds slot palette from accent |
| `themePalette`                              | JSON `{ primary, secondary, tertiary, surface, success, error }` hex map; null = derive from accent + persona         |
| `hideBranding`                              | Legacy Studio flag. The footer no longer renders a platform credit                                                    |
| `sidebarEnabled`                            | Master toggle for profile sidebar on **custom domains** only                                                          |
| `sidebarStats`                              | Stats card (counts, Follow, reposts); default on                                                                      |
| `sidebarFansAlsoLike`                       | Fans Also Like card; default on                                                                                       |
| `sidebarFollowers`                          | Followers card; default on                                                                                            |
| `sidebarActivity`                           | Last Comments card; default on                                                                                        |
| `setupCompletedAt`                          | Set when the `/sites/{id}` setup wizard finishes                                                                      |
| `siteIntent`                                | `tracks` \| `mixes` \| `podcast` \| `label` \| `other` (prefs)                                                        |
| `wantBlog` / `wantEvents` / `wantEcommerce` | Feature interest flags from the wizard (prefs only)                                                                   |
| `allowDomainAuth`                           | Custom domain may show branded sign-in / create-account. New accounts are SNDBNK accounts                             |
| `headerBlock` / `footerBlock`               | JSON `{ id, type, props }` site chrome (nullable until seeded)                                                        |
| `background`                                | JSON `{ trackId, size, position, attachment }`; `trackId` is a site-media image, or a legacy track cover              |

Sidebar defaults: master off, cards on (so enabling the master restores a full sidebar). Apex and
subdomain hosts ignore these flags. `resolveSidebarVisibility()` in
[`site.js`](../src/lib/server/site.js) resolves them for the profile loader.

Site chrome (header/footer) is site-wide, not per-page. `ensureSiteChrome()` seeds defaults
(`header.logo-links-cta` + `footer.minimal`, brand text from `site.name`) on setup complete and
builder load; it also lifts any legacy header/footer instances out of page `blocks`. Edited via
`PUT /api/sites/{id}/chrome`. Accent, appearance, theme persona, and navbar/footer accents edit via
Inspector **Site** or `PUT /api/sites/{id}/theme`. The logo and background pickers list site-media
images (`kind = image`) with a thumbnail and filename. `PUT /api/sites/{id}/logo` and
`PUT /api/sites/{id}/background` store that id. A saved track id still resolves to its cover when it
is not a site image. `site_page.background`
uses the same JSON shape so a page can override the site image later; the builder edits the site-wide
value only. `resolveBackground()` prefers a page image when one is set.

Service: [`site.js`](../src/lib/server/site.js). Public files: `/api/site-logo/[userId]`,
`/api/site-og/[userId]`. Edit gate: Vault+ (`canUseSubdomain`) or Studio+ (`canUseCustomDomain`);
sidebar toggles need Studio+
(`canUseCustomDomain`).

### `site_account` — accounts created on a custom domain

One row per `(siteId, userId)` when someone **creates** an account on that domain's sign-up page.
Signing in with an existing SNDBNK account does not add a row. The owner reads the list on
Settings → Site. `hostname` is the host they signed up on.

### `auth_handoff` — short-lived session copy

Single-use code (about 90 seconds) that carries session cookie values from one host to another so a
custom domain and sndbnk.com can share a login. Redeemed by `GET /auth/network`. Not a user record.

### `site_stat_day` — custom-domain page loads and plays

Daily rollups for an **active custom domain** only. One row per `(siteUserId, day, kind, key)`.
`day` is a UTC `YYYY-MM-DD`. `kind` is `page` (key = path), `referrer` (key = hostname, or `''` for
Direct), `track` (key = track id), or `total` (key = `''`). `views` and `plays` are counters. This is
not a unique-visitor number: a refresh is another page load, and anonymous visitors are not
identified. The site owner's signed-in session is excluded. Rows older than 400 days are deleted on
the next write.

Service: [`site-analytics.js`](../src/lib/server/site-analytics.js). Shown on Settings → Audience.

### `site_listen` — signed-in plays on a custom domain

One row per `(siteUserId, listenerUserId, trackId)` with `playCount` and `lastPlayedAt`. Written
only when a qualified play (the same threshold as `track.playCount`) happens on the custom domain
and the listener is signed in as someone other than the owner. Anonymous plays stay in
`site_stat_day`. Listener rows older than 400 days are deleted on the next write.

### `site_page` — builder pages for a tenant site

Keyed on `id`; belongs to `site` via `siteId` (FK → `site.id`, cascade). Every site gets a root
page at `path = '/'` (empty `slug`) via `ensureRootPage()` when setup completes or the builder
loads. Legacy empty root pages receive one `catalog.profile` block once; `catalogSeeded` prevents
re-adding it after an artist deliberately deletes it. `parentId` is ready for a folder hierarchy;
the current UI creates flat sibling pages only.

| Column                        | Purpose                                                                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                          | UUID PK                                                                                                                                          |
| `siteId`                      | Owner site (`site.id`)                                                                                                                           |
| `parentId`                    | Optional parent page (self-FK)                                                                                                                   |
| `slug` / `path`               | Root uses `''` / `'/'`; path unique per site                                                                                                     |
| `title`                       | Page title (default `Home`)                                                                                                                      |
| `seoTitle` / `seoDescription` | Optional SEO fields                                                                                                                              |
| `blocks`                      | JSON body blocks (`{ id, type, props, layout?, hidden? }`; no header/footer). `hidden: true` stays in the list and is omitted on the public page |
| `background`                  | Same JSON as `site.background`; null keeps the site-wide image                                                                                   |
| `catalogSeeded`               | One-time legacy Home catalog seed guard                                                                                                          |
| `sortOrder`                   | Sibling order                                                                                                                                    |

Service: [`site-pages.js`](../src/lib/server/site-pages.js). Edited from `/sites/{id}/builder`
(`?/createPage`, `?/deletePage`, `?/updatePage` for page management;
`PUT /api/sites/{id}/pages/{pageId}/blocks` for the canvas). Root slug/path stay locked. Body types
exclude `header.*` / `footer.*` (those live on `site` chrome). Allowlist:
[`types.js`](../src/lib/components/blocks/types.js).

### `site_media` — design images and videos

Per-site library for the builder (not audio tracks). The logo and background pickers use image rows from this table. Rows cascade with the site and the user.
Bytes live on platform storage at `{userId}/sm-{id}/file.{ext}` — one folder per asset, so accounts
stay separated and a delete wipes a single folder. The display `name` is renameable and is not the
storage key. `kind` is `image` | `video`. Caps: 8MB images, 32MB video, 200 files per site.

| Column     | Purpose                                    |
| ---------- | ------------------------------------------ |
| `id`       | UUID; public URL is `/api/site-media/{id}` |
| `siteId`   | Owner site (`site.id`)                     |
| `userId`   | Storage owner (same as `site.userId`)      |
| `name`     | Display name                               |
| `kind`     | `image` \| `video`                         |
| `filename` | Object name inside the asset folder        |
| `mime`     | Sniffed content type                       |
| `bytes`    | Size                                       |

Service: [`site-media.js`](../src/lib/server/site-media.js). Builder HUD uploads, renames, and
deletes. Blocks store `imageId` / `imageKind` (and the same pair on list items) and render through
`MediaPlaceholder`.

### `stripe_event` — webhook idempotency

Primary key is the Stripe event id. A redelivery is a no-op. Not a billing source of truth; the
`profile` subscription columns are.

### `plan` — entitlement catalog

Seeded by [`scripts/migrate-sqlite.js`](../scripts/migrate-sqlite.js) as Free / Vault / Studio /
Label. Admin edits copy, prices, and flags; Stripe price ids are filled by
`bun run stripe:bootstrap`.

| Column                                      | Purpose                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxTracks` / `maxLocalBytes`               | Caps (`null` = unlimited). Free seeds **15 tracks** / no byte cap; paid tiers seed unlimited tracks + hosted GiB. Bytes meter hosted adapters (`local` + platform `s3`); SSH excluded. Track count is all adapters. |
| `allowStorageAdapters`                      | BYO (SSH/SFTP today; creator S3/R2 stubbed `enabled: false`) — true on every seeded tier                                                                                                                            |
| `allowSubdomain`                            | Vault+                                                                                                                                                                                                              |
| `allowCustomDomain` / `allowRemoveBranding` | Studio+                                                                                                                                                                                                             |
| `maxTeamSeats`                              | Label team seats (UI not built yet)                                                                                                                                                                                 |
| `monthlyAmount` / `yearlyAmount`            | Display cents; Stripe remains charging authority                                                                                                                                                                    |

Helpers: `canUseSubdomain`, `canUseCustomDomain`, `canUseStorageAdapters`, `canRemoveBranding`,
`hasTeamSeats`, `isPlanPurchasable` in [`billing/plans.js`](../src/lib/server/billing/plans.js).
Site edit gate lives in `canEditSite` ([`site.js`](../src/lib/server/site.js)). Label stays in the
ladder but checkout is soft-gated until teams UI ships.

### `storage_setting` — one per user, lazily created

Also keyed on `userId`. `getOrCreateStorageSetting()` inserts a default `local` row on first read,
so callers never handle a missing row. SSH credentials are stored in `sshPrivateKeyEnc` /
`sshPassphraseEnc` as AES-256-GCM blobs; optional `sshPublicBaseUrl` is plain text (HTTPS base that
mirrors `sshRemotePath` for direct browser reads) — see [media-and-storage.md](media-and-storage.md).

### `track`

Four groups of columns:

| Group               | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Editable metadata   | `title` (required), `slug` (URL-safe, unique per owner; editable from the library deck), `description`, `artist`, `album`, `albumArtist`, `genre` (free text; comma-separated for multiple values), `mediaType` (`track` \| `mix` \| `sample` \| `loop` \| `podcast`, default `track`), `year`, `trackNumber`, `discNumber`, `bpm`, `isrc`, `composer`, `comment`                                                                                                                                                                                                 |
| Files               | **Master (required):** `mediaRevision` (random id; CAS race guard), `masterFilename` / `masterMime` / `masterBytes` / `masterSha256` (exact upload bytes; immutable). **Playback (nullable):** `playbackFilename` / `playbackMime` / `playbackBytes`, `playbackStatus` (`queued` \| `ready` \| `failed`) / `playbackError` / `playbackUpdatedAt` — null when playback aliases a sane MP3/AAC/M4A master. **Legacy:** `audio*` is kept in sync as the current stream file; `original*` is deprecated (backfill only). `coverFilename` / `coverMime` / `coverBytes` |
| Probed technical    | `durationMs`, `bitrate`, `sampleRate`, `channels`, `codec`, `encoder`, `tagTypes`, `trackGainDb`, `container`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Derived / placement | `waveform` (JSON string of ~1000 ints), `playCount`, `downloadCount`, `canDownload` (default on, including existing rows), `published`, `isPrivate`, `storageAdapter`, `folderKey`, `tagEmbedStatus` (`queued` \| `writing` \| `done` \| `failed`), `tagEmbedMessage`, `tagEmbedUpdatedAt`                                                                                                                                                                                                                                                                        |

`storageAdapter` is a **snapshot of the owner's adapter at upload time** (`local`, `s3`, or `ssh`),
and `folderKey` equals the track `id`. Reads pass the stored value back in —
`getStorageAdapter(userId, row.storageAdapter)` — so switching your storage setting never orphans
existing tracks. Platform S3 is snapshotted as `s3` when `S3_BUCKET` is set; `local` remains valid
for unmigrated hosted files.

`slug` is generated from the title at upload (`slugifyTitle`, then `-2` / `-3` on collision).
Editing the title later leaves the slug alone; the library deck can change the slug directly.
A rename stores the previous slug in `track_slug_alias` so the old public URL 301s to the new
one. Existing rows are backfilled the same way. Public detail URLs are
`/{username}/tracks/{slug}/`; `/tracks/{id}` 301s there.

`canDownload` defaults to `1` and `downloadCount` to `0`. The migration adds both with
constant defaults, so existing rows pick them up in one `ALTER TABLE` (no backfill script).
`canDownload` lets anyone who can open the track save the file the player streams
(`GET /api/tracks/{id}/download`). That file is the playback derivative when one exists, and the
master only when playback aliases it. The owner-only original (`/api/media/{id}/master`) is separate
and stays available from the library. Each successful download increments `downloadCount`.

`playCount`, `track_like`, and `downloadCount` are one counter each. A play, like, or download from the apex, from `{username}.{base}`, or from an active custom domain writes that same counter. A custom-domain-only catalog (`publishToSndbnk` off while the domain is active) uses those same columns and stays out of the sndbnk.com pool — the numbers are not split by host. Settings → Audience (`site_stat_day` / `site_listen`) is an extra custom-domain play report. It does not replace `track.playCount`.

`published` defaults to `1`; `isPrivate` defaults to `0`. Link access (`/{username}/tracks/{slug}/`,
media) uses
`published` — private published tracks stay reachable by URL. Public listings — profile pages, the
feed, the landing hero, sitemap, likes tabs, playlists, and discover sidebars — require
`published && !isPrivate`. The owner's library lists every track and carries Published, Private,
and Downloads toggles.

### `track_slug_alias`

Retired public slugs for a track. `userId` + `slug` is unique, matching the live `track.slug`
namespace, so a new upload or another rename cannot take an old URL. Lookups that miss the
current slug resolve the alias and 301 to `/{username}/tracks/{currentSlug}/`. Rows cascade
with the track and the owner.

### `track_comment`

`atMs` optionally pins a comment to a playback position, which is what makes timeline comments
work. Indexed on `trackId`. Authors can drag their own timed-comment pins on the waveform to update
`atMs` (`PATCH /api/tracks/[id]/comments/[commentId]`); there is no `updatedAt` — repositioning is
treated as a position tweak, not an edit.

### `track_like`

Composite primary key `(trackId, userId)`, so the "one like per user" rule is a schema guarantee and
the toggle endpoint needs no uniqueness check. Indexed on `(userId, createdAt, trackId)` for the
profile Likes tab keyset, matching `track_repost`.

### `track_repost`

Same shape as `track_like` — composite primary key `(trackId, userId)` plus a
`(userId, createdAt)` index, because reposts are read back in reverse-chronological order for a
profile listing and for the Following feed. `createdAt` is the repost time, which is what a reposted
track sorts by; the track's own `createdAt` is ignored for placement. Reposting your own track is
rejected in `toggleRepost()`, not by a constraint.

### `follow`

Composite primary key `(followerId, followingId)` and an index on `followingId` for follower counts.
Self-follow is rejected in `toggleFollow()` with a result object, per the no-exceptions rule.

### `account_link`

Mutual account linking so one person can switch between moniker accounts without signing out.
`requesterId` / `recipientId` both FK to `user.id` (cascade). Status is `pending` until the recipient
accepts, then `accepted`. Unique on `(requesterId, recipientId)`; the service also rejects a second
row in the reverse direction. Cap of 4 accepted links per user (device multi-session budget). Trusted
switch after accept — no password on hop. See `#lib/server/account-links`.

### `playlist`

A named collection of published tracks owned by one user. `published` gates Feed, Profile, and
`/playlists/[id]` the same way track publishing does. Optional cover fields mirror `track`; when
absent the UI falls back to the first member’s cover. Comments are never stored on playlists —
comment chrome on a playlist card posts to the active member track.

### `playlist_track`

Composite primary key `(playlistId, trackId)` with a dense `position` (0..n-1) for order. Both FKs
cascade, so deleting a track or playlist drops membership. Only publicly listed tracks
(`published && !isPrivate`) may be added
(enforced in the service).

### `playlist_like`

Same shape as `track_like` — composite primary key `(playlistId, userId)` plus a
`(userId, createdAt, playlistId)` index for the Likes tab. Playlist likes are independent of likes
on member tracks.

### `listen_history`

One row per `(userId, trackId)`. A counted play by a signed-in listener upserts `lastPlayedAt` and
`playCount`. The profile History tab is owner-only.

### `platform_settings`

Singleton row, `id = 'default'`. `trackPlayPercent` (default 60) and `mixPlayContinualMs` (default 600000) are the play-count thresholds, edited from `/admin`.

## Relations

```mermaid
erDiagram
  user ||--o| profile : "1:1"
  user ||--o| site : "1:1"
  site ||--o{ site_page : "pages"
  site ||--o{ site_media : "design files"
  user ||--o{ site_stat_day : "audience days"
  user ||--o{ site_listen : "signed-in plays"
  track ||--o{ site_listen : "played on domain"
  user ||--o| storage_setting : "1:1"
  user ||--o{ track : owns
  user ||--o{ playlist : owns
  user ||--o{ session : has
  user ||--o{ account : has
  track ||--o{ track_comment : has
  track ||--o{ track_like : has
  track ||--o{ track_repost : has
  track ||--o{ playlist_track : in
  playlist ||--o{ playlist_track : contains
  playlist ||--o{ playlist_like : has
  user ||--o{ track_repost : makes
  user ||--o{ playlist_like : gives
  user ||--o{ follow : follows
  user ||--o{ account_link : links
  user ||--o{ profile_link : links out
  user ||--o{ listen_history : heard
  site ||--o{ site_account : signups
```

Drizzle `relations()` are declared for every table but the code overwhelmingly uses explicit
`select().innerJoin()` with a projection object instead of the relational query API. Follow that:
selecting named columns keeps the wire payload honest and makes the joined shape obvious at the
call site.

```js
const rows = await db
	.select({ userId: profile.userId, username: profile.username, name: user.name })
	.from(profile)
	.innerJoin(user, eq(profile.userId, user.id))
	.where(eq(profile.username, username))
	.limit(1);

return rows[0] ?? null;
```

Single-row lookups always `.limit(1)` and return `rows[0] ?? null`. Callers decide whether `null`
means 404, redirect, or lazy create.

## Query patterns

- **Ownership gate for mutations.** `getOwnedTrack(userId, trackId)` filters on both columns; there
  is no "fetch then compare" step to forget.
- **Public reads are separate functions.** `getTrackById`, `getTrackWithUploader`,
  `listTracksWithUploader` — no viewer identity required.
- **Batch the social counts.** `getSocialForTracks(trackIds, viewerId)` returns a
  `Map<trackId, { likeCount, commentCount, likedByViewer }>` so a profile page with 40 tracks does
  not fire 40 queries. Add new per-track aggregates to that map rather than looping.

## Changing the schema

sndbnk uses **Drizzle Kit generate + migrate** (codebase-first). The human-facing walkthrough is the
standalone page [`docs/drizzle-migrations.html`](drizzle-migrations.html).

1. Edit [`src/lib/server/db/schema.js`](../src/lib/server/db/schema.js) (auth tables: regenerate with
   `bun run auth:schema && bun run format` first).
2. `bun run db:generate` — writes SQL under [`drizzle/`](../drizzle/) plus a snapshot in
   `drizzle/meta/`. Commit those files with the schema change.
3. **Review the SQL.** Renames may show up as drop+add; `NOT NULL` without a default fails on SQLite
   for existing rows.
4. Apply locally: `bun run db:migrate`.
5. Verify: `bun run dev` and exercise the affected surface.

Production deploy runs `bun run db:backup` (when the DB file exists) then `bun run db:migrate` before
build/restart.

### Why migrate is a Bun script

`drizzle-kit migrate` / `push` / `studio` load `better-sqlite3`, which Bun cannot open. Generate still
uses Drizzle Kit; apply uses [`scripts/migrate-sqlite.js`](../scripts/migrate-sqlite.js) and
`drizzle-orm/bun-sqlite/migrator`. `bun run db:push:kit` and `bun run db:studio` run the Kit CLI
under Node for local prototyping / browsing. The old hand-written
[`scripts/push-sqlite-schema.js`](../scripts/push-sqlite-schema.js) is retired and exits with
instructions.

Existing databases created before `drizzle/` existed are cut over automatically: if app tables are
present and `__drizzle_migrations` is empty, the migrate script records `0000_baseline` as applied
without re-running its `CREATE TABLE` statements, then applies any newer migrations.

### Adding a column

Prefer nullable columns (or supply a `DEFAULT`). SQLite's `ADD COLUMN` cannot add `NOT NULL` without
a default on a table that already has rows. Generate the migration, read the `ALTER TABLE`, migrate
locally, then ship.
