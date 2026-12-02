import {
	copiesByItem,
	introEnd,
	nextUp,
	parseChapters,
	parseSponsorSegments,
	previousOf,
	queueOf,
	setting,
	sponsorEnd,
	TABLES,
	VALUES,
} from "@murmur/core"
import TrackPlayer, { AppKilledPlaybackBehavior, Capability, Event, RepeatMode, State } from "react-native-track-player"
import { toast } from "../lib/toast"
import { LOCAL_KEYS } from "../store/local"
import { picture } from "./picture"
import { sourceFor, whyNoSource } from "./source"

// The bridge between the store and the track player, attached once per
// runtime and never torn down. The player only ever holds one episode: the
// store's `currentItemId`. When it ends, it goes to History and the bridge
// loads whatever the queue says is next. Positions flow back into the rows,
// so any device can pick up where this one left off. Screens call the
// handful of functions at the bottom; they never call TrackPlayer themselves.

const PROGRESS_EVERY_S = 5
// Position writes stay sparse; smaller playback ticks catch sponsors near their start.
const PROGRESS_TICK_S = 0.5
const ENDED_WITHIN_S = 3
// "Previous" this far into an episode restarts it instead.
const RESTART_AFTER_S = 5
// A position from another device this far past ours is a handoff to catch up to.
const REMOTE_AHEAD_S = 5
// A play that hasn't started (or begun buffering) by then failed, whatever the
// cause: the person is told rather than left with a button that did nothing.
const START_WITHIN_MS = 8000
// The two jumps, on every surface: buttons, notification, headset.
export const SKIP_BACK_S = 15
export const SKIP_FORWARD_S = 30

let ctx = null
// Whether playback is on, for anyone outside the bridge (the sync socket stays
// open while a phone plays in the background).
const playingListeners = new Set()

export async function attachPlayer({ store, local }) {
	if (ctx !== null) return
	ctx = {
		store,
		local,
		loaded: null,
		playing: false,
		wantPlay: false,
		lastSaved: -1,
		skipping: false,
		startTimer: null,
		syncing: Promise.resolve(),
	}
	try {
		await TrackPlayer.setupPlayer({
			// media3 owns audio focus — calls, navigation prompts, other apps —
			// the way Android 17's background-audio rules expect.
			autoHandleInterruptions: true,
			// Keep the CPU awake while playing with the screen off (WAKE_MODE_LOCAL);
			// track-player 5 turns media3's default off unless asked.
			androidWakeMode: 1,
		})
	} catch (error) {
		// Already set up (Fast Refresh, or the service beat us to it).
		if (!String(error?.message ?? "").includes("already")) throw error
	}
	await applyOptions()
	// One episode at a time, and it never repeats — pinned here so nothing a
	// platform defaults to can loop it.
	await TrackPlayer.setRepeatMode(RepeatMode.Off)

	store.addValueListener(VALUES.currentItemId, sync)
	store.addTableListener(TABLES.items, sync)
	store.addTableListener(TABLES.copies, sync)
	store.addValueListener(VALUES.playbackRate, applyRate)
	local.addValueListener(LOCAL_KEYS.serverUrl, sync)
	local.addValueListener(LOCAL_KEYS.token, sync)

	TrackPlayer.addEventListener(Event.PlaybackProgressUpdated, ({ position }) => {
		if (skipSponsor(position)) return
		if (Math.abs(position - ctx.lastSaved) >= PROGRESS_EVERY_S - 1) savePosition(position)
	})
	TrackPlayer.addEventListener(Event.PlaybackState, onState)
	TrackPlayer.addEventListener(Event.PlaybackError, (error) => fail(error))

	sync()
}

async function applyOptions() {
	await TrackPlayer.updateOptions({
		android: {
			appKilledPlaybackBehavior: AppKilledPlaybackBehavior.ContinuePlayback,
			alwaysPauseOnInterruption: true,
		},
		capabilities: [
			Capability.Play,
			Capability.Pause,
			Capability.SkipToNext,
			Capability.SkipToPrevious,
			Capability.JumpForward,
			Capability.JumpBackward,
			Capability.SeekTo,
			Capability.Stop,
		],
		notificationCapabilities: [
			Capability.JumpBackward,
			Capability.Play,
			Capability.Pause,
			Capability.JumpForward,
			Capability.SkipToNext,
			Capability.SeekTo,
		],
		forwardJumpInterval: SKIP_FORWARD_S,
		backwardJumpInterval: SKIP_BACK_S,
		progressUpdateEventInterval: PROGRESS_TICK_S,
	})
}

async function applyRate() {
	const rate = Number(setting(ctx.store.getValues(), VALUES.playbackRate)) || 1
	try {
		await TrackPlayer.setRate(rate)
	} catch {
		// nothing loaded yet; the rate is applied on the next load
	}
}

const currentId = () => setting(ctx.store.getValues(), VALUES.currentItemId)
const queue = () => queueOf(ctx.store.getTable(TABLES.items))

// ---- store → player -------------------------------------------------------

// Store changes arrive in bursts (download progress, a sync); they are handled
// one at a time, in order, and most of them change nothing.
function sync() {
	ctx.syncing = ctx.syncing.then(loadCurrent).catch((error) => console.warn("[player] sync failed", error))
}

const copiesOf = (id) => copiesByItem(ctx.store.getTable(TABLES.copies))[id] ?? {}

function sourceOf(id) {
	const { local } = ctx
	return sourceFor({
		copies: copiesOf(id),
		deviceId: local.getValue(LOCAL_KEYS.deviceId),
		serverUrl: local.getValue(LOCAL_KEYS.serverUrl),
		token: local.getValue(LOCAL_KEYS.token),
	})
}

/** The track the player should hold now, or null for nothing. */
function wantedTrack() {
	const { store } = ctx
	const id = currentId()
	if (!id || !store.hasRow(TABLES.items, id)) return null
	const source = sourceOf(id)
	if (source === null) return null
	const row = store.getRow(TABLES.items, id)
	return {
		id,
		url: source.url,
		title: row.title || "Fetching…",
		artist: row.channel || "YouTube",
		artwork: row.thumbnail || undefined,
		duration: row.duration || undefined,
	}
}

async function loadCurrent() {
	const track = wantedTrack()
	const loaded = ctx.loaded
	if (track === null) {
		if (loaded !== null) {
			await keepPosition(loaded.id)
			ctx.loaded = null
			await TrackPlayer.reset()
		}
		return
	}
	if (loaded?.id === track.id && loaded.url === track.url) {
		if (loaded.title !== track.title || loaded.artwork !== track.artwork) {
			ctx.loaded = track
			const { title, artist, artwork } = track
			await TrackPlayer.updateMetadataForTrack(0, { title, artist, artwork }).catch(() => undefined)
		}
		await followRemote(track.id)
		if (ctx.wantPlay) await startPlaying()
		return
	}
	// A new episode — or the same one from a new place (a phone copy finished,
	// the server moved): it starts where it was left, and keeps playing if the
	// player was playing.
	const { state } = await TrackPlayer.getPlaybackState()
	const wasPlaying = state === State.Playing || state === State.Buffering || state === State.Loading
	if (loaded !== null && loaded.id !== track.id) await keepPosition(loaded.id)
	const position = loaded?.id === track.id ? (await TrackPlayer.getProgress()).position : resumeAt(track.id)
	// Nothing is "loaded" while it loads, so the player's own state changes
	// in between can't write one episode's position into another.
	ctx.loaded = null
	await TrackPlayer.load(track)
	if (position > 0) await TrackPlayer.seekTo(position)
	ctx.loaded = track
	ctx.lastSaved = position
	await applyRate()
	if (ctx.wantPlay || wasPlaying) await startPlaying()
}

async function startPlaying() {
	ctx.wantPlay = false
	expectStart()
	await TrackPlayer.play().catch(fail)
}

// ---- never fail silently ----------------------------------------------------

/** Playback was asked for: if it hasn't begun in a few seconds, say so. */
function expectStart() {
	clearTimeout(ctx.startTimer)
	ctx.startTimer = setTimeout(() => {
		if (!ctx.playing) fail(null)
	}, START_WITHIN_MS)
}

/** One way out for every playback failure: the person hears about it. */
function fail(error) {
	clearTimeout(ctx.startTimer)
	if (error) console.warn("[player] error", error)
	const detail = String(error?.message ?? "").trim()
	toast(detail ? `Couldn’t play: ${detail}` : "Playback didn’t start. Try again, or check the server.")
}

/**
 * Catch up when another device moved the loaded episode forward. Its write
 * arrives newer than ours, so it wins the merge; without this the player would
 * keep its stale place and the next position it saves would undo the handoff.
 * Our own writes land on `lastSaved`, so they never trip this, and it only ever
 * seeks forward — a scrub back, or an older device's write, is left alone.
 */
async function followRemote(id) {
	const saved = Number(ctx.store.getCell(TABLES.items, id, "position")) || 0
	if (saved <= ctx.lastSaved + REMOTE_AHEAD_S) return
	const { position } = await TrackPlayer.getProgress()
	if (saved <= position + REMOTE_AHEAD_S) return
	ctx.lastSaved = saved
	await TrackPlayer.seekTo(saved)
}

/**
 * Where an episode picks up: its saved position, unless that was the end —
 * and past its intro or a sponsor at its starting point when those are on.
 * Intro skipping only happens here: seeking back into an intro plays it.
 */
function resumeAt(id) {
	const row = ctx.store.getRow(TABLES.items, id)
	const duration = Number(row.duration) || 0
	const saved = Number(row.position) || 0
	let position = duration > 0 && saved >= duration - ENDED_WITHIN_S ? 0 : saved
	const values = ctx.store.getValues()
	const intro = setting(values, VALUES.skipIntro) ? introEnd(parseChapters(row)) : 0
	position = Math.max(position, intro)
	if (setting(values, VALUES.skipSponsors)) {
		position = Math.max(position, sponsorEnd(parseSponsorSegments(row), position))
	}
	return position
}

/** Jump past a sponsor containing this position. Returns whether a jump started. */
export function skipSponsor(position, seek = seekTo) {
	if (!ctx || ctx.skipping || !setting(ctx.store.getValues(), VALUES.skipSponsors)) return false
	const id = ctx.loaded?.id
	if (!id || !ctx.store.hasRow(TABLES.items, id)) return false
	const end = sponsorEnd(parseSponsorSegments(ctx.store.getRow(TABLES.items, id)), position)
	if (end === 0) return false
	ctx.skipping = true
	Promise.resolve()
		.then(() => seek(end))
		.catch((error) => console.warn("[player] sponsor skip failed", error))
		.finally(() => {
			ctx.skipping = false
		})
	return true
}

// ---- player → store -------------------------------------------------------

function savePosition(position) {
	const id = ctx.loaded?.id
	if (!id || !ctx.store.hasRow(TABLES.items, id)) return
	ctx.lastSaved = position
	ctx.store.setCell(TABLES.items, id, "position", Math.floor(position))
}

/** Leaving an episode half-heard: remember where, unless it already went to History. */
async function keepPosition(id) {
	if (!ctx.store.hasRow(TABLES.items, id) || ctx.store.getCell(TABLES.items, id, "doneAt")) return
	const { position } = await TrackPlayer.getProgress()
	if (position > 0) ctx.store.setCell(TABLES.items, id, "position", Math.floor(position))
}

function setPlaying(playing) {
	if (playing === ctx.playing) return
	ctx.playing = playing
	for (const listener of playingListeners) listener()
}

/** Whether playback is on now, and a way to hear when it changes. */
export const isPlaying = () => (ctx ? ctx.playing : false)
export function subscribePlaying(listener) {
	playingListeners.add(listener)
	return () => playingListeners.delete(listener)
}

async function onState({ state }) {
	setPlaying(state === State.Playing || state === State.Buffering || state === State.Loading)
	if (ctx.playing) clearTimeout(ctx.startTimer)
	if (state === State.Ended) return finished()
	const id = ctx.loaded?.id
	if (!id || (state !== State.Paused && state !== State.Stopped)) return
	const { position } = await TrackPlayer.getProgress()
	if (ctx.loaded?.id === id) savePosition(position)
}

// The episode played to the end: it goes to History, and the one below it
// starts. After the last one, nothing — the queue stops, no wrap. A video
// playing to its end (VideoPane) lands here too.
export function finished() {
	const { store } = ctx
	const id = ctx.loaded?.id
	if (!id || id !== currentId()) return
	const following = nextUp(queue(), id)
	ctx.wantPlay = following !== ""
	store.transaction(() => {
		if (store.hasRow(TABLES.items, id)) {
			const duration = Number(store.getCell(TABLES.items, id, "duration")) || 0
			store.setPartialRow(TABLES.items, id, { doneAt: Date.now(), position: duration })
		}
		store.setValue(VALUES.currentItemId, following)
	})
}

// ---- what screens call ----------------------------------------------------

/** Make `id` the current episode and play it. */
export function requestPlay(id) {
	if (!ctx) return
	// Already loaded: start it right here, inside the press. Browsers that
	// block autoplay (Firefox's strict setting — IronFox, LibreWolf — and
	// Safari) let audio start only from a click, and every step through the
	// store would come too late.
	if (ctx.loaded?.id === id) {
		ctx.wantPlay = false
		expectStart()
		TrackPlayer.play().catch(fail)
		return
	}
	// Nothing to play yet: say why. It still starts by itself once a file arrives.
	if (sourceOf(id) === null) {
		toast(
			whyNoSource({
				row: ctx.store.getRow(TABLES.items, id),
				copies: copiesOf(id),
				serverProblem: setting(ctx.store.getValues(), VALUES.serverProblem),
				syncState: ctx.local.getValue(LOCAL_KEYS.syncState),
			})
		)
	}
	ctx.wantPlay = true
	if (currentId() === id) sync()
	else ctx.store.setValue(VALUES.currentItemId, id)
}

/** The episode the player is on, or "". */
export function currentEpisode() {
	return ctx ? currentId() : ""
}

// Play, pause and the jumps drive the picture while one is on screen.

export function play() {
	if (!ctx) return
	if (picture()) return picture().play()
	const id = currentId() || nextUp(queue(), "")
	if (id) requestPlay(id)
}

export async function pause() {
	if (ctx) clearTimeout(ctx.startTimer)
	if (picture()) return picture().pause()
	await TrackPlayer.pause()
}

export function toggle() {
	if (picture()) return picture().playing ? pause() : play()
	// Decided from the last state the player reported, not by asking it:
	// asking takes a moment, and the start has to happen inside the press.
	return ctx?.playing ? pause() : play()
}

export async function seekTo(position) {
	if (picture()) picture().currentTime = Math.max(0, position)
	else await TrackPlayer.seekTo(Math.max(0, position))
}

export async function seekBy(seconds) {
	if (picture()) picture().seekBy(seconds)
	else await TrackPlayer.seekBy(seconds)
}

export const skipBack = () => seekBy(-SKIP_BACK_S)
export const skipForward = () => seekBy(SKIP_FORWARD_S)

/** The episode below this one; this one stays in the queue where it was. */
export function next() {
	if (!ctx) return
	const id = nextUp(queue(), currentId())
	if (id) requestPlay(id)
}

/** Like every podcast app: early on, the episode above; later, the start of this one. */
export async function previous() {
	if (!ctx) return
	const position = picture()?.currentTime ?? (await TrackPlayer.getProgress()).position
	const id = previousOf(queue(), currentId())
	if (position > RESTART_AFTER_S || !id) return seekTo(0)
	requestPlay(id)
}
