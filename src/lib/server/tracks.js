import { alias } from 'drizzle-orm/sqlite-core';
import {
	and,
	asc,
	count,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	like,
	lte,
	or,
	sql
} from 'drizzle-orm';

import { normalizeGenreField, parseGenres } from '#lib/genres.js';
import { DEFAULT_TRACK_MEDIA_TYPE, isTrackMediaType } from '#lib/media/track-media-type.js';
import { normalizeTrackSlug, slugifyTitle, uniqueSlug } from '#lib/slugify.js';
import {
	decodeCursor,
	encodeCursor,
	keysetComparator,
	keysetCondition,
	keysetOrder,
	keysetPage
} from '#lib/server/cursor';
import { db } from '#lib/server/db';
import {
	playlist,
	playlistTrack,
	profile,
	track,
	trackComment,
	trackLike,
	trackRepost,
	trackSlugAlias,
	user
} from '#lib/server/db/schema';
import {
	audioColumnsFromStream,
	createMediaRevision,
	hostedCommittedBytes,
	isBrowserStreamableMaster,
	masterObjectName,
	parsePlaybackStatus,
	resolveDownloadSource,
	resolveStreamSource,
	sha256Hex,
	trackNeedsPlaybackMp3,
	waveformObjectName
} from '#lib/server/media/assets';
import { probeAudioBytes } from '#lib/server/media/probe';
import { readFileHead, sniffAudio, sniffImage } from '#lib/server/media/sniff';
import { parseWaveform, WAVEFORM_FILENAME } from '#lib/server/media/waveform';
import { visibleOnHostCondition } from '#lib/server/platform-pool';
import { checkUploadAllowed } from '#lib/server/quota';
import { parseTagEmbedStatus } from '#lib/media/tag-embed-status.js';
import { enqueueTranscodeJob } from '#lib/server/queue/transcode';
import { enqueueWaveformJob } from '#lib/server/queue/waveform';
import {
	getOrCreateStorageSetting,
	getSshPublicBaseUrls,
	getStorageAdapter,
	parseStoredAdapter,
	platformAdapterId,
	resolvePublicTrackMediaUrls
} from '#lib/server/storage';

const AUDIO_MAX_BYTES = 500 * 1024 * 1024;
const COVER_MAX_BYTES = 5 * 1024 * 1024;

export const TRACK_PAGE_SIZE = 24;

/** @type {Record<string, string>} */
const AUDIO_EXT_BY_MIME = {
	'audio/mpeg': 'mp3',
	'audio/mp3': 'mp3',
	'audio/wav': 'wav',
	'audio/x-wav': 'wav',
	'audio/wave': 'wav',
	'audio/flac': 'flac',
	'audio/x-flac': 'flac',
	'audio/aac': 'aac',
	'audio/ogg': 'ogg',
	'audio/mp4': 'm4a',
	'audio/x-m4a': 'm4a',
	'audio/aiff': 'aiff',
	'audio/x-aiff': 'aiff',
	'audio/aif': 'aiff'
};

/** @type {Record<string, string>} */
const COVER_EXT_BY_MIME = {
	'image/jpeg': 'jpg',
	'image/jpg': 'jpg',
	'image/png': 'png',
	'image/webp': 'webp',
	'image/gif': 'gif'
};

/**
 * @param {string} filename
 */
function extFromName(filename) {
	const idx = filename.lastIndexOf('.');
	if (idx < 0) return '';
	return filename.slice(idx + 1).toLowerCase();
}

/**
 * @param {FormDataEntryValue | null} value
 * @returns {value is File}
 */
function isFile(value) {
	return typeof File !== 'undefined' && value instanceof File && value.size > 0;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Coerce a form value to an integer in range, or null if missing/invalid.
 * Invalid values are dropped silently (descriptive metadata, not a hard fail).
 * @param {FormDataEntryValue | null} value
 * @param {number} min
 * @param {number} max
 * @returns {number | null}
 */
function optionalBoundedInt(value, min, max) {
	const raw = value?.toString().trim() ?? '';
	if (!raw) return null;
	const n = Number.parseInt(raw, 10);
	if (!Number.isInteger(n) || n < min || n > max) return null;
	return n;
}

/**
 * @param {FormDataEntryValue | null} value
 * @param {number} min
 * @param {number} max
 * @returns {number | null}
 */
function optionalBoundedFloat(value, min, max) {
	const raw = value?.toString().trim() ?? '';
	if (!raw) return null;
	const n = Number.parseFloat(raw);
	if (!Number.isFinite(n) || n < min || n > max) return null;
	return n;
}

/** @param {FormData} formData @param {string} key */
function formHas(formData, key) {
	const entry = formData.get(key);
	return entry != null && entry.toString().trim() !== '';
}

/**
 * @param {FormData} formData
 */
export function parseTrackMetadata(formData) {
	const title = formData.get('title')?.toString().trim() ?? '';
	const description = formData.get('description')?.toString().trim() || null;
	const artist = formData.get('artist')?.toString().trim() || null;
	const album = formData.get('album')?.toString().trim() || null;
	const albumArtist = formData.get('albumArtist')?.toString().trim() || null;
	const genre = normalizeGenreField(formData.get('genre')?.toString());
	const mediaTypeRaw = formData.get('mediaType')?.toString().trim() || DEFAULT_TRACK_MEDIA_TYPE;
	const isrc = formData.get('isrc')?.toString().trim() || null;
	const composer = formData.get('composer')?.toString().trim() || null;
	const comment = formData.get('comment')?.toString().trim() || null;

	if (!isTrackMediaType(mediaTypeRaw)) {
		return { ok: false, message: 'Media type must be track, mix, sample, loop, or podcast.' };
	}
	const mediaType = mediaTypeRaw;

	const yearRaw = formData.get('year')?.toString().trim() ?? '';
	const trackNumberRaw = formData.get('trackNumber')?.toString().trim() ?? '';
	const discNumberRaw = formData.get('discNumber')?.toString().trim() ?? '';
	const bpmRaw = formData.get('bpm')?.toString().trim() ?? '';

	/** @type {number | null} */
	let year = null;
	/** @type {number | null} */
	let trackNumber = null;
	/** @type {number | null} */
	let discNumber = null;
	/** @type {number | null} */
	let bpm = null;

	if (yearRaw) {
		year = Number.parseInt(yearRaw, 10);
		if (!Number.isInteger(year) || year < 1000 || year > 9999) {
			return { ok: false, message: 'Year must be a 4-digit number.' };
		}
	}

	if (trackNumberRaw) {
		trackNumber = Number.parseInt(trackNumberRaw, 10);
		if (!Number.isInteger(trackNumber) || trackNumber < 1 || trackNumber > 9999) {
			return { ok: false, message: 'Track number must be a positive integer.' };
		}
	}

	if (discNumberRaw) {
		discNumber = Number.parseInt(discNumberRaw, 10);
		if (!Number.isInteger(discNumber) || discNumber < 1 || discNumber > 999) {
			return { ok: false, message: 'Disc number must be a positive integer.' };
		}
	}

	if (bpmRaw) {
		bpm = Number.parseInt(bpmRaw, 10);
		if (!Number.isInteger(bpm) || bpm < 1 || bpm > 999) {
			return { ok: false, message: 'BPM must be between 1 and 999.' };
		}
	}

	if (!title) {
		return { ok: false, message: 'Title is required.' };
	}

	if (title.length > 200) {
		return { ok: false, message: 'Title must be 200 characters or fewer.' };
	}

	const capped = (value, max, label) => {
		if (value == null) return { ok: true, value: null };
		if (value.length > max) {
			return { ok: false, message: `${label} must be ${max} characters or fewer.` };
		}
		return { ok: true, value };
	};

	const descriptionCap = capped(description, 20_000, 'Description');
	if (!descriptionCap.ok) return descriptionCap;
	const artistCap = capped(artist, 200, 'Artist');
	if (!artistCap.ok) return artistCap;
	const albumCap = capped(album, 200, 'Album');
	if (!albumCap.ok) return albumCap;
	const albumArtistCap = capped(albumArtist, 200, 'Album artist');
	if (!albumArtistCap.ok) return albumArtistCap;
	const genreCap = capped(genre, 200, 'Genre');
	if (!genreCap.ok) return genreCap;
	const composerCap = capped(composer, 200, 'Composer');
	if (!composerCap.ok) return composerCap;
	const commentCap = capped(comment, 2000, 'Comment');
	if (!commentCap.ok) return commentCap;
	const isrcCap = capped(isrc, 20, 'ISRC');
	if (!isrcCap.ok) return isrcCap;
	if (isrcCap.value && !/^[A-Z0-9-]+$/i.test(isrcCap.value)) {
		return { ok: false, message: 'ISRC looks invalid.' };
	}

	const durationMs = optionalBoundedInt(formData.get('durationMs'), 0, DAY_MS);
	const bitrate = optionalBoundedInt(formData.get('bitrate'), 0, 10_000_000);
	const sampleRate = optionalBoundedInt(formData.get('sampleRate'), 0, 768_000);
	const channels = optionalBoundedInt(formData.get('channels'), 1, 32);
	const trackGainDb = optionalBoundedFloat(formData.get('trackGainDb'), -100, 100);

	const codecRaw = formData.get('codec')?.toString().trim() ?? '';
	const codec = codecRaw ? codecRaw.slice(0, 40) : null;
	const encoderRaw = formData.get('encoder')?.toString().trim() ?? '';
	const encoder = encoderRaw ? encoderRaw.slice(0, 80) : null;
	const tagTypesRaw = formData.get('tagTypes')?.toString().trim() ?? '';
	const tagTypes = tagTypesRaw ? tagTypesRaw.slice(0, 80) : null;
	const containerRaw = formData.get('container')?.toString().trim() ?? '';
	const container = containerRaw ? containerRaw.slice(0, 80) : null;

	const hasTechnical = [
		'durationMs',
		'bitrate',
		'sampleRate',
		'channels',
		'codec',
		'encoder',
		'tagTypes',
		'trackGainDb',
		'container'
	].some((key) => formHas(formData, key));

	const editorial = {
		title,
		description: descriptionCap.value,
		artist: artistCap.value,
		album: albumCap.value,
		albumArtist: albumArtistCap.value,
		genre: genreCap.value,
		mediaType,
		year,
		trackNumber,
		discNumber,
		bpm,
		isrc: isrcCap.value,
		composer: composerCap.value,
		comment: commentCap.value
	};

	const technical = {
		durationMs,
		bitrate,
		sampleRate,
		channels,
		codec,
		encoder,
		tagTypes,
		trackGainDb,
		container
	};

	return {
		ok: true,
		editorial,
		technical,
		hasTechnical,
		/** Combined for insert paths that always persist both. */
		metadata: { ...editorial, ...technical }
	};
}

/**
 * @param {File} file
 */
export async function validateAudioFile(file) {
	if (file.size > AUDIO_MAX_BYTES) {
		return { ok: false, message: 'Audio must be 500MB or smaller.' };
	}

	const head = await readFileHead(file);
	const sniffed = sniffAudio(head);
	const rejectMessage = 'Audio must be mp3, wav, flac, aac, ogg, m4a, or aiff.';

	/** @type {{ ext: string, mime: string } | null} */
	let resolved = sniffed;
	if (!resolved) {
		const bytes = new Uint8Array(await file.arrayBuffer());
		const probed = await probeAudioBytes(bytes, extFromName(file.name) || 'bin');
		if (!probed.ok) {
			return { ok: false, message: probed.message || rejectMessage };
		}
		resolved = { ext: probed.ext, mime: probed.mime };
	}

	const extHint = extFromName(file.name);
	let resolvedExt = resolved.ext;
	if (resolved.ext === 'm4a' && extHint === 'aac') resolvedExt = 'aac';
	if (resolved.ext === 'mp3' && AUDIO_EXT_BY_MIME[(file.type || '').toLowerCase()] === 'mp3') {
		resolvedExt = 'mp3';
	}

	return {
		ok: true,
		ext: resolvedExt,
		filename: `audio.${resolvedExt}`,
		mime: resolved.mime,
		bytes: file.size
	};
}

/**
 * @param {File} file
 */
export async function validateCoverFile(file) {
	if (file.size > COVER_MAX_BYTES) {
		return { ok: false, message: 'Cover art must be 5MB or smaller.' };
	}

	const head = await readFileHead(file);
	const sniffed = sniffImage(head);
	if (!sniffed || !COVER_EXT_BY_MIME[sniffed.mime]) {
		return { ok: false, message: 'Cover art must be jpg, png, webp, or gif.' };
	}

	return {
		ok: true,
		filename: `cover.${sniffed.ext}`,
		mime: sniffed.mime,
		bytes: file.size
	};
}

/**
 * @param {string} userId
 * @param {string} trackId
 */
export async function getOwnedTrack(userId, trackId) {
	const rows = await db
		.select()
		.from(track)
		.where(and(eq(track.id, trackId), eq(track.userId, userId)))
		.limit(1);
	return rows[0] ?? null;
}

/**
 * @param {string} userId
 * @param {FormData} formData
 */
export async function createTrackFromForm(userId, formData) {
	const metaResult = parseTrackMetadata(formData);
	if (!metaResult.ok) return metaResult;

	const audioEntry = formData.get('audio');
	if (!isFile(audioEntry)) {
		return { ok: false, message: 'Choose an audio file to upload.' };
	}

	const audioResult = await validateAudioFile(audioEntry);
	if (!audioResult.ok) return audioResult;

	const coverEntry = formData.get('cover');
	/** @type {{ filename: string, mime: string, bytes: number } | null} */
	let coverResult = null;
	if (isFile(coverEntry)) {
		const validated = await validateCoverFile(coverEntry);
		if (!validated.ok) return validated;
		coverResult = validated;
	}

	const setting = await getOrCreateStorageSetting(userId);
	const adapterId = setting.adapter === 'ssh' ? 'ssh' : platformAdapterId();

	const quota = await checkUploadAllowed(userId, {
		newTrack: true,
		addedBytes: audioResult.bytes + (coverResult?.bytes ?? 0),
		adapter: adapterId
	});
	if (!quota.ok) return quota;

	let storage;
	try {
		storage = await getStorageAdapter(userId, adapterId);
	} catch (err) {
		return {
			ok: false,
			message:
				err instanceof Error ? err.message : 'Storage is not configured. Check Settings → Storage.'
		};
	}

	const id = crypto.randomUUID();
	const folderKey = id;
	const now = new Date();
	const slug = await allocateTrackSlug(userId, metaResult.metadata.title);
	const mediaRevision = createMediaRevision();
	const masterFilename = masterObjectName(mediaRevision, audioResult.ext);
	const audioBytes = new Uint8Array(await audioEntry.arrayBuffer());
	const masterSha256 = sha256Hex(audioBytes);
	const needsPlayback = !isBrowserStreamableMaster(audioResult.mime, masterFilename);
	const stream = { filename: masterFilename, mime: audioResult.mime, bytes: audioResult.bytes };

	// Insert before put (folderKey = id). Leave cover columns null until bytes
	// land so listings do not advertise hasCover during the upload window.
	await db.insert(track).values({
		id,
		userId,
		...metaResult.metadata,
		slug,
		mediaRevision,
		masterFilename,
		masterMime: audioResult.mime,
		masterBytes: audioResult.bytes,
		masterSha256,
		playbackFilename: null,
		playbackMime: null,
		playbackBytes: null,
		playbackStatus: needsPlayback ? 'queued' : null,
		playbackError: null,
		playbackUpdatedAt: needsPlayback ? now : null,
		...audioColumnsFromStream(
			{ masterFilename, masterMime: audioResult.mime, masterBytes: audioResult.bytes },
			stream
		),
		coverFilename: null,
		coverMime: null,
		coverBytes: null,
		waveform: null,
		published: true,
		storageAdapter: adapterId,
		folderKey,
		createdAt: now,
		updatedAt: now
	});

	try {
		await storage.put(folderKey, masterFilename, audioBytes, audioResult.mime);

		if (coverResult && isFile(coverEntry)) {
			const coverBytes = new Uint8Array(await coverEntry.arrayBuffer());
			await storage.put(folderKey, coverResult.filename, coverBytes, coverResult.mime);
			await db
				.update(track)
				.set({
					coverFilename: coverResult.filename,
					coverMime: coverResult.mime,
					coverBytes: coverResult.bytes,
					updatedAt: new Date()
				})
				.where(eq(track.id, id));
		}
	} catch (err) {
		try {
			await storage.delete(folderKey);
		} catch {
			// ignore cleanup errors
		}
		await db.delete(track).where(eq(track.id, id));
		return {
			ok: false,
			message: err instanceof Error ? err.message : 'Upload failed. Try again.'
		};
	}

	// Peaks + playback MP3 (when needed) are generated off-request (BullMQ).
	await enqueueWaveformJob(id, mediaRevision);
	if (needsPlayback) {
		await enqueueTranscodeJob(id, mediaRevision);
	}

	return { ok: true, trackId: id };
}

/**
 * Best-effort single-file delete (orphans from extension changes / dual-file replace).
 *
 * @param {import('./storage/types.js').StorageAdapter} storage
 * @param {string} folderKey
 * @param {string | null | undefined} filename
 */
async function deleteStoredObject(storage, folderKey, filename) {
	if (!filename) return;
	try {
		await storage.deleteObject(folderKey, filename);
	} catch {
		// Missing file or transient storage blip — folder delete on track delete is the backstop.
	}
}

/**
 * @param {string} userId
 * @param {string} trackId
 * @param {FormData} formData
 */
export async function updateTrackFromForm(userId, trackId, formData) {
	const existing = await getOwnedTrack(userId, trackId);
	if (!existing) {
		return { ok: false, message: 'Track not found.' };
	}

	const metaResult = parseTrackMetadata(formData);
	if (!metaResult.ok) return metaResult;

	const slugEntry = formData.get('slug');
	/** @type {string} */
	let nextSlug = existing.slug;
	if (slugEntry != null) {
		const slugResult = await resolveTrackSlugUpdate(userId, existing, slugEntry.toString());
		if (!slugResult.ok) return slugResult;
		nextSlug = slugResult.slug;
	}

	const audioEntry = formData.get('audio');
	const coverEntry = formData.get('cover');
	const replaceAudio = isFile(audioEntry);
	const replaceCover = isFile(coverEntry);

	/** @type {Record<string, unknown>} */
	const patch = {
		...metaResult.editorial,
		updatedAt: new Date()
	};
	if (nextSlug !== existing.slug) patch.slug = nextSlug;
	// Deck Save posts editorial only; do not null probed technical columns.
	if (replaceAudio || metaResult.hasTechnical) {
		Object.assign(patch, metaResult.technical);
	}

	/** @type {{ filename: string, mime: string, bytes: number } | null} */
	let audioResult = null;
	/** @type {{ filename: string, mime: string, bytes: number } | null} */
	let coverResult = null;

	/** @type {string | null} */
	let nextRevision = null;
	/** @type {string | null} */
	let nextMasterFilename = null;
	/** @type {boolean} */
	let nextNeedsPlayback = false;

	if (replaceAudio) {
		const validated = await validateAudioFile(/** @type {File} */ (audioEntry));
		if (!validated.ok) return validated;
		audioResult = validated;
		nextRevision = createMediaRevision();
		nextMasterFilename = masterObjectName(nextRevision, validated.ext);
		nextNeedsPlayback = !isBrowserStreamableMaster(validated.mime, nextMasterFilename);
		const stream = {
			filename: nextMasterFilename,
			mime: validated.mime,
			bytes: validated.bytes
		};
		Object.assign(patch, {
			mediaRevision: nextRevision,
			masterFilename: nextMasterFilename,
			masterMime: validated.mime,
			masterBytes: validated.bytes,
			playbackFilename: null,
			playbackMime: null,
			playbackBytes: null,
			playbackStatus: nextNeedsPlayback ? 'queued' : null,
			playbackError: null,
			playbackUpdatedAt: nextNeedsPlayback ? new Date() : null,
			// original* is deprecated; do not carry a prior generation forward.
			originalFilename: null,
			originalMime: null,
			originalBytes: null,
			...audioColumnsFromStream(
				{
					masterFilename: nextMasterFilename,
					masterMime: validated.mime,
					masterBytes: validated.bytes
				},
				stream
			)
		});
	}

	if (replaceCover) {
		const validated = await validateCoverFile(/** @type {File} */ (coverEntry));
		if (!validated.ok) return validated;
		coverResult = validated;
		patch.coverFilename = validated.filename;
		patch.coverMime = validated.mime;
		patch.coverBytes = validated.bytes;
	}

	if (audioResult || coverResult) {
		const quota = await checkUploadAllowed(userId, {
			newTrack: false,
			addedBytes: (audioResult?.bytes ?? 0) + (coverResult?.bytes ?? 0),
			adapter: existing.storageAdapter,
			replacesBytes:
				(audioResult ? hostedCommittedBytes({ ...existing, coverBytes: 0 }) : 0) +
				(coverResult ? (existing.coverBytes ?? 0) : 0)
		});
		if (!quota.ok) return quota;
	}

	if (replaceAudio || replaceCover) {
		let storage;
		try {
			storage = await getStorageAdapter(userId, parseStoredAdapter(existing.storageAdapter));
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : 'Storage is not available.'
			};
		}

		try {
			if (audioResult && isFile(audioEntry) && nextMasterFilename) {
				const bytes = new Uint8Array(await audioEntry.arrayBuffer());
				patch.masterSha256 = sha256Hex(bytes);
				await storage.put(existing.folderKey, nextMasterFilename, bytes, audioResult.mime);
				// Clear peaks until the worker regenerates them for the new audio.
				patch.waveform = null;

				const keep = new Set([nextMasterFilename]);
				const stale = [
					existing.masterFilename,
					existing.audioFilename,
					existing.originalFilename,
					existing.playbackFilename,
					existing.mediaRevision ? waveformObjectName(existing.mediaRevision) : null,
					WAVEFORM_FILENAME
				];
				for (const name of stale) {
					if (name && !keep.has(name)) {
						await deleteStoredObject(storage, existing.folderKey, name);
					}
				}
			}
			if (coverResult && isFile(coverEntry)) {
				const bytes = new Uint8Array(await coverEntry.arrayBuffer());
				await storage.put(existing.folderKey, coverResult.filename, bytes, coverResult.mime);
				if (existing.coverFilename && existing.coverFilename !== coverResult.filename) {
					await deleteStoredObject(storage, existing.folderKey, existing.coverFilename);
				}
			}
		} catch (err) {
			return {
				ok: false,
				message: err instanceof Error ? err.message : 'Could not replace media file.'
			};
		}
	}

	await db
		.update(track)
		.set(patch)
		.where(and(eq(track.id, trackId), eq(track.userId, userId)));

	if (nextSlug !== existing.slug) {
		await rememberTrackSlugAlias(userId, trackId, existing.slug, nextSlug);
	}

	if (replaceAudio && nextRevision) {
		await enqueueWaveformJob(trackId, nextRevision);
		if (nextNeedsPlayback) {
			await enqueueTranscodeJob(trackId, nextRevision);
		}
	}

	const hasCover = Boolean(coverResult?.filename ?? existing.coverFilename);
	return { ok: true, hasCover, slug: nextSlug };
}

/**
 * @param {string} userId
 * @param {string} trackId
 * @param {boolean} published
 */
export async function setTrackPublished(userId, trackId, published) {
	const existing = await getOwnedTrack(userId, trackId);
	if (!existing) {
		return { ok: false, message: 'Track not found.' };
	}

	await db
		.update(track)
		.set({ published, updatedAt: new Date() })
		.where(and(eq(track.id, trackId), eq(track.userId, userId)));

	return { ok: true, published };
}

/**
 * @param {string} userId
 * @param {string} trackId
 * @param {boolean} isPrivate
 */
export async function setTrackPrivate(userId, trackId, isPrivate) {
	const existing = await getOwnedTrack(userId, trackId);
	if (!existing) {
		return { ok: false, message: 'Track not found.' };
	}

	await db
		.update(track)
		.set({ isPrivate, updatedAt: new Date() })
		.where(and(eq(track.id, trackId), eq(track.userId, userId)));

	return { ok: true, isPrivate };
}

/**
 * @param {string} userId
 * @param {string} trackId
 * @param {boolean} canDownload
 */
export async function setTrackCanDownload(userId, trackId, canDownload) {
	const existing = await getOwnedTrack(userId, trackId);
	if (!existing) {
		return { ok: false, message: 'Track not found.' };
	}

	await db
		.update(track)
		.set({ canDownload, updatedAt: new Date() })
		.where(and(eq(track.id, trackId), eq(track.userId, userId)));

	return { ok: true, canDownload };
}

/**
 * @param {string} userId
 * @param {string} trackId
 */
export async function deleteTrackForUser(userId, trackId) {
	const existing = await getOwnedTrack(userId, trackId);
	if (!existing) {
		return { ok: false, message: 'Track not found.' };
	}

	try {
		const storage = await getStorageAdapter(userId, parseStoredAdapter(existing.storageAdapter));
		await storage.delete(existing.folderKey);
	} catch {
		// Still remove DB row if storage cleanup fails (orphan files possible).
	}

	await db.delete(track).where(and(eq(track.id, trackId), eq(track.userId, userId)));
	return { ok: true };
}

/**
 * Fetch a track by id regardless of viewer (public playback surfaces).
 * @param {string} trackId
 */
export async function getTrackById(trackId) {
	const rows = await db.select().from(track).where(eq(track.id, trackId)).limit(1);
	return rows[0] ?? null;
}

/**
 * Unpublished tracks stay reachable for their owner (library playback, edit page)
 * and read as missing to everyone else. Private published tracks stay link-reachable
 * for anyone with the URL.
 * @param {typeof track.$inferSelect} row
 * @param {string | null | undefined} viewerId
 */
export function canViewTrack(row, viewerId) {
	return row.published || row.userId === viewerId;
}

/**
 * Public listings (feed, profile, discover, sitemap) only show published non-private tracks.
 * @param {{ published: boolean, isPrivate: boolean }} row
 */
export function isTrackListed(row) {
	return row.published && !row.isPrivate;
}

/**
 * Drizzle condition for publicly listed tracks.
 * @param {typeof track} [source]
 */
export function trackListedCondition(source = track) {
	return /** @type {import('drizzle-orm').SQL} */ (
		and(eq(source.published, true), eq(source.isPrivate, false))
	);
}

/**
 * Return stored waveform peaks, or enqueue a backfill job when missing.
 * Never runs ffmpeg on the request path — long mixes would block the HTTP
 * process. Callers see placeholder bars until the worker finishes.
 *
 * @param {typeof track.$inferSelect} row
 * @returns {Promise<number[] | null>}
 */
export async function ensureTrackWaveform(row) {
	const existing = parseWaveform(row.waveform);
	if (existing) return existing;
	await enqueueWaveformJob(row.id);
	return null;
}

/**
 * Fail-soft backfill: enqueue a 320k playback MP3 when the master is not a
 * sane stream format and no ready derivative exists.
 *
 * @param {typeof track.$inferSelect} row
 */
export async function ensureTrackPlaybackMp3(row) {
	if (!trackNeedsPlaybackMp3(row)) return;
	if (row.playbackStatus !== 'queued') {
		await db
			.update(track)
			.set({
				playbackStatus: 'queued',
				playbackError: null,
				playbackUpdatedAt: new Date(),
				updatedAt: new Date()
			})
			.where(eq(track.id, row.id));
	}
	await enqueueTranscodeJob(row.id, row.mediaRevision);
}

/**
 * @typedef {Object} TrackSocial
 * @property {number} likeCount
 * @property {number} commentCount
 * @property {number} repostCount
 * @property {boolean} likedByViewer
 * @property {boolean} repostedByViewer
 */

/**
 * Like/comment/repost counts and viewer state for a set of tracks.
 * @param {string[]} trackIds
 * @param {string | null} viewerId
 * @returns {Promise<Map<string, TrackSocial>>}
 */
export async function getSocialForTracks(trackIds, viewerId) {
	/** @type {Map<string, TrackSocial>} */
	const map = new Map();
	if (trackIds.length === 0) return map;

	for (const id of trackIds) {
		map.set(id, {
			likeCount: 0,
			commentCount: 0,
			repostCount: 0,
			likedByViewer: false,
			repostedByViewer: false
		});
	}

	const likeCounts = await db
		.select({ trackId: trackLike.trackId, n: count() })
		.from(trackLike)
		.where(inArray(trackLike.trackId, trackIds))
		.groupBy(trackLike.trackId);
	for (const row of likeCounts) {
		const entry = map.get(row.trackId);
		if (entry) entry.likeCount = row.n;
	}

	const commentCounts = await db
		.select({ trackId: trackComment.trackId, n: count() })
		.from(trackComment)
		.where(inArray(trackComment.trackId, trackIds))
		.groupBy(trackComment.trackId);
	for (const row of commentCounts) {
		const entry = map.get(row.trackId);
		if (entry) entry.commentCount = row.n;
	}

	const repostCounts = await db
		.select({ trackId: trackRepost.trackId, n: count() })
		.from(trackRepost)
		.where(inArray(trackRepost.trackId, trackIds))
		.groupBy(trackRepost.trackId);
	for (const row of repostCounts) {
		const entry = map.get(row.trackId);
		if (entry) entry.repostCount = row.n;
	}

	if (viewerId) {
		const [likedRows, repostedRows] = await Promise.all([
			db
				.select({ trackId: trackLike.trackId })
				.from(trackLike)
				.where(and(inArray(trackLike.trackId, trackIds), eq(trackLike.userId, viewerId))),
			db
				.select({ trackId: trackRepost.trackId })
				.from(trackRepost)
				.where(and(inArray(trackRepost.trackId, trackIds), eq(trackRepost.userId, viewerId)))
		]);

		for (const row of likedRows) {
			const entry = map.get(row.trackId);
			if (entry) entry.likedByViewer = true;
		}
		for (const row of repostedRows) {
			const entry = map.get(row.trackId);
			if (entry) entry.repostedByViewer = true;
		}
	}

	return map;
}

/**
 * Comments for a track, newest first, with commenter names.
 * @param {string} trackId
 */
export async function listCommentsForTrack(trackId) {
	const rows = await db
		.select({
			id: trackComment.id,
			body: trackComment.body,
			atMs: trackComment.atMs,
			createdAt: trackComment.createdAt,
			userId: trackComment.userId,
			userName: user.name,
			userImage: user.image
		})
		.from(trackComment)
		.leftJoin(user, eq(user.id, trackComment.userId))
		.where(eq(trackComment.trackId, trackId))
		.orderBy(desc(trackComment.createdAt));

	return rows.map((row) => ({
		id: row.id,
		body: row.body,
		atMs: row.atMs,
		createdAt: row.createdAt?.getTime() ?? Date.now(),
		userId: row.userId,
		userName: row.userName ?? 'Unknown',
		userImage: row.userImage ?? null
	}));
}

/**
 * Delete a comment owned by the viewer. Ownership is enforced in the query.
 * @param {string} userId
 * @param {string} trackId
 * @param {string} commentId
 * @returns {Promise<{ ok: true } | { ok: false, message: string }>}
 */
export async function deleteCommentForUser(userId, trackId, commentId) {
	const owned = await db
		.select({ id: trackComment.id })
		.from(trackComment)
		.where(
			and(
				eq(trackComment.id, commentId),
				eq(trackComment.trackId, trackId),
				eq(trackComment.userId, userId)
			)
		)
		.limit(1);

	if (!owned[0]) {
		return { ok: false, message: 'Comment not found.' };
	}

	await db
		.delete(trackComment)
		.where(
			and(
				eq(trackComment.id, commentId),
				eq(trackComment.trackId, trackId),
				eq(trackComment.userId, userId)
			)
		);
	return { ok: true };
}

/**
 * @typedef {Object} TimedComment
 * @property {string} id
 * @property {string} body
 * @property {number} atMs
 * @property {number} createdAt
 * @property {string} userId
 * @property {string} userName
 * @property {string | null} userImage
 */

/**
 * Reposition a timed comment owned by the viewer. Ownership is enforced in the
 * query; only comments that already have `atMs` can be moved.
 *
 * @param {string} userId
 * @param {string} trackId
 * @param {string} commentId
 * @param {number} atMs
 * @param {number | null} [durationMs]
 * @returns {Promise<
 *   | { ok: true, comment: TimedComment }
 *   | { ok: false, message: string }
 * >}
 */
export async function updateCommentAtMsForUser(
	userId,
	trackId,
	commentId,
	atMs,
	durationMs = null
) {
	if (typeof atMs !== 'number' || !Number.isFinite(atMs)) {
		return { ok: false, message: 'Invalid timestamp.' };
	}

	const maxMs = durationMs ?? DAY_MS;
	const nextAtMs = Math.max(0, Math.min(Math.round(atMs), maxMs));

	const owned = await db
		.select({
			id: trackComment.id,
			body: trackComment.body,
			atMs: trackComment.atMs,
			createdAt: trackComment.createdAt,
			userId: trackComment.userId,
			userName: user.name,
			userImage: user.image
		})
		.from(trackComment)
		.leftJoin(user, eq(user.id, trackComment.userId))
		.where(
			and(
				eq(trackComment.id, commentId),
				eq(trackComment.trackId, trackId),
				eq(trackComment.userId, userId),
				isNotNull(trackComment.atMs)
			)
		)
		.limit(1);

	const row = owned[0];
	if (!row) {
		return { ok: false, message: 'Comment not found.' };
	}

	await db
		.update(trackComment)
		.set({ atMs: nextAtMs })
		.where(
			and(
				eq(trackComment.id, commentId),
				eq(trackComment.trackId, trackId),
				eq(trackComment.userId, userId)
			)
		);

	return {
		ok: true,
		comment: {
			id: row.id,
			body: row.body,
			atMs: nextAtMs,
			createdAt: row.createdAt?.getTime() ?? Date.now(),
			userId: row.userId,
			userName: row.userName ?? 'Unknown',
			userImage: row.userImage ?? null
		}
	};
}

/**
 * Timestamped comments (`atMs` set) for a set of tracks, oldest position first.
 * Powers the avatar markers drawn on track waveforms.
 *
 * @param {string[]} trackIds
 * @returns {Promise<Map<string, TimedComment[]>>}
 */
export async function listTimedCommentsForTracks(trackIds) {
	/** @type {Map<string, TimedComment[]>} */
	const map = new Map();
	if (trackIds.length === 0) return map;

	for (const id of trackIds) {
		map.set(id, []);
	}

	const rows = await db
		.select({
			id: trackComment.id,
			trackId: trackComment.trackId,
			body: trackComment.body,
			atMs: trackComment.atMs,
			createdAt: trackComment.createdAt,
			userId: trackComment.userId,
			userName: user.name,
			userImage: user.image
		})
		.from(trackComment)
		.leftJoin(user, eq(user.id, trackComment.userId))
		.where(and(inArray(trackComment.trackId, trackIds), isNotNull(trackComment.atMs)))
		.orderBy(asc(trackComment.atMs));

	for (const row of rows) {
		const entry = map.get(row.trackId);
		if (!entry) continue;
		entry.push({
			id: row.id,
			body: row.body,
			atMs: row.atMs ?? 0,
			createdAt: row.createdAt?.getTime() ?? Date.now(),
			userId: row.userId,
			userName: row.userName ?? 'Unknown',
			userImage: row.userImage ?? null
		});
	}

	return map;
}

/**
 * Serialize a track row (+uploader username, +social) for player card UIs.
 * Backfills waveform peaks from stored audio when missing.
 *
 * The `uploader` wrapper is the whole list row, so repost attribution set by
 * feed and profile queries rides along without a separate argument.
 *
 * @param {typeof track.$inferSelect} row
 * @param {{
 *   username: string | null,
 *   uploaderName: string | null,
 *   listAt?: number | null,
 *   repostedAt?: number | null,
 *   repostedByName?: string | null,
 *   repostedByUsername?: string | null
 * }} uploader
 * @param {TrackSocial | undefined} social
 * @param {{ id: string } | null | undefined} viewer
 * @param {TimedComment[] | undefined} [timedComments]
 * @param {string | null} [publicBaseUrl] pass from a batch map; omit to look up for SSH rows
 */
export async function serializeTrackForPlayer(
	row,
	uploader,
	social,
	viewer,
	timedComments,
	publicBaseUrl
) {
	const waveform = await ensureTrackWaveform(row);
	await ensureTrackPlaybackMp3(row);

	let base = publicBaseUrl;
	if (base === undefined && row.storageAdapter === 'ssh' && row.published) {
		const map = await getSshPublicBaseUrls([row.userId]);
		base = map.get(row.userId) ?? null;
	}
	const stream = resolveStreamSource(row);
	const downloadSource = resolveDownloadSource(row);
	const { audioUrl, coverUrl } = resolvePublicTrackMediaUrls(
		{
			...row,
			audioFilename: stream?.filename ?? null
		},
		base ?? null
	);

	const slug = await ensureTrackSlug(row);

	return {
		kind: /** @type {const} */ ('track'),
		id: row.id,
		slug,
		title: row.title,
		artist: row.artist,
		genre: row.genre,
		mediaType: row.mediaType ?? 'track',
		durationMs: row.durationMs,
		bitrate: row.bitrate ?? null,
		sampleRate: row.sampleRate ?? null,
		channels: row.channels ?? null,
		codec: row.codec ?? null,
		hasCover: Boolean(row.coverFilename),
		audioUrl,
		coverUrl,
		published: Boolean(row.published),
		isPrivate: Boolean(row.isPrivate),
		playCount: row.playCount ?? 0,
		downloadCount: row.downloadCount ?? 0,
		canDownload: Boolean(row.canDownload),
		downloadReady: Boolean(downloadSource),
		createdAt: row.createdAt?.getTime() ?? Date.now(),
		// Position in the paged list, so the client can resume from any item.
		cursor: encodeCursor(
			uploader.listAt ?? uploader.repostedAt ?? row.createdAt ?? Date.now(),
			row.id
		),
		username: uploader.username,
		uploaderName: uploaderName(uploader),
		waveform,
		likeCount: social?.likeCount ?? 0,
		commentCount: social?.commentCount ?? 0,
		repostCount: social?.repostCount ?? 0,
		likedByViewer: social?.likedByViewer ?? false,
		repostedByViewer: social?.repostedByViewer ?? false,
		repostedAt: uploader.repostedAt ?? null,
		repostedByName: uploader.repostedByName ?? null,
		repostedByUsername: uploader.repostedByUsername ?? null,
		isOwner: Boolean(viewer && viewer.id === row.userId),
		hasPost: Boolean(row.description?.trim()),
		timedComments: timedComments ?? []
	};
}

/**
 * @param {{ username: string | null, uploaderName: string | null }} uploader
 */
function uploaderName(uploader) {
	return uploader.uploaderName ?? uploader.username ?? 'Unknown';
}

/**
 * Serialize a page of list rows, batching the social and timed-comment lookups
 * across the whole page rather than per track.
 *
 * @param {Array<Parameters<typeof serializeTrackForPlayer>[1] & { track: typeof track.$inferSelect }>} rows
 * @param {{ id: string } | null | undefined} viewer
 */
export async function serializeTrackRows(rows, viewer) {
	const trackIds = rows.map((row) => row.track.id);
	const sshOwnerIds = rows
		.filter((row) => row.track.storageAdapter === 'ssh' && row.track.published)
		.map((row) => row.track.userId);
	const [social, timedComments, publicBases] = await Promise.all([
		getSocialForTracks(trackIds, viewer?.id ?? null),
		listTimedCommentsForTracks(trackIds),
		getSshPublicBaseUrls(sshOwnerIds)
	]);

	return Promise.all(
		rows.map((row) =>
			serializeTrackForPlayer(
				row.track,
				row,
				social.get(row.track.id),
				viewer,
				timedComments.get(row.track.id),
				publicBases.get(row.track.userId) ?? null
			)
		)
	);
}

/**
 * Library list payload: player shape plus editable metadata fields.
 *
 * @param {Array<Parameters<typeof serializeTrackForPlayer>[1] & { track: typeof track.$inferSelect }>} rows
 * @param {{ id: string } | null | undefined} viewer
 */
export async function serializeLibraryTrackRows(rows, viewer) {
	const items = await serializeTrackRows(rows, viewer);
	return items.map((item, i) => {
		const row = rows[i].track;
		return {
			...item,
			description: row.description ?? '',
			album: row.album ?? '',
			albumArtist: row.albumArtist ?? '',
			year: row.year != null ? String(row.year) : '',
			trackNumber: row.trackNumber != null ? String(row.trackNumber) : '',
			discNumber: row.discNumber != null ? String(row.discNumber) : '',
			bpm: row.bpm != null ? String(row.bpm) : '',
			isrc: row.isrc ?? '',
			composer: row.composer ?? '',
			comment: row.comment ?? '',
			audioBytes: row.masterBytes || row.audioBytes,
			masterBytes: row.masterBytes || row.audioBytes,
			playbackStatus: parsePlaybackStatus(row.playbackStatus),
			playbackError: row.playbackError ?? null,
			encoder: row.encoder ?? null,
			tagTypes: row.tagTypes ?? null,
			trackGainDb: row.trackGainDb ?? null,
			container: row.container ?? null,
			tagEmbedStatus: parseTagEmbedStatus(row.tagEmbedStatus),
			tagEmbedMessage: row.tagEmbedMessage ?? null
		};
	});
}

/**
 * @typedef {{
 *   kind: 'track',
 *   track: typeof track.$inferSelect,
 *   username: string | null,
 *   uploaderName: string | null,
 *   listAt?: number | null,
 *   repostedAt: number | null,
 *   repostedByName?: string | null,
 *   repostedByUsername?: string | null
 * }} ProfileTrackRow
 *
 * @typedef {{
 *   kind: 'playlist',
 *   playlist: typeof import('#lib/server/db/schema').playlist.$inferSelect,
 *   username: string | null,
 *   uploaderName: string | null,
 *   listAt?: number | null
 * }} ProfilePlaylistRow
 *
 * @typedef {ProfileTrackRow | ProfilePlaylistRow} ProfileItemRow
 */

/**
 * @typedef {{
 *   limit?: number,
 *   cursor?: string | null,
 *   direction?: import('#lib/server/cursor').Direction,
 *   inclusive?: boolean
 * }} PageOptions
 */

/**
 * A repost is placed by when it was reposted, not when it was uploaded.
 * @param {ProfileItemRow} row
 */
function itemSortAt(row) {
	if (row.kind === 'playlist') return row.playlist.createdAt?.getTime() ?? 0;
	return row.repostedAt ?? row.track.createdAt?.getTime() ?? 0;
}

/**
 * @param {ProfileItemRow} row
 */
function itemSortId(row) {
	return row.kind === 'playlist' ? row.playlist.id : row.track.id;
}

/**
 * @param {ProfileItemRow} row
 */
function itemCursor(row) {
	return encodeCursor(itemSortAt(row), itemSortId(row));
}

/**
 * Match one genre token inside the comma-separated genre field.
 * @param {string} genre
 * @param {typeof track} [source]
 */
function genreTokenCondition(genre, source = track) {
	const safe = genre.replace(/[%_]/g, '');
	if (!safe) return eq(source.genre, genre);
	return or(
		eq(source.genre, genre),
		like(source.genre, `${safe}, %`),
		like(source.genre, `%, ${safe}`),
		like(source.genre, `%, ${safe}, %`)
	);
}

/**
 * @param {string | null | undefined} genre
 * @param {typeof track} [source]
 * @returns {import('drizzle-orm').SQL | null}
 */
function genresCondition(genre, source = track) {
	const parts = parseGenres(genre)
		.map((token) => genreTokenCondition(token, source))
		.filter(Boolean);
	if (parts.length === 0) return null;
	if (parts.length === 1) return parts[0];
	return or(...parts);
}

/**
 * Case-insensitive exact match on the track artist credit.
 * @param {string[]} artists
 * @param {typeof track} [source]
 * @returns {import('drizzle-orm').SQL | null}
 */
function artistsCondition(artists, source = track) {
	const parts = artists
		.map((name) => name.trim())
		.filter(Boolean)
		.map((name) => sql`lower(${source.artist}) = ${name.toLowerCase()}`);
	if (parts.length === 0) return null;
	if (parts.length === 1) return parts[0];
	return or(...parts);
}

/**
 * Catalog filters shared by a stream's tracks and the playlists that contain them.
 * @param {typeof track} source
 * @param {typeof profile} ownerProfile
 * @param {{
 *   publishedOnly?: boolean,
 *   mediaType?: import('#lib/media/track-media-type.js').TrackMediaType | null,
 *   hostOwnerId?: string | null,
 *   genre?: string | null,
 *   artists?: string[],
 *   dateFromMs?: number | null,
 *   dateToMs?: number | null,
 *   q?: string | null
 * }} input
 * @returns {import('drizzle-orm').SQL[]}
 */
function listingTrackConditions(source, ownerProfile, input) {
	/** @type {import('drizzle-orm').SQL[]} */
	const conditions = [];
	if (input.publishedOnly) {
		conditions.push(
			trackListedCondition(source),
			visibleOnHostCondition(ownerProfile, source.userId, input.hostOwnerId ?? null)
		);
	}
	if (input.mediaType) conditions.push(eq(source.mediaType, input.mediaType));
	const genreSql = genresCondition(input.genre, source);
	if (genreSql) conditions.push(genreSql);
	const artistSql = artistsCondition(input.artists ?? [], source);
	if (artistSql) conditions.push(artistSql);
	if (input.dateFromMs != null) conditions.push(gte(source.createdAt, new Date(input.dateFromMs)));
	if (input.dateToMs != null) conditions.push(lte(source.createdAt, new Date(input.dateToMs)));
	const textSql = textSearchCondition(input.q, source);
	if (textSql) conditions.push(textSql);
	return conditions;
}

/**
 * Case-insensitive substring for a visitor search. `%` and `_` are stripped
 * so the query cannot widen into a wildcard.
 * @param {string | null | undefined} q
 * @returns {string | null}
 */
function likePattern(q) {
	if (typeof q !== 'string') return null;
	const safe = q
		.trim()
		.slice(0, 80)
		.replace(/[%_\\]/g, '');
	if (!safe) return null;
	return `%${safe.toLowerCase()}%`;
}

/**
 * Match title, the track artist credit, or the genre field.
 * @param {string | null | undefined} q
 * @param {typeof track} source
 * @returns {import('drizzle-orm').SQL | null}
 */
function textSearchCondition(q, source) {
	const pattern = likePattern(q);
	if (!pattern) return null;
	return or(
		sql`lower(${source.title}) like ${pattern}`,
		sql`lower(coalesce(${source.artist}, '')) like ${pattern}`,
		sql`lower(coalesce(${source.genre}, '')) like ${pattern}`
	);
}

/**
 * One keyset page of a user's own uploads.
 * @param {string} userId
 * @param {{
 *   publishedOnly?: boolean,
 *   mediaType?: import('#lib/media/track-media-type.js').TrackMediaType | null,
 *   hostOwnerId?: string | null,
 *   genre?: string | null,
 *   artists?: string[],
 *   dateFromMs?: number | null,
 *   dateToMs?: number | null,
 *   q?: string | null,
 *   decoded: { ms: number, id: string } | null
 * } & Required<Pick<PageOptions, 'limit' | 'direction' | 'inclusive'>>} input
 */
function selectOwnTracks(
	userId,
	{
		publishedOnly,
		mediaType,
		hostOwnerId = null,
		genre = null,
		artists = [],
		dateFromMs = null,
		dateToMs = null,
		q = null,
		decoded,
		limit,
		direction,
		inclusive
	}
) {
	/** @type {import('drizzle-orm').SQL[]} */
	const conditions = [
		eq(track.userId, userId),
		...listingTrackConditions(track, profile, {
			publishedOnly,
			mediaType,
			hostOwnerId,
			genre,
			artists,
			dateFromMs,
			dateToMs,
			q
		})
	];
	if (decoded) {
		conditions.push(keysetCondition(track.createdAt, track.id, decoded, direction, inclusive));
	}

	return db
		.select({
			track: track,
			username: profile.username,
			uploaderName: user.name
		})
		.from(track)
		.leftJoin(profile, eq(profile.userId, track.userId))
		.leftJoin(user, eq(user.id, track.userId))
		.where(and(...conditions))
		.orderBy(...keysetOrder(track.createdAt, track.id, direction))
		.limit(limit + 1);
}

/**
 * Track rows with uploader profile info for a user, newest first.
 * @param {string} userId
 * @param {{
 *   publishedOnly?: boolean,
 *   mediaType?: import('#lib/media/track-media-type.js').TrackMediaType | null
 * } & PageOptions} [options]
 * @returns {Promise<{ rows: ProfileItemRow[], nextCursor: string | null }>}
 */
export async function listTracksWithUploader(
	userId,
	{
		publishedOnly = false,
		mediaType = null,
		limit = TRACK_PAGE_SIZE,
		cursor = null,
		direction = 'older',
		inclusive = false
	} = {}
) {
	const decoded = cursor ? decodeCursor(cursor) : null;
	const own = await selectOwnTracks(userId, {
		publishedOnly,
		mediaType,
		decoded,
		limit,
		direction,
		inclusive
	});

	/** @type {ProfileTrackRow[]} */
	const rows = own.map((row) => ({
		...row,
		kind: /** @type {const} */ ('track'),
		repostedAt: null
	}));
	return keysetPage(rows, limit, itemCursor, direction);
}

/**
 * Published playlists that contain at least one track matching the stream filters.
 * The playlist is placed by its own `createdAt`, same as the profile timeline, and
 * only when that timestamp is inside the stream's date window.
 *
 * @param {string} userId
 * @param {{
 *   hostOwnerId?: string | null,
 *   mediaType?: import('#lib/media/track-media-type.js').TrackMediaType | null,
 *   genre?: string | null,
 *   artists?: string[],
 *   dateFromMs?: number | null,
 *   dateToMs?: number | null,
 *   q?: string | null,
 *   decoded: { ms: number, id: string } | null
 * } & Required<Pick<PageOptions, 'limit' | 'direction' | 'inclusive'>>} input
 */
function selectStreamPlaylists(
	userId,
	{
		hostOwnerId = null,
		mediaType = null,
		genre = null,
		artists = [],
		dateFromMs = null,
		dateToMs = null,
		q = null,
		decoded,
		limit,
		direction,
		inclusive
	}
) {
	const member = alias(track, 'stream_member');
	const memberProfile = alias(profile, 'stream_member_profile');

	/**
	 * @param {boolean} includeText
	 */
	const memberMatch = (includeText) =>
		db
			.select({ trackId: playlistTrack.trackId })
			.from(playlistTrack)
			.innerJoin(member, eq(member.id, playlistTrack.trackId))
			.leftJoin(memberProfile, eq(memberProfile.userId, member.userId))
			.where(
				and(
					eq(playlistTrack.playlistId, playlist.id),
					...listingTrackConditions(member, memberProfile, {
						publishedOnly: true,
						mediaType,
						hostOwnerId,
						genre,
						artists,
						dateFromMs,
						dateToMs,
						q: includeText ? q : null
					})
				)
			);

	const pattern = likePattern(q);
	const memberHit = pattern
		? or(
				sql`exists ${memberMatch(true)}`,
				and(sql`lower(${playlist.title}) like ${pattern}`, sql`exists ${memberMatch(false)}`)
			)
		: sql`exists ${memberMatch(false)}`;

	/** @type {import('drizzle-orm').SQL[]} */
	const conditions = [
		eq(playlist.userId, userId),
		eq(playlist.published, true),
		visibleOnHostCondition(profile, playlist.userId, hostOwnerId),
		/** @type {import('drizzle-orm').SQL} */ (memberHit)
	];
	if (dateFromMs != null) conditions.push(gte(playlist.createdAt, new Date(dateFromMs)));
	if (dateToMs != null) conditions.push(lte(playlist.createdAt, new Date(dateToMs)));
	if (decoded) {
		conditions.push(
			keysetCondition(playlist.createdAt, playlist.id, decoded, direction, inclusive)
		);
	}

	return db
		.select({
			playlist: playlist,
			username: profile.username,
			uploaderName: user.name
		})
		.from(playlist)
		.leftJoin(profile, eq(profile.userId, playlist.userId))
		.leftJoin(user, eq(user.id, playlist.userId))
		.where(and(...conditions))
		.orderBy(...keysetOrder(playlist.createdAt, playlist.id, direction))
		.limit(limit + 1);
}

/**
 * Published uploads for a site stream block, plus playlists that contain a matching track.
 * `count` is a hard cap (no further pages).
 * @param {string} userId
 * @param {{
 *   hostOwnerId?: string | null,
 *   mediaType?: import('#lib/media/track-media-type.js').TrackMediaType | null,
 *   genre?: string | null,
 *   artists?: string[],
 *   dateFromMs?: number | null,
 *   dateToMs?: number | null,
 *   q?: string | null,
 *   count?: number | null
 * } & PageOptions} [options]
 * @returns {Promise<{ rows: ProfileItemRow[], nextCursor: string | null }>}
 */
export async function listStreamTracks(
	userId,
	{
		hostOwnerId = null,
		mediaType = null,
		genre = null,
		artists = [],
		dateFromMs = null,
		dateToMs = null,
		q = null,
		count = null,
		limit = TRACK_PAGE_SIZE,
		cursor = null,
		direction = 'older',
		inclusive = false
	} = {}
) {
	const pageLimit = count ?? limit;
	const pageDirection = count ? 'older' : direction;
	const pageInclusive = count ? false : inclusive;
	const decoded = count ? null : cursor ? decodeCursor(cursor) : null;
	const filters = {
		publishedOnly: true,
		mediaType,
		hostOwnerId,
		genre,
		artists,
		dateFromMs,
		dateToMs,
		q,
		decoded,
		limit: pageLimit,
		direction: pageDirection,
		inclusive: pageInclusive
	};

	const [own, playlists] = await Promise.all([
		selectOwnTracks(userId, filters),
		selectStreamPlaylists(userId, filters)
	]);

	/** @type {ProfileItemRow[]} */
	const rows = [
		...own.map((row) => ({
			...row,
			kind: /** @type {const} */ ('track'),
			repostedAt: /** @type {number | null} */ (null)
		})),
		...playlists.map((row) => ({
			kind: /** @type {const} */ ('playlist'),
			playlist: row.playlist,
			username: row.username,
			uploaderName: row.uploaderName
		}))
	];
	rows.sort(keysetComparator(itemSortAt, itemSortId, pageDirection));
	const page = keysetPage(rows, pageLimit, itemCursor, pageDirection);
	if (count != null) return { rows: page.rows.slice(0, count), nextCursor: null };
	return page;
}

/**
 * Artist credits, genre tokens, and the six most-liked uploads for a stream sidebar.
 * Artists come from the track `artist` field on this site owner's own published tracks.
 * The stream's display count is not applied — the sidebar describes the whole filtered catalog.
 *
 * @param {string} userId
 * @param {{
 *   hostOwnerId?: string | null,
 *   mediaType?: import('#lib/media/track-media-type.js').TrackMediaType | null,
 *   genre?: string | null,
 *   artists?: string[],
 *   dateFromMs?: number | null,
 *   dateToMs?: number | null
 * }} [filters]
 * @returns {Promise<{
 *   artists: { name: string, count: number }[],
 *   genres: { name: string, count: number }[],
 *   mostLiked: {
 *     id: string,
 *     title: string,
 *     artist: string,
 *     slug: string | null,
 *     username: string | null,
 *     likeCount: number,
 *     hasCover: boolean,
 *     coverUrl: string | null
 *   }[]
 * }>}
 */
export async function listStreamFacets(
	userId,
	{
		hostOwnerId = null,
		mediaType = null,
		genre = null,
		artists = [],
		dateFromMs = null,
		dateToMs = null
	} = {}
) {
	/** @type {import('drizzle-orm').SQL[]} */
	const conditions = [
		eq(track.userId, userId),
		...listingTrackConditions(track, profile, {
			publishedOnly: true,
			mediaType,
			hostOwnerId,
			genre,
			artists,
			dateFromMs,
			dateToMs
		})
	];
	const where = and(...conditions);

	const [rows, likeRows] = await Promise.all([
		db
			.select({
				id: track.id,
				title: track.title,
				artist: track.artist,
				genre: track.genre,
				slug: track.slug,
				coverFilename: track.coverFilename,
				storageAdapter: track.storageAdapter,
				published: track.published,
				userId: track.userId,
				folderKey: track.folderKey,
				createdAt: track.createdAt,
				username: profile.username
			})
			.from(track)
			.leftJoin(profile, eq(profile.userId, track.userId))
			.where(where),
		db
			.select({
				trackId: trackLike.trackId,
				n: count()
			})
			.from(trackLike)
			.innerJoin(track, eq(track.id, trackLike.trackId))
			.leftJoin(profile, eq(profile.userId, track.userId))
			.where(where)
			.groupBy(trackLike.trackId)
	]);

	/** @type {Map<string, number>} */
	const likes = new Map(likeRows.map((row) => [row.trackId, row.n]));

	/** @type {Map<string, { name: string, count: number }>} */
	const artistMap = new Map();
	/** @type {Map<string, { name: string, count: number }>} */
	const genreMap = new Map();
	for (const row of rows) {
		const credit = row.artist?.trim() ?? '';
		if (credit) {
			const key = credit.toLowerCase();
			const entry = artistMap.get(key);
			if (entry) entry.count += 1;
			else artistMap.set(key, { name: credit, count: 1 });
		}
		for (const token of parseGenres(row.genre)) {
			const key = token.toLowerCase();
			const entry = genreMap.get(key);
			if (entry) entry.count += 1;
			else genreMap.set(key, { name: token, count: 1 });
		}
	}

	const byName = (
		/** @type {{ name: string, count: number }} */ a,
		/** @type {{ name: string, count: number }} */ b
	) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

	const ranked = rows
		.map((row) => ({ row, likeCount: likes.get(row.id) ?? 0 }))
		.filter((entry) => entry.likeCount > 0)
		.sort((a, b) => {
			if (b.likeCount !== a.likeCount) return b.likeCount - a.likeCount;
			const aMs = a.row.createdAt?.getTime() ?? 0;
			const bMs = b.row.createdAt?.getTime() ?? 0;
			return bMs - aMs;
		})
		.slice(0, 6);

	const sshOwners = ranked
		.filter((entry) => entry.row.storageAdapter === 'ssh' && entry.row.published)
		.map((entry) => entry.row.userId);
	const bases = await getSshPublicBaseUrls(sshOwners);

	return {
		artists: [...artistMap.values()].sort(byName),
		genres: [...genreMap.values()].sort(byName),
		mostLiked: ranked.map(({ row, likeCount }) => {
			const { coverUrl } = resolvePublicTrackMediaUrls(
				{
					storageAdapter: row.storageAdapter,
					published: row.published,
					userId: row.userId,
					folderKey: row.folderKey,
					coverFilename: row.coverFilename
				},
				bases.get(row.userId) ?? null
			);
			return {
				id: row.id,
				title: row.title,
				artist: row.artist?.trim() ?? '',
				slug: row.slug,
				username: row.username,
				likeCount,
				hasCover: Boolean(row.coverFilename),
				coverUrl
			};
		})
	};
}

/**
 * A creator's own tracks, published playlists, and reposted tracks — newest event first.
 * Reposts of unpublished tracks are never returned.
 *
 * Sources are walked as independent keysets over the same `(at, id)` space
 * and merged in memory, so the page boundary lands in the same place regardless
 * of which source a given item came from.
 *
 * @param {string} userId
 * @param {{ publishedOnly?: boolean, hostOwnerId?: string | null } & PageOptions} [options]
 * @returns {Promise<{ rows: ProfileItemRow[], nextCursor: string | null }>}
 */
export async function listProfileItemsWithUploader(
	userId,
	{
		publishedOnly = false,
		hostOwnerId = null,
		limit = TRACK_PAGE_SIZE,
		cursor = null,
		direction = 'older',
		inclusive = false
	} = {}
) {
	const { listPlaylistRows } = await import('#lib/server/playlists');
	const decoded = cursor ? decodeCursor(cursor) : null;

	/** @type {import('drizzle-orm').SQL[]} */
	const repostConditions = [
		eq(trackRepost.userId, userId),
		trackListedCondition(),
		visibleOnHostCondition(profile, track.userId, hostOwnerId)
	];
	if (decoded) {
		repostConditions.push(
			keysetCondition(trackRepost.createdAt, trackRepost.trackId, decoded, direction, inclusive)
		);
	}

	const [own, reposted, playlists] = await Promise.all([
		selectOwnTracks(userId, {
			publishedOnly,
			hostOwnerId,
			decoded,
			limit,
			direction,
			inclusive
		}),
		db
			.select({
				track: track,
				username: profile.username,
				uploaderName: user.name,
				repostedAt: trackRepost.createdAt
			})
			.from(trackRepost)
			.innerJoin(track, eq(track.id, trackRepost.trackId))
			.leftJoin(profile, eq(profile.userId, track.userId))
			.leftJoin(user, eq(user.id, track.userId))
			.where(and(...repostConditions))
			.orderBy(...keysetOrder(trackRepost.createdAt, trackRepost.trackId, direction))
			.limit(limit + 1),
		listPlaylistRows({
			userIds: [userId],
			publishedOnly,
			hostOwnerId,
			limit,
			cursor,
			direction,
			inclusive
		})
	]);

	/** @type {ProfileItemRow[]} */
	const rows = [
		...own.map((row) => ({
			...row,
			kind: /** @type {const} */ ('track'),
			repostedAt: /** @type {number | null} */ (null)
		})),
		...reposted.map((row) => ({
			...row,
			kind: /** @type {const} */ ('track'),
			repostedAt: row.repostedAt?.getTime() ?? null
		})),
		...playlists.rows.map((row) => ({
			kind: /** @type {const} */ ('playlist'),
			playlist: row.playlist,
			username: row.username,
			uploaderName: row.uploaderName
		}))
	];

	rows.sort(keysetComparator(itemSortAt, itemSortId, direction));
	return keysetPage(rows, limit, itemCursor, direction);
}

/**
 * First unused title slug for this owner.
 *
 * @param {string} userId
 * @param {string} title
 * @param {string | null} [excludeTrackId]
 */
export async function allocateTrackSlug(userId, title, excludeTrackId = null) {
	const taken = await takenTrackSlugs(userId, excludeTrackId);
	return uniqueSlug(slugifyTitle(title), taken);
}

/**
 * Current slugs and retired aliases for this owner. Aliases stay reserved so a
 * new upload cannot steal an old public URL.
 *
 * @param {string} userId
 * @param {string | null} [excludeTrackId]
 */
async function takenTrackSlugs(userId, excludeTrackId = null) {
	const [slugRows, aliasRows] = await Promise.all([
		db.select({ id: track.id, slug: track.slug }).from(track).where(eq(track.userId, userId)),
		db
			.select({ trackId: trackSlugAlias.trackId, slug: trackSlugAlias.slug })
			.from(trackSlugAlias)
			.where(eq(trackSlugAlias.userId, userId))
	]);
	/** @type {Set<string>} */
	const taken = new Set();
	for (const row of slugRows) {
		if (row.slug && row.id !== excludeTrackId) taken.add(row.slug);
	}
	for (const row of aliasRows) {
		if (row.slug && row.trackId !== excludeTrackId) taken.add(row.slug);
	}
	return taken;
}

/**
 * Validate an owner-chosen slug and reject collisions with another track or a
 * reserved alias. Reclaiming this track's own previous slug is allowed.
 *
 * @param {string} userId
 * @param {typeof track.$inferSelect} existing
 * @param {string} raw
 */
async function resolveTrackSlugUpdate(userId, existing, raw) {
	const normalized = normalizeTrackSlug(raw);
	if (!normalized.ok) return normalized;
	const { slug } = normalized;
	if (slug === existing.slug) return { ok: true, slug };

	const taken = await takenTrackSlugs(userId, existing.id);
	if (taken.has(slug)) {
		return { ok: false, message: 'That URL slug is already used by another of your tracks.' };
	}
	return { ok: true, slug };
}

/**
 * Keep the previous public slug reachable after a rename. Reclaiming an old
 * alias of this same track drops that alias so the current slug stays unique.
 *
 * @param {string} userId
 * @param {string} trackId
 * @param {string} previousSlug
 * @param {string} nextSlug
 */
async function rememberTrackSlugAlias(userId, trackId, previousSlug, nextSlug) {
	await db
		.delete(trackSlugAlias)
		.where(and(eq(trackSlugAlias.trackId, trackId), eq(trackSlugAlias.slug, nextSlug)));

	if (!previousSlug || previousSlug === nextSlug) return;

	const existingAlias = await db
		.select({ id: trackSlugAlias.id })
		.from(trackSlugAlias)
		.where(and(eq(trackSlugAlias.userId, userId), eq(trackSlugAlias.slug, previousSlug)))
		.limit(1);
	if (existingAlias[0]) return;

	await db.insert(trackSlugAlias).values({
		userId,
		trackId,
		slug: previousSlug
	});
}

/**
 * Persist a title slug when the row still has the migration UUID placeholder.
 *
 * @param {typeof track.$inferSelect} row
 */
export async function ensureTrackSlug(row) {
	if (row.slug && row.slug !== row.id) return row.slug;
	const slug = await allocateTrackSlug(row.userId, row.title, row.id);
	await db.update(track).set({ slug }).where(eq(track.id, row.id));
	row.slug = slug;
	return slug;
}

/**
 * One track row with uploader profile info.
 * @param {string} username
 * @param {string} slug
 */
export async function getTrackByUsernameAndSlug(username, slug) {
	const rows = await db
		.select({
			track: track,
			username: profile.username,
			uploaderName: user.name
		})
		.from(track)
		.innerJoin(profile, eq(profile.userId, track.userId))
		.leftJoin(user, eq(user.id, track.userId))
		.where(and(eq(profile.username, username), eq(track.slug, slug)))
		.limit(1);
	if (rows[0]) return rows[0];

	const aliased = await db
		.select({
			track: track,
			username: profile.username,
			uploaderName: user.name
		})
		.from(trackSlugAlias)
		.innerJoin(track, eq(track.id, trackSlugAlias.trackId))
		.innerJoin(profile, eq(profile.userId, track.userId))
		.leftJoin(user, eq(user.id, track.userId))
		.where(and(eq(profile.username, username), eq(trackSlugAlias.slug, slug)))
		.limit(1);
	return aliased[0] ?? null;
}

/**
 * One track row with uploader profile info.
 * @param {string} trackId
 */
export async function getTrackWithUploader(trackId) {
	const rows = await db
		.select({
			track: track,
			username: profile.username,
			uploaderName: user.name
		})
		.from(track)
		.leftJoin(profile, eq(profile.userId, track.userId))
		.leftJoin(user, eq(user.id, track.userId))
		.where(eq(track.id, trackId))
		.limit(1);
	return rows[0] ?? null;
}
