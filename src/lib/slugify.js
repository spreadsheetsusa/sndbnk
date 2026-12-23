export const MAX_TRACK_SLUG_LENGTH = 80;

/** Public track URL segment: lowercase letters, numbers, and single hyphens. */
export const TRACK_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Fold a title or user-typed slug into a URL-safe segment. Empty / symbol-only
 * input stays empty so callers can reject it or substitute a fallback.
 *
 * @param {string | null | undefined} value
 */
export function foldTrackSlug(value) {
	return (value ?? '')
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, MAX_TRACK_SLUG_LENGTH)
		.replace(/-+$/g, '');
}

/**
 * URL-safe slug from a track title. Empty / symbol-only titles become `track`.
 *
 * @param {string | null | undefined} title
 */
export function slugifyTitle(title) {
	return foldTrackSlug(title) || 'track';
}

/**
 * Normalize a slug the owner typed while editing track metadata.
 *
 * @param {string | null | undefined} raw
 * @returns {{ ok: true, slug: string } | { ok: false, message: string }}
 */
export function normalizeTrackSlug(raw) {
	const slug = foldTrackSlug(raw);
	if (!slug || !TRACK_SLUG_RE.test(slug)) {
		return { ok: false, message: 'Slug must be lowercase letters, numbers, and hyphens.' };
	}
	return { ok: true, slug };
}

/**
 * First unused slug among `taken`, suffixing `-2`, `-3`, … on collision.
 *
 * @param {string} base
 * @param {Set<string>} taken
 */
export function uniqueSlug(base, taken) {
	if (!taken.has(base)) return base;
	for (let n = 2; n < 10000; n++) {
		const suffix = `-${n}`;
		const candidate = `${base.slice(0, MAX_TRACK_SLUG_LENGTH - suffix.length)}${suffix}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `${base.slice(0, 71)}-${crypto.randomUUID().slice(0, 8)}`;
}
