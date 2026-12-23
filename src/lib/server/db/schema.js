import { relations } from 'drizzle-orm';
import {
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	uniqueIndex
} from 'drizzle-orm/sqlite-core';
import { user } from './auth.schema';

export const task = sqliteTable('task', {
	id: text('id')
		.primaryKey()
		.$defaultFn(() => crypto.randomUUID()),
	title: text('title').notNull(),
	priority: integer('priority').notNull().default(1)
});

/** @typedef {'free' | 'vault' | 'studio' | 'label'} Plan */
/** @typedef {'none' | 'pending' | 'active'} CustomDomainStatus */
/** @typedef {'month' | 'year'} BillingInterval */
/** @typedef {'pending' | 'accepted'} AccountLinkStatus */
/** @typedef {'tracks' | 'mixes' | 'podcast' | 'label' | 'other'} SiteIntent */

/**
 * Entitlements per tier, editable from the admin panel. Stripe owns the money
 * (Prices, Coupons, subscription state); this table owns the limits.
 */
export const plan = sqliteTable('plan', {
	id: text('id').primaryKey(),
	label: text('label').notNull(),
	blurb: text('blurb').notNull().default(''),
	/** JSON array of bullet strings shown on the pricing page. */
	features: text('features').notNull().default('[]'),
	/** Null means unlimited. */
	maxTracks: integer('max_tracks'),
	/** Null means unlimited. Only meters tracks stored on the `local` adapter. */
	maxLocalBytes: integer('max_local_bytes'),
	allowStorageAdapters: integer('allow_storage_adapters', { mode: 'boolean' })
		.notNull()
		.default(false),
	allowSubdomain: integer('allow_subdomain', { mode: 'boolean' }).notNull().default(false),
	allowCustomDomain: integer('allow_custom_domain', { mode: 'boolean' }).notNull().default(false),
	/** Legacy Studio flag. Tenant footers no longer render a platform credit. */
	allowRemoveBranding: integer('allow_remove_branding', { mode: 'boolean' })
		.notNull()
		.default(false),
	/** Label team seats; 0 means single-creator. Enforcement waits on teams UI. */
	maxTeamSeats: integer('max_team_seats').notNull().default(0),
	/** Display amounts in cents. Stripe remains the charging authority. */
	monthlyAmount: integer('monthly_amount').notNull().default(0),
	yearlyAmount: integer('yearly_amount').notNull().default(0),
	currency: text('currency').notNull().default('usd'),
	stripeProductId: text('stripe_product_id'),
	stripePriceMonthlyId: text('stripe_price_monthly_id'),
	stripePriceYearlyId: text('stripe_price_yearly_id'),
	sortOrder: integer('sort_order').notNull().default(0),
	active: integer('active', { mode: 'boolean' }).notNull().default(true),
	createdAt: integer('created_at', { mode: 'timestamp_ms' })
		.$defaultFn(() => new Date())
		.notNull(),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
		.$defaultFn(() => new Date())
		.$onUpdate(() => new Date())
		.notNull()
});

/** Processed webhook ids, so a Stripe redelivery is a no-op. */
export const stripeEvent = sqliteTable('stripe_event', {
	id: text('id').primaryKey(),
	type: text('type').notNull(),
	receivedAt: integer('received_at', { mode: 'timestamp_ms' })
		.$defaultFn(() => new Date())
		.notNull()
});

export const profile = sqliteTable('profile', {
	userId: text('user_id')
		.primaryKey()
		.references(() => user.id, { onDelete: 'cascade' }),
	username: text('username').notNull().unique(),
	plan: text('plan').notNull().default('free'),
	bio: text('bio'),
	location: text('location'),
	avatarFilename: text('avatar_filename'),
	avatarMime: text('avatar_mime'),
	customDomain: text('custom_domain').unique(),
	customDomainStatus: text('custom_domain_status').notNull().default('none'),
	domainVerifyToken: text('domain_verify_token'),
	customDomainVerifiedAt: integer('custom_domain_verified_at', { mode: 'timestamp_ms' }),
	/**
	 * Studio+ with a live custom domain stays off the sndbnk.com pool until this is on.
	 * Ignored for everyone else, so a missing domain does not hide the catalog.
	 */
	publishToSndbnk: integer('publish_to_sndbnk', { mode: 'boolean' }).notNull().default(false),
	stripeCustomerId: text('stripe_customer_id'),
	stripeSubscriptionId: text('stripe_subscription_id'),
	planInterval: text('plan_interval'),
	/** Stripe subscription status, or `grandfathered` for admin-comped paid accounts. */
	subscriptionStatus: text('subscription_status'),
	currentPeriodEnd: integer('current_period_end', { mode: 'timestamp_ms' }),
	cancelAtPeriodEnd: integer('cancel_at_period_end', { mode: 'boolean' }).notNull().default(false),
	createdAt: integer('created_at', { mode: 'timestamp_ms' })
		.$defaultFn(() => new Date())
		.notNull(),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
		.$defaultFn(() => new Date())
		.$onUpdate(() => new Date())
		.notNull()
});

/**
 * Per-creator tenant branding for subdomain / custom-domain hosts.
 * Lazy-created on first Settings → Site save or site-builder entry; missing row means fall
 * back to profile defaults. `id` is the public route key for `/sites/{id}`.
 */
export const site = sqliteTable(
	'site',
	{
		userId: text('user_id')
			.primaryKey()
			.references(() => user.id, { onDelete: 'cascade' }),
		id: text('id')
			.notNull()
			.$defaultFn(() => crypto.randomUUID()),
		name: text('name'),
		description: text('description'),
		logoFilename: text('logo_filename'),
		logoMime: text('logo_mime'),
		/** Site-media image id. Older rows may be a track id; that cover is used when it is not a site image. */
		logoTrackId: text('logo_track_id'),
		/** `#RRGGBB`; null keeps the listener/default accent. */
		accentColor: text('accent_color'),
		/** `#RRGGBB` navbar accent. Null falls back to `accentColor`. */
		headerAccent: text('header_accent'),
		/** `#RRGGBB` footer accent. Null falls back to `accentColor`. */
		footerAccent: text('footer_accent'),
		/** JSON `{ trackId, size, position, attachment }`. `trackId` is a site-media image, or a legacy track cover. */
		background: text('background'),
		/** `light` | `dark` | `user`; locked modes or visitor toggle via header. */
		appearance: text('appearance').notNull().default('light'),
		/** Builder persona id (`mono` | `analogous` | …); derives palette from accent. */
		themePersona: text('theme_persona').notNull().default('mono'),
		/** JSON slot map `{ primary, secondary, tertiary, surface, success, error }` hex overrides. */
		themePalette: text('theme_palette'),
		hideBranding: integer('hide_branding', { mode: 'boolean' }).notNull().default(false),
		/** Custom-domain profile sidebar; ignored on subdomain/apex. Master off = hide all. */
		sidebarEnabled: integer('sidebar_enabled', { mode: 'boolean' }).notNull().default(false),
		sidebarStats: integer('sidebar_stats', { mode: 'boolean' }).notNull().default(true),
		sidebarFansAlsoLike: integer('sidebar_fans_also_like', { mode: 'boolean' })
			.notNull()
			.default(true),
		sidebarFollowers: integer('sidebar_followers', { mode: 'boolean' }).notNull().default(true),
		sidebarActivity: integer('sidebar_activity', { mode: 'boolean' }).notNull().default(true),
		ogImageFilename: text('og_image_filename'),
		ogImageMime: text('og_image_mime'),
		/** Set when the `/sites/{id}` setup wizard completes. */
		setupCompletedAt: integer('setup_completed_at', { mode: 'timestamp_ms' }),
		/** `tracks` | `mixes` | `podcast` | `label` | `other`; validated in site.js. */
		siteIntent: text('site_intent'),
		wantBlog: integer('want_blog', { mode: 'boolean' }).notNull().default(false),
		wantEvents: integer('want_events', { mode: 'boolean' }).notNull().default(false),
		wantEcommerce: integer('want_ecommerce', { mode: 'boolean' }).notNull().default(false),
		/** Visitors may create or sign in to a SNDBNK account on this custom domain. */
		allowDomainAuth: integer('allow_domain_auth', { mode: 'boolean' }).notNull().default(false),
		/** JSON `{ id, type, props }` site chrome header; null until ensureSiteChrome. */
		headerBlock: text('header_block'),
		/** JSON `{ id, type, props }` site chrome footer; null until ensureSiteChrome. */
		footerBlock: text('footer_block'),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.$onUpdate(() => new Date())
			.notNull()
	},
	(table) => [uniqueIndex('site_id_uidx').on(table.id)]
);

/**
 * SNDBNK accounts created through a custom domain's own sign-up page.
 * Sign-ins by existing accounts are not rows here — any SNDBNK user can still interact.
 */
export const siteAccount = sqliteTable(
	'site_account',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		siteId: text('site_id')
			.notNull()
			.references(() => site.id, { onDelete: 'cascade' }),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		/** Hostname at signup, kept if the domain later changes. */
		hostname: text('hostname').notNull(),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		uniqueIndex('site_account_site_user_uidx').on(table.siteId, table.userId),
		index('site_account_site_created_idx').on(table.siteId, table.createdAt)
	]
);

/**
 * One-time session copy between a custom domain and the apex.
 * Browsers will not send a sndbnk.com cookie to an unrelated host, so each host
 * keeps its own cookie for the same session token. Codes are single-use and short-lived.
 */
export const authHandoff = sqliteTable(
	'auth_handoff',
	{
		id: text('id').primaryKey(),
		/** Hostname allowed to redeem the code (no port). */
		destHost: text('dest_host').notNull(),
		/** Absolute URL to send the browser to after the cookie is set. */
		returnUrl: text('return_url').notNull(),
		/** JSON array of `{ name, value, maxAge }` session cookies. */
		cookiesJson: text('cookies_json').notNull(),
		expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [index('auth_handoff_expires_idx').on(table.expiresAt)]
);

/**
 * CMS pages for a tenant site. Every project starts with a root page (`path = '/'`).
 * `parentId` supports a folder-like hierarchy; nesting UI comes later.
 */
export const sitePage = sqliteTable(
	'site_page',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		siteId: text('site_id')
			.notNull()
			.references(() => site.id, { onDelete: 'cascade' }),
		parentId: text('parent_id').references(() => sitePage.id, { onDelete: 'cascade' }),
		/** Empty string for the root page. */
		slug: text('slug').notNull().default(''),
		/** Absolute path within the site; `'/'` for root. Unique per site. */
		path: text('path').notNull(),
		title: text('title').notNull().default('Home'),
		seoTitle: text('seo_title'),
		seoDescription: text('seo_description'),
		/** JSON array of `{ id, type, props }` block instances for the page builder. */
		blocks: text('blocks').notNull().default('[]'),
		/** Same JSON shape as `site.background`. Null uses the site-wide image. */
		background: text('background'),
		/** One-time guard for seeding legacy empty home pages with the live catalog block. */
		catalogSeeded: integer('catalog_seeded', { mode: 'boolean' }).notNull().default(false),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.$onUpdate(() => new Date())
			.notNull()
	},
	(table) => [
		uniqueIndex('site_page_site_path_uidx').on(table.siteId, table.path),
		index('site_page_site_id_idx').on(table.siteId)
	]
);

/** @typedef {'image' | 'video'} SiteMediaKind */

/**
 * Design images and videos for a tenant site (not audio tracks).
 * Bytes live in platform storage at `{userId}/sm-{id}/file.{ext}`.
 */
export const siteMedia = sqliteTable(
	'site_media',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		siteId: text('site_id')
			.notNull()
			.references(() => site.id, { onDelete: 'cascade' }),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		/** `image` | `video` */
		kind: text('kind').notNull(),
		filename: text('filename').notNull(),
		mime: text('mime').notNull(),
		bytes: integer('bytes').notNull(),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.$onUpdate(() => new Date())
			.notNull()
	},
	(table) => [index('site_media_site_created_idx').on(table.siteId, table.createdAt)]
);

/** @typedef {'page' | 'referrer' | 'track' | 'total'} SiteStatKind */

/**
 * Daily custom-domain audience rollups. One row per (owner, UTC day, kind, key).
 * `kind` is `page` | `referrer` | `track` | `total`. `key` is a path, referrer host,
 * track id, or `''` for the day total and for Direct. Not unique people.
 */
export const siteStatDay = sqliteTable(
	'site_stat_day',
	{
		siteUserId: text('site_user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		/** UTC calendar day, `YYYY-MM-DD`. */
		day: text('day').notNull(),
		/** `page` | `referrer` | `track` | `total` */
		kind: text('kind').notNull(),
		/** Path, referrer host, track id, or `''`. */
		key: text('key').notNull().default(''),
		views: integer('views').notNull().default(0),
		plays: integer('plays').notNull().default(0)
	},
	(table) => [
		primaryKey({ columns: [table.siteUserId, table.day, table.kind, table.key] }),
		index('site_stat_day_user_kind_day_idx').on(table.siteUserId, table.kind, table.day)
	]
);

/**
 * Signed-in listeners who played on the owner's custom domain.
 * Anonymous plays stay in `site_stat_day` only.
 */
export const siteListen = sqliteTable(
	'site_listen',
	{
		siteUserId: text('site_user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		listenerUserId: text('listener_user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		trackId: text('track_id')
			.notNull()
			.references(() => track.id, { onDelete: 'cascade' }),
		playCount: integer('play_count').notNull().default(1),
		lastPlayedAt: integer('last_played_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.siteUserId, table.listenerUserId, table.trackId] }),
		index('site_listen_site_last_idx').on(table.siteUserId, table.lastPlayedAt)
	]
);

export const profileRelations = relations(profile, ({ one, many }) => ({
	user: one(user, {
		fields: [profile.userId],
		references: [user.id]
	}),
	links: many(profileLink),
	site: one(site, {
		fields: [profile.userId],
		references: [site.userId]
	})
}));

export const siteRelations = relations(site, ({ one, many }) => ({
	user: one(user, {
		fields: [site.userId],
		references: [user.id]
	}),
	profile: one(profile, {
		fields: [site.userId],
		references: [profile.userId]
	}),
	pages: many(sitePage),
	media: many(siteMedia),
	statDays: many(siteStatDay),
	listens: many(siteListen),
	accounts: many(siteAccount)
}));

export const siteAccountRelations = relations(siteAccount, ({ one }) => ({
	site: one(site, {
		fields: [siteAccount.siteId],
		references: [site.id]
	}),
	user: one(user, {
		fields: [siteAccount.userId],
		references: [user.id]
	})
}));

export const siteStatDayRelations = relations(siteStatDay, ({ one }) => ({
	owner: one(user, {
		fields: [siteStatDay.siteUserId],
		references: [user.id]
	})
}));

export const siteListenRelations = relations(siteListen, ({ one }) => ({
	owner: one(user, {
		fields: [siteListen.siteUserId],
		references: [user.id],
		relationName: 'siteListenOwner'
	}),
	listener: one(user, {
		fields: [siteListen.listenerUserId],
		references: [user.id],
		relationName: 'siteListenListener'
	}),
	track: one(track, {
		fields: [siteListen.trackId],
		references: [track.id]
	})
}));

export const sitePageRelations = relations(sitePage, ({ one, many }) => ({
	site: one(site, {
		fields: [sitePage.siteId],
		references: [site.id]
	}),
	parent: one(sitePage, {
		fields: [sitePage.parentId],
		references: [sitePage.id],
		relationName: 'sitePageHierarchy'
	}),
	children: many(sitePage, { relationName: 'sitePageHierarchy' })
}));

export const siteMediaRelations = relations(siteMedia, ({ one }) => ({
	site: one(site, {
		fields: [siteMedia.siteId],
		references: [site.id]
	}),
	user: one(user, {
		fields: [siteMedia.userId],
		references: [user.id]
	})
}));

export const profileLink = sqliteTable(
	'profile_link',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		label: text('label').notNull(),
		url: text('url').notNull(),
		position: integer('position').notNull().default(0),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [index('profile_link_userId_idx').on(table.userId)]
);

export const profileLinkRelations = relations(profileLink, ({ one }) => ({
	profile: one(profile, {
		fields: [profileLink.userId],
		references: [profile.userId]
	}),
	user: one(user, {
		fields: [profileLink.userId],
		references: [user.id]
	})
}));

/** @typedef {'local' | 'ssh'} StorageAdapterId */
/** @typedef {'track' | 'mix' | 'sample' | 'loop' | 'podcast'} TrackMediaType */

export const storageSetting = sqliteTable('storage_setting', {
	userId: text('user_id')
		.primaryKey()
		.references(() => user.id, { onDelete: 'cascade' }),
	adapter: text('adapter').notNull().default('local'),
	sshHost: text('ssh_host'),
	sshPort: integer('ssh_port').notNull().default(22),
	sshUsername: text('ssh_username'),
	sshRemotePath: text('ssh_remote_path'),
	/** Optional HTTPS base that mirrors sshRemotePath for direct browser reads. */
	sshPublicBaseUrl: text('ssh_public_base_url'),
	sshPrivateKeyEnc: text('ssh_private_key_enc'),
	sshPassphraseEnc: text('ssh_passphrase_enc'),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
		.$defaultFn(() => new Date())
		.$onUpdate(() => new Date())
		.notNull()
});

export const track = sqliteTable(
	'track',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		title: text('title').notNull(),
		/** URL segment under /{username}/tracks/{slug}/; unique per owner. */
		slug: text('slug').notNull().default(''),
		description: text('description'),
		artist: text('artist'),
		album: text('album'),
		/** Album/release artist when distinct from the track artist (TPE2). */
		albumArtist: text('album_artist'),
		genre: text('genre'),
		/** Catalog kind: track | mix | sample | loop | podcast. */
		mediaType: text('media_type').notNull().default('track'),
		year: integer('year'),
		trackNumber: integer('track_number'),
		/** Disc number for multi-disc releases (TPOS). */
		discNumber: integer('disc_number'),
		bpm: integer('bpm'),
		isrc: text('isrc'),
		composer: text('composer'),
		comment: text('comment'),
		audioFilename: text('audio_filename').notNull(),
		audioMime: text('audio_mime').notNull(),
		audioBytes: integer('audio_bytes').notNull(),
		/** Preserved source when playback is a derivative (e.g. WAV kept after MP3 encode). Deprecated — use master*. */
		originalFilename: text('original_filename'),
		originalMime: text('original_mime'),
		originalBytes: integer('original_bytes'),
		/** Race guard + revisioned object key. New on every audio replace. */
		mediaRevision: text('media_revision').notNull().default(''),
		/** Exact upload bytes. Immutable; never tagged or transcoded in place. */
		masterFilename: text('master_filename').notNull().default(''),
		masterMime: text('master_mime').notNull().default(''),
		masterBytes: integer('master_bytes').notNull().default(0),
		masterSha256: text('master_sha256').notNull().default(''),
		/** Stream-friendly copy. Null when playback aliases a sane master. */
		playbackFilename: text('playback_filename'),
		playbackMime: text('playback_mime'),
		playbackBytes: integer('playback_bytes'),
		/** queued | ready | failed. Null when no derivative is needed (alias). */
		playbackStatus: text('playback_status'),
		playbackError: text('playback_error'),
		playbackUpdatedAt: integer('playback_updated_at', { mode: 'timestamp_ms' }),
		coverFilename: text('cover_filename'),
		coverMime: text('cover_mime'),
		coverBytes: integer('cover_bytes'),
		durationMs: integer('duration_ms'),
		bitrate: integer('bitrate'),
		sampleRate: integer('sample_rate'),
		channels: integer('channels'),
		codec: text('codec'),
		/** Encoder brand/tool, e.g. LAME3.97. */
		encoder: text('encoder'),
		/** Tag formats found, e.g. ID3v2.3. */
		tagTypes: text('tag_types'),
		/** ReplayGain / track gain offset in dB. */
		trackGainDb: real('track_gain_db'),
		/** Container label from probe, e.g. MPEG. */
		container: text('container'),
		/** JSON array of ~1000 peak ints (0-100) for waveform rendering. */
		waveform: text('waveform'),
		/** Denormalized listen count; incremented by recordTrackPlay. */
		playCount: integer('play_count').notNull().default(0),
		/** Denormalized download count; incremented when a public download starts. */
		downloadCount: integer('download_count').notNull().default(0),
		/** Listeners may download the file the player streams. On for existing rows. */
		canDownload: integer('can_download', { mode: 'boolean' }).notNull().default(true),
		published: integer('published', { mode: 'boolean' }).notNull().default(true),
		/** When true with published, link-reachable but omitted from public listings. */
		isPrivate: integer('is_private', { mode: 'boolean' }).notNull().default(false),
		/** Snapshot at upload: `local` | `s3` | `ssh`. */
		storageAdapter: text('storage_adapter').notNull().default('local'),
		folderKey: text('folder_key').notNull(),
		/** Last write-tags job: queued | writing | done | failed. */
		tagEmbedStatus: text('tag_embed_status'),
		/** User-facing write-tags result or error. */
		tagEmbedMessage: text('tag_embed_message'),
		tagEmbedUpdatedAt: integer('tag_embed_updated_at', { mode: 'timestamp_ms' }),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.$onUpdate(() => new Date())
			.notNull()
	},
	// Composite (at, id) indexes to match the keyset pagination order exactly:
	// the feed walks all tracks, library and profiles walk one user's.
	(table) => [
		index('track_createdAt_id_idx').on(table.createdAt, table.id),
		index('track_userId_createdAt_idx').on(table.userId, table.createdAt, table.id),
		uniqueIndex('track_userId_slug_uidx').on(table.userId, table.slug)
	]
);

/**
 * Previous public slugs for a track. Lookups 301 to the current slug so a
 * renamed URL keeps working. Unique per owner, same namespace as `track.slug`.
 */
export const trackSlugAlias = sqliteTable(
	'track_slug_alias',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		trackId: text('track_id')
			.notNull()
			.references(() => track.id, { onDelete: 'cascade' }),
		slug: text('slug').notNull(),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		uniqueIndex('track_slug_alias_userId_slug_uidx').on(table.userId, table.slug),
		index('track_slug_alias_trackId_idx').on(table.trackId)
	]
);

export const storageSettingRelations = relations(storageSetting, ({ one }) => ({
	user: one(user, {
		fields: [storageSetting.userId],
		references: [user.id]
	})
}));

export const trackRelations = relations(track, ({ one, many }) => ({
	user: one(user, {
		fields: [track.userId],
		references: [user.id]
	}),
	comments: many(trackComment),
	likes: many(trackLike),
	reposts: many(trackRepost),
	slugAliases: many(trackSlugAlias)
}));

export const trackSlugAliasRelations = relations(trackSlugAlias, ({ one }) => ({
	user: one(user, {
		fields: [trackSlugAlias.userId],
		references: [user.id]
	}),
	track: one(track, {
		fields: [trackSlugAlias.trackId],
		references: [track.id]
	})
}));

export const trackComment = sqliteTable(
	'track_comment',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		trackId: text('track_id')
			.notNull()
			.references(() => track.id, { onDelete: 'cascade' }),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		body: text('body').notNull(),
		/** Playback position the comment was left at, if any. */
		atMs: integer('at_ms'),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [index('track_comment_trackId_idx').on(table.trackId)]
);

export const trackCommentRelations = relations(trackComment, ({ one }) => ({
	track: one(track, {
		fields: [trackComment.trackId],
		references: [track.id]
	}),
	user: one(user, {
		fields: [trackComment.userId],
		references: [user.id]
	})
}));

export const trackLike = sqliteTable(
	'track_like',
	{
		trackId: text('track_id')
			.notNull()
			.references(() => track.id, { onDelete: 'cascade' }),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.trackId, table.userId] }),
		index('track_like_userId_createdAt_idx').on(table.userId, table.createdAt, table.trackId)
	]
);

export const trackLikeRelations = relations(trackLike, ({ one }) => ({
	track: one(track, {
		fields: [trackLike.trackId],
		references: [track.id]
	}),
	user: one(user, {
		fields: [trackLike.userId],
		references: [user.id]
	})
}));

export const trackRepost = sqliteTable(
	'track_repost',
	{
		trackId: text('track_id')
			.notNull()
			.references(() => track.id, { onDelete: 'cascade' }),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.trackId, table.userId] }),
		index('track_repost_userId_createdAt_idx').on(table.userId, table.createdAt, table.trackId)
	]
);

export const trackRepostRelations = relations(trackRepost, ({ one }) => ({
	track: one(track, {
		fields: [trackRepost.trackId],
		references: [track.id]
	}),
	user: one(user, {
		fields: [trackRepost.userId],
		references: [user.id]
	})
}));

export const follow = sqliteTable(
	'follow',
	{
		followerId: text('follower_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		followingId: text('following_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.followerId, table.followingId] }),
		index('follow_followingId_idx').on(table.followingId)
	]
);

export const followRelations = relations(follow, ({ one }) => ({
	follower: one(user, {
		fields: [follow.followerId],
		references: [user.id],
		relationName: 'follower'
	}),
	following: one(user, {
		fields: [follow.followingId],
		references: [user.id],
		relationName: 'following'
	})
}));

/**
 * Mutual account linking for switching between moniker accounts.
 * Pending until the recipient accepts; accepted edges are trusted switches.
 */
export const accountLink = sqliteTable(
	'account_link',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		requesterId: text('requester_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		recipientId: text('recipient_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		/** @type {AccountLinkStatus} */
		status: text('status').notNull().default('pending'),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.$onUpdate(() => new Date())
			.notNull(),
		acceptedAt: integer('accepted_at', { mode: 'timestamp_ms' })
	},
	(table) => [
		uniqueIndex('account_link_requester_recipient_uidx').on(table.requesterId, table.recipientId),
		index('account_link_recipientId_idx').on(table.recipientId),
		index('account_link_requesterId_idx').on(table.requesterId)
	]
);

export const accountLinkRelations = relations(accountLink, ({ one }) => ({
	requester: one(user, {
		fields: [accountLink.requesterId],
		references: [user.id],
		relationName: 'accountLinkRequester'
	}),
	recipient: one(user, {
		fields: [accountLink.recipientId],
		references: [user.id],
		relationName: 'accountLinkRecipient'
	})
}));

export const playlist = sqliteTable(
	'playlist',
	{
		id: text('id')
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		title: text('title').notNull(),
		description: text('description'),
		published: integer('published', { mode: 'boolean' }).notNull().default(true),
		coverFilename: text('cover_filename'),
		coverMime: text('cover_mime'),
		coverBytes: integer('cover_bytes'),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.$onUpdate(() => new Date())
			.notNull()
	},
	(table) => [
		index('playlist_createdAt_id_idx').on(table.createdAt, table.id),
		index('playlist_userId_createdAt_idx').on(table.userId, table.createdAt, table.id)
	]
);

export const playlistRelations = relations(playlist, ({ one, many }) => ({
	user: one(user, {
		fields: [playlist.userId],
		references: [user.id]
	}),
	tracks: many(playlistTrack),
	likes: many(playlistLike)
}));

export const playlistTrack = sqliteTable(
	'playlist_track',
	{
		playlistId: text('playlist_id')
			.notNull()
			.references(() => playlist.id, { onDelete: 'cascade' }),
		trackId: text('track_id')
			.notNull()
			.references(() => track.id, { onDelete: 'cascade' }),
		position: integer('position').notNull(),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.playlistId, table.trackId] }),
		index('playlist_track_playlistId_position_idx').on(table.playlistId, table.position)
	]
);

export const playlistTrackRelations = relations(playlistTrack, ({ one }) => ({
	playlist: one(playlist, {
		fields: [playlistTrack.playlistId],
		references: [playlist.id]
	}),
	track: one(track, {
		fields: [playlistTrack.trackId],
		references: [track.id]
	})
}));

export const playlistLike = sqliteTable(
	'playlist_like',
	{
		playlistId: text('playlist_id')
			.notNull()
			.references(() => playlist.id, { onDelete: 'cascade' }),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		createdAt: integer('created_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull()
	},
	(table) => [
		primaryKey({ columns: [table.playlistId, table.userId] }),
		index('playlist_like_userId_createdAt_idx').on(table.userId, table.createdAt, table.playlistId)
	]
);

export const playlistLikeRelations = relations(playlistLike, ({ one }) => ({
	playlist: one(playlist, {
		fields: [playlistLike.playlistId],
		references: [playlist.id]
	}),
	user: one(user, {
		fields: [playlistLike.userId],
		references: [user.id]
	})
}));

/**
 * Per-user listening history. One row per (user, track); lastPlayedAt moves on
 * each counted play. Private to the listener — profile History tab is owner-only.
 */
export const listenHistory = sqliteTable(
	'listen_history',
	{
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		trackId: text('track_id')
			.notNull()
			.references(() => track.id, { onDelete: 'cascade' }),
		lastPlayedAt: integer('last_played_at', { mode: 'timestamp_ms' })
			.$defaultFn(() => new Date())
			.notNull(),
		playCount: integer('play_count').notNull().default(1)
	},
	(table) => [
		primaryKey({ columns: [table.userId, table.trackId] }),
		index('listen_history_userId_lastPlayedAt_idx').on(
			table.userId,
			table.lastPlayedAt,
			table.trackId
		)
	]
);

export const listenHistoryRelations = relations(listenHistory, ({ one }) => ({
	user: one(user, {
		fields: [listenHistory.userId],
		references: [user.id]
	}),
	track: one(track, {
		fields: [listenHistory.trackId],
		references: [track.id]
	})
}));

/**
 * Singleton platform knobs (id = 'default'). Play thresholds are admin-editable.
 */
export const platformSettings = sqliteTable('platform_settings', {
	id: text('id').primaryKey().default('default'),
	/** Accumulated playing time as percent of duration (1–100) for non-mix media. */
	trackPlayPercent: integer('track_play_percent').notNull().default(60),
	/** Accumulated playing ms that counts as a play for mixes. */
	mixPlayContinualMs: integer('mix_play_continual_ms').notNull().default(600_000),
	updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
		.$defaultFn(() => new Date())
		.$onUpdate(() => new Date())
		.notNull()
});

export * from './auth.schema';
