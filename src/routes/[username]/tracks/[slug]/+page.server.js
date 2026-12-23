import { error } from '@sveltejs/kit';

import { resolveStreamSource } from '#lib/server/media/assets';
import { loadContentImages, renderTrackPostHtml } from '#lib/server/media/track-post';
import { redirectApexCatalogToDomain } from '#lib/server/platform-pool';
import { safeRedirect } from '#lib/server/safe-redirect';
import { getProfileByUserId, isTenantResourceAllowed } from '#lib/server/tenant';
import {
	canViewTrack,
	getSocialForTracks,
	ensureTrackSlug,
	getTrackByUsernameAndSlug,
	listCommentsForTrack,
	serializeTrackForPlayer
} from '#lib/server/tracks';
import { normalizeUsername } from '#lib/server/username';

export const trailingSlash = 'always';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const load = async ({ locals, params }) => {
	const username = normalizeUsername(params.username);
	const slug = params.slug.trim().toLowerCase();
	if (!username || !SLUG_RE.test(slug)) {
		error(404, 'Track not found');
	}
	if (params.username !== username || params.slug !== slug) {
		safeRedirect(301, `/${username}/tracks/${slug}/`);
	}

	const row = await getTrackByUsernameAndSlug(username, slug);
	if (
		!row ||
		!isTenantResourceAllowed(locals, row.track.userId) ||
		!canViewTrack(row.track, locals.user?.id)
	) {
		error(404, 'Track not found');
	}

	const currentSlug = await ensureTrackSlug(row.track);
	if (slug !== currentSlug) {
		safeRedirect(301, `/${username}/tracks/${currentSlug}/`);
	}

	const owner = await getProfileByUserId(row.track.userId);
	if (owner) {
		redirectApexCatalogToDomain(locals, owner, `/${username}/tracks/${currentSlug}/`);
	}

	const social = await getSocialForTracks([row.track.id], locals.user?.id ?? null);
	const comments = await listCommentsForTrack(row.track.id);
	const timedComments = comments
		.filter((comment) => comment.atMs != null)
		.map((comment) => ({ ...comment, atMs: /** @type {number} */ (comment.atMs) }))
		.sort((a, b) => a.atMs - b.atMs);
	const track = await serializeTrackForPlayer(
		row.track,
		row,
		social.get(row.track.id),
		locals.user,
		timedComments
	);

	const contentImages = await loadContentImages(row.track);
	const stream = resolveStreamSource(row.track);

	return {
		track,
		streamMime: stream?.mime ?? null,
		coverMime: row.track.coverMime ?? null,
		description: row.track.description,
		descriptionHtml: renderTrackPostHtml(row.track.id, row.track.description, contentImages),
		meta: {
			album: row.track.album ?? null,
			albumArtist: row.track.albumArtist ?? null,
			year: row.track.year ?? null,
			trackNumber: row.track.trackNumber ?? null,
			discNumber: row.track.discNumber ?? null,
			bpm: row.track.bpm ?? null,
			isrc: row.track.isrc ?? null,
			composer: row.track.composer ?? null
		},
		comments,
		viaTenantHost: Boolean(locals.tenant),
		viewer: locals.user
			? {
					id: locals.user.id,
					name: locals.user.name,
					image: locals.user.image ?? null
				}
			: null
	};
};
